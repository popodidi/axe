//! The `axe` binary's library: the CLI (`cli`, `skill`, `upgrade`), which
//! runs every role from one binary. The layers below it are re-exported at
//! the root, so `axe::db`, `axe::server`, `crate::bot` and the like name one
//! module wherever they are used: axe-core (primitives, storage, actions),
//! axe-node, axe-server and axe-telegram.
pub use axe_core::{
    activity, admission, ask, attention, blob, blob_refs, board, bot, bot_archive, bot_context,
    channel, channels, client, config, core, db, doc, doc_comment, failure, flow, form, goal,
    goal_board, harness, harness_cli, housekeeping, iam, label, lease, log_format, messaging,
    metrics, node_bind, node_identity, node_metrics, node_watch, notification, owner_views, pin,
    provider, refs, remote, repo, retention, routine, rule, run_meta, runtime, runtime_config,
    runtime_views, schedule, sealed, search, service, subscription, task_policy, trace, transcribe,
    tunnel, tunnel_wire, url, usage, version, voice,
};
pub use axe_node::{
    agent_proc, context, dispatch, node_link, run_log, run_workspace, self_upgrade, shell_env,
    task_inbox, workspace, worktree,
};
pub use axe_server::web;
pub use axe_server::{login, server};
pub use axe_telegram::{telegram, tg_board};

pub mod call;
pub mod cli;
mod glance;
pub mod mcp;
pub mod skill;
pub mod telemetry_cli;
pub mod tunnel_shell;
pub mod tunnel_tcp;
pub mod upgrade;
pub mod widget;
