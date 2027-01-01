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

/// Request body of `doc.rm` (`DELETE /api/docs/{path}`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Rm {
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

/// Request body of `doc.comment_rm` (`DELETE /api/docs/comments/{id}`).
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
    "Read a doc or folder (`?path=`, `?version=`; `?have=<object>` leaves out a body the caller \
     holds; `?download=1` streams the file)",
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
    legacy: &[],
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
    legacy: &[],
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

/// With `?have=` the content id (`object`) the doc still has, the reply says
/// `unchanged` in place of the body. All else is as without it: the caller's
/// rights, the lookup, and the whole reply when the id differs.
fn show(call: &Call) -> Result<Reply, ServiceError> {
    let mut got = call
        .host
        .docs()
        .get(need_query(call, "path")?, call.req.query("version"))?;
    let unchanged = call.req.query("have") == Some(got.object.as_str());
    if unchanged {
        (got.content, got.files) = (None, None);
    }
    let mut v = serde_json::to_value(&got).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    if unchanged {
        v["unchanged"] = true.into();
    }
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

/// Refuses a bot or task run a change to `resources` (doc scopes and
/// `iam::POLICY`) other than its own bot's scope, unless the owner granted
/// it `iam::DOC_ATTACH` on each. `what` completes "may not". Any other
/// caller passes. A refusal is recorded like a security-config one.
fn need_scopes(
    call: &Call,
    what: &str,
    resources: impl IntoIterator<Item = String>,
) -> Result<(), ServiceError> {
    let caller = call.caller;
    let Some(ctx) = caller.bot.as_ref().filter(|_| caller.owned_work_gated()) else {
        return Ok(());
    };
    let (me, missing) = {
        let conn = call.host.conn(true);
        let me = iam::acts_as(&conn, ctx)?;
        let own = me.as_ref().map(|b| format!("owner:{b}"));
        let mut missing = Vec::new();
        for r in resources {
            if own.as_ref() != Some(&r) && !iam::check(&conn, ctx, iam::DOC_ATTACH, &r)? {
                missing.push(r);
            }
        }
        (me.unwrap_or_else(|| ctx.principal.clone()), missing)
    };
    let Some(first) = missing.first() else {
        return Ok(());
    };
    let grants: Vec<String> = missing
        .iter()
        .map(|r| format!("`axe iam grant {me} --perm {} --on {r}`", iam::DOC_ATTACH))
        .collect();
    let why = format!(
        "{me} may not {what}: it lacks {} on {}; a bot changes only what is attached to itself \
         unless the owner allows more with {}",
        iam::DOC_ATTACH,
        missing.join(", "),
        grants.join(" and ")
    );
    let detail = json!({"principal": ctx.principal, "method": call.req.method,
        "route": axe_core::metrics::route(&call.req.path),
        "path": format!("/{}", call.req.path.join("/")), "class": "security",
        "perm": iam::DOC_ATTACH, "resources": missing});
    if let Err(e) = iam::record(
        &call.host.conn(false),
        &caller.by,
        "deny",
        first,
        &detail,
        Some(&why),
        axe_core::remote::epoch(),
    ) {
        axe_core::warn!("axe server: doc scope deny: {e:#}");
    }
    Err(ServiceError::forbidden(why)
        .with("missing_perm", iam::DOC_ATTACH)
        .with("blocked_by", first.clone()))
}

/// [`need_scopes`] for a write (`put`) or removal at `path`: what other
/// scopes' runs load from there, and `policy/`.
pub(crate) fn may_change(
    call: &Call,
    path: &str,
    put: Option<&doc::Body>,
    detach: bool,
) -> Result<(), ServiceError> {
    if !call.caller.owned_work_gated() {
        return Ok(());
    }
    let path = doc::check_path(path)?;
    let scopes = call.host.docs().loaded_by(&path, put, detach)?;
    let what = match put {
        Some(_) => format!("write {path}"),
        None => format!("remove {path}"),
    };
    need_scopes(call, &what, with_policy(scopes, doc::is_policy(&path)))
}

/// [`need_scopes`] for renaming label `from` to `to`, which moves the docs
/// under `from/` and the attachments. A new name that some principal holds
/// `iam::DOC_ATTACH` on would open the old one to it, so that needs the
/// permission too.
pub(crate) fn may_rename_label(call: &Call, from: &str, to: &str) -> Result<(), ServiceError> {
    if !call.caller.owned_work_gated() {
        return Ok(());
    }
    let (from, to) = (from.trim(), to.trim());
    let mut scopes = call.host.docs().renamed_scopes(from, to)?;
    let named = doc::Scope::Label(to.into()).to_string();
    let granted = iam::bindings(&call.host.conn(true), None, Some(&named))?
        .iter()
        .any(|b| b.resource == named);
    if granted {
        scopes.insert(doc::Scope::Label(from.into()));
    }
    let policy = [from, to].into_iter().any(doc::is_policy);
    need_scopes(
        call,
        &format!("rename label {from} to {to}"),
        with_policy(scopes, policy),
    )
}

fn with_policy(
    scopes: std::collections::BTreeSet<doc::Scope>,
    policy: bool,
) -> impl Iterator<Item = String> {
    scopes
        .into_iter()
        .map(|s| s.to_string())
        .chain(policy.then(|| iam::POLICY.to_string()))
}

fn attachments(call: &Call) -> Result<Reply, ServiceError> {
    let scope = call.req.query("scope").map(doc::Scope::parse).transpose()?;
    let mut found = call.host.docs().attachments(scope.as_ref())?;
    if let Some(w) = crate::node_access::limits(call, PERM)? {
        let own = w.scopes(&call.host.conn(true))?;
        found.retain(|a| own.contains(&a.scope));
    }
    Reply::ok(found)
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
    may_change(call, &b.path, Some(&body), false)?;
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
    let path = doc::check_path(&b.path)?;
    let verb = if on { "attach" } else { "detach" };
    let link = if on { "to" } else { "from" };
    need_scopes(
        call,
        &format!("{verb} {path} {link} {scope}"),
        with_policy([scope.clone()].into(), doc::is_policy(&path)),
    )?;
    let actor = call.actor()?.name;
    Reply::ok(call.host.docs().attach(&b.path, &scope, on, &actor)?)
}

fn rm(call: &Call) -> Result<Reply, ServiceError> {
    let b: Rm = call.req.json()?;
    let path = call.req.param("path");
    let detach = b.detach || call.req.flag("detach");
    may_change(call, path, None, detach)?;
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
