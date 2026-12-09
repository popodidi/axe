//! axe's HTTP server (`axe server`): the API, the read-session sign-in, the
//! embedded dashboard and the node protocol's server side, over axe-core. It
//! implements `core::Axe` for the Telegram gateway (feature `telegram`) and
//! hosts it; it names no node or CLI code.

// The core modules the server uses, at the root so `crate::db` and the like
// read the same as in axe-core.
use axe_core::{
    admission, ask, attention, blob, blob_refs, board, bot, bot_archive, channel, channels, config,
    core, db, doc, flow, form, goal, harness, hosts, metrics, node_metrics, project, provider,
    remote, repo, routine, rule, run_meta, runtime, runtime_config, schedule, sealed, service,
    setup, subscription, tunnel, tunnel_wire, url, usage, version,
};
#[cfg(feature = "telegram")]
use axe_telegram::telegram;

pub mod login;
pub mod server;
#[cfg(feature = "embed-ui")]
pub mod web;
