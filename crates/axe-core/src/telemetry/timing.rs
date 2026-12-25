//! How often something happened and how long it took: the one histogram
//! behind the activity log ([`super::recorder`]) and `/metrics`
//! ([`crate::metrics`]).
use std::time::Duration;

/// Upper bounds of the counts, in microseconds: every bound the log
/// ([`super::events::BOUNDS_MS`]) and `/metrics` print is one of them, so
/// both read the same counts.
const GRID_US: [u64; 14] = [
    100, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000,
    5_000_000, 30_000_000,
];

#[derive(Debug, Clone, Copy, Default)]
pub struct Timing {
    pub count: u64,
    pub took: Duration,
    /// CPU seconds.
    pub cpu: f64,
    /// By [`GRID_US`]; the last counts what took longer.
    buckets: [u64; GRID_US.len() + 1],
}

impl Timing {
    pub fn add(&mut self, took: Duration, cpu: f64) {
        self.count += 1;
        self.took += took;
        self.cpu += cpu;
        let within = |us: &u64| took <= Duration::from_micros(*us);
        self.buckets[GRID_US.iter().position(within).unwrap_or(GRID_US.len())] += 1;
    }

    /// How many took `us` microseconds or less; `us` is on the grid.
    pub fn within_us(&self, us: u64) -> u64 {
        debug_assert!(GRID_US.contains(&us), "{us} is not on the grid");
        let counts = GRID_US.iter().zip(self.buckets);
        counts.filter(|(b, _)| **b <= us).map(|(_, n)| n).sum()
    }

    /// What was added since this was `before`.
    pub fn since(&self, before: &Timing) -> Timing {
        let mut buckets = self.buckets;
        for (n, was) in buckets.iter_mut().zip(before.buckets) {
            *n -= was;
        }
        Timing {
            count: self.count - before.count,
            took: self.took - before.took,
            cpu: (self.cpu - before.cpu).max(0.0),
            buckets,
        }
    }

    pub fn merge(&mut self, other: &Timing) {
        self.count += other.count;
        self.took += other.took;
        self.cpu += other.cpu;
        for (n, more) in self.buckets.iter_mut().zip(other.buckets) {
            *n += more;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bound_counts_what_took_exactly_that_long() {
        let mut t = Timing::default();
        for us in [0, 100, 101, 5_000, 5_001, 40_000_000] {
            t.add(Duration::from_micros(us), 0.5);
        }
        let got = [100, 500, 5_000, 10_000, 30_000_000].map(|us| t.within_us(us));
        assert_eq!((got, t.count), ([2, 3, 4, 5, 5], 6));
        let before = t;
        t.add(Duration::from_millis(3), 0.25);
        let new = t.since(&before);
        assert_eq!((new.count, new.took), (1, Duration::from_millis(3)));
        assert_eq!((new.within_us(2_500), new.within_us(5_000)), (0, 1));
        assert_eq!(new.cpu, 0.25);
    }
}
