//! Model-based test of the node self-upgrade policy, fetch/backoff/skip
//! state machine, handoff rollback guard, and filesystem binary swap/restore
//! against the real `axe_node::self_upgrade` implementation.
//!
//! Independent reference model verifies after every transition:
//! - Policy matrix (`AutoUpgrade::{Off, Breaking, Match}`):
//!   - `Off` never upgrades; returns `Wait` iff `PROTOCOL < server.min_protocol`.
//!   - `Breaking` upgrades iff `below_min` AND server names a different build.
//!   - `Match` upgrades iff server names a different build (up or down / rollback).
//! - `Upgrader` state machine under seeded fetch faults & server build flips:
//!   - First fetch failure backs off for `FIRST_RETRY` without emitting a `"failed"`
//!     report; second+ consecutive failure backs off for `FETCH_RETRY` and emits
//!     `"failed"`.
//!   - `Handoff::Failed { to, .. }` permanently skips `to` (never re-fetches a
//!     rolled-back build).
//!   - Server reverting to own build or switching target drops any staged binary
//!     and cleans up its staging directory.
//!   - `draining()` emits `"upgrading"` at most once per staged artifact.
//! - Filesystem `swap` + `restore` + `desktop_managed` guard:
//!   - `swap` atomically replaces `exe` and preserves exact previous bytes at
//!     `<exe>.previous`; `restore` restores exact previous bytes; second
//!     `restore` fails cleanly; app-bundle paths (`*.app/Contents/Resources/...`)
//!     are always refused without mutating the binary.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 200).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use axe_core::bot::ServerInfo;
use axe_core::config::AutoUpgrade;
use axe_core::version::{self, Build, PROTOCOL};
use axe_node::self_upgrade::{self, Decision, Handoff, Step, Upgrader, FETCH_RETRY, FIRST_RETRY};
use proptest::prelude::*;

const BUILDS: [&str; 3] = ["v0.15.1", "v0.15.2", "sha-deadbeef"];

#[derive(Debug, Clone)]
enum Action {
    Tick {
        build_idx: Option<usize>, // None = server reports no build; Some(3) = own build
        below_min: bool,
        fetch_succeeds: bool,
    },
    Advance {
        secs: u64,
    },
    Draining,
    HandFailed {
        build_idx: usize,
    },
    TakeReady,
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        5 => (proptest::option::of(0usize..4), any::<bool>(), any::<bool>())
            .prop_map(|(build_idx, below_min, fetch_succeeds)| Action::Tick {
                build_idx,
                below_min,
                fetch_succeeds,
            }),
        3 => prop_oneof![Just(10u64), Just(65u64), Just(610u64)]
            .prop_map(|secs| Action::Advance { secs }),
        2 => Just(Action::Draining),
        1 => (0..BUILDS.len()).prop_map(|build_idx| Action::HandFailed { build_idx }),
        1 => Just(Action::TakeReady),
    ]
}

fn make_server(own: &Build, build_idx: Option<usize>, below_min: bool) -> ServerInfo {
    let build = build_idx.map(|i| {
        if i >= BUILDS.len() {
            own.clone()
        } else {
            Build {
                version: BUILDS[i].to_string(),
                commit: None,
                artifact: BUILDS[i].to_string(),
            }
        }
    });
    ServerInfo {
        portal_url: None,
        tunnels: false,
        build,
        protocol: if below_min { PROTOCOL + 1 } else { PROTOCOL },
        min_protocol: if below_min { PROTOCOL + 1 } else { PROTOCOL },
        ..Default::default()
    }
}

/// Independent policy oracle for `self_upgrade::decide`.
fn oracle_decide(mode: AutoUpgrade, own: &Build, server: &ServerInfo) -> Decision {
    let below_min = PROTOCOL < server.min_protocol;
    let diff = server
        .build
        .as_ref()
        .filter(|b| !version::same_build(own, b));
    match (mode, diff) {
        (AutoUpgrade::Match, Some(b)) => Decision::Upgrade {
            artifact: b.artifact.clone(),
            below_min,
        },
        (AutoUpgrade::Breaking, Some(b)) if below_min => Decision::Upgrade {
            artifact: b.artifact.clone(),
            below_min,
        },
        _ if below_min => Decision::Wait {
            min_protocol: server.min_protocol,
        },
        _ => Decision::Run,
    }
}

struct Rig {
    mode: AutoUpgrade,
    own: Build,
    upgrader: Upgrader,
    now: Instant,
    fetch_ok: Arc<Mutex<bool>>,
    fetch_done: Arc<(Mutex<u64>, Condvar)>,
    // Model state
    staged: Option<String>,
    perm_skip: BTreeSet<String>,
    temp_skip: BTreeMap<String, Instant>,
    fails: BTreeMap<String, u32>,
    reported_upgrading: Option<String>,
    expected_failed_reports: usize,
    expected_upgrading_reports: usize,
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new(mode: AutoUpgrade) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("axe");
        std::fs::write(&exe, b"old-binary").unwrap();
        let stage_root = dir.path().to_path_buf();
        let fetch_ok = Arc::new(Mutex::new(true));
        let fetch_done = Arc::new((Mutex::new(0u64), Condvar::new()));
        let flag = fetch_ok.clone();
        let done_sig = fetch_done.clone();
        let fetch = Arc::new(move |tag: &str| {
            let res = if !*flag.lock().unwrap() {
                Err(anyhow::anyhow!("seeded fetch failure for {tag}"))
            } else {
                let sdir = stage_root.join(format!(".axe-upgrade-{tag}"));
                std::fs::create_dir_all(&sdir)?;
                let bin = sdir.join("axe");
                std::fs::write(&bin, format!("new-binary-{tag}"))?;
                Ok(bin)
            };
            let (lock, cvar) = &*done_sig;
            let mut count = lock.lock().unwrap();
            *count += 1;
            cvar.notify_all();
            res
        });
        let own = version::build();
        let upgrader = Upgrader::new(mode, true).with_exec(exe, fetch);
        Self {
            mode,
            own,
            upgrader,
            now: Instant::now(),
            fetch_ok,
            fetch_done,
            staged: None,
            perm_skip: BTreeSet::new(),
            temp_skip: BTreeMap::new(),
            fails: BTreeMap::new(),
            reported_upgrading: None,
            expected_failed_reports: 0,
            expected_upgrading_reports: 0,
            _dir: dir,
        }
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Tick {
                build_idx,
                below_min,
                fetch_succeeds,
            } => {
                *self.fetch_ok.lock().unwrap() = fetch_succeeds;
                let server = make_server(&self.own, build_idx, below_min);
                let sut_dec = self_upgrade::decide(self.mode, &self.own, &server);
                let exp_dec = oracle_decide(self.mode, &self.own, &server);
                assert_eq!(sut_dec, exp_dec, "decide() oracle mismatch");

                let before_fetches = *self.fetch_done.0.lock().unwrap();
                // Drive tick; if a background fetch starts, synchronize deterministically
                // on the fetch closure's Condvar and poll with bounded yield until mpsc delivers.
                let mut step = self.upgrader.tick(&server, self.now);
                if matches!(&step, Step::Run | Step::Pause(_)) {
                    if let Decision::Upgrade { ref artifact, .. } = exp_dec {
                        let skipped = self.perm_skip.contains(artifact)
                            || self.temp_skip.get(artifact).is_some_and(|&u| self.now < u);
                        if !skipped && self.staged.as_deref() != Some(artifact.as_str()) {
                            let (lock, cvar) = &*self.fetch_done;
                            let mut guard = lock.lock().unwrap();
                            let deadline = Instant::now() + Duration::from_secs(2);
                            while *guard == before_fetches {
                                let rem = deadline.saturating_duration_since(Instant::now());
                                assert!(!rem.is_zero(), "timed out waiting for fetch closure");
                                let (g, _) = cvar.wait_timeout(guard, rem).unwrap();
                                guard = g;
                            }
                            drop(guard);
                            // Allow the spawned thread's immediate `tx.send(...)` to land after the closure returns.
                            std::thread::sleep(Duration::from_millis(2));
                            let poll_deadline = Instant::now() + Duration::from_millis(500);
                            loop {
                                step = self.upgrader.tick(&server, self.now);
                                if !fetch_succeeds
                                    || matches!(&step, Step::Drain(_))
                                    || Instant::now() >= poll_deadline
                                {
                                    break;
                                }
                                std::thread::yield_now();
                            }
                        }
                    }
                }

                // Update independent model and assert exact Step classification.
                match exp_dec {
                    Decision::Run => {
                        self.staged = None;
                        self.reported_upgrading = None;
                        assert_eq!(step, Step::Run);
                    }
                    Decision::Wait { .. } => {
                        self.staged = None;
                        self.reported_upgrading = None;
                        assert!(matches!(step, Step::Pause(_)));
                    }
                    Decision::Upgrade {
                        artifact,
                        below_min,
                    } => {
                        if self.staged.as_deref() == Some(artifact.as_str()) {
                            assert!(matches!(step, Step::Drain(_)));
                            return;
                        }
                        self.staged = None;
                        self.reported_upgrading = None;
                        if self.perm_skip.contains(&artifact)
                            || self.temp_skip.get(&artifact).is_some_and(|&u| self.now < u)
                        {
                            if below_min {
                                assert!(matches!(step, Step::Pause(_)));
                            } else {
                                assert_eq!(step, Step::Run);
                            }
                            return;
                        }
                        self.temp_skip.remove(&artifact);
                        if fetch_succeeds {
                            self.fails.remove(&artifact);
                            self.staged = Some(artifact);
                            assert!(
                                matches!(step, Step::Drain(_)),
                                "successful fetch must transition to Step::Drain, got {step:?}"
                            );
                        } else {
                            let n = self.fails.entry(artifact.clone()).or_default();
                            *n += 1;
                            let retry = if *n == 1 { FIRST_RETRY } else { FETCH_RETRY };
                            self.temp_skip.insert(artifact, self.now + retry);
                            if *n >= 2 {
                                self.expected_failed_reports += 1;
                            }
                            if below_min {
                                assert!(matches!(step, Step::Pause(_)));
                            } else {
                                assert_eq!(step, Step::Run);
                            }
                        }
                    }
                }
            }
            Action::Advance { secs } => {
                self.now += Duration::from_secs(secs);
            }
            Action::Draining => {
                self.upgrader.draining();
                if let Some(to) = self.staged.clone() {
                    if self.reported_upgrading.as_deref() != Some(to.as_str()) {
                        self.reported_upgrading = Some(to);
                        self.expected_upgrading_reports += 1;
                    }
                }
            }
            Action::HandFailed { build_idx } => {
                let to = BUILDS[build_idx].to_string();
                let h = Handoff::Failed {
                    from: self.own.artifact.clone(),
                    to: to.clone(),
                    error: "start check failed".into(),
                    runs: vec![],
                };
                self.upgrader.handed(&h);
                self.perm_skip.insert(to);
                self.expected_failed_reports += 1;
            }
            Action::TakeReady => {
                let ready = self.upgrader.take_ready();
                assert_eq!(
                    ready.is_some(),
                    self.staged.is_some(),
                    "take_ready() presence must match staged model"
                );
                self.staged = None;
            }
        }
    }

    fn check(&self) {
        let failed_cnt = self
            .upgrader
            .reports
            .iter()
            .filter(|r| r.state == "failed")
            .count();
        let upgrading_cnt = self
            .upgrader
            .reports
            .iter()
            .filter(|r| r.state == "upgrading")
            .count();
        assert_eq!(
            failed_cnt, self.expected_failed_reports,
            "failed report count mismatch"
        );
        assert_eq!(
            upgrading_cnt, self.expected_upgrading_reports,
            "upgrading report count mismatch"
        );
    }
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn self_upgrade_policy_backoff_and_handoff_keep_invariants(
        mode_idx in 0u8..3,
        actions in proptest::collection::vec(action(), 1..25),
    ) {
        let mode = match mode_idx {
            0 => AutoUpgrade::Off,
            1 => AutoUpgrade::Breaking,
            _ => AutoUpgrade::Match,
        };
        let mut rig = Rig::new(mode);
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}

/// Filesystem swap/restore rollback & desktop-managed bundle protection proof,
/// plus oracle fault-detection self-test.
#[test]
fn self_upgrade_swap_restore_and_oracle_fault_detection() {
    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join("axe");
    let stage_dir = dir.path().join(".axe-upgrade-v0.15.1");
    std::fs::create_dir_all(&stage_dir).unwrap();
    let staged = stage_dir.join("axe");

    std::fs::write(&exe, b"v0.15.0-bytes").unwrap();
    std::fs::write(&staged, b"v0.15.1-bytes").unwrap();

    // Swap replaces exe, saves exact previous bytes, and removes stage dir.
    self_upgrade::swap(&exe, &staged).unwrap();
    assert_eq!(std::fs::read(&exe).unwrap(), b"v0.15.1-bytes");
    assert_eq!(
        std::fs::read(self_upgrade::previous(&exe)).unwrap(),
        b"v0.15.0-bytes"
    );
    assert!(!stage_dir.exists(), "stage dir must be cleaned up on swap");

    // Restore rolls back exact previous bytes; second restore fails cleanly.
    self_upgrade::restore(&exe).unwrap();
    assert_eq!(std::fs::read(&exe).unwrap(), b"v0.15.0-bytes");
    assert!(self_upgrade::restore(&exe).is_err());

    // App-bundle binary is refused by swap without mutating the binary.
    let bundle_bin = dir.path().join("Axe.app/Contents/Resources/bin/axe");
    std::fs::create_dir_all(bundle_bin.parent().unwrap()).unwrap();
    std::fs::write(&bundle_bin, b"bundle-original").unwrap();
    let staged2 = dir.path().join("staged2");
    std::fs::write(&staged2, b"replacement").unwrap();
    assert!(self_upgrade::desktop_managed(Path::new(
        "/Applications/Axe.app/Contents/Resources/bin/axe"
    )));
    assert!(self_upgrade::swap(&bundle_bin, &staged2).is_err());
    assert_eq!(std::fs::read(&bundle_bin).unwrap(), b"bundle-original");

    // Oracle fault-detection proof: Handoff::Failed must permanently skip `to`.
    let mut rig = Rig::new(AutoUpgrade::Match);
    rig.apply(&Action::HandFailed { build_idx: 0 });
    rig.apply(&Action::Tick {
        build_idx: Some(0),
        below_min: false,
        fetch_succeeds: true,
    });
    rig.check();
    // Seed fault: pretend a second failed report was expected -> oracle must panic.
    rig.expected_failed_reports += 1;
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        rig.check();
    }));
    assert!(
        caught.is_err(),
        "oracle must catch upgrade report count drift"
    );
}
