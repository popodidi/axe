//! `blob`: metadata operations on the content-addressed blob store
//! (`axe_core::blob`). Binary upload (`POST /api/blobs`) and download
//! (`GET /api/blobs/{sha}`) stay HTTP-adapted in `axe-server`.
use axe_core::{blob, remote};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

const PERM: &str = "blob.rw";

/// Request body of `blob.link` (`POST /api/blobs/{sha}/link`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Link {
    /// Lifetime in seconds (`1..=blob::MAX_LINK_SECS`).
    pub ttl: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

pub static LIST: Op = Op {
    id: "blob.list",
    kind: OpKind::Read,
    summary: "List stored blobs (`?refs=1` adds doc and task references)",
    http: Route {
        method: "GET",
        path: "/api/blobs",
    },
    legacy: &[],
    cli: Some(["blob", "list"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static RESOLVE: Op = Op {
    id: "blob.resolve",
    kind: OpKind::Read,
    summary: "Resolve a signed or mapped blob URL to its metadata (`?url=`)",
    http: Route {
        method: "GET",
        path: "/api/blobs/resolve",
    },
    legacy: &[],
    cli: None,
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: resolve,
};

pub static LINK: Op = Op {
    id: "blob.link",
    kind: OpKind::Write,
    summary: "Mint an expiring signed link to a stored blob (201)",
    http: Route {
        method: "POST",
        path: "/api/blobs/{sha}/link",
    },
    legacy: &[],
    cli: Some(["blob", "link"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: link,
};

fn list(call: &Call) -> Result<Reply, ServiceError> {
    if call.req.flag("refs") {
        return Reply::ok(call.host.blob_refs_list()?);
    }
    Reply::ok(call.host.blobs().list()?)
}

fn resolve(call: &Call) -> Result<Reply, ServiceError> {
    let url = call
        .req
        .query("url")
        .ok_or_else(|| ServiceError::bad_request("url is required"))?;
    Reply::ok(call.host.blob_resolve(url)?)
}

fn link(call: &Call) -> Result<Reply, ServiceError> {
    let sha = call.req.param("sha");
    blob::check_sha(sha).map_err(|e| ServiceError::bad_request(e.to_string()))?;
    let b: Link = call.req.json()?;
    if b.ttl <= 0 || b.ttl > blob::MAX_LINK_SECS {
        return Err(ServiceError::bad_request(format!(
            "ttl must be 1..={} seconds",
            blob::MAX_LINK_SECS
        )));
    }
    let name = b.name.filter(|n| !n.is_empty());
    if name
        .as_deref()
        .is_some_and(|n| n.contains('/') || n.chars().any(char::is_control))
    {
        return Err(ServiceError::bad_request("name must be a file name"));
    }
    if call.host.blobs().stat(sha)?.is_none() {
        return Err(ServiceError::not_found(format!("blob {sha} not found")));
    }
    let exp = remote::epoch() + b.ttl;
    let path = call.host.blobs().link_path(sha, name.as_deref(), exp);
    let url = call.host.blob_link_url(&path);
    let expires_at = blob::link_expires_at(exp)?;
    Reply::with(
        201,
        json!({"path": path, "url": url, "expires_at": expires_at}),
    )
}
