//! axe's HTTP server (`axe server`): the API, the read-session sign-in, the
//! embedded dashboard and the node protocol's server side, over axe-core. It
//! implements `core::Axe` for the Telegram gateway (axe-telegram) and
//! hosts it; it names no node or CLI code.
//!
//! It runs on tokio (store doc harvis/docs/decisions/axe-tokio-server.md):
//! no `std` lock guard is ever held across an `.await`.
#![deny(clippy::await_holding_lock)]

// The core modules the server uses, at the root so `crate::db` and the like
// read the same as in axe-core.
use axe_core::{
    admission, ask, attention, blob, blob_refs, board, bot, bot_archive, bot_context, channel,
    channels, config, core, db, doc, doc_comment, flow, form, goal, harness, hosts, iam, label,
    messaging, metrics, node_bind, node_identity, node_metrics, node_watch, notification, provider,
    refs, remote, repo, routine, rule, run_meta, runtime, runtime_config, schedule, sealed,
    service, setup, subscription, topic, tunnel, tunnel_wire, url, usage, version,
};
use axe_telegram::telegram;

pub mod form_page;
pub mod login;
pub mod server;
pub mod web;
