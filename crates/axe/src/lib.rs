pub mod activity;
pub mod admission;
pub mod agent_proc;
pub mod ask;
pub mod blob;
pub mod blob_refs;
pub mod board;
pub mod bot;
pub mod channel;
pub mod cli;
pub mod client;
pub mod config;
pub mod context;
pub mod core;
pub mod db;
pub mod dispatch;
pub mod doc;
pub mod failure;
pub mod flow;
pub mod form;
pub mod goal;
pub mod goal_board;
pub mod harness;
pub mod housekeeping;
pub mod login;
pub mod run_log;
pub mod run_meta;
pub mod run_workspace;
pub mod schedule;
pub mod sealed;
pub mod server;
pub mod service;
pub mod skill;
pub mod subscription;
pub mod task_inbox;
pub mod task_policy;
#[cfg(feature = "telegram")]
pub mod telegram;
pub mod tg_board;
pub mod trace;
pub mod upgrade;
pub mod usage;
#[cfg(feature = "embed-ui")]
pub mod web;
pub mod workspace;
pub mod worktree;

pub mod remote;
pub mod repo;
pub mod retention;

pub mod routine;
pub mod rule;
pub mod runtime;
pub mod runtime_config;
pub mod transcribe;

pub mod metrics;
pub mod node_metrics;
pub mod owner_views;
pub mod project;
pub mod runtime_views;

/// Who hears task events: storage writes them (`db::write_event`) and passes
/// each to this sink in the same transaction; subscriptions turn them into
/// bot wakes. Bound here, at the composition root, so `db` never names its
/// listeners.
pub(crate) const EVENT_SINK: db::EventSink = subscription::fan_out;
