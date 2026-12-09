//! The `axe` binary's library: the CLI (`cli`, `skill`, `upgrade`), which
//! runs every role from one binary. The layers below it are re-exported at
//! the root, so `axe::db`, `axe::server`, `crate::bot` and the like name one
//! module wherever they are used: axe-core (primitives, storage, actions),
//! axe-node, axe-server and, with the `telegram` feature, axe-telegram.
pub use axe_core::{
    activity, admission, ask, attention, blob, blob_refs, board, bot, bot_archive, channel,
    channels, client, config, core, db, doc, failure, flow, form, goal, goal_board, harness,
    harness_cli, housekeeping, log_format, metrics, node_metrics, owner_views, project, provider,
    remote, repo, retention, routine, rule, run_meta, runtime, runtime_config, runtime_views,
    schedule, sealed, service, subscription, task_policy, trace, transcribe, tunnel, tunnel_wire,
    url, usage, version,
};
pub use axe_node::{
    agent_proc, context, dispatch, node_link, run_log, run_workspace, task_inbox, workspace,
    worktree,
};
#[cfg(feature = "embed-ui")]
pub use axe_server::web;
pub use axe_server::{login, server};
#[cfg(feature = "telegram")]
pub use axe_telegram::{telegram, tg_board};

pub mod cli;
pub mod skill;
pub mod upgrade;
