//! Chat operations (`chat.*`): list, create, pair, show, edit, messages,
//! send, threads, button presses, read cursors, members, and empty-thread
//! upkeep.
use axe_core::messaging::{self, ChatEdit, ChatMessage, MessageEdit, NewChat, Post};
use axe_core::remote;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

/// `POST /api/chats/pair` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pair {
    pub with: String,
}

/// `POST /api/chats/{id}/read` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadCursor {
    pub seq: i64,
}

/// `POST /api/chats/{id}/members` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemberAdd {
    pub member: String,
}

/// `POST /api/chats/{id}/messages/{msg}/thread` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadOpen {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// `POST /api/chats/{id}/threads` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ThreadStart {
    #[serde(flatten)]
    pub post: Post,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// `POST /api/chats/{id}/messages/{msg}/press` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Press {
    pub data: String,
    #[serde(default)]
    pub client: String,
    #[serde(default)]
    pub client_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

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
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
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
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: prune,
};

pub static LIST: Op = Op {
    id: "chat.list",
    kind: OpKind::Read,
    summary: "List or paginate chats visible to the caller",
    http: Route {
        method: "GET",
        path: "/api/chats",
    },
    legacy: &[],
    cli: Some(["chat", "list"]),
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static NEW: Op = Op {
    id: "chat.new",
    kind: OpKind::Write,
    summary: "Create a new chat",
    http: Route {
        method: "POST",
        path: "/api/chats",
    },
    legacy: &[],
    cli: Some(["chat", "new"]),
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: create,
};

pub static PAIR: Op = Op {
    id: "chat.pair",
    kind: OpKind::Write,
    summary: "Get or create the caller's direct chat with a bot",
    http: Route {
        method: "POST",
        path: "/api/chats/pair",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: pair,
};

pub static SHOW: Op = Op {
    id: "chat.show",
    kind: OpKind::Read,
    summary: "Show one chat and its members",
    http: Route {
        method: "GET",
        path: "/api/chats/{id}",
    },
    legacy: &[],
    cli: Some(["chat", "show"]),
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static SET: Op = Op {
    id: "chat.set",
    kind: OpKind::Write,
    summary: "Edit a chat's title, archive state or settings",
    http: Route {
        method: "PATCH",
        path: "/api/chats/{id}",
    },
    legacy: &[],
    cli: Some(["chat", "set"]),
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: set,
};

pub static LOG: Op = Op {
    id: "chat.log",
    kind: OpKind::Read,
    summary: "Read messages in a chat",
    http: Route {
        method: "GET",
        path: "/api/chats/{id}/messages",
    },
    legacy: &[],
    cli: Some(["chat", "log"]),
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: log,
};

pub static FIND: Op = Op {
    id: "chat.find",
    kind: OpKind::Read,
    summary: "Which messages of a chat show a text, newest first, and how often",
    http: Route {
        method: "GET",
        path: "/api/chats/{id}/find",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: find,
};

pub static MESSAGE: Op = Op {
    id: "chat.message",
    kind: OpKind::Read,
    summary: "Read one message in a chat",
    http: Route {
        method: "GET",
        path: "/api/chats/{id}/messages/{msg}",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: message,
};

pub static SEND: Op = Op {
    id: "chat.send",
    kind: OpKind::Write,
    summary: "Post a message in a chat",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/messages",
    },
    legacy: &[],
    cli: Some(["chat", "send"]),
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: send,
};

pub static THREAD: Op = Op {
    id: "chat.thread",
    kind: OpKind::Write,
    summary: "Open or get the thread on a chat message",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/messages/{msg}/thread",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: thread,
};

pub static THREAD_START: Op = Op {
    id: "chat.thread_start",
    kind: OpKind::Write,
    summary:
        "Post a root message in a direct chat, open its thread, and wake bots only in the thread",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/threads",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: thread_start,
};

pub static PRESS: Op = Op {
    id: "chat.press",
    kind: OpKind::Write,
    summary: "Press an interactive button on a chat message",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/messages/{msg}/press",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: press,
};

pub static EDIT: Op = Op {
    id: "chat.edit",
    kind: OpKind::Write,
    summary: "Edit, react to or delete a chat message",
    http: Route {
        method: "PATCH",
        path: "/api/chats/{id}/messages/{msg}",
    },
    legacy: &[],
    cli: Some(["chat", "edit"]),
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: edit,
};

pub static READ: Op = Op {
    id: "chat.read",
    kind: OpKind::Write,
    summary: "Advance the caller's read cursor in a chat",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/read",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: mark_read,
};

pub static MEMBERS: Op = Op {
    id: "chat.members",
    kind: OpKind::Read,
    summary: "List members of a chat",
    http: Route {
        method: "GET",
        path: "/api/chats/{id}/members",
    },
    legacy: &[],
    cli: Some(["chat", "members"]),
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: members,
};

pub static MEMBER_ADD: Op = Op {
    id: "chat.member_add",
    kind: OpKind::Write,
    summary: "Add a member to a chat",
    http: Route {
        method: "POST",
        path: "/api/chats/{id}/members",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: member_add,
};

pub static MEMBER_RM: Op = Op {
    id: "chat.member_rm",
    kind: OpKind::Destructive,
    summary: "Remove a member from a chat",
    http: Route {
        method: "DELETE",
        path: "/api/chats/{id}/members/{member}",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: member_rm,
};

fn parse_id(s: &str) -> Result<i64, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::not_found(format!("chat {s:?} not found")))
}

fn query_num(c: &Call, k: &str) -> Result<Option<i64>, ServiceError> {
    c.req
        .query(k)
        .map(|v| {
            v.trim_start_matches('#')
                .parse()
                .map_err(|_| ServiceError::bad_request(format!("invalid {k} {v:?}")))
        })
        .transpose()
}

fn body_without_who<T: serde::de::DeserializeOwned>(
    c: &Call,
) -> Result<(T, Option<String>), ServiceError> {
    #[derive(Deserialize)]
    struct WhoActor {
        #[serde(default)]
        actor: Option<String>,
    }
    let mut v = c.req.body.clone();
    let who: WhoActor = serde_json::from_value(v.clone()).unwrap_or(WhoActor { actor: None });
    if let Some(o) = v.as_object_mut() {
        o.remove("actor");
        o.remove("session");
    }
    let t: T = serde_json::from_value(v).map_err(|e| ServiceError::bad_request(format!("{e}")))?;
    Ok((t, who.actor))
}

fn principal(c: &Call, actor: Option<&str>) -> Result<String, ServiceError> {
    let conn = c.host.conn(true);
    c.caller.chat_principal(&conn, actor, c.req.query("as"))
}

fn empty(c: &Call) -> Result<Reply, ServiceError> {
    let threads = messaging::prune_empty_threads(&mut c.host.conn(true), false)?;
    Reply::ok(json!({ "threads": threads }))
}

fn prune(c: &Call) -> Result<Reply, ServiceError> {
    let threads = messaging::prune_empty_threads(&mut c.host.conn(false), true)?;
    for t in &threads {
        c.host.chat_changed(t.id);
    }
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Chats,
    ]));
    Reply::ok(json!({ "threads": threads }))
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let who = principal(c, None)?;
    let archived = matches!(c.req.query("archived"), Some("1" | "true"));
    let kind = match c.req.query("kind") {
        None | Some("") => None,
        Some(k @ (messaging::DIRECT | messaging::THREAD)) => Some(k),
        Some(other) => {
            return Err(ServiceError::bad_request(format!(
                "kind: expected {} or {} (got {other:?})",
                messaging::DIRECT,
                messaging::THREAD
            )));
        }
    };
    let (q, cursor, limit, parent_chat_id) = (
        c.req.query("q"),
        c.req.query("cursor"),
        query_num(c, "limit")?,
        query_num(c, "parent_chat_id")?,
    );
    let conn = c.host.conn(true);
    if q.is_none()
        && cursor.is_none()
        && limit.is_none()
        && kind.is_none()
        && parent_chat_id.is_none()
    {
        let all = messaging::list(&conn, &who, c.req.query("bot"), archived)?;
        return Reply::ok(json!({ "chats": all }));
    }
    let after = cursor
        .map(|cur| {
            messaging::Cursor::decode(cur)
                .ok_or_else(|| ServiceError::bad_request(format!("invalid cursor {cur:?}")))
        })
        .transpose()?;
    let limit = limit.unwrap_or(50);
    if !(1..=messaging::PAGE_MAX).contains(&limit) {
        return Err(ServiceError::bad_request(format!(
            "limit: 1 to {} (got {limit})",
            messaging::PAGE_MAX
        )));
    }
    let out = messaging::page(
        &conn,
        &who,
        c.req.query("bot"),
        archived,
        kind,
        parent_chat_id,
        q.unwrap_or(""),
        after.as_ref(),
        limit,
    )?;
    Reply::ok(out)
}

fn create(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let (n, actor): (NewChat, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let out = messaging::create(&mut c.host.conn(false), sink.as_ref(), &who, &n, now)?;
    Reply::with(201, out)
}

fn pair(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let (b, actor): (Pair, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let out = messaging::pair(&mut c.host.conn(false), sink.as_ref(), &who, &b.with, now)?;
    Reply::ok(out)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let who = principal(c, None)?;
    let id = parse_id(c.req.param("id"))?;
    let conn = c.host.conn(true);
    Reply::ok(messaging::get(&conn, &who, id)?)
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id = parse_id(c.req.param("id"))?;
    let (e, actor): (ChatEdit, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let out = messaging::set(&mut c.host.conn(false), sink.as_ref(), &who, id, &e, now)?;
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Chats,
    ]));
    Reply::ok(out)
}

/// Leaves out which run wrote a message (`flags.run`) for a caller who may
/// not read bot runs.
fn hide_runs(
    c: &Call,
    conn: &axe_core::Connection,
    messages: &mut [ChatMessage],
) -> Result<(), ServiceError> {
    if messages.iter().all(|m| m.flags["run"].is_null()) || c.caller.reads_bot_runs(conn)? {
        return Ok(());
    }
    for f in messages.iter_mut().filter_map(|m| m.flags.as_object_mut()) {
        f.remove("run");
    }
    Ok(())
}

fn log(c: &Call) -> Result<Reply, ServiceError> {
    let who = principal(c, None)?;
    let id = parse_id(c.req.param("id"))?;
    let limit = query_num(c, "limit")?.unwrap_or(50);
    let after = query_num(c, "after")?;
    let before = query_num(c, "before")?;
    let conn = c.host.conn(true);
    let mut messages = messaging::read(&conn, &who, id, after, before, limit)?;
    hide_runs(c, &conn, &mut messages)?;
    Reply::ok(json!({ "messages": messages }))
}

fn find(c: &Call) -> Result<Reply, ServiceError> {
    c.req.only_query(&["q", "before", "as"])?;
    let who = principal(c, None)?;
    let id = parse_id(c.req.param("id"))?;
    let before = query_num(c, "before")?;
    let q = c.req.query("q").unwrap_or("");
    Reply::ok(messaging::find(&c.host.conn(true), &who, id, q, before)?)
}

fn message(c: &Call) -> Result<Reply, ServiceError> {
    let who = principal(c, None)?;
    let id = parse_id(c.req.param("id"))?;
    let msg = parse_id(c.req.param("msg"))?;
    let conn = c.host.conn(true);
    let mut m = messaging::message(&conn, &who, id, msg)?;
    hide_runs(c, &conn, std::slice::from_mut(&mut m))?;
    Reply::ok(m)
}

fn send(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_id(c.req.param("id"))?;
    let (p, actor): (Post, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    for a in &p.attachments {
        if c.host.blobs().stat(&a.sha256)?.is_none() {
            return Err(ServiceError::bad_request(format!(
                "attachment {}: no such blob (upload it first)",
                a.sha256
            )));
        }
    }
    let sink = c.host.chat_sink();
    let m = messaging::post_from(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        &p,
        remote::epoch_ms(),
        c.caller.chat_chain(),
    )?;
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Chats,
    ]));
    Reply::with(201, m)
}

fn thread(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id = parse_id(c.req.param("id"))?;
    let msg = parse_id(c.req.param("msg"))?;
    let (body, actor): (ThreadOpen, _) = if c.req.body.is_null() {
        (ThreadOpen::default(), None)
    } else {
        body_without_who(c)?
    };
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let (chat, new) = messaging::thread_with_title(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        msg,
        body.title.as_deref(),
        now,
    )?;
    if new {
        c.host.changed_on(&axe_core::topic::Topics::of([
            axe_core::topic::Topic::Chats,
        ]));
    }
    Reply::with(if new { 201 } else { 200 }, chat)
}

fn thread_start(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_id(c.req.param("id"))?;
    let (body, actor): (ThreadStart, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    for a in &body.post.attachments {
        if c.host.blobs().stat(&a.sha256)?.is_none() {
            return Err(ServiceError::bad_request(format!(
                "attachment {}: no such blob (upload it first)",
                a.sha256
            )));
        }
    }
    let sink = c.host.chat_sink();
    let (started, new) = messaging::post_and_thread_from(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        &body.post,
        body.title.as_deref(),
        remote::epoch_ms(),
        c.caller.chat_chain(),
    )?;
    if new {
        c.host.changed_on(&axe_core::topic::Topics::of([
            axe_core::topic::Topic::Chats,
        ]));
    }
    Reply::with(if new { 201 } else { 200 }, started)
}

fn press(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_id(c.req.param("id"))?;
    let msg = parse_id(c.req.param("msg"))?;
    let (b, actor): (Press, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    // A retro edits its original message. Ordinary button presses post a
    // reply and wake the bot, neither of which a single rating should do.
    let target = messaging::message(&c.host.conn(true), &who, id, msg)?;
    if target.flags["retro"].is_object() {
        if !c.caller.owner || who != axe_core::iam::OWNER {
            return Err(ServiceError::forbidden("only the owner can rate asks"));
        }
        if target.flags["deleted"] == true || axe_core::ask::Press::parse(&b.data).is_none() {
            return Err(ServiceError::bad_request("invalid retro action"));
        }
        let bot = target
            .sender
            .strip_prefix("bot:")
            .ok_or_else(|| ServiceError::bad_request("retro needs a bot"))?;
        let actor = c.caller.writer(Some(who.clone()), None);
        c.host.press_retro(bot, msg, &b.data, &actor)?;
        return Reply::ok(messaging::message(&c.host.conn(true), &who, id, msg)?);
    }
    let sink = c.host.chat_sink();
    let m = messaging::press(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        msg,
        &b.data,
        &b.client,
        &b.client_version,
        b.idempotency_key,
        remote::epoch_ms(),
        c.caller.chat_chain(),
    )?;
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Chats,
    ]));
    Reply::with(201, m)
}

fn edit(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id = parse_id(c.req.param("id"))?;
    let msg = parse_id(c.req.param("msg"))?;
    let (e, actor): (MessageEdit, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let mut out = messaging::change(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        msg,
        &e,
        now,
    )?;
    hide_runs(c, &c.host.conn(true), std::slice::from_mut(&mut out))?;
    Reply::ok(out)
}

fn mark_read(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_id(c.req.param("id"))?;
    let (b, actor): (ReadCursor, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let seq = messaging::mark_read(&mut c.host.conn(false), sink.as_ref(), &who, id, b.seq)?;
    Reply::ok(json!({ "read_seq": seq }))
}

fn members(c: &Call) -> Result<Reply, ServiceError> {
    let who = principal(c, None)?;
    let id = parse_id(c.req.param("id"))?;
    let conn = c.host.conn(true);
    let members = messaging::get(&conn, &who, id)?.members;
    Reply::ok(json!({ "members": members }))
}

fn member_add(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id = parse_id(c.req.param("id"))?;
    let (b, actor): (MemberAdd, _) = body_without_who(c)?;
    let who = principal(c, actor.as_deref())?;
    let sink = c.host.chat_sink();
    let out = messaging::add_member(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        &b.member,
        now,
    )?;
    Reply::ok(out)
}

fn member_rm(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id = parse_id(c.req.param("id"))?;
    let member = c.req.param("member");
    let who = principal(c, None)?;
    let sink = c.host.chat_sink();
    let out = messaging::remove_member(
        &mut c.host.conn(false),
        sink.as_ref(),
        &who,
        id,
        member,
        now,
    )?;
    Reply::ok(out)
}
