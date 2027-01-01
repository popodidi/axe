//! The one error shape of the service layer.
use std::borrow::Cow;

use serde_json::{json, Map, Value};

/// A refused or failed call: an HTTP status, a stable code, the message,
/// and fields a client can act on (`missing_perm`, `blocked_by`, `owner`).
#[derive(Debug, Clone, PartialEq)]
pub struct ServiceError {
    pub status: u16,
    /// `bad_request`, `forbidden`, `not_found`, `conflict`, `unavailable` or
    /// `internal`; a relay names its own (`rc_offline`, [`ServiceError::coded`]).
    pub code: Cow<'static, str>,
    pub message: String,
    pub extra: Map<String, Value>,
}

impl ServiceError {
    pub fn new(status: u16, message: impl Into<String>) -> ServiceError {
        let code = match status {
            400 => "bad_request",
            403 => "forbidden",
            404 => "not_found",
            409 => "conflict",
            429 => "rate_limited",
            503 => "unavailable",
            _ => "internal",
        };
        ServiceError {
            status,
            code: Cow::Borrowed(code),
            message: message.into(),
            extra: Map::new(),
        }
    }

    pub fn bad_request(message: impl Into<String>) -> ServiceError {
        ServiceError::new(400, message)
    }

    pub fn forbidden(message: impl Into<String>) -> ServiceError {
        ServiceError::new(403, message)
    }

    pub fn not_found(message: impl Into<String>) -> ServiceError {
        ServiceError::new(404, message)
    }

    /// An error with its own `code` (`rc_offline`), not the status's.
    pub fn coded(
        status: u16,
        code: impl Into<Cow<'static, str>>,
        message: impl Into<String>,
    ) -> ServiceError {
        ServiceError {
            code: code.into(),
            ..ServiceError::new(status, message)
        }
    }

    /// Adds a field to the error body.
    pub fn with(mut self, key: &str, value: impl Into<Value>) -> ServiceError {
        self.extra.insert(key.into(), value.into());
        self
    }

    /// The JSON body: `{"error", "code", ...extra}`.
    pub fn body(&self) -> Value {
        let mut v = json!({"error": self.message, "code": self.code});
        for (k, x) in &self.extra {
            v[k] = x.clone();
        }
        v
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ServiceError {}

/// A core error as the API has always answered it: a refusal is 403, an
/// expired node operation 409, a lapsed node lease 503, a database error
/// 500, a missing item 404, anything else the caller's 400.
impl From<anyhow::Error> for ServiceError {
    fn from(e: anyhow::Error) -> ServiceError {
        if let Some(s) = e.downcast_ref::<ServiceError>() {
            return s.clone();
        }
        if let Some(n) = e.downcast_ref::<axe_core::messaging::NoReach>() {
            return ServiceError::forbidden(n.to_string())
                .with("principal", n.principal.clone())
                .with("missing_perm", "bot.reach")
                .with("blocked_by", n.resource.clone())
                .with("policy", "owner_only");
        }
        if let Some(r) = e.downcast_ref::<axe_core::messaging::RateLimited>() {
            return ServiceError::new(429, r.to_string()).with("retry_after", r.retry_after);
        }
        if let Some(m) = e.downcast_ref::<axe_core::service::MayStillRun>() {
            return ServiceError::coded(409, "node_may_still_run", m.to_string())
                .with("node", m.node.clone())
                .with("services", m.services.clone());
        }
        let msg = format!("{e:#}");
        let status = if e.to_string() == "dispatcher lease expired" {
            503
        } else if e.downcast_ref::<axe_core::db::Forbidden>().is_some() {
            403
        } else if e.downcast_ref::<axe_core::doc::Conflict>().is_some()
            || e.downcast_ref::<axe_core::doc::StillAttached>().is_some()
            || e.downcast_ref::<axe_core::bot::NotesConflict>().is_some()
            || e.downcast_ref::<axe_core::pin::Conflict>().is_some()
            || e.downcast_ref::<axe_core::remote::OperationExpired>()
                .is_some()
        {
            409
        } else if e.downcast_ref::<axe_core::doc::Invalid>().is_some() {
            400
        } else if axe_core::db::is_sql_error(&e) {
            500
        } else if e.to_string().ends_with("not found") {
            404
        } else {
            400
        };
        ServiceError::new(status, msg)
    }
}
