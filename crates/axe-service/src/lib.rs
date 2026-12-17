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
//! Nouns move here one at a time; the server's own route table
//! (`crates/axe-server/src/server.rs`, `access.rs`) still serves the rest.
//! `crates/axe/tests/service_ops.rs` keeps the registry, the server, the CLI
//! and `docs/user/reference/api.md` in step.
mod caller;
mod error;
mod host;
mod op;
mod repo_ops;
mod rule_ops;
mod stt_ops;

pub use caller::{Caller, Class, Work};
pub use error::ServiceError;
pub use host::{Host, Service};
pub use op::{Op, OpKind, Request, Route};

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
];

/// The operations by noun, for the CLI: `ops::rule::ADD.url(&[])`.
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
