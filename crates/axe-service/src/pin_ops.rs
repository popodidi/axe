//! `pin`: the owner's pinned widgets and docs (`axe_core::pin`). Anyone who
//! may read the server's setup reads them; only the owner changes them. Each
//! change answers the whole list as it is after it.
use axe_core::pin::{self, Place, Size};
use serde::{Deserialize, Deserializer, Serialize};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

/// Request body for `pin.add`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Add {
    pub item: String,
    #[serde(default)]
    pub size: Size,
    /// The pin to go before; none: last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
}

/// Request body for `pin.set`: what it leaves out stays as it is.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Set {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<Size>,
    /// The pin to go before; `null`: last.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "given"
    )]
    pub before: Option<Option<String>>,
}

/// Keeps a `null` apart from a field that is not there.
fn given<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(d).map(Some)
}

fn place(before: Option<String>) -> Place {
    before.map_or(Place::Last, Place::Before)
}

pub static LIST: Op = Op {
    id: "pin.list",
    kind: OpKind::Read,
    summary: "The owner's pinned widgets and docs, in order",
    http: Route {
        method: "GET",
        path: "/api/pins",
    },
    legacy: &[],
    cli: Some(["pin", "list"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(pin::list(&call.host.conn(true))?),
};

pub static ADD: Op = Op {
    id: "pin.add",
    kind: OpKind::Write,
    summary: "Pin a widget or doc (`{\"item\", \"size\", \"before\"}`)",
    http: Route {
        method: "POST",
        path: "/api/pins",
    },
    legacy: &[],
    cli: Some(["pin", "add"]),
    perm: "pin.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: Add = call.req.json()?;
        let mut conn = call.host.conn(false);
        Reply::with(201, pin::add(&mut conn, &b.item, b.size, &place(b.before))?)
    },
};

pub static SET: Op = Op {
    id: "pin.set",
    kind: OpKind::Write,
    summary: "Change a pin's size or place (`{\"size\", \"before\"}`)",
    http: Route {
        method: "PATCH",
        path: "/api/pins/{item}",
    },
    legacy: &[],
    cli: Some(["pin", "set"]),
    perm: "pin.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: set,
};

pub static RM: Op = Op {
    id: "pin.rm",
    kind: OpKind::Destructive,
    summary: "Unpin an item (the widget or doc is untouched)",
    http: Route {
        method: "DELETE",
        path: "/api/pins/{item}",
    },
    legacy: &[],
    cli: Some(["pin", "rm"]),
    perm: "pin.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let mut conn = call.host.conn(false);
        Reply::ok(pin::remove(&mut conn, call.req.param("item"))?)
    },
};

fn set(call: &Call) -> Result<Reply, ServiceError> {
    let b: Set = call.req.json()?;
    if b.size.is_none() && b.before.is_none() {
        return Err(ServiceError::bad_request(
            "nothing to change: give size or before",
        ));
    }
    let mut conn = call.host.conn(false);
    let place = b.before.map(place);
    Reply::ok(pin::set(
        &mut conn,
        call.req.param("item"),
        b.size,
        place.as_ref(),
    )?)
}
