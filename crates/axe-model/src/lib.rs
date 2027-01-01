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
//! - [`task`] and [`routine`]: what is to be done, what comes of it when a
//!   run ends, and what makes tasks. [`tasks`] is the system of them alone,
//!   with all that is done to a task.
//! - [`service`]: what its owner asked for against what really runs, and how
//!   a node keeps it running. [`services`] is the system of them alone, with
//!   all that is done to a service.
//!   `aims` and `stories` say what its sequences go for.
//! - [`node`]: the node's program on top of that: what it runs, believes and
//!   still has to say.
//! - [`chat`]: who said what, who has read it, and which bot it wakes.
//! - [`retry`]: whether an action happened, and only once.
//! - [`talk`]: the owner's devices and two bots over one server. It joins
//!   those two, and gives each client a link.
//! - [`app`]: an app on top of that: what it was told, what it still has to
//!   say, what it may show.
//! - [`wire`]: how the server writes that ([`json`]): the one place where
//!   the models say what a request, an answer or a frame looks like.
//! - `stage`: the server of `talk` and `wire` for a test that needs one and
//!   is about something else.
//! - [`explore`]: seeded random sequences of steps, shrunk when one fails.
//! - [`coverage`]: what the sequences really reached.
//!
//! A model never asks the code under test for an answer. Where the code may
//! choose (which node gets an offer), the test passes the choice in and the
//! model says whether it was allowed.
//!
//! Time is a number of seconds the caller passes in ([`chat`] counts in
//! milliseconds).

mod aims;
pub mod app;
pub mod chat;
pub mod coverage;
pub mod explore;
pub mod holder;
pub mod json;
pub mod kept;
pub mod link;
pub mod node;
pub mod parts;
pub mod retry;
pub mod routine;
pub mod service;
pub mod services;
pub mod stage;
mod stories;
pub mod system;
pub mod talk;
pub mod task;
pub mod tasks;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub mod wire;

/// Seconds since the test's own beginning of time.
pub type Secs = u64;
/// A node, by its place in the test's list.
pub type Node = usize;
