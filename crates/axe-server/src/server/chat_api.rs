//! Chat principal resolution shared by the chat WebSocket hub (`chat_hub.rs`),
//! notifications (`notify_api.rs`), and ref previews (`server.rs`). All chat
//! REST routes are served through `axe_service` (`crates/axe-service/src/chat_ops.rs`).
use anyhow::Result;

use super::access;
use super::{HttpError, Request, State};

/// The chat principal of the request, delegated to `axe_service::Caller::chat_principal`.
pub(super) fn principal(st: &State, req: &Request, actor: Option<&str>) -> Result<String> {
    let caller = access::caller_of(st, req);
    caller
        .chat_principal(&st.conn(), actor, req.query("as"))
        .map_err(|e| HttpError(e.status, e.message).into())
}
