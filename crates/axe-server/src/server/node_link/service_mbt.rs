//! The real server beside the Service model (`axe_model::services`): all
//! that is done to a service, all that can happen to its node, and each of
//! these in every situation the service can be in.
//!
//! The server, the nodes, the clock and the variables that set the seeds are
//! those of [`super::holder_link_mbt`]; there are only services here, so that
//! a sequence gets far with them. The nodes are the model's: that a real one
//! does what they do is for [`super::real_node_mbt`]. Left out of it: what
//! `axe_model::services` says.
use axe_model::coverage::Coverage;
use axe_model::services;
use axe_model::system::System;

use super::holder_link_mbt::{self, number, report, run};

/// The pinned seed: see [`super::holder_link_mbt`].
const SEED: u64 = 102;
const TITLE: &str = "Service, and the node it runs on";

/// Half as many again as the other suites: so much is declared here.
fn cases() -> u64 {
    holder_link_mbt::cases() * 3 / 2
}

/// Each sequence is about something else than the one before.
fn agree(seed: u64) -> Coverage {
    let mut i = 0;
    let model = move || {
        i += 1;
        System::of_services().about(i)
    };
    run(seed, cases(), model)
}

/// Every declared state, rule, fault and join must really have happened.
#[test]
fn whatever_happens_what_its_owner_asked_for_is_what_runs() {
    let reached = agree(SEED);
    let want = services::declared();
    report("service", TITLE, SEED, &reached, &want);
    let missing = reached.missing(&want);
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn another_seed_agrees_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        let reached = agree(seed);
        report("service", TITLE, seed, &reached, &services::declared());
    }
}
