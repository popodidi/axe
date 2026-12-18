//! Setup checklist and dismissals (`setup.show`, `setup.dismiss`, `setup.undismiss`).
use serde::{Deserialize, Serialize};

use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

/// Request body for `setup.dismiss`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Dismiss {
    pub id: String,
}

pub static SHOW: Op = Op {
    id: "setup.show",
    kind: OpKind::Read,
    summary: "Show instance setup checklist and readiness",
    http: Route {
        method: "GET",
        path: "/api/setup",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.setup_view()?),
};

pub static DISMISS: Op = Op {
    id: "setup.dismiss",
    kind: OpKind::Write,
    summary: "Dismiss a setup checklist item",
    http: Route {
        method: "POST",
        path: "/api/setup/dismissals",
    },
    legacy: &[],
    cli: None,
    perm: "setup.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let id = call
            .req
            .body
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ServiceError::bad_request("id is required"))?;
        Reply::ok(call.host.setup_dismiss(id, true)?)
    },
};

pub static UNDISMISS: Op = Op {
    id: "setup.undismiss",
    kind: OpKind::Destructive,
    summary: "Restore a dismissed setup checklist item",
    http: Route {
        method: "DELETE",
        path: "/api/setup/dismissals/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "setup.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let id = call.req.param("id");
        Reply::ok(call.host.setup_dismiss(id, false)?)
    },
};
