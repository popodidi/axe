//! `doc`: versioned docs, folders, scope attachments and doc comments
//! (`axe_core::doc`, `axe_core::doc_comment`).
use axe_core::db::Actor;
use axe_core::{doc, doc_comment, iam};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

const PERM: &str = "doc.rw";

/// Request body of `doc.set` (`POST /api/docs`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Set {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<doc::File>>,
    /// The version this write edits; `""` creates only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
}

/// Request body of `doc.attach` / `doc.detach`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Attach {
    pub path: String,
    pub scope: String,
}

/// Request body of `doc.rm` (`DELETE /api/docs/{path}`, legacy `POST /api/docs/rm`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Rm {
    /// Required on legacy `POST /api/docs/rm`; on `DELETE /api/docs/{path}`
    /// the path segment wins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Also detach it (and paths under it) from every scope.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub detach: bool,
}

/// Request body of `doc.comment_add` (`POST /api/docs/comments`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommentAdd {
    pub path: String,
    /// The version the comment is left on (default current).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub kind: doc_comment::Kind,
    #[serde(default)]
    pub anchor: doc_comment::Anchor,
    pub body: String,
}

/// Request body of `doc.comment_reply`, `doc.comment_resolve`, `doc.comment_reopen`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CommentNote {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Request body of `doc.comment_rm` (`DELETE /api/docs/comments/{id}`, legacy `POST /api/docs/comments/{id}/rm`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CommentRm {
    /// Remove only this reply of the thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<i64>,
}

const fn read(
    id: &'static str,
    summary: &'static str,
    path: &'static str,
    cli: Option<[&'static str; 2]>,
    handler: fn(&Call) -> Result<Reply, ServiceError>,
) -> Op {
    Op {
        id,
        kind: OpKind::Read,
        summary,
        http: Route {
            method: "GET",
            path,
        },
        legacy: &[],
        cli,
        perm: PERM,
        resource_of: None,
        class: None,
        work_of: None,
        security_check: None,
        handler,
    }
}

const fn write(
    id: &'static str,
    summary: &'static str,
    path: &'static str,
    cli: Option<[&'static str; 2]>,
    handler: fn(&Call) -> Result<Reply, ServiceError>,
) -> Op {
    Op {
        id,
        kind: OpKind::Write,
        summary,
        http: Route {
            method: "POST",
            path,
        },
        legacy: &[],
        cli,
        perm: PERM,
        resource_of: None,
        class: Some(Class::Collaboration),
        work_of: None,
        security_check: None,
        handler,
    }
}

pub static LIST: Op = read(
    "doc.list",
    "List docs and folders (`?prefix=`)",
    "/api/docs",
    Some(["doc", "list"]),
    list,
);

pub static SHOW: Op = read(
    "doc.show",
    "Read a doc or folder (`?path=`, `?version=`; `?download=1` streams the file)",
    "/api/docs/file",
    Some(["doc", "show"]),
    show,
);

pub static LOG: Op = read(
    "doc.log",
    "Version history of a doc (`?path=`)",
    "/api/docs/log",
    Some(["doc", "log"]),
    log,
);

pub static DIFF: Op = read(
    "doc.diff",
    "Diff two versions of a doc (`?path=`, `?from=`, `?to=`)",
    "/api/docs/diff",
    Some(["doc", "diff"]),
    diff,
);

pub static ATTACHMENTS: Op = read(
    "doc.attachments",
    "List scope attachments (`?scope=`)",
    "/api/docs/attachments",
    None,
    attachments,
);

pub static SET: Op = write(
    "doc.set",
    "Write a doc or folder (201 when changed, 200 when unchanged)",
    "/api/docs",
    Some(["doc", "set"]),
    set,
);

pub static ATTACH: Op = write(
    "doc.attach",
    "Attach a doc or folder to a scope (`global`, `label:`, `owner:`, `repo:`)",
    "/api/docs/attach",
    Some(["doc", "attach"]),
    attach,
);

pub static DETACH: Op = write(
    "doc.detach",
    "Detach a doc or folder from a scope",
    "/api/docs/detach",
    Some(["doc", "detach"]),
    detach,
);

pub static RM: Op = Op {
    id: "doc.rm",
    kind: OpKind::Destructive,
    summary: "Remove a doc or folder (history kept; `detach` removes attachments)",
    http: Route {
        method: "DELETE",
        path: "/api/docs/{path}",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/docs/rm",
    }],
    cli: Some(["doc", "rm"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: rm,
};

pub static COMMENTS: Op = read(
    "doc.comments",
    "List a doc's comment threads (`?path=`, `?state=`, `?version=`)",
    "/api/docs/comments",
    None,
    comments,
);

pub static COMMENT_SHOW: Op = read(
    "doc.comment_show",
    "Show one doc comment thread",
    "/api/docs/comments/{id}",
    None,
    comment_show,
);

pub static COMMENT_ADD: Op = write(
    "doc.comment_add",
    "Add a comment to a doc (201)",
    "/api/docs/comments",
    None,
    comment_add,
);

pub static COMMENT_REPLY: Op = write(
    "doc.comment_reply",
    "Reply to a doc comment thread",
    "/api/docs/comments/{id}/reply",
    None,
    comment_reply,
);

pub static COMMENT_RESOLVE: Op = write(
    "doc.comment_resolve",
    "Resolve a doc comment thread",
    "/api/docs/comments/{id}/resolve",
    None,
    comment_resolve,
);

pub static COMMENT_REOPEN: Op = write(
    "doc.comment_reopen",
    "Reopen a doc comment thread",
    "/api/docs/comments/{id}/reopen",
    None,
    comment_reopen,
);

pub static COMMENT_RM: Op = Op {
    id: "doc.comment_rm",
    kind: OpKind::Destructive,
    summary: "Delete a doc comment thread or one reply (`reply` / `?reply=`)",
    http: Route {
        method: "DELETE",
        path: "/api/docs/comments/{id}",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/docs/comments/{id}/rm",
    }],
    cli: None,
    perm: PERM,
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: comment_rm,
};

fn need_query<'a>(call: &'a Call, key: &str) -> Result<&'a str, ServiceError> {
    call.req
        .query(key)
        .ok_or_else(|| ServiceError::bad_request(format!("{key} is required")))
}

fn with_url(call: &Call, mut v: Value, path: &str) -> Value {
    if let Some(url) = call.host.doc_url(path) {
        v["url"] = url.into();
    }
    v
}

fn list(call: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(call.host.docs().list(call.req.query("prefix"))?)
}

fn show(call: &Call) -> Result<Reply, ServiceError> {
    let got = call
        .host
        .docs()
        .get(need_query(call, "path")?, call.req.query("version"))?;
    let v = serde_json::to_value(&got).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    Reply::ok(with_url(call, v, &got.path))
}

fn log(call: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(call.host.docs().log(need_query(call, "path")?)?)
}

fn diff(call: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(call.host.docs().diff(
        need_query(call, "path")?,
        call.req.query("from"),
        call.req.query("to"),
    )?)
}

fn attachments(call: &Call) -> Result<Reply, ServiceError> {
    let scope = call.req.query("scope").map(doc::Scope::parse).transpose()?;
    Reply::ok(call.host.docs().attachments(scope.as_ref())?)
}

fn set(call: &Call) -> Result<Reply, ServiceError> {
    let b: Set = call.req.json()?;
    let body = match (b.content, b.files) {
        (Some(c), None) => doc::Body::Doc(c),
        (None, Some(f)) => doc::Body::Folder(f),
        _ => {
            return Err(ServiceError::bad_request(
                "give exactly one of content or files",
            ))
        }
    };
    let actor = call.actor()?.name;
    let w = call
        .host
        .docs()
        .put(&b.path, &body, b.base.as_deref(), &actor, &b.message)?;
    if w.changed {
        reconcile_comments(call, &w.path);
    }
    let v = serde_json::to_value(&w).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    Reply::with(
        if w.changed { 201 } else { 200 },
        with_url(call, v, &w.path),
    )
}

fn attach(call: &Call) -> Result<Reply, ServiceError> {
    attach_op(call, true)
}

fn detach(call: &Call) -> Result<Reply, ServiceError> {
    attach_op(call, false)
}

fn attach_op(call: &Call, on: bool) -> Result<Reply, ServiceError> {
    let b: Attach = call.req.json()?;
    let scope = doc::Scope::parse(&b.scope)?;
    let actor = call.actor()?.name;
    Reply::ok(call.host.docs().attach(&b.path, &scope, on, &actor)?)
}

fn rm(call: &Call) -> Result<Reply, ServiceError> {
    let b: Rm = call.req.json()?;
    let path = match call.req.param("path") {
        "" => b
            .path
            .as_deref()
            .ok_or_else(|| ServiceError::bad_request("path is required"))?,
        p => p,
    };
    let detach = b.detach || call.req.flag("detach");
    let actor = call.actor()?.name;
    Reply::ok(call.host.docs().remove(path, detach, &actor)?)
}

/// A Markdown doc's text at `version` (default current) for placing
/// comments, with the version it is. `None`: not Markdown (its comments are
/// general and need no text), a folder, or a removed doc (when no version
/// is asked for: its comments still list, unplaced).
fn comment_text(
    call: &Call,
    path: &str,
    version: Option<&str>,
) -> anyhow::Result<Option<(String, doc_comment::DocText)>> {
    let got = match call.host.docs().get(path, version) {
        Ok(g) => g,
        Err(_) if version.is_none() => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(got.content.map(|c| {
        let text = if doc_comment::is_markdown(path) {
            doc_comment::doc_text(&c)
        } else {
            doc_comment::DocText::default()
        };
        (got.version.clone(), text)
    }))
}

/// After a doc write: comments whose anchor is gone become stale (and open
/// again when it returns). A failure is logged; it never fails the write.
fn reconcile_comments(call: &Call, path: &str) {
    if !doc_comment::is_markdown(path) {
        return;
    }
    let r = comment_text(call, path, None).and_then(|t| match t {
        Some((v, text)) => {
            doc_comment::reconcile(&call.host.conn(false), path, &v, &text).map(|_| ())
        }
        None => Ok(()),
    });
    if let Err(e) = r {
        axe_core::warn!("axe server: doc comments of {path}: {e:#}");
    }
}

fn comment_author(call: &Call) -> Result<Actor, ServiceError> {
    if call.caller.portal_session {
        Ok(Actor::new(iam::OWNER))
    } else {
        call.actor()
    }
}

fn comment_id(call: &Call) -> Result<i64, ServiceError> {
    let s = call.req.param("id");
    s.parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid comment id {s:?}")))
}

fn place(c: &mut doc_comment::Comment, at: &Option<(String, doc_comment::DocText)>) {
    if let Some((v, text)) = at {
        let mut p = doc_comment::locate(c.kind, &c.anchor, text);
        p.version = v.clone();
        c.placement = Some(p);
    }
}

fn comments(call: &Call) -> Result<Reply, ServiceError> {
    let doc_path = doc::check_path(need_query(call, "path")?)?;
    let filter = doc_comment::Filter::parse(call.req.query("state").unwrap_or("all"))?;
    let version = call.req.query("version").filter(|v| !v.is_empty());
    let at = comment_text(call, &doc_path, version)?;
    let mut list = doc_comment::list(&call.host.conn(true), &doc_path, filter)?;
    list.iter_mut().for_each(|c| place(c, &at));
    // An older version asked for: each comment's place in the latest too,
    // for the old page's links to it.
    let mut latest = None;
    if version.is_some() {
        let now = comment_text(call, &doc_path, None)?;
        if let (Some((v, text)), Some((shown, _))) = (&now, &at) {
            if v != shown {
                for c in &mut list {
                    let mut p = doc_comment::locate(c.kind, &c.anchor, text);
                    p.version = v.clone();
                    c.latest = Some(p);
                }
                latest = Some(v.clone());
            }
        }
    }
    Reply::ok(json!({
        "path": doc_path,
        "version": at.as_ref().map(|(v, _)| v.clone()),
        "latest": latest,
        "comments": list,
    }))
}

fn comment_show(call: &Call) -> Result<Reply, ServiceError> {
    let id = comment_id(call)?;
    let mut c = doc_comment::get(&call.host.conn(true), id)?;
    let at = comment_text(call, &c.path, None)?;
    place(&mut c, &at);
    Reply::ok(c)
}

fn comment_add(call: &Call) -> Result<Reply, ServiceError> {
    let b: CommentAdd = call.req.json()?;
    let actor = comment_author(call)?;
    let doc_path = doc::check_path(&b.path)?;
    let got = call.host.docs().get(&doc_path, b.version.as_deref())?;
    if got.kind != "doc" {
        return Err(ServiceError::bad_request(
            "comments are on a single doc, not a folder",
        ));
    }
    let new = doc_comment::New {
        path: doc_path,
        version: got.version,
        kind: b.kind,
        anchor: b.anchor,
        body: b.body,
    };
    let mut c = doc_comment::create(&call.host.conn(false), &actor, &new)?;
    let at = comment_text(call, &c.path, None)?;
    place(&mut c, &at);
    Reply::with(201, c)
}

fn comment_reply(call: &Call) -> Result<Reply, ServiceError> {
    comment_verb(call, "reply")
}

fn comment_resolve(call: &Call) -> Result<Reply, ServiceError> {
    comment_verb(call, "resolve")
}

fn comment_reopen(call: &Call) -> Result<Reply, ServiceError> {
    comment_verb(call, "reopen")
}

fn comment_verb(call: &Call, verb: &str) -> Result<Reply, ServiceError> {
    let id = comment_id(call)?;
    let b: CommentNote = call.req.json()?;
    let text = b.body.or(b.note);
    let actor = comment_author(call)?;
    let mut c = {
        let conn = call.host.conn(false);
        match verb {
            "reply" => doc_comment::reply(&conn, &actor, id, text.as_deref().unwrap_or(""))?,
            "resolve" => doc_comment::resolve(&conn, &actor, id, text.as_deref())?,
            _ => doc_comment::reopen(&conn, &actor, id, text.as_deref())?,
        }
    };
    let at = comment_text(call, &c.path, None)?;
    place(&mut c, &at);
    Reply::ok(c)
}

fn comment_rm(call: &Call) -> Result<Reply, ServiceError> {
    let id = comment_id(call)?;
    let b: CommentRm = call.req.json()?;
    let reply = match b.reply {
        Some(r) => Some(r),
        None => call
            .req
            .query("reply")
            .map(|s| {
                s.parse::<i64>()
                    .map_err(|_| ServiceError::bad_request(format!("invalid reply id {s:?}")))
            })
            .transpose()?,
    };
    let actor = comment_author(call)?;
    let owner = call.caller.owner;
    let conn = call.host.conn(false);
    let c = doc_comment::get(&conn, id)?;
    let deny = |what: &str| {
        ServiceError::forbidden(format!(
            "{} may not remove {what}: only its author or the owner",
            actor.name
        ))
    };
    match reply {
        Some(r) => {
            let entry = c.replies.iter().find(|x| x.id == r);
            if !owner && entry.is_some_and(|x| x.author != actor.name) {
                return Err(deny(&format!("reply {r} of doc comment {id}")));
            }
            let mut c = doc_comment::remove_reply(&conn, id, r)?;
            drop(conn);
            let at = comment_text(call, &c.path, None)?;
            place(&mut c, &at);
            Reply::ok(c)
        }
        None => {
            // The thread goes with its root: an author who is not the owner
            // removes only a thread nobody else wrote in.
            if !owner
                && (c.author != actor.name
                    || c.replies.iter().any(|x| {
                        x.author != actor.name && !matches!(x.kind.as_str(), "stale" | "unstale")
                    }))
            {
                return Err(deny(&format!("doc comment {id}")));
            }
            let c = doc_comment::remove(&conn, id)?;
            Reply::ok(json!({"removed": c.id, "path": c.path, "replies": c.replies.len()}))
        }
    }
}
