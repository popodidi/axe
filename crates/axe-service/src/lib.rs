//! axe's service layer: one registry of operations ([`OPS`]) that the HTTP
//! API and the CLI are derived from, and the one place their access checks
//! run ([`Service::dispatch`]).
//!
//! An operation ([`Op`]) is `<noun>.<verb>` with its [`OpKind`] (a read, a
//! write or a destructive change), its HTTP route (the canonical method and
//! path, plus legacy aliases kept for older clients), the CLI command it
//! backs, the permission it needs, the class of change it makes ([`Class`])
//! and, for owned work, the item it changes ([`Work`]). The server mounts
//! every operation's routes and hands each call to [`Service::dispatch`],
//! which checks the permission, the owned-work gate and the security class
//! before the operation's handler touches axe-core. The CLI builds its
//! requests from the same [`Op`]s.
//!
//! Every ordinary JSON operation lives here (`OPS`); the server's own route
//! table (`crates/axe-server/src/server.rs`, `access.rs`) keeps only explicit
//! transport, binary, streaming, unauthenticated-pairing, UI-session and
//! internal node-protocol adapters. `crates/axe/tests/service_ops.rs` keeps
//! the registry, the server, the CLI and `docs/user/reference/api.md` in step.
mod admission_ops;
mod ask_ops;
mod blob_ops;
mod bot_ops;
mod caller;
pub mod catalog;
mod chat_ops;
mod doc_ops;
mod error;
mod form_ops;
mod goal_ops;
mod host;
mod iam_ops;
mod inbox_ops;
mod label_ops;
mod meta_ops;
mod node_access;
mod node_ops;
mod notify_ops;
mod op;
mod owner_ops;
mod pin_ops;
mod rc_ops;
mod repo_ops;
mod routine_ops;
mod rule_ops;
mod run_ops;
mod runtime_ops;
mod service_ops;
mod setup_ops;
mod stt_ops;
mod task_ops;
mod tunnel_ops;

pub use caller::{Caller, Class, Work};
pub use error::ServiceError;
pub use host::{ExplainOn, Host, Service};
pub use node_access::node_reads_bot;
pub use op::{encode_segment, Body, Op, OpKind, Reply, Request, Route};

/// Every operation the service layer serves, grouped by noun.
pub static OPS: &[&Op] = &[
    &rule_ops::LIST,
    &rule_ops::ADD,
    &rule_ops::RM,
    &rule_ops::LOG,
    &rule_ops::EXPLAIN,
    &repo_ops::LIST,
    &repo_ops::SHOW,
    &repo_ops::SET,
    &repo_ops::RM,
    &stt_ops::USE,
    &stt_ops::INSTALL,
    &stt_ops::CANCEL,
    &stt_ops::RM,
    &task_ops::LIST,
    // Before `task.show`, whose `{id}` would take `states`.
    &task_ops::STATES,
    &task_ops::SHOW,
    &task_ops::LOG,
    &task_ops::ROUTINE,
    &task_ops::ADD,
    &task_ops::SET,
    &task_ops::DONE,
    &task_ops::NOTE,
    &task_ops::ARTIFACT,
    &task_ops::CLASSIFY,
    &task_ops::PROTECT,
    &task_ops::WAIT,
    &task_ops::ESCALATE,
    &task_ops::DEPS,
    &task_ops::APPROVE,
    &task_ops::ABORT,
    &goal_ops::LIST,
    &goal_ops::SHOW,
    &goal_ops::LOG,
    &goal_ops::ADD,
    &goal_ops::SET,
    &goal_ops::ACTIVATE,
    &goal_ops::PAUSE,
    &goal_ops::RESUME,
    &goal_ops::DONE,
    &goal_ops::RM,
    &goal_ops::JOIN,
    &goal_ops::LEAVE,
    &goal_ops::RENAME,
    &goal_ops::RECORD,
    &routine_ops::LIST,
    &routine_ops::SHOW,
    &routine_ops::TASKS,
    &routine_ops::LOG,
    &routine_ops::ADD,
    &routine_ops::SET,
    &routine_ops::PAUSE,
    &routine_ops::RESUME,
    &routine_ops::TRIGGER,
    &routine_ops::RM,
    &chat_ops::EMPTY,
    &chat_ops::PRUNE,
    &chat_ops::LIST,
    &chat_ops::NEW,
    &chat_ops::PAIR,
    &chat_ops::SHOW,
    &chat_ops::SET,
    &chat_ops::LOG,
    &chat_ops::FIND,
    &chat_ops::MESSAGE,
    &chat_ops::SEND,
    &chat_ops::THREAD,
    &chat_ops::THREAD_START,
    &chat_ops::PRESS,
    &chat_ops::EDIT,
    &chat_ops::READ,
    &chat_ops::MEMBERS,
    &chat_ops::MEMBER_ADD,
    &chat_ops::MEMBER_RM,
    &rc_ops::LIST,
    &rc_ops::SHOW,
    &rc_ops::SET,
    &rc_ops::DO,
    &rc_ops::RUN,
    &rc_ops::ASK,
    &rc_ops::END,
    &doc_ops::LIST,
    &doc_ops::SHOW,
    &doc_ops::LOG,
    &doc_ops::DIFF,
    &doc_ops::ATTACHMENTS,
    &doc_ops::SET,
    &doc_ops::ATTACH,
    &doc_ops::DETACH,
    &doc_ops::RM,
    &doc_ops::COMMENTS,
    &doc_ops::COMMENT_SHOW,
    &doc_ops::COMMENT_ADD,
    &doc_ops::COMMENT_REPLY,
    &doc_ops::COMMENT_RESOLVE,
    &doc_ops::COMMENT_REOPEN,
    &doc_ops::COMMENT_RM,
    &blob_ops::LIST,
    &blob_ops::RESOLVE,
    &blob_ops::LINK,
    &service_ops::LIST,
    &service_ops::SHOW,
    &service_ops::SET,
    &service_ops::START,
    &service_ops::STOP,
    &service_ops::RM,
    &service_ops::LOG,
    &tunnel_ops::LIST,
    &tunnel_ops::SHOW,
    &tunnel_ops::ADD,
    &tunnel_ops::EXTEND,
    &tunnel_ops::RM,
    &admission_ops::SHOW,
    &admission_ops::HOLD,
    &admission_ops::RELEASE,
    &admission_ops::LAPSED,
    &ask_ops::LIST,
    &ask_ops::STATS,
    &ask_ops::RETRO,
    &ask_ops::SHOW,
    &ask_ops::RATE,
    &ask_ops::REC,
    &ask_ops::RECS,
    &ask_ops::ACCEPT,
    &form_ops::LIST,
    &form_ops::SHOW,
    &form_ops::ASK,
    &form_ops::SUBMIT,
    &iam_ops::IAM_LIST,
    &iam_ops::IAM_GRANT,
    &iam_ops::IAM_REVOKE,
    &iam_ops::IAM_AUDIT_WAKES,
    &iam_ops::TOKEN_LIST,
    &iam_ops::TOKEN_CREATE,
    &iam_ops::TOKEN_PAIR,
    &iam_ops::TOKEN_REVOKE,
    &iam_ops::WEB_LOGIN_LINK,
    &iam_ops::BOT_ACCESS_LIST,
    &iam_ops::BOT_ACCESS_ALLOW,
    &iam_ops::BOT_ACCESS_DENY,
    &bot_ops::LIST,
    &bot_ops::ADD,
    &bot_ops::SHOW,
    &bot_ops::SET,
    &bot_ops::NOTES_APPEND,
    &bot_ops::NOTES_ARCHIVE,
    &bot_ops::CONTEXTS,
    &bot_ops::LOG,
    &bot_ops::ACTIVITY,
    &bot_ops::RENAME,
    &bot_ops::ARCHIVE,
    &bot_ops::UNARCHIVE,
    &bot_ops::PAUSE,
    &bot_ops::RESUME,
    &bot_ops::STOP,
    &bot_ops::RESET,
    &bot_ops::INBOX,
    &bot_ops::WAKES,
    &bot_ops::WAKE,
    &bot_ops::WAKE_SET,
    &bot_ops::WAKE_RM,
    &bot_ops::RUNS,
    &bot_ops::RUN_SHOW,
    &bot_ops::RUN_LOG,
    &bot_ops::RUN_META,
    &bot_ops::SCHEDULES,
    &bot_ops::SCHEDULE_ADD,
    &bot_ops::SCHEDULE_SET,
    &bot_ops::SCHEDULE_PAUSE,
    &bot_ops::SCHEDULE_RESUME,
    &bot_ops::SCHEDULE_RM,
    &bot_ops::SUBSCRIPTIONS,
    &bot_ops::SUBSCRIBE,
    &bot_ops::UNSUBSCRIBE,
    &bot_ops::BOARD,
    &bot_ops::BOARD_ITEMS,
    &bot_ops::BOARD_ADD,
    &bot_ops::BOARD_SET,
    &bot_ops::BOARD_DONE,
    &bot_ops::BOARD_REOPEN,
    &bot_ops::BOARD_DROP,
    &bot_ops::BOARD_PARK,
    &bot_ops::BOARD_VIEWS,
    &bot_ops::BOARD_VIEW_SET,
    &bot_ops::CHANNELS,
    &bot_ops::CHANNEL_LIST,
    &bot_ops::CHANNEL_EVENTS,
    &bot_ops::CHANNEL_CONNECT,
    &bot_ops::CHANNEL_SET,
    &bot_ops::CHANNEL_PAIR,
    &bot_ops::CHANNEL_RM,
    &bot_ops::TG_HISTORY,
    &bot_ops::TG_SEND,
    &bot_ops::TG_SEND_SEALED,
    &bot_ops::TG_EDIT,
    &bot_ops::TG_RETRO,
    &bot_ops::TG_PIN,
    &bot_ops::TG_UNPIN,
    &bot_ops::TG_REACT,
    &bot_ops::TG_DELETE,
    &bot_ops::TG_TYPING,
    &node_ops::LIST,
    &node_ops::SHOW,
    &node_ops::ADD,
    &node_ops::CODE,
    &node_ops::LOGS,
    &node_ops::DRAIN,
    &node_ops::UNDRAIN,
    &node_ops::SET,
    &node_ops::MIGRATE,
    &node_ops::ROTATE_KEY,
    &node_ops::RECONCILE,
    &node_ops::RM,
    &node_ops::CURRENT,
    &node_ops::IDENTITY,
    &node_ops::METRICS,
    &node_ops::TUNNELS,
    &runtime_ops::LIST,
    &runtime_ops::ADD,
    &runtime_ops::LOGIN,
    &runtime_ops::CHECK,
    &runtime_ops::NAME,
    &runtime_ops::RETRY,
    &runtime_ops::INSTALL,
    &runtime_ops::UPGRADE,
    &runtime_ops::RM,
    &notify_ops::SUBSCRIPTION_LIST,
    &notify_ops::SUBSCRIPTION_ADD,
    &notify_ops::SUBSCRIPTION_RM,
    &notify_ops::NOTIFICATION_LIST,
    &notify_ops::NOTIFICATION_SHOW,
    &notify_ops::NOTIFICATION_READ,
    &notify_ops::NOTIFICATION_READ_ONE,
    &notify_ops::NOTIFICATION_SINKS,
    &notify_ops::NOTIFICATION_SINK_SET,
    &setup_ops::SHOW,
    &setup_ops::DISMISS,
    &setup_ops::UNDISMISS,
    &owner_ops::IDENTITIES,
    &owner_ops::IDENTITY_RM,
    &pin_ops::LIST,
    &pin_ops::ADD,
    &pin_ops::SET,
    &pin_ops::RM,
    &inbox_ops::LIST,
    &inbox_ops::SHOW,
    &inbox_ops::READ,
    &inbox_ops::UNREAD,
    &inbox_ops::ARCHIVE,
    &inbox_ops::UNARCHIVE,
    &label_ops::RENAME,
    &run_ops::RUN_LIST,
    &run_ops::RUN_LOG,
    &run_ops::RUN_META,
    &run_ops::SESSION_LIST,
    &run_ops::SESSION_SHOW,
    &meta_ops::STATS_HISTORY,
    &meta_ops::STATS_COST,
    &meta_ops::STATS_ATTENTION,
    &meta_ops::STATS_FLOW,
    &meta_ops::USAGE_CATALOG,
    &meta_ops::USAGE_INGEST,
    &meta_ops::VIEW,
    &meta_ops::REFS,
    &meta_ops::SEARCH,
    &meta_ops::CONFIG,
    &meta_ops::VERSION,
    &meta_ops::OPS,
    &meta_ops::ROUTING,
    &meta_ops::STORE_STATS,
    &meta_ops::TELEMETRY_MAX,
];

/// The operations by noun, for the CLI: `ops::rule::ADD.url(&[])`, with
/// the request bodies they take (`ops::task::Done`).
pub mod ops {
    pub mod rule {
        pub use crate::rule_ops::{ADD, EXPLAIN, LIST, LOG, RM};
    }
    pub mod repo {
        pub use crate::repo_ops::{LIST, RM, SET, SHOW};
    }
    pub mod stt {
        pub use crate::stt_ops::{CANCEL, INSTALL, RM, USE};
    }
    pub mod task {
        pub use crate::task_ops::{
            Abort, Add, Approve, Artifact, Classify, Deps, Done, Escalate, Note, Protect, Set,
            Wait, ABORT, ADD, APPROVE, ARTIFACT, CLASSIFY, DEPS, DONE, ESCALATE, LIST, LOG, NOTE,
            PROTECT, ROUTINE, SET, SHOW, STATES, WAIT,
        };
    }
    pub mod goal {
        pub use crate::goal_ops::{
            Add, Change, Record, Rename, Set, ACTIVATE, ADD, DONE, JOIN, LEAVE, LIST, LOG, PAUSE,
            RECORD, RENAME, RESUME, RM, SET, SHOW,
        };
    }
    pub mod chat {
        pub use crate::chat_ops::{
            MemberAdd, Pair, Press, ReadCursor, ThreadOpen, ThreadStart, EDIT, EMPTY, FIND, LIST,
            LOG, MEMBERS, MEMBER_ADD, MEMBER_RM, MESSAGE, NEW, PAIR, PRESS, PRUNE, READ, SEND, SET,
            SHOW, THREAD, THREAD_START,
        };
    }
    pub mod rc {
        pub use crate::rc_ops::{
            actor, client_error, overall, parse_ask, parse_consent_timeout, parse_if_rev,
            parse_reason, parse_reason_val, parse_steps, parse_timeout, rc_error, settle_ask, ASK,
            ASK_TIMEOUT, CONSENT_TIMEOUT, CONSENT_TIMEOUT_MAX, DO, END, LIST, ONLY, RUN,
            RUN_TIMEOUT, SET, SHOW, TIMEOUT, TIMEOUT_MAX,
        };
    }
    pub mod routine {
        pub use crate::routine_ops::{
            Save, Trigger, ADD, LIST, LOG, PAUSE, RESUME, RM, SET, SHOW, TASKS, TRIGGER,
        };
    }
    pub mod doc {
        pub use crate::doc_ops::{
            Attach, CommentAdd, CommentNote, CommentRm, Rm, Set, ATTACH, ATTACHMENTS, COMMENTS,
            COMMENT_ADD, COMMENT_REOPEN, COMMENT_REPLY, COMMENT_RESOLVE, COMMENT_RM, COMMENT_SHOW,
            DETACH, DIFF, LIST, LOG, RM, SET, SHOW,
        };
    }
    pub mod blob {
        pub use crate::blob_ops::{Link, LINK, LIST, RESOLVE};
    }
    pub mod service {
        pub use crate::service_ops::{Set, LIST, LOG, RM, SET, SHOW, START, STOP};
    }
    pub mod tunnel {
        pub use crate::tunnel_ops::{Extend, ADD, EXTEND, LIST, RM, SHOW};
    }
    pub mod admission {
        pub use crate::admission_ops::{Hold, Lapsed, HOLD, LAPSED, RELEASE, SHOW};
    }
    pub mod ask {
        pub use crate::ask_ops::{
            Accept, Rate, RecMany, RecOne, ACCEPT, LIST, RATE, REC, RECS, RETRO, SHOW, STATS,
        };
    }
    pub mod form {
        pub use crate::form_ops::{Ask, Submit, ASK, LIST, SHOW, SUBMIT};
    }
    pub mod iam {
        pub use crate::iam_ops::{
            Binding, BotAccess, LoginLink, TokenCreate, TokenRevoke, BOT_ACCESS_ALLOW,
            BOT_ACCESS_DENY, BOT_ACCESS_LIST, IAM_AUDIT_WAKES, IAM_GRANT, IAM_LIST, IAM_REVOKE,
            TOKEN_CREATE, TOKEN_LIST, TOKEN_PAIR, TOKEN_REVOKE, WEB_LOGIN_LINK,
        };
    }
    pub mod bot {
        pub use crate::bot_ops::{
            redact_wakes, Add, Archive, BoardState, Inbox, NotesText, Rename, ScheduleAdd,
            ScheduleChange, ScheduleSet, Set, StateChange, Subscribe, Unsubscribe, ACTIVITY, ADD,
            ARCHIVE, BOARD, BOARD_ADD, BOARD_DONE, BOARD_DROP, BOARD_ITEMS, BOARD_PARK,
            BOARD_REOPEN, BOARD_SET, BOARD_VIEWS, BOARD_VIEW_SET, CHANNELS, CHANNEL_CONNECT,
            CHANNEL_EVENTS, CHANNEL_LIST, CHANNEL_PAIR, CHANNEL_RM, CHANNEL_SET, CONTEXTS,
            EXEC_BOT_FIELDS, INBOX, LIST, LOG, NOTES_APPEND, NOTES_ARCHIVE, PAUSE, RENAME, RESET,
            RESUME, RUNS, RUN_LOG, RUN_META, RUN_SHOW, SCHEDULES, SCHEDULE_ADD, SCHEDULE_PAUSE,
            SCHEDULE_RESUME, SCHEDULE_RM, SCHEDULE_SET, SET, SHOW, STOP, SUBSCRIBE, SUBSCRIPTIONS,
            TG_DELETE, TG_EDIT, TG_HISTORY, TG_PIN, TG_REACT, TG_RETRO, TG_SEND, TG_SEND_SEALED,
            TG_TYPING, TG_UNPIN, UNARCHIVE, UNSUBSCRIBE, WAKE, WAKES, WAKE_RM, WAKE_SET,
        };
    }
    pub mod node {
        pub use crate::node_ops::{
            Add, Drain, JoinCode, Migrate, Reconcile, Rm, RotateKey, Set, ADD, CODE, CURRENT,
            DRAIN, IDENTITY, LIST, LOGS, METRICS, MIGRATE, RECONCILE, RM, ROTATE_KEY, SET, SHOW,
            TUNNELS, UNDRAIN,
        };
    }
    pub mod runtimes {
        pub use crate::runtime_ops::{
            Add, Login, Upgrade, ADD, CHECK, INSTALL, LIST, LOGIN, NAME, RETRY, RM, UPGRADE,
        };
    }
    pub mod subscription {
        pub use crate::notify_ops::{
            Unsubscribe, SUBSCRIPTION_ADD as ADD, SUBSCRIPTION_LIST as LIST, SUBSCRIPTION_RM as RM,
        };
    }
    pub mod notification {
        pub use crate::notify_ops::{
            NOTIFICATION_LIST as LIST, NOTIFICATION_READ as READ,
            NOTIFICATION_READ_ONE as READ_ONE, NOTIFICATION_SHOW as SHOW,
            NOTIFICATION_SINKS as SINKS, NOTIFICATION_SINK_SET as SINK_SET,
        };
    }
    pub mod setup {
        pub use crate::setup_ops::{Dismiss, DISMISS, SHOW, UNDISMISS};
    }
    pub mod owner {
        pub use crate::owner_ops::{IDENTITIES, IDENTITY_RM};
    }
    pub mod inbox {
        pub use crate::inbox_ops::{ARCHIVE, LIST, READ, SHOW, UNARCHIVE, UNREAD};
    }
    pub mod pin {
        pub use crate::pin_ops::{Add, Set, ADD, LIST, RM, SET};
    }
    pub mod label {
        pub use crate::label_ops::{Rename, RENAME};
    }
    pub mod run {
        pub use crate::run_ops::{RUN_LIST as LIST, RUN_LOG as LOG, RUN_META as META};
    }
    pub mod session {
        pub use crate::run_ops::{SESSION_LIST as LIST, SESSION_SHOW as SHOW};
    }
    pub mod stats {
        pub use crate::meta_ops::{
            STATS_ATTENTION as ATTENTION, STATS_COST as COST, STATS_FLOW as FLOW,
            STATS_HISTORY as HISTORY,
        };
    }
    pub mod usage {
        pub use crate::meta_ops::{UsageIngest, USAGE_CATALOG as CATALOG, USAGE_INGEST as INGEST};
    }
    pub mod meta {
        pub use crate::meta_ops::{CONFIG, OPS, REFS, ROUTING, SEARCH, VERSION, VIEW};
    }
    pub mod store {
        pub use crate::meta_ops::STORE_STATS as STATS;
    }
    pub mod telemetry {
        pub use crate::meta_ops::TELEMETRY_MAX as MAX;
    }
}

/// The operation a request names, by its canonical route or a legacy alias,
/// and the path parameters it binds (`{id}` -> `("id", "7")`).
pub fn route<'p>(
    method: &str,
    path: &[&'p str],
) -> Option<(&'static Op, Vec<(&'static str, &'p str)>)> {
    OPS.iter().find_map(|op| {
        op.routes()
            .find_map(|r| r.bind(method, path))
            .map(|params| (*op, params))
    })
}

/// An operation by id (`rule.add`).
pub fn op(id: &str) -> Option<&'static Op> {
    OPS.iter().copied().find(|op| op.id == id)
}
