//! The real server beside the Task model (`axe_model::tasks`): all that is
//! done to tasks and routines, and every way a run can end, each with what
//! can happen to the report of it.
//!
//! The server, the nodes, the clock and the variables that set the seeds are
//! those of [`super::holder_link_mbt`]; there are only tasks here, so that a
//! sequence gets far with them. Left out of it: what `axe_model::tasks` says,
//! and the housekeeping's own look at the clock (a step takes its place).
use axe_model::system::System;
use axe_model::tasks;

use super::holder_link_mbt::{self, number, report, run};

/// The pinned seed: see [`super::holder_link_mbt`].
const SEED: u64 = 3018;
const TITLE: &str = "Task, with every way a run can end";
/// A task may run so often.
const MOST: u32 = 2;

/// Half as many again as the other suites: so much is declared here.
fn cases() -> u64 {
    holder_link_mbt::cases() * 3 / 2
}

fn model() -> System {
    System::of_tasks(MOST)
}

/// Every declared state, rule, ending and join must really have happened.
#[test]
fn every_way_a_run_can_end_leaves_its_task_where_it_should_be() {
    let reached = run(SEED, cases(), model);
    let want = tasks::declared();
    report("task", TITLE, SEED, &reached, &want);
    let missing = reached.missing(&want);
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn another_seed_agrees_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        let reached = run(seed, cases(), model);
        report("task", TITLE, seed, &reached, &tasks::declared());
    }
}
