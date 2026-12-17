//! `chat`: the owner's upkeep of `axe_chat` (the rest of chat is still the
//! server's own routes, `crates/axe-server/src/server/chat_api.rs`). Threads
//! nobody wrote in, opened by Desktop before task 3826 made the first
//! message create the thread: list them, and delete them
//! (`messaging::prune_empty_threads`).
use axe_core::messaging;

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

pub static EMPTY: Op = Op {
    id: "chat.empty",
    kind: OpKind::Read,
    summary: "Threads nobody wrote in: opened, no message, no bot context (oldest first)",
    http: Route {
        method: "GET",
        path: "/api/chats/empty-threads",
    },
    legacy: &[],
    cli: None,
    perm: "iam.admin",
    class: None,
    work_of: None,
    handler: empty,
};

pub static PRUNE: Op = Op {
    id: "chat.prune",
    kind: OpKind::Destructive,
    summary: "Delete the threads nobody wrote in (`chat.empty`); returns them",
    http: Route {
        method: "DELETE",
        path: "/api/chats/empty-threads",
    },
    legacy: &[],
    cli: Some(["chat", "prune"]),
    perm: "iam.admin",
    class: Some(Class::Security),
    work_of: None,
    handler: prune,
};

fn empty(c: &Call) -> Result<Reply, ServiceError> {
    let threads = messaging::prune_empty_threads(&mut c.host.conn(true), false)?;
    Reply::ok(serde_json::json!({ "threads": threads }))
}

fn prune(c: &Call) -> Result<Reply, ServiceError> {
    let threads = messaging::prune_empty_threads(&mut c.host.conn(false), true)?;
    for t in &threads {
        c.host.chat_changed(t.id);
    }
    c.host.changed();
    Reply::ok(serde_json::json!({ "threads": threads }))
}
