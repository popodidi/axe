//! axe's core: the primitives (task, bot, service, routine, doc, blob,
//! form, goal), their storage and actions (`core::Axe`), the runtime
//! resolver and the harness table. The adapters sit above it in their own
//! crates (axe-server, axe-telegram, axe-node, and the CLI in axe-os);
//! nothing here names them.
pub mod activity;
pub mod admission;
pub mod antigravity;
pub mod ask;
pub mod attention;
pub mod blob;
pub mod blob_refs;
pub mod board;
pub mod bot;
pub mod bot_archive;
pub mod bot_context;
pub mod channel;
pub mod channels;
pub mod client;
pub mod config;
pub mod core;
pub mod db;
pub mod doc;
pub mod doc_comment;
mod doc_repo;
pub mod failure;
pub mod flow;
pub mod form;
pub mod git;
pub mod goal;
pub mod goal_board;
pub mod harness;
pub mod harness_cli;
pub mod hosts;
pub mod housekeeping;
pub mod iam;
pub mod label;
pub mod lease;
pub mod live;
pub mod log;
pub mod log_format;
pub mod messaging;
pub mod metrics;
pub mod node_bind;
pub mod node_identity;
pub mod node_metrics;
pub mod node_watch;
pub mod node_work;
pub mod notification;
pub mod owner_views;
pub mod pin;
pub mod placement;
pub mod provider;
pub mod proxy;
pub mod rc_window;
pub mod refs;
pub mod remote;
pub mod repo;
pub mod retention;
pub mod routine;
pub mod routing;
pub mod rule;
pub(crate) mod rule_migrate;
pub mod run_meta;
pub mod run_roots;
pub mod runtime;
pub mod runtime_config;
pub mod runtime_views;
pub mod schedule;
pub mod sealed;
pub mod search;
pub mod service;
pub mod setup;
pub mod shown_text;
pub mod subscription;
pub mod task_policy;
pub mod task_refs;
pub mod telemetry;
pub mod test_timer;
pub mod topic;
pub mod trace;
pub mod transcribe;
pub mod tunnel;
pub mod tunnel_session;
pub mod tunnel_wire;
pub mod url;
pub mod usage;
pub mod version;
pub mod voice;

/// The database connection core actions take, so a layer above (the
/// service layer) passes one along without naming the driver itself.
pub use rusqlite::Connection;

/// Who hears task events: storage writes them (`db::write_event`) and passes
/// each to this sink in the same transaction; subscriptions turn them into
/// bot wakes. Bound here, at the composition root, so `db` never names its
/// listeners.
pub const EVENT_SINK: db::EventSink = subscription::fan_out;

/// Who hears an `axe_chat` message as it is stored, and a member's read
/// cursor as it moves, inside the writing transaction: notifications for
/// the owner (store doc
/// harvis/docs/decisions/axe-desktop-notifications-design.md §4). Bound
/// here, so `messaging` never names its listeners.
pub const MESSAGE_SINK: messaging::MessageSink = notification::message_posted;
pub const READ_SINK: messaging::ReadSink = notification::chat_read;
