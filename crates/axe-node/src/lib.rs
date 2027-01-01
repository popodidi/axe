//! axe's node: it claims tasks and bot wakes from the server over the node
//! protocol (`node_link`, `remote::operation`), builds each run's workspace,
//! drives the agent harnesses and reports back. It sits on axe-core and names
//! no server, Telegram or CLI code.

// The core modules the node uses, at the root so `crate::db` and the like
// read the same as in axe-core.
use axe_core::{
    activity, admission, blob, board, bot, client, config, db, doc, failure, harness, harness_cli,
    log_format, node_metrics, provider, remote, repo, routine, rule, runtime, runtime_config,
    sealed, service, trace, transcribe, usage, version, voice,
};

pub mod agent_proc;
pub mod context;
pub mod dispatch;
pub mod doc_cache;
pub mod node_link;
pub mod pty;
pub mod push;
pub mod run_log;
pub mod run_move;
pub mod run_workspace;
pub mod self_upgrade;
pub mod shell_env;
pub mod stt;
pub mod task_inbox;
pub mod tunnel;
pub mod workspace;
pub mod worktree;
