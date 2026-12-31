//! Seeded random sequences of steps against a subject (the real program and
//! its model, side by side). A sequence that fails is cut down to the steps
//! it needs, and printed with its seed.
use std::fmt::Display;
use std::panic::{catch_unwind, AssertUnwindSafe};

/// A small seeded generator (SplitMix64).
#[derive(Debug, Clone)]
pub struct Rng(pub u64);

impl Rng {
    pub fn draw(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    pub fn below(&mut self, n: u64) -> u64 {
        self.draw() % n
    }
}

/// What the sequences run against. A method that panics or returns an error
/// failed.
pub trait Subject {
    type Step: Clone + Display;
    /// The steps that can be taken now, each with its weight.
    fn steps(&self) -> Vec<(u64, Self::Step)>;
    /// Whether `step` can be taken now (a shortened sequence may not be able
    /// to).
    fn can(&self, step: &Self::Step) -> bool;
    fn step(&mut self, step: &Self::Step) -> Result<(), String>;
    /// The sequence is over: what must hold once everything calms down.
    fn end(&mut self) -> Result<(), String>;
}

#[derive(Debug, Clone, Copy)]
pub struct Config {
    pub seed: u64,
    pub cases: u64,
    /// Which of them run here: `(n, of)`, every `of`th from the `n`th on. So
    /// threads share the sequences of one seed, and a failed one has the same
    /// number in any case.
    pub part: (u64, u64),
    /// The most steps of one sequence.
    pub steps: u64,
    /// A failed sequence is cut down with at most so many tries.
    pub tries: u64,
}

/// A failed sequence, cut down.
#[derive(Debug, Clone)]
pub struct Failure<T> {
    pub seed: u64,
    pub case: u64,
    pub steps: Vec<T>,
    /// How long it was at first.
    pub before: usize,
    pub why: String,
}

impl<T: Display> Display for Failure<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(
            f,
            "seed {}, sequence {}: {} steps (cut down from {}):",
            self.seed,
            self.case,
            self.steps.len(),
            self.before
        )?;
        for (i, s) in self.steps.iter().enumerate() {
            writeln!(f, "  {:>2}. {s}", i + 1)?;
        }
        write!(f, "{}", self.why)
    }
}

fn guarded(f: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|p| {
        let text = p
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()));
        Err(format!("panicked: {}", text.unwrap_or_default()))
    })
}

/// Takes the steps of `list` that can be taken; the ones it took, and why it
/// failed.
fn replay<S: Subject>(subject: &mut S, list: &[S::Step]) -> (Vec<S::Step>, Result<(), String>) {
    let mut took = Vec::new();
    for s in list {
        if !subject.can(s) {
            continue;
        }
        took.push(s.clone());
        let r = guarded(|| subject.step(s));
        if r.is_err() {
            return (took, r);
        }
    }
    let r = guarded(|| subject.end());
    (took, r)
}

/// Takes away what `list` does not need to fail.
fn shrink<S: Subject>(
    new: &mut impl FnMut() -> S,
    mut list: Vec<S::Step>,
    mut why: String,
    mut tries: u64,
) -> (Vec<S::Step>, String) {
    let mut size = list.len().div_ceil(2);
    loop {
        let mut at = 0;
        let mut shorter = false;
        while at < list.len() {
            if tries == 0 {
                return (list, why);
            }
            tries -= 1;
            let mut less = list.clone();
            less.drain(at..(at + size).min(list.len()));
            match replay(&mut new(), &less) {
                (took, Err(e)) => {
                    (list, why, shorter) = (took, e, true);
                }
                _ => at += size,
            }
        }
        match (size, shorter) {
            (1, false) => return (list, why),
            (1, true) => {}
            _ => size = size.div_ceil(2),
        }
    }
}

/// Runs `config.cases` sequences, each on a fresh subject from `new`;
/// `done` gets each subject that passed.
pub fn explore<S: Subject>(
    config: Config,
    mut new: impl FnMut() -> S,
    mut done: impl FnMut(S),
) -> Result<(), Failure<S::Step>> {
    for case in (config.part.0..config.cases).step_by(config.part.1 as usize) {
        let mut rng = Rng(config.seed.wrapping_mul(1_000_003).wrapping_add(case));
        let mut subject = new();
        let mut took: Vec<S::Step> = Vec::new();
        let length = config.steps / 2 + rng.below(config.steps / 2 + 1);
        let mut r = Ok(());
        for _ in 0..length {
            let steps = subject.steps();
            let total: u64 = steps.iter().map(|(w, _)| w).sum();
            if total == 0 {
                break;
            }
            let mut at = rng.below(total);
            let (_, step) = steps
                .into_iter()
                .find(|(w, _)| match at < *w {
                    true => true,
                    false => {
                        at -= w;
                        false
                    }
                })
                .expect("a step within the total weight");
            took.push(step.clone());
            r = guarded(|| subject.step(&step));
            if r.is_err() {
                break;
            }
        }
        match r.and_then(|()| guarded(|| subject.end())) {
            Ok(()) => done(subject),
            Err(why) => {
                drop(subject);
                // Now: cutting it down takes a while.
                let seed = config.seed;
                eprintln!("seed {seed}, sequence {case} failed, cutting it down: {why}");
                let before = took.len();
                // Should cutting it down not come to an end.
                println!(
                    "seed {}, sequence {case} failed at step {before}: {why}",
                    config.seed
                );
                let (steps, why) = shrink(&mut new, took, why, config.tries);
                return Err(Failure {
                    seed: config.seed,
                    case,
                    steps,
                    before,
                    why,
                });
            }
        }
    }
    Ok(())
}
