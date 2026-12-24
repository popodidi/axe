//! Timers that axe's own end-to-end tests shorten, so a test need not wait
//! out a real one. Only a debug build (what `cargo test` runs) reads the
//! variables; a release build always uses the full value.
use std::time::Duration;

/// Divides every [`timer`].
pub const DIVISOR_ENV: &str = "AXE_TEST_TIMER_DIVISOR";
/// The shortest form `ttl` accepted, in seconds, instead of
/// [`crate::sealed::MIN_TTL`].
pub const FORM_MIN_TTL_ENV: &str = "AXE_TEST_FORM_MIN_TTL_SECONDS";

fn positive(var: &str) -> Option<u32> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var(var).ok()?.parse().ok().filter(|n| *n > 0)
}

/// `full`, or the part of it a test asked for.
pub fn timer(full: Duration) -> Duration {
    full / positive(DIVISOR_ENV).unwrap_or(1)
}

/// The shortest life a form may ask for, in seconds.
pub fn form_min_ttl() -> i64 {
    positive(FORM_MIN_TTL_ENV).map_or(crate::sealed::MIN_TTL, i64::from)
}
