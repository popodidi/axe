//! Typed references to axe primitives (store doc
//! harvis/docs/decisions/axe-chat-channel.md §8): what an `axe_chat` message
//! points at, stored with it as `refs` (`[{"kind":"task","id":"3089"}]`),
//! listed on a bot's wake line (`refs: task:3089 doc:…`, nothing inlined),
//! resolved in batches for preview cards (`GET /api/refs?ids=`) and sent to
//! Telegram as links (`axe tg send --ref`).
//!
//! A ref is `kind:id`, kind one of [`KINDS`]:
//!
//! | Ref | Id |
//! |---|---|
//! | `task:N`, `chat:N`, `routine:N` | a positive number (`task:#N` too) |
//! | `goal:N` | a goal id, or its name |
//! | `doc:PATH` | a doc or folder path (`#anchor` and `:line` dropped) |
//! | `blob:SHA` | 64 hex digits (lower case) |
//! | `service:NAME`, `bot:NAME` | a service or bot name |
//! | `tunnel:ID` | a tunnel id |
//! | `run:task/N`, `run:bot/N` | a task's or a bot's run (numbered separately) |
//! | `widget:ID` | a store widget id (`widgets/ID/manifest.json`; not `axe.*`) |
//!
//! Text is read for refs ([`cited`]) only where they are typed: `kind:id`
//! words and the portal and blob links that name one (`/tasks/N`,
//! `/routines/N`, `/goals/NAME`, `/bots/NAME`, `/services/NAME`, `/tunnels/ID`, `/d/PATH`,
//! `/doc?path=PATH`, `/b/SHA`). A doc link to a widget's manifest
//! (`/d/widgets/ID/manifest.json`) names the widget (`widget:ID`). Unlike a task's board marks
//! ([`crate::task_refs::cited`]) a bare `#N`, `task N` or path-like word
//! is not a ref: in a chat `#N` is a message.
use std::fmt;

use anyhow::{anyhow, bail, Result};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::hosts::Links;
use crate::task_refs::{decode, number, until, words};

/// The kinds a ref may have.
pub const KINDS: [&str; 11] = [
    "task", "doc", "blob", "service", "tunnel", "goal", "bot", "chat", "routine", "widget", "run",
];
/// Where a store widget's manifest doc lives: `widgets/<id>/manifest.json`
/// (`axe widget`, Desktop `store-widgets.ts`).
pub const WIDGETS_PREFIX: &str = "widgets/";
/// Refs one message stores at most: explicit ones past it are refused,
/// ones read from the text dropped.
pub const MESSAGE_CAP: usize = 32;
/// Refs one `GET /api/refs` resolves at most.
pub const RESOLVE_CAP: usize = 100;
/// Refs a wake line lists; the rest are counted (`+N more`).
pub const WAKE_CAP: usize = 8;

/// A typed reference.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Ref {
    pub kind: String,
    pub id: String,
}

impl fmt::Display for Ref {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.kind, self.id)
    }
}

fn positive(s: &str) -> Option<String> {
    let n = s.trim_start_matches('#');
    (!n.is_empty() && n.len() <= 18 && n.bytes().all(|b| b.is_ascii_digit()))
        .then(|| n.parse::<i64>().ok())
        .flatten()
        .filter(|n| *n > 0)
        .map(|n| n.to_string())
}

/// A doc path as a ref names it: no `#anchor` or `?query`, no trailing
/// `:line` or `:line-line`.
fn doc_id(s: &str) -> Result<String> {
    let s = until(s, &['#', '?']);
    let s = match s.rsplit_once(':') {
        Some((p, l)) if !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit() || b == b'-') => p,
        _ => s,
    };
    crate::doc::check_path(s)
}

/// A goal's name or id: 1-64 letters, digits, `.`, `_` or `-`.
fn goal_id(s: &str) -> Option<String> {
    let ok = (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    ok.then(|| positive(s).unwrap_or_else(|| s.to_string()))
}

/// A store widget id (`WIDGET_ID_RE` in Desktop's `contract.ts`): 1-64 of
/// `a-z`, `0-9`, `.`, `_`, `-`, starting with a letter or digit, and never
/// the bundled `axe.*` presets.
pub fn widget_id(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let ok = (1..=64).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c))
        && !s.starts_with("axe.");
    ok.then(|| s.to_string())
}

/// A widget's manifest doc path.
pub fn widget_manifest(id: &str) -> String {
    format!("{WIDGETS_PREFIX}{id}/manifest.json")
}

/// The widget a doc path names: `widgets/<id>/manifest.json`.
fn widget_of_doc(path: &str) -> Option<String> {
    let id = path
        .trim_start_matches('/')
        .strip_prefix(WIDGETS_PREFIX)?
        .strip_suffix("/manifest.json")?;
    widget_id(id)
}

/// A run's id: `task/12` or `bot/34`, as [`run_of`] reads it back.
fn run_id(s: &str) -> Option<String> {
    let s = s.to_ascii_lowercase();
    let (source, n) = s.split_once('/')?;
    let n = positive(n).filter(|_| !n.starts_with('#'))?;
    matches!(source, "task" | "bot").then(|| format!("{source}/{n}"))
}

/// A run ref's id apart: whether it is a bot's, and its number.
fn run_of(id: &str) -> Option<(bool, i64)> {
    let (source, n) = id.split_once('/')?;
    Some((source == "bot", n.parse().ok()?))
}

/// Parses `kind:id` (rules in the module doc).
pub fn parse(s: &str) -> Result<Ref> {
    let s = s.trim();
    let Some((kind, id)) = s.split_once(':') else {
        bail!("ref {s:?}: want KIND:ID, KIND one of {}", KINDS.join(", "));
    };
    let kind = kind.to_ascii_lowercase();
    let bad = |why: String| anyhow!("ref {s:?}: {why}");
    let id = match kind.as_str() {
        "task" | "chat" | "routine" => {
            positive(id).ok_or_else(|| bad("want a positive number".into()))?
        }
        "goal" => goal_id(id).ok_or_else(|| bad("want a goal id or name".into()))?,
        "doc" => doc_id(id).map_err(|e| bad(format!("{e}")))?,
        "blob" => {
            let sha = id.to_ascii_lowercase();
            crate::blob::check_sha(&sha).map_err(|e| bad(format!("{e}")))?;
            sha
        }
        "service" => {
            crate::db::validate_name("service", id).map_err(|e| bad(format!("{e}")))?;
            id.to_string()
        }
        "tunnel" => {
            if !crate::tunnel::valid_id(id) {
                return Err(bad("want a tunnel id (1-32 of a-z, 0-9)".into()));
            }
            id.to_string()
        }
        "bot" => {
            crate::bot::check_name(id).map_err(|e| bad(format!("{e}")))?;
            id.to_string()
        }
        "run" => run_id(id).ok_or_else(|| bad("want task/N or bot/N, N a run's number".into()))?,
        "widget" => widget_id(id).ok_or_else(|| {
            bad("want a widget id (1-64 of a-z, 0-9, '.', '_', '-'; not axe.*)".into())
        })?,
        _ => {
            return Err(bad(format!(
                "unknown kind, want one of {}",
                KINDS.join(", ")
            )))
        }
    };
    Ok(Ref { kind, id })
}

/// The ref a link names, if any: a portal page or a signed blob link.
fn from_link(w: &str) -> Option<Ref> {
    if let Some((sha, _)) = crate::blob_refs::signed_links(w).into_iter().next() {
        return Some(Ref {
            kind: "blob".into(),
            id: sha,
        });
    }
    let seg = |rest: &str| decode(until(rest, &['/', '?', '#']));
    let (kind, id) = if let Some((_, rest)) = w.split_once("/tasks/") {
        ("task", number(rest)?.to_string())
    } else if let Some((_, rest)) = w.split_once("/routines/") {
        ("routine", number(rest)?.to_string())
    } else if let Some((_, rest)) = w.split_once("/goals/") {
        ("goal", seg(rest))
    } else if let Some((_, rest)) = w.split_once("/bots/") {
        ("bot", seg(rest))
    } else if let Some((_, rest)) = w.split_once("/services/") {
        ("service", seg(rest))
    } else if let Some((_, rest)) = w.split_once("/tunnels/") {
        ("tunnel", seg(rest))
    } else if let Some((_, rest)) = w.split_once("/doc?path=") {
        ("doc", decode(until(rest, &['&', '#'])))
    } else {
        let rest = w.strip_prefix("/d/").or_else(|| {
            w.split_once("://")
                .and_then(|(_, r)| r.split_once("/d/"))
                .map(|p| p.1)
        })?;
        ("doc", decode(until(rest, &['?', '#'])))
    };
    // A pinned version (`?version=`) stays a doc: a widget ref is the live one.
    if kind == "doc" && !w.contains("version=") {
        if let Some(id) = widget_of_doc(&id) {
            return Some(Ref {
                kind: "widget".into(),
                id,
            });
        }
    }
    parse(&format!("{kind}:{id}")).ok()
}

/// The refs `text` cites, in order, each once (rules in the module doc).
pub fn cited(text: &str) -> Vec<Ref> {
    let mut out: Vec<Ref> = Vec::new();
    for w in words(text) {
        let r = match w.split_once(':') {
            Some((k, rest))
                if !rest.starts_with("//") && KINDS.contains(&k.to_ascii_lowercase().as_str()) =>
            {
                parse(w).ok()
            }
            _ if w.starts_with('/') || w.contains("://") => from_link(w),
            _ => None,
        };
        if let Some(r) = r.filter(|r| !out.contains(r)) {
            out.push(r);
        }
    }
    out
}

/// A message's refs: `explicit` (`--ref`, each checked) first, then the
/// ones `text` cites, each once, at most [`MESSAGE_CAP`].
pub fn collect(text: &str, explicit: &[String]) -> Result<Vec<Ref>> {
    if explicit.len() > MESSAGE_CAP {
        bail!("at most {MESSAGE_CAP} refs");
    }
    let mut out: Vec<Ref> = Vec::new();
    for s in explicit {
        let r = parse(s)?;
        if !out.contains(&r) {
            out.push(r);
        }
    }
    for r in cited(text) {
        if out.len() >= MESSAGE_CAP {
            break;
        }
        if !out.contains(&r) {
            out.push(r);
        }
    }
    Ok(out)
}

/// The refs a message stored (`chat_messages.refs`): objects, or the
/// `kind:id` strings servers before typed refs stored; others skipped.
pub fn stored(v: &Value) -> Vec<Ref> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| match r {
            Value::String(s) => parse(s).ok(),
            _ => serde_json::from_value(r.clone()).ok(),
        })
        .collect()
}

/// ` (refs: task:3089 doc:a/b.md)` for a wake line: the refs named, never
/// what they hold; past [`WAKE_CAP`] the rest are counted. Empty for none.
pub fn wake_suffix(refs: &[String]) -> String {
    if refs.is_empty() {
        return String::new();
    }
    let mut shown: Vec<&str> = refs.iter().take(WAKE_CAP).map(String::as_str).collect();
    let more = refs.len().saturating_sub(WAKE_CAP);
    let tail = format!("+{more} more");
    if more > 0 {
        shown.push(&tail);
    }
    format!(" (refs: {})", shown.join(" "))
}

/// A goal's name from a goal ref's id (an id or a name).
fn goal_name(conn: &Connection, id: &str) -> Option<String> {
    match id.parse::<i64>() {
        Ok(n) => crate::goal::by_id(conn, n).ok().map(|g| g.name),
        Err(_) => Some(id.to_string()),
    }
}

/// The link a ref has, built by [`Links`] (none without `[server]
/// domain`): the portal page of a task, routine, doc, goal, bot or service, a
/// tunnel's address, a blob link signed for [`crate::blob::MAX_LINK_SECS`]
/// when `blobs` is given, a widget's manifest doc page (read only). A chat
/// has no page yet.
pub fn link(
    conn: &Connection,
    links: &Links,
    blobs: Option<&crate::blob::Store>,
    r: &Ref,
    now: i64,
) -> Option<String> {
    let enc = crate::channel::pct_encode;
    match r.kind.as_str() {
        "task" => links.page(&format!("/tasks/{}", r.id)),
        "routine" => links.page(&format!("/routines/{}", r.id)),
        "doc" => links.doc(&r.id),
        "goal" => links.page(&format!("/goals/{}", enc(&goal_name(conn, &r.id)?))),
        "bot" => links.page(&format!("/bots/{}", enc(&r.id))),
        "service" => links.page(&format!("/services/{}", enc(&r.id))),
        "tunnel" => links.tunnel(&r.id),
        "run" => links.page(&match run_of(&r.id)? {
            (true, n) => format!("/bots?botrun={n}"),
            (false, n) => format!("/tasks?run={n}"),
        }),
        "widget" => links.doc(&widget_manifest(&r.id)),
        "blob" => {
            let path = blobs?.link_path(&r.id, None, now + crate::blob::MAX_LINK_SECS);
            links.blob(&path)
        }
        _ => None,
    }
}

/// What [`resolve`] reads from.
pub struct Sources<'a> {
    pub conn: &'a Connection,
    /// The doc store; without it a doc ref does not resolve.
    pub docs: Option<&'a crate::doc::Store>,
    /// The blob store; without it a blob ref does not resolve.
    pub blobs: Option<&'a crate::blob::Store>,
    pub links: Links<'a>,
    /// The chat principal asking (`owner`, `bot:<name>`): a chat resolves
    /// only when it may see it.
    pub who: &'a str,
    /// Optional IAM context for per-kind permission checks (`None` for open/owner).
    pub iam: Option<&'a crate::iam::Ctx>,
    /// Epoch seconds.
    pub now: i64,
}

/// A doc's title (`title:` front matter, else its first `# ` heading) and
/// description (`description:` front matter).
pub(crate) fn doc_meta(text: &str) -> (Option<String>, Option<String>) {
    let front = |key: &str| -> Option<String> {
        let body = text.strip_prefix("---\n")?;
        let end = body.find("\n---")?;
        body[..end].lines().find_map(|l| {
            l.strip_prefix(key)?
                .strip_prefix(':')
                .map(|v| v.trim().trim_matches('"').to_string())
                .filter(|v| !v.is_empty())
        })
    };
    let title = front("title").or_else(|| {
        text.lines()
            .find_map(|l| l.strip_prefix("# ").map(|h| h.trim().to_string()))
    });
    (title, front("description"))
}

/// The name a blob was attached under in a chat, the latest first.
fn blob_name(conn: &Connection, sha: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT json_extract(a.value,'$.name') FROM chat_messages m, json_each(m.attachments) a
             WHERE m.attachments LIKE ?2 AND json_extract(a.value,'$.sha256')=?1
             ORDER BY m.id DESC LIMIT 1",
            [sha, &format!("%{sha}%")],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// Enforces per-kind IAM authorization (including token `role_override` and
/// `acts_as`) before loading any ref metadata.
fn check_ref_iam(src: &Sources, r: &Ref) -> Result<()> {
    let Some(ctx) = src.iam else {
        return Ok(());
    };
    let (perm, resource): (&str, String) = match r.kind.as_str() {
        "task" => ("task.rw", "*".into()),
        "routine" => ("routine.rw", "*".into()),
        "doc" | "widget" => ("doc.rw", "*".into()),
        "blob" => ("blob.rw", "*".into()),
        "service" => ("service.manage", "*".into()),
        "tunnel" => ("tunnel.rw", "*".into()),
        "goal" => ("goal.rw", "*".into()),
        "bot" => ("bot.read", format!("bot:{}", r.id)),
        "chat" => ("chat.member", "*".into()),
        "run" => match run_of(&r.id) {
            Some((true, n)) => match crate::bot::get_run(src.conn, n) {
                Ok(run) => ("bot.read", format!("bot:{}", run.bot)),
                Err(_) => bail!("unavailable"),
            },
            _ => ("task.rw", "*".into()),
        },
        _ => bail!("unavailable"),
    };
    if !crate::iam::check(src.conn, ctx, perm, &resource)? {
        bail!("unavailable");
    }
    Ok(())
}

/// The metadata a preview card shows for `r`; an error when it does not
/// resolve (not found, not visible).
fn meta(src: &Sources, r: &Ref) -> Result<Value> {
    check_ref_iam(src, r)?;
    let conn = src.conn;
    Ok(match r.kind.as_str() {
        "task" => {
            let t = crate::db::get_task(conn, r.id.parse()?)?;
            json!({"title": t.title, "state": t.state, "owner": t.owner, "labels": t.labels})
        }
        "routine" => {
            let rt = crate::routine::get(conn, r.id.parse()?)?;
            let next_at = (rt.enabled && !rt.archived)
                .then(|| chrono::DateTime::from_timestamp(rt.next_at, 0))
                .flatten()
                .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
            json!({"name": rt.template.name, "title": rt.template.title,
                "schedule": rt.template.cron, "timezone": rt.template.timezone,
                "enabled": rt.enabled, "archived": rt.archived,
                "owner": crate::routine::owner(conn, &rt).ok(), "labels": rt.template.labels,
                "next_at": next_at, "latest_task": rt.latest_task})
        }
        "doc" => {
            let docs = src.docs.ok_or_else(|| anyhow!("no doc store"))?;
            let got = docs.get(&r.id, None)?;
            match &got.content {
                Some(text) => {
                    let (title, description) = doc_meta(text);
                    json!({"title": title, "description": description,
                        "version": got.version, "size": text.len()})
                }
                None => json!({"folder": true, "version": got.version,
                    "files": got.files.as_ref().map_or(0, Vec::len)}),
            }
        }
        "blob" => {
            let blobs = src.blobs.ok_or_else(|| anyhow!("no blob store"))?;
            let m = blobs
                .stat(&r.id)?
                .ok_or_else(|| anyhow!("blob {} not found", r.id))?;
            json!({"name": blob_name(conn, &r.id)?, "size": m.size,
                "content_type": (!m.content_type.is_empty()).then_some(m.content_type),
                "created_at": m.created_at})
        }
        "service" => {
            let s = crate::service::get(conn, &r.id)?;
            json!({"state": s.display_state(), "kind": s.kind(), "enabled": s.enabled,
                "owner": s.owner(), "summary": s.summary(src.now)})
        }
        "tunnel" => {
            let t = crate::tunnel::get(conn, &r.id)?;
            json!({"name": t.name, "state": t.state, "owner": t.owner,
                "expires_at": t.expires_at, "address": src.links.tunnel(&t.id)})
        }
        "goal" => {
            let g = match r.id.parse::<i64>() {
                Ok(n) => crate::goal::by_id(conn, n)?,
                Err(_) => crate::goal::get(conn, &r.id)?,
            };
            json!({"goal_id": g.id, "name": g.name, "state": g.state, "objective": g.intent,
                "deadline": g.deadline})
        }
        "bot" => {
            let b = crate::bot::get(conn, &r.id)?;
            let contexts = crate::bot_context::list(conn, &r.id)?;
            let active: Vec<&str> = contexts
                .iter()
                .filter(|c| c.live_run.is_some())
                .map(|c| c.context_key.as_str())
                .collect();
            json!({"state": b.state, "archived": b.archived, "live_runs": b.live_runs,
                "contexts": contexts.len(), "active_contexts": active})
        }
        "run" => match run_of(&r.id).ok_or_else(|| anyhow!("not a run"))? {
            (true, n) => {
                let run = crate::bot::get_run(conn, n)?;
                json!({"title": null, "bot": run.bot, "agent": run.agent, "live": run.live,
                    "exit_code": run.exit_code, "started_at": run.started_at,
                    "ended_at": run.ended_at})
            }
            (false, n) => {
                let run = crate::db::get_run(conn, n)?;
                let t = crate::db::get_task(conn, run.task_id)?;
                json!({"title": t.title, "task": run.task_id, "agent": run.agent,
                    "live": run.live, "exit_code": run.exit_code,
                    "started_at": run.started_at, "ended_at": run.ended_at})
            }
        },
        "widget" => {
            let docs = src.docs.ok_or_else(|| anyhow!("no doc store"))?;
            let path = widget_manifest(&r.id);
            let got = docs
                .get(&path, None)
                .map_err(|_| anyhow!("widget {} not found", r.id))?;
            let m: Value = got
                .content
                .as_deref()
                .and_then(|t| serde_json::from_str(t).ok())
                .ok_or_else(|| anyhow!("widget {}: {path} is not a manifest", r.id))?;
            if m["id"] != r.id.as_str() {
                bail!("widget {}: its manifest names {}", r.id, m["id"]);
            }
            let s = |k: &str| m[k].as_str().map(str::to_string);
            json!({"title": s("title"), "description": s("description"),
                "version": s("version"), "path": path, "doc_version": got.version})
        }
        "chat" => {
            let c = crate::messaging::get(conn, src.who, r.id.parse()?)?;
            let members: Vec<&str> = c.members.iter().map(|m| m.principal.as_str()).collect();
            json!({"title": c.title, "chat_kind": c.kind, "members": members,
                "archived": c.archived_at.is_some(), "status": c.status,
                "last_message": c.last_message})
        }
        k => bail!("unknown kind {k}"),
    })
}

/// Resolves `ids` (`kind:id` each) for preview cards: one entry per
/// distinct ref, in the order asked, with `ref`, `kind`, `id`, `found`,
/// the kind's metadata and `url` (its [`link`]), or `found: false` and
/// `error` (not found, not visible, or not a ref). More than
/// [`RESOLVE_CAP`] ids is an error.
pub fn resolve(src: &Sources, ids: &[String]) -> Result<Vec<Value>> {
    if ids.len() > RESOLVE_CAP {
        bail!("at most {RESOLVE_CAP} refs per request, got {}", ids.len());
    }
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for raw in ids.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let r = match parse(raw) {
            Ok(r) => r,
            Err(e) => {
                if !seen.iter().any(|s| s == raw) {
                    seen.push(raw.to_string());
                    out.push(json!({"ref": raw, "found": false, "error": format!("{e:#}")}));
                }
                continue;
            }
        };
        let key = r.to_string();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key.clone());
        let mut v = json!({"ref": key, "kind": r.kind, "id": r.id});
        match meta(src, &r) {
            Ok(Value::Object(m)) => {
                v["found"] = json!(true);
                v["url"] = json!(link(src.conn, &src.links, src.blobs, &r, src.now));
                if let Value::Object(o) = &mut v {
                    o.extend(m);
                }
            }
            Ok(_) => v["found"] = json!(true),
            Err(e) => {
                v["found"] = json!(false);
                v["error"] = json!(format!("{e:#}"));
            }
        }
        out.push(v);
    }
    Ok(out)
}

/// `text` with one line per ref after it, for Telegram (`axe tg send
/// --ref`): `kind:id` and its [`link`] (an `<a>` with `html`); a ref with
/// no link stays plain text.
pub fn with_links(
    conn: &Connection,
    links: &Links,
    blobs: Option<&crate::blob::Store>,
    text: &str,
    refs: &[Ref],
    html: bool,
    now: i64,
) -> String {
    if refs.is_empty() {
        return text.to_string();
    }
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let lines: Vec<String> = refs
        .iter()
        .map(|r| {
            let name = r.to_string();
            match (link(conn, links, blobs, r, now), html) {
                (Some(url), true) => format!("<a href=\"{}\">{}</a>", esc(&url), esc(&name)),
                (Some(url), false) => format!("{name} {url}"),
                (None, true) => esc(&name),
                (None, false) => name,
            }
        })
        .collect();
    let sep = if text.is_empty() { "" } else { "\n\n" };
    format!("{text}{sep}{}", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(v: &[Ref]) -> Vec<String> {
        v.iter().map(Ref::to_string).collect()
    }

    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn parses_every_kind() {
        for (s, want) in [
            ("task:3089", "task:3089"),
            ("Task:#12", "task:12"),
            ("chat:7", "chat:7"),
            ("routine:#25", "routine:25"),
            ("goal:4", "goal:4"),
            ("goal:grow", "goal:grow"),
            ("doc:harvis/docs/x.md:12-20", "doc:harvis/docs/x.md"),
            ("doc:/a/b.md#sec", "doc:a/b.md"),
            ("doc:notes", "doc:notes"),
            (
                &format!("blob:{}", SHA.to_uppercase()),
                &format!("blob:{SHA}"),
            ),
            ("service:feed", "service:feed"),
            ("tunnel:k3x9q2m7pa", "tunnel:k3x9q2m7pa"),
            ("bot:axe-os", "bot:axe-os"),
            ("widget:axe-pulse", "widget:axe-pulse"),
            ("Widget:cost.v2_b", "widget:cost.v2_b"),
            ("run:task/12", "run:task/12"),
            ("Run:Bot/034", "run:bot/34"),
        ] {
            assert_eq!(parse(s).unwrap().to_string(), want, "{s}");
        }
        for bad in [
            "task:0",
            "task:x",
            "chat:-1",
            "routine:docs",
            "doc:",
            "doc:a/../b",
            "blob:abc",
            "tunnel:UP",
            "bot:Axe",
            "service:",
            "card:1",
            "nothing",
            "goal:a b",
            "widget:",
            "widget:Pulse",
            "widget:axe.chat",
            "widget:-x",
            "widget:a/b",
            "run:12",
            "run:task/0",
            "run:task/#12",
            "run:chat/12",
            "run:bot/12/3",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn text_cites_typed_refs_and_links_only() {
        let text = format!(
            "see task:3089, doc:harvis/docs/x.md:12 and (bot:axe-os). Re #12, task 7, a/b.md; \
             goal:grow service:feed tunnel:k3x9 chat:3 blob:{SHA} again task:3089 routine:25 \
             http://axe.hlab/tasks/41 http://axe.hlab/routines/9?q=x http://axe.hlab/d/a/b.md http://axe.hlab/goals/ship \
             http://axe.hlab/bots/tn-cos http://axe.hlab/services/trader http://axe.hlab/tunnels/q1 \
             https://b.axe.hlab/b/{}/r.pdf?exp=1&sig=2 http://x/doc?path=c%2Fd.md card:4 https://x.io/y \
             run:bot/5, run:5",
            "b".repeat(64)
        );
        assert_eq!(
            ids(&cited(&text)),
            [
                "task:3089",
                "doc:harvis/docs/x.md",
                "bot:axe-os",
                "goal:grow",
                "service:feed",
                "tunnel:k3x9",
                "chat:3",
                &format!("blob:{SHA}"),
                "routine:25",
                "task:41",
                "routine:9",
                "doc:a/b.md",
                "goal:ship",
                "bot:tn-cos",
                "service:trader",
                "tunnel:q1",
                &format!("blob:{}", "b".repeat(64)),
                "doc:c/d.md",
                "run:bot/5",
            ]
        );
    }

    #[test]
    fn widget_refs_from_words_and_manifest_links() {
        let text = "pin widget:axe-pulse, http://axe.hlab/d/widgets/cost/manifest.json \
             /doc?path=widgets%2Fruns%2Fmanifest.json \
             http://axe.hlab/d/widgets/cost/manifest.json?version=abc1234 \
             http://axe.hlab/d/widgets/cost/index.js widget:axe.chat";
        assert_eq!(
            ids(&cited(text)),
            [
                "widget:axe-pulse",
                "widget:cost",
                "widget:runs",
                "doc:widgets/cost/manifest.json",
                "doc:widgets/cost/index.js",
            ]
        );
        assert_eq!(widget_manifest("pulse"), "widgets/pulse/manifest.json");
    }

    #[test]
    fn collect_puts_explicit_first_checks_them_and_caps() {
        let r = collect("task:2 and task:1", &["task:1".into(), "goal:3".into()]).unwrap();
        assert_eq!(ids(&r), ["task:1", "goal:3", "task:2"]);
        assert!(collect("", &["task:nope".into()]).is_err());
        let many: String = (1..=50).map(|n| format!("task:{n} ")).collect();
        assert_eq!(collect(&many, &[]).unwrap().len(), MESSAGE_CAP);
        let explicit: Vec<String> = (1..=33).map(|n| format!("task:{n}")).collect();
        assert!(collect("", &explicit).is_err());
    }

    #[test]
    fn stored_reads_objects_and_legacy_strings() {
        let v = json!([{"kind":"task","id":"1"}, "doc:a/b.md", "junk", 5]);
        assert_eq!(ids(&stored(&v)), ["task:1", "doc:a/b.md"]);
        let round = serde_json::to_value(collect("task:9", &[]).unwrap()).unwrap();
        assert_eq!(round, json!([{"kind":"task","id":"9"}]));
    }

    #[test]
    fn wake_suffix_names_refs_and_counts_the_rest() {
        assert_eq!(wake_suffix(&[]), "");
        assert_eq!(
            wake_suffix(&["task:1".into(), "doc:a/b".into()]),
            " (refs: task:1 doc:a/b)"
        );
        let many: Vec<String> = (1..=10).map(|n| format!("task:{n}")).collect();
        assert!(wake_suffix(&many).ends_with("task:8 +2 more)"));
    }

    #[test]
    fn doc_meta_reads_front_matter_then_heading() {
        let (t, d) = doc_meta("---\ntitle: \"T\"\ndescription: D here\n---\n# H\n");
        assert_eq!((t.as_deref(), d.as_deref()), (Some("T"), Some("D here")));
        let (t, d) = doc_meta("intro\n# Heading\n");
        assert_eq!((t.as_deref(), d), (Some("Heading"), None));
    }
}
