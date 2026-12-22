//! Work a node refused waits before the scheduler offers it to that node
//! again: a delay that doubles with each refusal ([`FIRST`] to [`CAP`]), cut
//! short when the state that caused the refusal gets better (a runtime is
//! healthy again, a slot is free, the node takes work again) or when the
//! work may run on something else. Other nodes are offered it meanwhile.
use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use axe_core::placement::Plan;

use super::scheduler::Telemetry;

/// The wait after the first refusal, and the least there is after any:
/// state that flaps cannot bring the tight loop back.
const FIRST: Duration = Duration::from_secs(1);
/// The longest wait. A wait is forgotten this long after it is over.
const CAP: Duration = Duration::from_secs(60);

/// What a node last said that decides whether it takes work.
#[derive(Debug, Clone, Default)]
pub(super) struct Condition {
    pub telemetry: Telemetry,
    /// Its healthy runtimes, and their providers that work.
    pub healthy: BTreeSet<String>,
}

impl Condition {
    /// Whether `now` is better than `self` in what `status` was about.
    fn better(&self, now: &Condition, status: &str) -> bool {
        let (old, new) = (&self.telemetry, &now.telemetry);
        let takes = (new.tasks && !old.tasks) || (new.bots && !old.bots);
        // `None`: no cap.
        let bots = |t: &Telemetry| t.bots_free.unwrap_or(i64::MAX);
        match status {
            "runtime_unhealthy" => {
                (new.tasks && !old.tasks) || !now.healthy.is_subset(&self.healthy)
            }
            "busy" => takes || new.tasks_free > old.tasks_free || bots(new) > bots(old),
            "admission_blocked" | "draining" => takes,
            // Nothing the node reports tells when these are over.
            _ => false,
        }
    }

    /// Keeps the worse of both, so a later recovery shows as one.
    fn lower(&mut self, now: &Condition) {
        let (old, new) = (&mut self.telemetry, &now.telemetry);
        old.tasks &= new.tasks;
        old.bots &= new.bots;
        old.tasks_free = old.tasks_free.min(new.tasks_free);
        old.bots_free = match (old.bots_free, new.bots_free) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        self.healthy.retain(|h| now.healthy.contains(h));
    }
}

struct Wait {
    status: String,
    /// The last refusal, and how many in a row.
    at: Instant,
    refusals: u32,
    /// The worst the node said since the offer it refused.
    condition: Condition,
    plan: Plan,
    /// What caused the refusal is gone.
    over: bool,
}

impl Wait {
    fn until(&self) -> Instant {
        let doubled = FIRST * 2u32.saturating_pow((self.refusals - 1).min(16));
        self.at + if self.over { FIRST } else { doubled.min(CAP) }
    }
}

/// The work one node refused on its link, by (kind, work).
#[derive(Default)]
pub(super) struct Refusals(HashMap<(String, String), Wait>);

impl Refusals {
    /// The node refused `work` with `status` at `now`; it was offered with
    /// `plan` when the node's state was `condition`. Returns the wait.
    pub(super) fn refused(
        &mut self,
        work: (String, String),
        status: &str,
        plan: Plan,
        condition: Condition,
        now: Instant,
    ) -> Duration {
        // A wait cut short begins anew: that cause was gone.
        let before = self.0.get(&work).filter(|w| !w.over);
        let wait = Wait {
            status: status.to_string(),
            at: now,
            refusals: before.map_or(0, |w| w.refusals) + 1,
            condition,
            plan,
            over: false,
        };
        let d = wait.until() - now;
        self.0.insert(work, wait);
        d
    }

    /// The node took `work`.
    pub(super) fn accepted(&mut self, work: &(String, String)) {
        self.0.remove(work);
    }

    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The node's state is `condition` at `now`.
    pub(super) fn observe(&mut self, condition: &Condition, now: Instant) {
        self.0.retain(|_, w| now < w.until() + CAP);
        for w in self.0.values_mut() {
            w.over |= w.condition.better(condition, &w.status);
            w.condition.lower(condition);
        }
    }

    /// Whether `work`, to run by `plan`, still waits at `now`.
    pub(super) fn waits(&mut self, work: &(String, String), plan: &Plan, now: Instant) -> bool {
        let Some(w) = self.0.get_mut(work) else {
            return false;
        };
        w.over |= w.plan != *plan;
        now < w.until()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: Duration = Duration::from_millis(250);

    fn work() -> (String, String) {
        ("bot_context".into(), "1".into())
    }

    /// A node with a free slot for each, its runtimes `healthy`.
    fn node(healthy: &[&str]) -> Condition {
        Condition {
            telemetry: Telemetry {
                tasks_free: 1,
                bots_free: Some(1),
                tasks: true,
                bots: true,
            },
            healthy: healthy.iter().map(|h| h.to_string()).collect(),
        }
    }

    /// Passes every [`TICK`] of a fake clock over seconds `from..to` after
    /// `t0`, the node in state `c` and refusing each offer with `status`:
    /// when each offer went out, in ms.
    fn offers(
        r: &mut Refusals,
        t0: Instant,
        (from, to): (u64, u64),
        c: &Condition,
        status: &str,
    ) -> Vec<u128> {
        let mut out = Vec::new();
        let mut now = t0 + Duration::from_secs(from);
        while now < t0 + Duration::from_secs(to) {
            r.observe(c, now);
            if !r.waits(&work(), &Plan::default(), now) {
                out.push((now - t0).as_millis());
                r.refused(work(), status, Plan::default(), c.clone(), now);
            }
            now += TICK;
        }
        out
    }

    /// Whatever the reason, a node that keeps refusing gets a few offers,
    /// further and further apart up to the cap.
    #[test]
    fn every_reason_backs_off_to_the_cap() {
        for status in [
            "runtime_unhealthy",
            "busy",
            "draining",
            "admission_blocked",
            "stale_fence",
            "unsupported",
            "timeout",
            "unavailable",
        ] {
            let mut r = Refusals::default();
            let at = offers(&mut r, Instant::now(), (0, 300), &node(&["a"]), status);
            let s: Vec<u128> = at.iter().map(|ms| ms / 1000).collect();
            assert_eq!(s, [0, 1, 3, 7, 15, 31, 63, 123, 183, 243], "{status}");
        }
    }

    /// The state behind each refusal getting better ends its wait at once;
    /// something else getting better does not.
    #[test]
    fn a_recovery_ends_the_wait() {
        let full = Condition {
            telemetry: Telemetry {
                bots_free: Some(0),
                ..node(&[]).telemetry
            },
            ..node(&[])
        };
        let held = Condition {
            telemetry: Telemetry {
                bots: false,
                ..node(&[]).telemetry
            },
            ..node(&[])
        };
        for (status, bad, good, other) in [
            ("runtime_unhealthy", node(&["a"]), node(&["a", "b"]), &full),
            ("busy", full.clone(), node(&[]), &node(&["b"])),
            ("admission_blocked", held.clone(), node(&[]), &node(&["b"])),
            ("draining", held.clone(), node(&[]), &node(&["b"])),
        ] {
            let t0 = Instant::now();
            let mut r = Refusals::default();
            offers(&mut r, t0, (0, 40), &bad, status);
            let now = t0 + Duration::from_secs(40);
            let mut same = other.clone();
            same.lower(&bad);
            if status != "runtime_unhealthy" {
                same.healthy = other.healthy.clone();
            }
            r.observe(&same, now);
            assert!(r.waits(&work(), &Plan::default(), now), "{status}");
            r.observe(&good, now);
            assert!(!r.waits(&work(), &Plan::default(), now), "{status}");
        }
    }

    /// A report that lags the refusal (still healthy, then not, then healthy
    /// again) counts as a recovery.
    #[test]
    fn a_recovery_after_a_late_report_ends_the_wait() {
        let t0 = Instant::now();
        let mut r = Refusals::default();
        offers(&mut r, t0, (0, 40), &node(&["a"]), "runtime_unhealthy");
        let now = t0 + Duration::from_secs(40);
        r.observe(&node(&[]), now);
        assert!(r.waits(&work(), &Plan::default(), now));
        r.observe(&node(&["a"]), now);
        assert!(!r.waits(&work(), &Plan::default(), now));
    }

    /// State that flaps on every pass brings one offer per second at most.
    #[test]
    fn flapping_state_is_bounded() {
        let t0 = Instant::now();
        let mut r = Refusals::default();
        let mut n = 0;
        for i in 0..(60 * 4) {
            let now = t0 + TICK * i;
            r.observe(&node(if i % 2 == 0 { &["a"] } else { &[] }), now);
            if !r.waits(&work(), &Plan::default(), now) {
                n += 1;
                r.refused(work(), "runtime_unhealthy", Plan::default(), node(&[]), now);
            }
        }
        assert!(n <= 60, "{n} offers in 60 s");
    }

    /// Work that may now run on something else, or that the node took, does
    /// not wait; an old wait is forgotten.
    #[test]
    fn a_new_plan_or_an_accepted_offer_ends_the_wait() {
        let t0 = Instant::now();
        let mut r = Refusals::default();
        offers(&mut r, t0, (0, 40), &node(&[]), "stale_fence");
        let now = t0 + Duration::from_secs(40);
        assert!(r.waits(&work(), &Plan::default(), now));
        let plan = Plan {
            source: "rule:1".into(),
            ..Plan::default()
        };
        assert!(!r.waits(&work(), &plan, now));
        offers(&mut r, t0, (40, 80), &node(&[]), "stale_fence");
        r.accepted(&work());
        assert!(r.is_empty());
        r.refused(work(), "busy", Plan::default(), node(&[]), now);
        r.observe(&node(&[]), now + FIRST + CAP);
        assert!(r.is_empty());
    }
}
