//! `inbox`: the owner's notifications as one group per thing
//! (`axe_core::notification::inbox`). Only the owner reads it or marks it
//! read.
use axe_core::iam;
use axe_core::notification::inbox::{self, ReadWhat};
use serde_json::json;

use crate::notify_ops::{num_query, principal_work, target};
use crate::op::Call;
use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

fn owner_only(call: &Call) -> Result<(), ServiceError> {
    target(call, Some(iam::OWNER)).map(drop)
}

pub static LIST: Op = Op {
    id: "inbox.list",
    kind: OpKind::Read,
    summary: "The owner's Inbox: what is new, one group per thing",
    http: Route {
        method: "GET",
        path: "/api/inbox",
    },
    legacy: &[],
    cli: Some(["inbox", "list"]),
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let before = num_query(call.req, "before")?;
        let runtimes = call.host.runtime_states();
        Reply::ok(inbox::list(&call.host.conn(true), &runtimes, before)?)
    },
};

pub static SHOW: Op = Op {
    id: "inbox.show",
    kind: OpKind::Read,
    summary: "The events of one Inbox group, newest first",
    http: Route {
        method: "GET",
        path: "/api/inbox/events",
    },
    legacy: &[],
    cli: Some(["inbox", "show"]),
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let Some(group) = call.req.query("group") else {
            return Err(ServiceError::bad_request("group is required"));
        };
        let before = num_query(call.req, "before")?;
        Reply::ok(inbox::events(&call.host.conn(true), group, before)?)
    },
};

pub static READ: Op = Op {
    id: "inbox.read",
    kind: OpKind::Write,
    summary:
        "Mark an Inbox group, or all, read up to an event (`{\"group\" or \"all\", \"upto\"}`)",
    http: Route {
        method: "POST",
        path: "/api/inbox/read",
    },
    legacy: &[],
    cli: Some(["inbox", "read"]),
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let what: ReadWhat = call.req.json()?;
        let sink = call.host.chat_sink();
        let read = inbox::read(&mut call.host.conn(false), sink.as_ref(), &what)?;
        Reply::ok(json!({"read": read}))
    },
};
