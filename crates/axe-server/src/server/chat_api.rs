//! The `axe_chat` REST API (store doc harvis/docs/decisions/axe-chat-channel.md
//! §7.4): `/api/chats`, `/api/chats/{id}`, `/api/chats/{id}/messages`,
//! `/api/chats/{id}/read`, `/api/chats/{id}/members`, `/api/chats/pair`
//! (the caller's chat with one bot, created on first use),
//! `/api/chats/{id}/messages/{msg}/thread` (the message's thread, opened on
//! first use), `/api/chats/{id}/messages/{msg}/press` (a button press) and
//! `/api/chats/prune` (the owner deletes threads nobody wrote in). Storage and every check are `messaging.rs`; this
//! module maps the credential to a chat principal and the body to an action.
use anyhow::Result;
use serde::Deserialize;
use serde_json::json;

use super::access::{self, Cred};
use super::{ok, HttpError, Request, Response, State};
use crate::iam;
use crate::messaging::{self, ChatEdit, MessageEdit, NewChat, Post};

/// Whether `path` is an `axe_chat` route.
pub(super) fn is_chat_path(path: &[&str]) -> bool {
    matches!(path, ["api", "chats", ..])
}

/// The chat principal of the request (§3.1): a token's own principal (a
/// task run acts as its task's owner bot, and needs one); the owner for a
/// session; on an open server a write's body actor (or a read's `as`) names
/// a bot as before P1.
pub(super) fn principal(st: &State, req: &Request, actor: Option<&str>) -> Result<String> {
    let given = actor
        .map(str::to_string)
        .or_else(|| req.query("as").map(str::to_string));
    match &req.auth(st).cred {
        Cred::Token { t, .. } => {
            if t.principal == iam::OWNER || t.principal.starts_with("bot:") {
                return Ok(messaging::principal_of(&t.principal));
            }
            if t.principal == iam::AGENT {
                if let Some(bot) = iam::acts_as(&st.conn(), &t.ctx())? {
                    return Ok(bot);
                }
            }
            Err(HttpError(
                403,
                format!("{} may not use axe_chat (owner and bots only)", t.principal),
            )
            .into())
        }
        Cred::Ops => Err(HttpError(403, "the ops token may not use axe_chat".into()).into()),
        Cred::None => Ok(iam::OWNER.into()),
        Cred::Open => Ok(messaging::principal_of(&access::actor_name(given))),
    }
}

fn id(s: &str) -> Result<i64> {
    s.parse()
        .map_err(|_| HttpError(404, format!("chat {s:?} not found")).into())
}

fn num(req: &Request, k: &str) -> Result<Option<i64>> {
    req.query(k)
        .map(|v| {
            v.trim_start_matches('#')
                .parse()
                .map_err(|_| HttpError(400, format!("invalid {k} {v:?}")).into())
        })
        .transpose()
}

#[derive(Deserialize)]
struct Who {
    #[serde(default)]
    actor: Option<String>,
}

/// A body: the action's fields and the actor every write carries.
fn body<T: for<'de> Deserialize<'de>>(req: &Request) -> Result<(T, Option<String>)> {
    let v: serde_json::Value = req.json()?;
    let who: Who = serde_json::from_value(v.clone()).unwrap_or(Who { actor: None });
    let mut v = v;
    if let Some(o) = v.as_object_mut() {
        o.remove("actor");
        o.remove("session");
    }
    let t: T = serde_json::from_value(v).map_err(|e| HttpError(400, format!("{e}")))?;
    Ok((t, who.actor))
}

#[derive(Deserialize)]
struct ReadBody {
    seq: i64,
}

/// `POST /api/chats/pair`: the caller's chat with bot `with`.
#[derive(Deserialize)]
struct PairBody {
    with: String,
}

/// `POST /api/chats/prune`: list (or, `apply`, delete) the empty threads.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PruneBody {
    #[serde(default)]
    apply: bool,
}

#[derive(Deserialize)]
struct MemberBody {
    member: String,
}

/// `POST /api/chats/{id}/messages/{msg}/press`: a press of one of the
/// message's buttons.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PressBody {
    data: String,
    #[serde(default)]
    client: String,
    #[serde(default)]
    idempotency_key: Option<String>,
}

/// The hop chain of a post by `cred` (`messaging::Chain`): a bot run's
/// token continues the chain that woke its run; a task run's token or an
/// API key was woken by nothing in the chat; an open server does not know.
pub(super) fn chain(cred: &Cred) -> messaging::Chain {
    match cred {
        Cred::Token { t, .. } => match t.run_id {
            Some(run)
                if !t
                    .context_id
                    .as_deref()
                    .is_some_and(|c| c.starts_with("task:")) =>
            {
                messaging::Chain::Run(run)
            }
            _ => messaging::Chain::Fresh,
        },
        _ => messaging::Chain::Latest,
    }
}

/// The `axe_chat` routes; `None` for any other path.
pub(super) fn route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    if !is_chat_path(path) {
        return Ok(None);
    }
    let now = crate::remote::epoch();
    let sink = st.chat_sink();
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "chats"]) => {
            let who = principal(st, req, None)?;
            let archived = matches!(req.query("archived"), Some("1" | "true"));
            let (q, cursor, limit) = (req.query("q"), req.query("cursor"), num(req, "limit")?);
            if q.is_none() && cursor.is_none() && limit.is_none() {
                let all = messaging::list(&st.conn(), &who, req.query("bot"), archived)?;
                return Ok(Some(ok(200, &json!({ "chats": all }))?));
            }
            // A page (any of `q`, `cursor`, `limit`): by last activity, with
            // the next page's cursor.
            let after = cursor
                .map(|c| {
                    messaging::Cursor::decode(c)
                        .ok_or_else(|| HttpError(400, format!("invalid cursor {c:?}")))
                })
                .transpose()?;
            let limit = limit.unwrap_or(50);
            if !(1..=messaging::PAGE_MAX).contains(&limit) {
                return Err(HttpError(
                    400,
                    format!("limit: 1 to {} (got {limit})", messaging::PAGE_MAX),
                )
                .into());
            }
            ok(
                200,
                &messaging::page(
                    &st.conn(),
                    &who,
                    req.query("bot"),
                    archived,
                    q.unwrap_or(""),
                    after.as_ref(),
                    limit,
                )?,
            )
        }
        ("POST", ["api", "chats"]) => {
            let (n, actor): (NewChat, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            ok(
                201,
                &messaging::create(&mut st.conn(), &sink, &who, &n, now)?,
            )
        }
        ("POST", ["api", "chats", "pair"]) => {
            let (b, actor): (PairBody, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            ok(
                200,
                &messaging::pair(&mut st.conn(), &sink, &who, &b.with, now)?,
            )
        }
        ("POST", ["api", "chats", "prune"]) => {
            let (b, actor): (PruneBody, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            let threads = messaging::prune_empty_threads(&mut st.conn(), &sink, &who, b.apply)?;
            ok(200, &json!({"threads": threads, "applied": b.apply}))
        }
        ("GET", ["api", "chats", c]) => {
            let who = principal(st, req, None)?;
            ok(200, &messaging::get(&st.conn(), &who, id(c)?)?)
        }
        ("PATCH", ["api", "chats", c]) => {
            let (e, actor): (ChatEdit, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            ok(
                200,
                &messaging::set(&mut st.conn(), &sink, &who, id(c)?, &e, now)?,
            )
        }
        ("GET", ["api", "chats", c, "messages"]) => {
            let who = principal(st, req, None)?;
            let limit = num(req, "limit")?.unwrap_or(50);
            ok(
                200,
                &json!({"messages": messaging::read(
                    &st.conn(),
                    &who,
                    id(c)?,
                    num(req, "after")?,
                    num(req, "before")?,
                    limit,
                )?}),
            )
        }
        ("GET", ["api", "chats", c, "messages", m]) => {
            let who = principal(st, req, None)?;
            ok(200, &messaging::message(&st.conn(), &who, id(c)?, id(m)?)?)
        }
        ("POST", ["api", "chats", c, "messages"]) => {
            let (p, actor): (Post, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            for a in &p.attachments {
                if st.blobs.stat(&a.sha256)?.is_none() {
                    return Err(HttpError(
                        400,
                        format!("attachment {}: no such blob (upload it first)", a.sha256),
                    )
                    .into());
                }
            }
            let m = messaging::post_from(
                &mut st.conn(),
                &sink,
                &who,
                id(c)?,
                &p,
                crate::remote::epoch_ms(),
                chain(&req.auth(st).cred),
            )?;
            crate::core::Axe::changed(st);
            ok(201, &m)
        }
        ("POST", ["api", "chats", c, "messages", m, "thread"]) => {
            let (_, actor): (serde_json::Value, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            let (chat, new) = messaging::thread(&mut st.conn(), &sink, &who, id(c)?, id(m)?, now)?;
            ok(if new { 201 } else { 200 }, &chat)
        }
        ("POST", ["api", "chats", c, "messages", m, "press"]) => {
            let (b, actor): (PressBody, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            let m = messaging::press(
                &mut st.conn(),
                &sink,
                &who,
                id(c)?,
                id(m)?,
                &b.data,
                &b.client,
                b.idempotency_key,
                crate::remote::epoch_ms(),
                chain(&req.auth(st).cred),
            )?;
            crate::core::Axe::changed(st);
            ok(201, &m)
        }
        ("PATCH", ["api", "chats", c, "messages", m]) => {
            let (e, actor): (MessageEdit, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            ok(
                200,
                &messaging::change(&mut st.conn(), &sink, &who, id(c)?, id(m)?, &e, now)?,
            )
        }
        ("POST", ["api", "chats", c, "read"]) => {
            let (b, actor): (ReadBody, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            let seq = messaging::mark_read(&mut st.conn(), &sink, &who, id(c)?, b.seq)?;
            ok(200, &json!({"read_seq": seq}))
        }
        ("GET", ["api", "chats", c, "members"]) => {
            let who = principal(st, req, None)?;
            ok(
                200,
                &json!({"members": messaging::get(&st.conn(), &who, id(c)?)?.members}),
            )
        }
        ("POST", ["api", "chats", c, "members"]) => {
            let (b, actor): (MemberBody, _) = body(req)?;
            let who = principal(st, req, actor.as_deref())?;
            ok(
                200,
                &messaging::add_member(&mut st.conn(), &sink, &who, id(c)?, &b.member, now)?,
            )
        }
        ("DELETE", ["api", "chats", c, "members", m]) => {
            let who = principal(st, req, None)?;
            ok(
                200,
                &messaging::remove_member(&mut st.conn(), &sink, &who, id(c)?, m, now)?,
            )
        }
        _ => return Ok(None),
    };
    r.map(Some)
}
