//! Models of how axe's parts talk, for tests only. A test drives the real
//! program and one of these side by side and compares the two after every
//! step; no shipped program depends on this crate.
//!
//! - [`holder`]: which one node may do a piece of work now.
//! - [`link`]: what the other side got, when messages are late, lost or cut
//!   off.
//! - [`system`]: two nodes with tasks, bots and services on them. It joins
//!   the two models through what they announce, and adds the thin part of
//!   each primitive ([`parts`]): what it needs to hold work and let it go.
//! - [`node`]: the node's program on top of that: what it runs, believes and
//!   still has to say.
//! - [`explore`]: seeded random sequences of steps, shrunk when one fails.
//! - [`coverage`]: what the sequences really reached.
//!
//! A model never asks the code under test for an answer. Where the code may
//! choose (which node gets an offer), the test passes the choice in and the
//! model says whether it was allowed.
//!
//! Time is a number of seconds the caller passes in.

pub mod coverage;
pub mod explore;
pub mod holder;
pub mod link;
pub mod node;
pub mod parts;
pub mod system;

/// Seconds since the test's own beginning of time.
pub type Secs = u64;
/// A node, by its place in the test's list.
pub type Node = usize;
