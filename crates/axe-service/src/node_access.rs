//! What a node credential reaches outside the node protocol: the calls a
//! node makes for its runs and its housekeeping, each on its own work only
//! (`axe_core::node_work`). `roles/node.default` holds none of these
//! permissions, so an operation this list does not name is refused. A
//! permission the owner grants a node principal outright is checked as any
//! other principal's, before this list.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axe_core::node_work::NodeWork;
use axe_core::{doc, iam, Connection};
use serde_json::json;

use crate::op::Call;
use crate::{Caller, Host, Op, Request, ServiceError};

/// How an operation stands to the node that calls it.
pub(crate) enum NodeAccess {
    /// Its own work (or an answer its handler narrows to it).
    Own,
    /// Another's: whose (`bot:<name>`, `task:<id>`, `doc:<path>`, `repo:<name>`).
    NotOwn(String),
    /// No call of a node's.
    Unlisted,
}

/// The operations a node calls beyond its role, as [`check`] decides them.
pub(crate) const NODE_OPS: &[&str] = &[
    // Which node its key is (`node_link.rs`).
    "node.identity",
    // Its housekeeping (`housekeeping.rs`): where the tasks of its run
    // folders stand, and which session files are an axe run's (ids only).
    "task.states",
    "task.show",
    "task.log",
    "session.list",
    "bot.wake",
    // Its run folders (`context.rs`, `run_workspace.rs`).
    "doc.attachments",
    "doc.show",
    "repo.show",
];

/// Whether node `caller` may call `op`.
pub(crate) fn check(
    host: &dyn Host,
    caller: &Caller,
    op: &Op,
    req: &Request,
) -> anyhow::Result<NodeAccess> {
    if !NODE_OPS.contains(&op.id) {
        return Ok(NodeAccess::Unlisted);
    }
    let conn = host.conn(true);
    let work = NodeWork::of_key(&conn, caller.token_id)?;
    let (own, target) = match op.id {
        // `task.states` and `doc.attachments` answer with the node's own.
        "node.identity" | "session.list" | "task.states" | "doc.attachments" => {
            return Ok(NodeAccess::Own)
        }
        "task.show" | "task.log" => {
            let id = req.param("id");
            let own = match id.parse::<i64>() {
                Ok(id) => work.task(&conn, id)?,
                Err(_) => false,
            };
            (own, format!("task:{id}"))
        }
        "bot.wake" => {
            let bot = req.param("name");
            (disk_alert(req), format!("bot:{bot}"))
        }
        "repo.show" => {
            let repo = format!("repo:{}", req.param("name"));
            (work.scopes(&conn)?.contains(&repo), repo)
        }
        "doc.show" => {
            let scopes = work.scopes(&conn)?;
            drop(conn);
            let path = req.query("path").unwrap_or_default();
            let own = match doc::check_path(path) {
                // A node reads the doc as it stands, no older version.
                Ok(_) if req.query("version").is_some() => false,
                Ok(p) => host
                    .docs()
                    .attachments(None)?
                    .iter()
                    .any(|a| a.path == p && scopes.contains(&a.scope)),
                Err(_) => false,
            };
            (own, format!("doc:{path}"))
        }
        _ => return Ok(NodeAccess::Unlisted),
    };
    Ok(match own {
        true => NodeAccess::Own,
        false => NodeAccess::NotOwn(target),
    })
}

/// The work a node's answer is narrowed to; `None` for a caller that is not
/// a node, was granted `perm` outright, or is only audited.
pub(crate) fn limits(c: &Call, perm: &str) -> Result<Option<NodeWork>, ServiceError> {
    let Some(ctx) = c.caller.checked.as_ref().filter(|_| c.caller.node) else {
        return Ok(None);
    };
    let conn = c.host.conn(true);
    if !c.host.node_binding_enforced() || iam::check(&conn, ctx, perm, "*")? {
        return Ok(None);
    }
    Ok(Some(NodeWork::of_key(&conn, c.caller.token_id)?))
}

/// The key a node's housekeeping gives the wake that says its disk has kept
/// it from starting tasks (`housekeeping.rs`, `check_alert`).
const DISK_ALERT: &str = "housekeeping-disk-pause-";

/// Whether `req` is that wake, the only one a node sends. `[housekeeping.alert]
/// bot` may live on another node, so the bot reads the server's text
/// ([`disk_alert_wake`]).
fn disk_alert(req: &Request) -> bool {
    req.body["now"] == true
        && req.body["key"]
            .as_str()
            .and_then(|k| k.strip_prefix(DISK_ALERT))
            .is_some_and(|at| at.parse::<i64>().is_ok())
}

/// The key and note of a node's disk alert: the server's own words, at most
/// one an hour from each node to a bot. `None`: the caller is no node, or was
/// granted the bot, and the wake is stored as sent.
pub(crate) fn disk_alert_wake(
    c: &Call,
    bot: &str,
    now: i64,
) -> Result<Option<(String, String)>, ServiceError> {
    let Some(ctx) = c.caller.checked.as_ref().filter(|_| c.caller.node) else {
        return Ok(None);
    };
    if !disk_alert(c.req) {
        return Ok(None);
    }
    let conn = c.host.conn(true);
    if iam::check(&conn, ctx, crate::bot_ops::WAKE.perm, &format!("bot:{bot}"))? {
        return Ok(None);
    }
    if axe_core::bot::get(&conn, bot)?.archived {
        return Err(ServiceError::bad_request(format!(
            "bot {bot} is archived; unarchive it first"
        )));
    }
    let node = &ctx.principal;
    // A wake key holds 128 bytes.
    let id: String = node.chars().take(80).collect();
    Ok(Some((
        format!("housekeeping-disk-pause:{id}:{}", now / 3600),
        format!(
            "Housekeeping of {node}: task admission has been paused on disk for a while. \
             Short retention and cache trim are already running; see that node's journal."
        ),
    )))
}

/// A node asking for the same thing again is recorded at most this often.
const RECORD_EVERY: Duration = Duration::from_secs(3600);
static RECORDED: Mutex<Option<HashMap<(String, String), Instant>>> = Mutex::new(None);

/// And at most this many of its targets in that time.
const RECORD_MOST: usize = 200;

fn first(principal: &str, target: &str) -> bool {
    let mut seen = RECORDED.lock().unwrap_or_else(|e| e.into_inner());
    let seen = seen.get_or_insert_default();
    seen.retain(|_, at| at.elapsed() < RECORD_EVERY);
    let key = (principal.to_string(), target.to_string());
    if seen.contains_key(&key) {
        return false;
    }
    let targets = seen.keys().filter(|(p, _)| p == principal).count();
    if targets >= RECORD_MOST {
        return false;
    }
    if targets + 1 == RECORD_MOST {
        axe_core::warn!(
            "axe server: {principal} reached for {RECORD_MOST} things that are not its work \
             within an hour; more are not recorded"
        );
    }
    seen.insert(key, Instant::now());
    true
}

/// Records a node's call on work that is not its own (`deny`, or
/// `would_deny` with `[server] node_binding = "audit"`); whether it is refused.
pub(crate) fn refused(
    host: &dyn Host,
    caller: &Caller,
    req: &Request,
    target: &str,
    why: &str,
) -> bool {
    let enforce = host.node_binding_enforced();
    if first(&caller.by.actor, target) {
        let detail = json!({"principal": caller.by.actor, "method": req.method,
            "route": axe_core::metrics::route(&req.path), "class": "node",
            "mode": if enforce { "enforce" } else { "audit" }});
        let kind = if enforce { "deny" } else { "would_deny" };
        let now = axe_core::remote::epoch();
        if let Err(e) = iam::record(
            &host.conn(false),
            &caller.by,
            kind,
            target,
            &detail,
            Some(why),
            now,
        ) {
            axe_core::warn!("axe server: node {kind}: {e:#}");
        }
        if !enforce {
            axe_core::info!("axe server: node binding (audit): {why}");
        }
    }
    enforce
}

/// Whether node key row `token` may fetch the files of bot `bot`'s messages
/// (a voice note of a run it holds): a bot of its node.
pub fn node_reads_bot(conn: &Connection, token: Option<i64>, bot: &str) -> anyhow::Result<bool> {
    NodeWork::of_key(conn, token)?.bot(conn, bot)
}
