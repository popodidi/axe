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
//! Nouns move here one at a time (`rule`, `repo`, `stt`, `task`, `goal`,
//! `routine`, `doc`, `blob`, `service`, `tunnel`, `chat`'s empty-thread
//! upkeep, and the `rc` relay so far); the server's own route table
//! (`crates/axe-server/src/server.rs`, `access.rs`) still serves the rest.
//! `crates/axe/tests/service_ops.rs` keeps the registry, the server, the CLI
//! and `docs/user/reference/api.md` in step.
mod blob_ops;
mod caller;
mod chat_ops;
mod doc_ops;
mod error;
mod goal_ops;
mod host;
mod op;
mod rc_ops;
mod repo_ops;
mod routine_ops;
mod rule_ops;
mod service_ops;
mod stt_ops;
mod task_ops;
mod tunnel_ops;

pub use caller::{Caller, Class, Work};
pub use error::ServiceError;
pub use host::{Host, Service};
pub use op::{Body, Op, OpKind, Reply, Request, Route};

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
    &rc_ops::LIST,
    &rc_ops::SHOW,
    &rc_ops::SET,
    &rc_ops::DO,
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
            PROTECT, ROUTINE, SET, SHOW, WAIT,
        };
    }
    pub mod goal {
        pub use crate::goal_ops::{
            Add, Change, Record, Rename, Set, ACTIVATE, ADD, DONE, JOIN, LEAVE, LIST, LOG, PAUSE,
            RECORD, RENAME, RESUME, RM, SET, SHOW,
        };
    }
    pub mod chat {
        pub use crate::chat_ops::{EMPTY, PRUNE};
    }
    pub mod rc {
        pub use crate::rc_ops::{
            actor, client_error, parse_timeout, rc_error, DO, LIST, ONLY, SET, SHOW, TIMEOUT,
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
