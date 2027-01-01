//! `inbox`: the owner's notifications as one group per thing
//! (`axe_core::notification::inbox`). Only the owner reads or changes it.
use axe_core::iam;
use axe_core::notification::inbox::{self, ArchiveWhat, Archived, ReadWhat, View};
use serde::Deserialize;
use serde_json::json;

use crate::notify_ops::{num_query, principal_work, target};
use crate::op::Call;
use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

fn owner_only(call: &Call) -> Result<(), ServiceError> {
    target(call, Some(iam::OWNER)).map(drop)
}

/// `archived=1`: the archive.
fn view(call: &Call) -> Result<View, ServiceError> {
    match call.req.query("archived") {
        None | Some("" | "0") => Ok(View::Inbox),
        Some("1") => Ok(View::Archive),
        Some(v) => Err(ServiceError::bad_request(format!("invalid archived {v:?}"))),
    }
}

pub static LIST: Op = Op {
    id: "inbox.list",
    kind: OpKind::Read,
    summary: "The owner's Inbox, or its archive: what is new, one group per thing",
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
        let view = view(call)?;
        let runtimes = call.host.runtime_states();
        Reply::ok(inbox::list(&call.host.conn(true), &runtimes, view, before)?)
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
        let view = view(call)?;
        Reply::ok(inbox::events(&call.host.conn(true), group, view, before)?)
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

pub static ARCHIVE: Op = Op {
    id: "inbox.archive",
    kind: OpKind::Write,
    summary:
        "Archive an Inbox group up to an event (`{\"group\", \"upto\"}`); the answer undoes it",
    http: Route {
        method: "POST",
        path: "/api/inbox/archive",
    },
    legacy: &[],
    cli: Some(["inbox", "archive"]),
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let what: ArchiveWhat = call.req.json()?;
        let sink = call.host.chat_sink();
        Reply::ok(inbox::archive(
            &mut call.host.conn(false),
            sink.as_ref(),
            &what,
        )?)
    },
};

pub static UNARCHIVE: Op = Op {
    id: "inbox.unarchive",
    kind: OpKind::Write,
    summary: "Bring an Inbox group back (`{\"group\"}`), or undo an archive (its answer)",
    http: Route {
        method: "POST",
        path: "/api/inbox/unarchive",
    },
    legacy: &[],
    cli: Some(["inbox", "unarchive"]),
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let what: Archived = call.req.json()?;
        let sink = call.host.chat_sink();
        let back = inbox::unarchive(&mut call.host.conn(false), sink.as_ref(), &what)?;
        Reply::ok(json!({"unarchived": back}))
    },
};

#[derive(Deserialize)]
struct UnreadBody {
    group: String,
}

pub static UNREAD: Op = Op {
    id: "inbox.unread",
    kind: OpKind::Write,
    summary: "Mark an Inbox group unread: its newest event is new again (`{\"group\"}`)",
    http: Route {
        method: "POST",
        path: "/api/inbox/unread",
    },
    legacy: &[],
    cli: Some(["inbox", "unread"]),
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        owner_only(call)?;
        let b: UnreadBody = call.req.json()?;
        let sink = call.host.chat_sink();
        let unread = inbox::unread(&mut call.host.conn(false), sink.as_ref(), &b.group)?;
        Reply::ok(json!({"unread": unread}))
    },
};
