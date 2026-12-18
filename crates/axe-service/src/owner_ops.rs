//! Owner external channel identities (`owner.identities`, `owner.identity_rm`).
use axe_core::channels;
use serde_json::json;

use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

pub static IDENTITIES: Op = Op {
    id: "owner.identities",
    kind: OpKind::Read,
    summary: "List paired external owner identities",
    http: Route {
        method: "GET",
        path: "/api/owner/identities",
    },
    legacy: &[],
    cli: None,
    perm: "owner.identity",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let identities = channels::identities(&call.host.conn(true))?;
        Reply::ok(json!({"identities": identities}))
    },
};

pub static IDENTITY_RM: Op = Op {
    id: "owner.identity_rm",
    kind: OpKind::Destructive,
    summary: "Remove the paired owner identity for a channel kind",
    http: Route {
        method: "DELETE",
        path: "/api/owner/identities/{kind}",
    },
    legacy: &[],
    cli: None,
    perm: "owner.identity",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let kind = call.req.param("kind");
        channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
        let actor = call.writer()?;
        let removed = {
            let conn = call.host.conn(false);
            let removed = channels::delete_owner(&conn, kind)?;
            if removed {
                channels::event(&conn, None, "owner_reset", &actor, &json!({"kind": kind}))?;
            }
            removed
        };
        call.host.owner_identity_cleared();
        call.host.changed();
        Reply::ok(json!({"removed": removed}))
    },
};
