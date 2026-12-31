//! Bot operations (`bot.*`): lifecycle, settings & unified notes (`bot.set`),
//! wakes & runs, schedules, subscriptions, board, channels, and Telegram
//! actions.
use axe_core::{
    board, bot, bot_archive, bot_context, channel, channels, db, harness, iam, messaging,
    node_bind, remote, schedule, subscription, Connection,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Request, Route, ServiceError, Work};

const DEFAULT_RUNS_LIMIT: i64 = 50;
const MAX_RUNS_LIMIT: i64 = 500;
const PORTAL_CLIENT: &str = "axe_control_plane";

/// Only the owner sets repos, labels and placement. A bot may select its
/// own backup or, with `bot.runtime`, either runtime on the granted bot.
pub const EXEC_BOT_FIELDS: [&str; 8] = [
    "agent",
    "backup",
    "repos",
    "add_labels",
    "remove_labels",
    "node",
    // The allowed nodes (OD-1, G3): the owner's alone.
    "allow_nodes",
    "disallow_nodes",
];

/// A cross-bot PATCH can use `bot.runtime` without `bot.control` only
/// when no other setting changes. The CLI sends nulls, empty label lists
/// and `stop: false` for omitted flags. Fail closed on new fields.
pub(crate) fn runtime_only(req: &Request) -> bool {
    req.method == "PATCH"
        && (!req.body["agent"].is_null() || !req.body["backup"].is_null())
        && req.body.as_object().is_some_and(|body| {
            body.iter().all(|(key, value)| {
                value.is_null()
                    || match key.as_str() {
                        "agent" | "backup" | "why" | "actor" | "session" => true,
                        "add_labels" | "remove_labels" => {
                            value.as_array().is_some_and(Vec::is_empty)
                        }
                        "stop" => value == false,
                        _ => false,
                    }
            })
        })
}

fn bot_resource(req: &Request) -> String {
    format!("bot:{}", req.param("name"))
}

fn wake_resource(req: &Request) -> String {
    format!("wake:{}", req.param("id"))
}

fn work_bot(_: &Request) -> Work {
    Work::Bot
}

fn check_bot_exec_fields(
    conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
) -> anyhow::Result<Option<(String, String)>> {
    let name = req.param("name");
    let target = bot_resource(req);
    let mut fields: Vec<&str> = EXEC_BOT_FIELDS
        .into_iter()
        .filter(|f| match req.body.get(*f) {
            None | Some(Value::Null) => false,
            Some(Value::Array(a)) => !a.is_empty() || *f == "repos",
            Some(_) => true,
        })
        .collect();
    if fields.contains(&"agent") || fields.contains(&"backup") {
        let own = iam::acts_as(conn, ctx)?;
        let delegated = req.method == "PATCH"
            && own.is_some()
            && iam::check(conn, ctx, "bot.runtime", &target)?;
        fields.retain(|f| match *f {
            "agent" => !delegated,
            "backup" => !delegated && own.as_ref() != Some(&target),
            _ => true,
        });
    }
    if fields.is_empty() {
        return Ok(None);
    }
    let why = format!(
        "{} may not change bot {name}'s security settings ({}): only the owner can delegate runtime selection with bot.runtime or change repos, labels and nodes",
        ctx.principal, fields.join(", ")
    );
    Ok(Some((why, target)))
}

/// A bot's rename never changes who holds access to what
/// ([`iam::rename_access`]): that is the owner's to set.
fn check_rename(
    conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
) -> anyhow::Result<Option<(String, String)>> {
    let Some(to) = req.body.get("to").and_then(Value::as_str) else {
        return Ok(None);
    };
    let (from, to) = (bot_resource(req), format!("bot:{}", to.trim()));
    let changed = iam::rename_access(conn, &from, &to)?;
    Ok((!changed.is_empty()).then(|| {
        let why = format!(
            "{} may not rename {from} to {to}: access is by name, and the rename would change it ({}); ask the owner to rename it",
            ctx.principal,
            changed.join(", ")
        );
        (why, from.clone())
    }))
}

/// What the owner decides about a bot (its name, its retro settings) is no
/// node's to change, also with `bot.control` granted to it.
fn not_a_node(c: &Call, what: &str) -> Result<(), ServiceError> {
    if c.caller.node {
        return Err(ServiceError::forbidden(format!(
            "a node may not change a bot's {what}: the owner or the bot does"
        )));
    }
    Ok(())
}

fn check_channel_security(
    _conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
) -> anyhow::Result<Option<(String, String)>> {
    let name = req.param("name");
    let who = &ctx.principal;
    let owner_sets = "only the owner changes it (the portal, or the owner's own CLI)";
    let why = format!(
        "{who} may not change bot {name}'s channels: a bot's channels are security settings; {owner_sets}"
    );
    Ok(Some((why, format!("bot:{name}"))))
}

fn parse_i64(s: &str, label: &str) -> Result<i64, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid {label} {s:?}")))
}

fn limit_param(req: &Request, default: i64) -> Result<i64, ServiceError> {
    let n = match req.query("limit") {
        None => default,
        Some(s) => s
            .parse::<i64>()
            .map_err(|_| ServiceError::bad_request(format!("invalid limit {s:?}")))?,
    };
    Ok(n.clamp(1, MAX_RUNS_LIMIT))
}

pub fn redact_wakes(mut wakes: Vec<bot::Wake>) -> Vec<bot::Wake> {
    for w in &mut wakes {
        if w.actor == "owner" && w.client.as_deref() != Some(PORTAL_CLIENT) {
            w.body = String::new();
        }
        if let Some(m) = &mut w.message {
            if m.kind != "button" {
                m.text = String::new();
            }
            // What it answers was said in the same chat.
            m.reply_text = None;
            m.attachments = json!([]);
            if let Some(f) = m.flags.as_object_mut() {
                f.remove("transcript");
                f.remove("reply_quote");
            }
        }
    }
    wakes
}

fn edit_has_fields(e: &bot::Edit) -> bool {
    e.identity.is_some()
        || e.conduct.is_some()
        || e.nudge_after.is_some()
        || e.repos.is_some()
        || !e.add_labels.is_empty()
        || !e.remove_labels.is_empty()
        || e.retro.is_some()
        || e.owner_ref.is_some()
        || e.rotation.is_some()
        || e.agent.is_some()
        || e.backup.is_some()
        || e.max_concurrent_runs.is_some()
        || e.home_context.is_some()
        || e.node.is_some()
}

// ---------------------------------------------------------------------------
// Typed request bodies for CLI and callers.

/// `POST /api/bots` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Add {
    pub bot: bot::NewBot,
    #[serde(default)]
    pub owner_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// `PATCH /api/bots/{name}` body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Set {
    #[serde(flatten)]
    pub edit: bot::Edit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes_rev: Option<i64>,
    pub why: String,
}

/// `POST /api/bots/{name}/notes/append` and `notes/archive` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotesText {
    pub text: String,
}

/// `POST /api/bots/{name}/rename` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rename {
    pub to: String,
    pub why: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_ref: Option<String>,
}

/// `POST /api/bots/{name}/archive` and `unarchive` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Archive {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transfer_to: Option<String>,
}

/// `POST /api/bots/{name}/{pause,resume,stop,reset}` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StateChange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

/// `POST /api/bots/{name}/inbox` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Inbox {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<i64>,
    #[serde(default)]
    pub take: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_hook_active: Option<bool>,
}

/// `POST /api/bots/{name}/schedules` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleAdd {
    #[serde(flatten)]
    pub schedule: schedule::NewSchedule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    pub why: String,
}

/// `PATCH /api/bots/{name}/schedules/{sched}` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleSet {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, rename = "use", skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<String>>,
    pub why: String,
}

/// `POST /api/bots/{name}/schedules/{sched}/{pause,resume,remove}` and `DELETE` body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleChange {
    pub why: String,
}

/// `POST /api/bots/{name}/subscriptions` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscribe {
    #[serde(flatten)]
    pub change: subscription::Change,
    pub why: String,
}

/// `DELETE /api/bots/{name}/subscriptions` body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Unsubscribe {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine: Option<String>,
    pub why: String,
}

/// `POST /api/bots/{name}/board/items/{id}/{done,reopen}` and `DELETE` body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BoardState {
    #[serde(default)]
    pub why: String,
}

// ---------------------------------------------------------------------------
// Core bot ops.

pub static LIST: Op = Op {
    id: "bot.list",
    kind: OpKind::Read,
    summary: "List bots with wake-hold and Telegram channel status",
    http: Route {
        method: "GET",
        path: "/api/bots",
    },
    legacy: &[],
    cli: Some(["bot", "list"]),
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static ADD: Op = Op {
    id: "bot.add",
    kind: OpKind::Write,
    summary: "Create a new bot",
    http: Route {
        method: "POST",
        path: "/api/bots",
    },
    legacy: &[],
    cli: Some(["bot", "add"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: add,
};

pub static SHOW: Op = Op {
    id: "bot.show",
    kind: OpKind::Read,
    summary: "Show one bot and its wake-hold status",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}",
    },
    legacy: &[],
    cli: Some(["bot", "show"]),
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static SET: Op = Op {
    id: "bot.set",
    kind: OpKind::Write,
    summary: "Edit a bot's settings or replace its notes",
    http: Route {
        method: "PATCH",
        path: "/api/bots/{name}",
    },
    legacy: &[],
    cli: Some(["bot", "set"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: Some(check_bot_exec_fields),
    handler: set,
};

pub static NOTES_APPEND: Op = Op {
    id: "bot.notes_append",
    kind: OpKind::Write,
    summary: "Append lines to a bot's notes",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/notes/append",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: notes_append,
};

pub static NOTES_ARCHIVE: Op = Op {
    id: "bot.notes_archive",
    kind: OpKind::Write,
    summary: "Archive text into a bot's dated notes archive doc",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/notes/archive",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: notes_archive,
};

pub static CONTEXTS: Op = Op {
    id: "bot.contexts",
    kind: OpKind::Read,
    summary: "List a bot's conversation contexts",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/contexts",
    },
    legacy: &[],
    cli: Some(["bot", "contexts"]),
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: contexts,
};

pub static LOG: Op = Op {
    id: "bot.log",
    kind: OpKind::Read,
    summary: "Read a bot's event log",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/events",
    },
    legacy: &[],
    cli: Some(["bot", "log"]),
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: events,
};

pub static ACTIVITY: Op = Op {
    id: "bot.activity",
    kind: OpKind::Read,
    summary: "Read a bot's recent activity stream",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/activity",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: activity,
};

pub static RENAME: Op = Op {
    id: "bot.rename",
    kind: OpKind::Write,
    summary: "Rename a bot while preserving its data and reservations",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/rename",
    },
    legacy: &[],
    cli: Some(["bot", "rename"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: Some(check_rename),
    handler: rename,
};

pub static ARCHIVE: Op = Op {
    id: "bot.archive",
    kind: OpKind::Write,
    summary: "Archive a bot (optionally transferring open work)",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/archive",
    },
    legacy: &[],
    cli: Some(["bot", "archive"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: archive,
};

pub static UNARCHIVE: Op = Op {
    id: "bot.unarchive",
    kind: OpKind::Write,
    summary: "Unarchive a previously archived bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/unarchive",
    },
    legacy: &[],
    cli: Some(["bot", "unarchive"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: unarchive,
};

pub static PAUSE: Op = Op {
    id: "bot.pause",
    kind: OpKind::Write,
    summary: "Pause a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/pause",
    },
    legacy: &[],
    cli: Some(["bot", "pause"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: pause,
};

pub static RESUME: Op = Op {
    id: "bot.resume",
    kind: OpKind::Write,
    summary: "Resume a paused bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/resume",
    },
    legacy: &[],
    cli: Some(["bot", "resume"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: resume,
};

pub static STOP: Op = Op {
    id: "bot.stop",
    kind: OpKind::Write,
    summary: "Stop a bot's live run(s)",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/stop",
    },
    legacy: &[],
    cli: Some(["bot", "stop"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: stop,
};

pub static RESET: Op = Op {
    id: "bot.reset",
    kind: OpKind::Write,
    summary: "Reset a bot's session(s)",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/reset",
    },
    legacy: &[],
    cli: Some(["bot", "reset"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: reset,
};

pub static INBOX: Op = Op {
    id: "bot.inbox",
    kind: OpKind::Write,
    summary: "Peek or take pending wakes in a bot's inbox",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/inbox",
    },
    legacy: &[],
    cli: Some(["bot", "inbox"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: inbox,
};

// ---------------------------------------------------------------------------
// Wakes and runs.

pub static WAKES: Op = Op {
    id: "bot.wakes",
    kind: OpKind::Read,
    summary: "List a bot's queued and recent wakes",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/wakes",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: wakes,
};

pub static WAKE: Op = Op {
    id: "bot.wake",
    kind: OpKind::Write,
    summary: "Queue a wake for a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/wakes",
    },
    legacy: &[],
    cli: Some(["bot", "wake"]),
    perm: "bot.reach",
    resource_of: Some(bot_resource),
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: wake,
};

pub static WAKE_SET: Op = Op {
    id: "bot.wake_set",
    kind: OpKind::Write,
    summary: "Edit a queued wake",
    http: Route {
        method: "PATCH",
        path: "/api/bot-wakes/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(wake_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: wake_set,
};

pub static WAKE_RM: Op = Op {
    id: "bot.wake_rm",
    kind: OpKind::Destructive,
    summary: "Cancel a queued wake",
    http: Route {
        method: "DELETE",
        path: "/api/bot-wakes/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(wake_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: wake_rm,
};

pub static RUNS: Op = Op {
    id: "bot.runs",
    kind: OpKind::Read,
    summary: "List bot runs",
    http: Route {
        method: "GET",
        path: "/api/bot-runs",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: runs,
};

pub static RUN_SHOW: Op = Op {
    id: "bot.run_show",
    kind: OpKind::Read,
    summary: "Show one bot run",
    http: Route {
        method: "GET",
        path: "/api/bot-runs/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: run_show,
};

pub static RUN_LOG: Op = Op {
    id: "bot.run_log",
    kind: OpKind::Read,
    summary: "Read a bot run's log slice from its node",
    http: Route {
        method: "GET",
        path: "/api/bot-runs/{id}/log",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: run_log,
};

pub static RUN_META: Op = Op {
    id: "bot.run_meta",
    kind: OpKind::Read,
    summary: "Show a bot run's metadata and log file info",
    http: Route {
        method: "GET",
        path: "/api/bot-runs/{id}/meta",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: run_meta,
};

// ---------------------------------------------------------------------------
// Schedules.

pub static SCHEDULES: Op = Op {
    id: "bot.schedules",
    kind: OpKind::Read,
    summary: "List a bot's schedules",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/schedules",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: schedules,
};

pub static SCHEDULE_ADD: Op = Op {
    id: "bot.schedule_add",
    kind: OpKind::Write,
    summary: "Add a schedule to a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/schedules",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: schedule_add,
};

pub static SCHEDULE_SET: Op = Op {
    id: "bot.schedule_set",
    kind: OpKind::Write,
    summary: "Edit a bot schedule's goal or runtime uses",
    http: Route {
        method: "PATCH",
        path: "/api/bots/{name}/schedules/{sched}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: schedule_set,
};

pub static SCHEDULE_PAUSE: Op = Op {
    id: "bot.schedule_pause",
    kind: OpKind::Write,
    summary: "Pause a bot schedule",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/schedules/{sched}/pause",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: schedule_pause,
};

pub static SCHEDULE_RESUME: Op = Op {
    id: "bot.schedule_resume",
    kind: OpKind::Write,
    summary: "Resume a bot schedule",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/schedules/{sched}/resume",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: schedule_resume,
};

pub static SCHEDULE_RM: Op = Op {
    id: "bot.schedule_rm",
    kind: OpKind::Destructive,
    summary: "Remove a bot schedule",
    http: Route {
        method: "DELETE",
        path: "/api/bots/{name}/schedules/{sched}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: schedule_rm,
};

// ---------------------------------------------------------------------------
// Subscriptions.

pub static SUBSCRIPTIONS: Op = Op {
    id: "bot.subscriptions",
    kind: OpKind::Read,
    summary: "List a bot's event subscriptions",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/subscriptions",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: subscriptions,
};

pub static SUBSCRIBE: Op = Op {
    id: "bot.subscribe",
    kind: OpKind::Write,
    summary: "Subscribe a bot to task, label, service or routine events",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/subscriptions",
    },
    legacy: &[],
    cli: Some(["bot", "subscribe"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: subscribe,
};

pub static UNSUBSCRIBE: Op = Op {
    id: "bot.unsubscribe",
    kind: OpKind::Destructive,
    summary: "Remove a bot's event subscription or task watch",
    http: Route {
        method: "DELETE",
        path: "/api/bots/{name}/subscriptions",
    },
    legacy: &[],
    cli: Some(["bot", "unsubscribe"]),
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: unsubscribe,
};

// ---------------------------------------------------------------------------
// Board.

pub static BOARD: Op = Op {
    id: "bot.board",
    kind: OpKind::Read,
    summary: "Read a bot's board view",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/board",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: board_show,
};

pub static BOARD_ITEMS: Op = Op {
    id: "bot.board_items",
    kind: OpKind::Read,
    summary: "List a bot's board items",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/board/items",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: board_items,
};

pub static BOARD_ADD: Op = Op {
    id: "bot.board_add",
    kind: OpKind::Write,
    summary: "Add an item to a bot's board",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/board/items",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_add,
};

pub static BOARD_SET: Op = Op {
    id: "bot.board_set",
    kind: OpKind::Write,
    summary: "Edit an item on a bot's board",
    http: Route {
        method: "PATCH",
        path: "/api/bots/{name}/board/items/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_set,
};

pub static BOARD_DONE: Op = Op {
    id: "bot.board_done",
    kind: OpKind::Write,
    summary: "Mark a bot board item done",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/board/items/{id}/done",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_done,
};

pub static BOARD_REOPEN: Op = Op {
    id: "bot.board_reopen",
    kind: OpKind::Write,
    summary: "Reopen a bot board item",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/board/items/{id}/reopen",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_reopen,
};

pub static BOARD_DROP: Op = Op {
    id: "bot.board_drop",
    kind: OpKind::Destructive,
    summary: "Drop a bot board item",
    http: Route {
        method: "DELETE",
        path: "/api/bots/{name}/board/items/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_drop,
};

pub static BOARD_PARK: Op = Op {
    id: "bot.board_park",
    kind: OpKind::Write,
    summary: "Park a card onto a bot's board",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/board/park",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_park,
};

pub static BOARD_VIEWS: Op = Op {
    id: "bot.board_views",
    kind: OpKind::Read,
    summary: "List a bot's pinned board views",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/board/views",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: board_views,
};

pub static BOARD_VIEW_SET: Op = Op {
    id: "bot.board_view_set",
    kind: OpKind::Write,
    summary: "Configure a bot's pinned board view in a channel chat",
    http: Route {
        method: "PUT",
        path: "/api/bots/{name}/board/views/{channel}/{chat}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: board_view_set,
};

// ---------------------------------------------------------------------------
// Channels.

pub static CHANNELS: Op = Op {
    id: "bot.channels",
    kind: OpKind::Read,
    summary: "List all configured bot channels",
    http: Route {
        method: "GET",
        path: "/api/channels",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: channels_list_all,
};

pub static CHANNEL_LIST: Op = Op {
    id: "bot.channel_list",
    kind: OpKind::Read,
    summary: "List channels configured for one bot",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/channels",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: channel_list,
};

pub static CHANNEL_EVENTS: Op = Op {
    id: "bot.channel_events",
    kind: OpKind::Read,
    summary: "Read recent events for a bot's channel",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/channels/{kind}/events",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: channel_events,
};

pub static CHANNEL_CONNECT: Op = Op {
    id: "bot.channel_connect",
    kind: OpKind::Write,
    summary: "Connect or replace a bot's channel",
    http: Route {
        method: "PUT",
        path: "/api/bots/{name}/channels/{kind}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: Some(check_channel_security),
    handler: channel_connect,
};

pub static CHANNEL_SET: Op = Op {
    id: "bot.channel_set",
    kind: OpKind::Write,
    summary: "Update a bot channel's state, options or token",
    http: Route {
        method: "PATCH",
        path: "/api/bots/{name}/channels/{kind}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: Some(check_channel_security),
    handler: channel_set,
};

pub static CHANNEL_PAIR: Op = Op {
    id: "bot.channel_pair",
    kind: OpKind::Write,
    summary: "Restart owner pairing for a bot's channel",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/channels/{kind}/pair",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: Some(check_channel_security),
    handler: channel_pair,
};

pub static CHANNEL_RM: Op = Op {
    id: "bot.channel_rm",
    kind: OpKind::Destructive,
    summary: "Disconnect and remove a bot's channel",
    http: Route {
        method: "DELETE",
        path: "/api/bots/{name}/channels/{kind}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: Some(check_channel_security),
    handler: channel_rm,
};

// ---------------------------------------------------------------------------
// Telegram JSON actions (`send-file` stays an explicit binary HTTP adapter).

pub static TG_HISTORY: Op = Op {
    id: "bot.tg_history",
    kind: OpKind::Read,
    summary: "Read a bot's stored Telegram message history",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/tg/history",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: tg_history,
};

pub static TG_SEND: Op = Op {
    id: "bot.tg_send",
    kind: OpKind::Write,
    summary: "Send a Telegram message as a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/send",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_send,
};

pub static TG_SEND_SEALED: Op = Op {
    id: "bot.tg_send_sealed",
    kind: OpKind::Write,
    summary: "Send a sealed message button to the owner on Telegram",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/send-sealed",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_send_sealed,
};

pub static TG_EDIT: Op = Op {
    id: "bot.tg_edit",
    kind: OpKind::Write,
    summary: "Edit a Telegram message sent by a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/edit",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_edit,
};

pub static TG_RETRO: Op = Op {
    id: "bot.tg_retro",
    kind: OpKind::Write,
    summary: "Send a bot's ask retro card to its configured destinations",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/retro",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_retro,
};

pub static TG_PIN: Op = Op {
    id: "bot.tg_pin",
    kind: OpKind::Write,
    summary: "Pin a Telegram message",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/pin",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_pin,
};

pub static TG_UNPIN: Op = Op {
    id: "bot.tg_unpin",
    kind: OpKind::Write,
    summary: "Unpin a Telegram message",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/unpin",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_unpin,
};

pub static TG_REACT: Op = Op {
    id: "bot.tg_react",
    kind: OpKind::Write,
    summary: "React to a Telegram message",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/react",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_react,
};

pub static TG_DELETE: Op = Op {
    id: "bot.tg_delete",
    kind: OpKind::Write,
    summary: "Delete a Telegram message",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/delete",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_delete,
};

pub static TG_TYPING: Op = Op {
    id: "bot.tg_typing",
    kind: OpKind::Write,
    summary: "Send a typing chat action on Telegram",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/tg/typing",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: Some(bot_resource),
    class: Some(Class::Work),
    work_of: Some(work_bot),
    security_check: None,
    handler: tg_typing,
};

// ---------------------------------------------------------------------------
// Handlers.

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let labels = db::label_filter(c.req.query("label"))?;
    let (mut list, chs) = {
        let conn = c.host.conn(true);
        (bot::list(&conn)?, channels::list(&conn)?)
    };
    list.retain(|b| bot::matches(b, &labels, c.req.query("repo")));
    let bots: Vec<_> = list
        .iter()
        .map(|b| {
            let mut v = bot::summary(b);
            v["wake_hold"] = json!(c.host.bot_wake_hold(b));
            v["telegram"] = chs
                .iter()
                .find(|ch| ch.bot == b.name && ch.kind == channels::TELEGRAM)
                .map_or(
                    json!(null),
                    |ch| json!({"state": ch.state, "username": ch.username, "ops": ch.ops}),
                );
            v
        })
        .collect();
    Reply::ok(bots)
}

fn add(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        bot: bot::NewBot,
        #[serde(default)]
        owner_only: bool,
        #[serde(default)]
        node: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let now = remote::epoch();
    let b: Body = serde_json::from_value(c.req.body.clone())
        .map_err(|e| ServiceError::bad_request(format!("{e}")))?;
    let node = node_bind::place(&c.host.conn(true), b.node.as_deref())?;
    let agent = b.bot.agent.as_deref().unwrap_or(harness::DEFAULT_AGENT);
    c.host
        .bot_runtime_ok(&node, agent)
        .map_err(|e| ServiceError::new(e.status, format!("bot {}: {}", b.bot.name, e.message)))?;
    let actor = c.caller.writer(b.who.actor, b.who.session);
    let created = bot::create_on(
        &mut c.host.conn(false),
        &actor,
        &b.bot,
        b.node.as_deref(),
        now,
    )?;
    if !b.owner_only {
        iam::grant(
            &c.host.conn(false),
            &c.caller.iam_ctx,
            &c.caller.by,
            iam::LOCAL_BOTS,
            false,
            "bot.reach",
            &format!("bot:{}", created.name),
            Some("bot add: local bots reach it by default"),
            now,
        )?;
    }
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::with(201, created)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let bot = bot::get(&c.host.conn(true), name)?;
    let wake_hold = c.host.bot_wake_hold(&bot);
    Reply::ok(bot::Detail { bot, wake_hold })
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        edit: bot::Edit,
        #[serde(default)]
        notes: Option<String>,
        #[serde(default)]
        notes_rev: Option<i64>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    if b.edit.retro.is_some() {
        not_a_node(c, "retro settings")?;
    }
    let mut actor = c.caller.writer(b.who.actor, b.who.session);
    if b.edit.agent.is_some() || b.edit.backup.is_some() {
        let owner = c.caller.acts_as(&c.host.conn(true))?;
        if let Some(owner) = owner {
            let node = node_bind::bot_node(&c.host.conn(true), name)?;
            let primary = b.edit.agent.as_deref().map(str::trim);
            let backup = b
                .edit
                .backup
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "none");
            for runtime in primary.into_iter().chain(backup) {
                c.host.bot_selected_runtime_ok(&owner, &node, runtime)?;
            }
            // A task run exercises its owning bot's grant. Attribute the
            // runtime events to that bot, keeping the run's session.
            actor.name = owner;
        }
    }
    if let Some(notes) = &b.notes {
        let updated = bot::set_notes_at(
            &mut c.host.conn(false),
            &actor,
            name,
            notes,
            &b.why,
            b.notes_rev,
        )?;
        if edit_has_fields(&b.edit) {
            let out = c.host.bot_edit(&actor, name, &b.edit, &b.why)?;
            return Reply::ok(out);
        }
        c.host
            .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
        return Reply::ok(updated);
    }
    let out = c.host.bot_edit(&actor, name, &b.edit, &b.why)?;
    Reply::ok(out)
}

fn notes_append(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        text: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = bot::append_notes(&mut c.host.conn(false), &actor, name, &b.text)?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(out)
}

fn notes_archive(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        text: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let b_row = bot::get(&c.host.conn(true), name)?;
    crate::doc_ops::may_change(
        c,
        &bot::notes_archive_path(&b_row),
        Some(&axe_core::doc::Body::Doc(String::new())),
        false,
    )?;
    let out = c.host.bot_archive_notes(&b_row, &actor.name, &b.text)?;
    Reply::with(201, out)
}

fn contexts(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let conn = c.host.conn(true);
    Reply::ok(bot_context::list(&conn, name)?)
}

fn events(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let lim = limit_param(c.req, DEFAULT_RUNS_LIMIT)?;
    let conn = c.host.conn(true);
    Reply::ok(bot::events(&conn, name, lim)?)
}

fn activity(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let lim = limit_param(c.req, MAX_RUNS_LIMIT)?;
    let conn = c.host.conn(true);
    Reply::ok(bot::activity(&conn, name, lim)?)
}

fn rename(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        to: String,
        why: String,
        owner_ref: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    not_a_node(c, "name")?;
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let (renamed, moved) = bot::rename(
        &mut c.host.conn(false),
        &actor,
        name,
        b.to.trim(),
        &b.why,
        b.owner_ref.as_deref(),
    )?;
    let out = c.host.bot_renamed(&actor, renamed, moved);
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(out)
}

fn archive_change(c: &Call, do_archive: bool) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(default)]
        transfer_to: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let tunnels = c.host.service_tunnels();
    let change = if do_archive {
        bot_archive::archive(
            &mut c.host.conn(false),
            &actor,
            name,
            b.transfer_to.as_deref(),
            tunnels.as_ref(),
        )?
    } else {
        if b.transfer_to.is_some() {
            return Err(ServiceError::bad_request("transfer_to is for archive only"));
        }
        bot_archive::unarchive(&mut c.host.conn(false), &actor, name, tunnels.as_ref())?
    };
    c.host.bot_archived(&change.bot);
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(change)
}

fn archive(c: &Call) -> Result<Reply, ServiceError> {
    archive_change(c, true)
}

fn unarchive(c: &Call) -> Result<Reply, ServiceError> {
    archive_change(c, false)
}

fn state_change(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        context: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = c
        .host
        .bot_change_in(&actor, name, action, b.context.as_deref())?;
    Reply::ok(out)
}

fn pause(c: &Call) -> Result<Reply, ServiceError> {
    state_change(c, "pause")
}

fn resume(c: &Call) -> Result<Reply, ServiceError> {
    state_change(c, "resume")
}

fn stop(c: &Call) -> Result<Reply, ServiceError> {
    state_change(c, "stop")
}

fn reset(c: &Call) -> Result<Reply, ServiceError> {
    state_change(c, "reset")
}

fn inbox(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        run: Option<i64>,
        #[serde(default)]
        take: bool,
        hook: Option<String>,
        stop_hook_active: Option<bool>,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    if let Some(h) = &b.hook {
        if !bot::HOOKS.contains(&h.as_str()) {
            return Err(ServiceError::bad_request(
                "hook must be pre-tool, post-tool or stop",
            ));
        }
    }
    let take = b.take || b.hook.is_some();
    if take {
        c.caller.take_ok(name, b.run)?;
    }
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = bot::inbox(
        &mut c.host.conn(false),
        &actor,
        name,
        b.run,
        take,
        b.hook.as_deref(),
        b.stop_hook_active,
        now,
    )?;
    if take {
        c.host
            .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    }
    if let Some(run) = b.run.filter(|_| take && !out.wakes.is_empty()) {
        let taken: Vec<i64> = out.wakes.iter().map(|w| w.id).collect();
        let reads = messaging::run_reads(&c.host.conn(false), run, Some(&taken));
        let sink = c.host.chat_sink();
        // The wakes are the run's by now: it must hear of them all the same.
        match reads {
            Ok(reads) => reads.into_iter().for_each(|ev| sink.emit(ev)),
            Err(e) => axe_core::warn!("bot run {run}: read positions not announced: {e:#}"),
        }
    }
    Reply::ok(out)
}

fn wakes(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let lim = limit_param(c.req, DEFAULT_RUNS_LIMIT)?;
    let conn = c.host.conn(true);
    let list = bot::wakes_in(
        &conn,
        name,
        c.req.flag("undelivered"),
        c.req.query("context").filter(|x| !x.is_empty()),
        lim,
    )?;
    Reply::ok(redact_wakes(list))
}

fn wake(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        wake: bot::WakeRequest,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.writer(b.who.actor, b.who.session);
    let alert = crate::node_access::disk_alert_wake(c, name, now)?;
    let mut conn = c.host.conn(false);
    let (id, due_at) = match alert {
        Some((key, note)) => bot::add_wake(&mut conn, &actor, name, now, &note, Some(&key), now)?,
        None => bot::request_wake(&mut conn, &actor, name, &b.wake, now)?,
    };
    drop(conn);
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    let mut reply = json!({"wake": id, "due_at": due_at});
    if let Some(n) = &b.wake.node {
        // Its stored form (`node:<id>`): a client sees the server took it.
        reply["node"] = json!(axe_core::node_bind::parse(n)?);
    }
    Reply::with(201, reply)
}

fn wake_set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        edit: bot::WakeEdit,
        #[serde(flatten)]
        who: Who,
    }
    let id = parse_i64(c.req.param("id"), "wake id")?;
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = bot::edit_wake(&mut c.host.conn(false), &actor, id, &b.edit, now)?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(out)
}

fn wake_rm(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_i64(c.req.param("id"), "wake id")?;
    let actor = c.actor()?;
    let out = bot::cancel_wake(&mut c.host.conn(false), &actor, id)?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(out)
}

fn runs(c: &Call) -> Result<Reply, ServiceError> {
    c.req.only_query(crate::catalog::query_params_of(&RUNS))?;
    let window = crate::run_ops::run_window(c.req)?;
    let lim = limit_param(c.req, DEFAULT_RUNS_LIMIT)?;
    let conn = c.host.conn(true);
    Reply::ok(bot::runs_in(
        &conn,
        c.req.query("bot"),
        c.req.flag("live"),
        c.req.query("context").filter(|x| !x.is_empty()),
        window,
        lim,
    )?)
}

fn run_show(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_i64(c.req.param("id"), "run id")?;
    let conn = c.host.conn(true);
    Reply::ok(bot::get_run(&conn, id)?)
}

fn run_log(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_i64(c.req.param("id"), "run id")?;
    let out = c.host.bot_run_log(id, &c.req.query)?;
    Reply::ok(out)
}

fn run_meta(c: &Call) -> Result<Reply, ServiceError> {
    let id = parse_i64(c.req.param("id"), "run id")?;
    let out = c.host.bot_run_meta(id)?;
    Reply::ok(out)
}

fn schedules(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let conn = c.host.conn(true);
    Reply::ok(schedule::list(&conn, name)?)
}

fn schedule_add(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        schedule: schedule::NewSchedule,
        goal: Option<String>,
        context: Option<String>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = schedule::add_in(
        &mut c.host.conn(false),
        &actor,
        name,
        &b.schedule,
        b.goal.as_deref(),
        b.context.as_deref(),
        &b.why,
        now,
    )?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::with(201, out)
}

fn schedule_set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        goal: Option<String>,
        #[serde(rename = "use")]
        uses: Option<Vec<String>>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let sched = c.req.param("sched");
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    if b.goal.is_none() && b.uses.is_none() {
        return Err(ServiceError::bad_request(
            "nothing to change: give goal or use",
        ));
    }
    let mut s = None;
    if let Some(goal) = &b.goal {
        s = Some(schedule::set_goal(
            &mut c.host.conn(false),
            &actor,
            name,
            sched,
            goal,
            &b.why,
            now,
        )?);
    }
    if let Some(uses) = &b.uses {
        s = Some(schedule::set_uses(
            &mut c.host.conn(false),
            &actor,
            name,
            sched,
            uses,
            &b.why,
            now,
        )?);
    }
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(s)
}

fn schedule_action(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let sched = c.req.param("sched");
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    schedule::change(
        &mut c.host.conn(false),
        &actor,
        name,
        sched,
        action,
        &b.why,
        now,
    )?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(json!({"schedule": sched, "action": action}))
}

fn schedule_pause(c: &Call) -> Result<Reply, ServiceError> {
    schedule_action(c, "pause")
}

fn schedule_resume(c: &Call) -> Result<Reply, ServiceError> {
    schedule_action(c, "resume")
}

fn schedule_rm(c: &Call) -> Result<Reply, ServiceError> {
    schedule_action(c, "remove")
}

fn subscriptions(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let conn = c.host.conn(true);
    Reply::ok(subscription::list(&conn, name)?)
}

fn subscribe(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        change: subscription::Change,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let now = remote::epoch();
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let out = subscription::subscribe(
        &mut c.host.conn(false),
        &actor,
        name,
        &b.change,
        &b.why,
        now,
    )?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(out)
}

fn unsubscribe(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        label: Option<String>,
        #[serde(default)]
        all: bool,
        task: Option<i64>,
        service: Option<String>,
        routine: Option<String>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let target = match (&b.service, &b.routine) {
        (Some(s), _) => subscription::Target::Service(s),
        (_, Some(r)) => subscription::Target::Routine(r),
        _ if b.all => subscription::Target::All,
        _ => subscription::Target::Label(b.label.as_deref()),
    };
    match b.task {
        Some(task) => subscription::unwatch(&mut c.host.conn(false), &actor, name, task, &b.why)?,
        None => {
            subscription::unsubscribe_from(&mut c.host.conn(false), &actor, name, &target, &b.why)?
        }
    }
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Bots]));
    Reply::ok(json!({"removed": true}))
}

fn board_show(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let since = c
        .req
        .query("since")
        .map(|s| parse_i64(s, "since"))
        .transpose()?;
    Reply::ok(c.host.bot_board(name, since)?)
}

fn board_items(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    Reply::ok(c.host.bot_board_items(name)?)
}

fn board_add(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        who: Who,
        #[serde(flatten)]
        item: board::NewItem,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    Reply::with(201, c.host.bot_board_add(&actor, name, &b.item)?)
}

fn board_set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        who: Who,
        #[serde(flatten)]
        edit: board::ItemEdit,
    }
    let name = c.req.param("name");
    let id = parse_i64(c.req.param("id"), "board item id")?;
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    Reply::ok(c.host.bot_board_edit(&actor, name, id, &b.edit)?)
}

fn board_state_change(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        who: Who,
        #[serde(default)]
        why: String,
    }
    let name = c.req.param("name");
    let id = parse_i64(c.req.param("id"), "board item id")?;
    let b: Body = c.req.json()?;
    let actor = c.caller.writer(b.who.actor, b.who.session);
    Reply::ok(c.host.bot_board_state(&actor, name, id, action, &b.why)?)
}

fn board_done(c: &Call) -> Result<Reply, ServiceError> {
    board_state_change(c, "done")
}

fn board_reopen(c: &Call) -> Result<Reply, ServiceError> {
    board_state_change(c, "reopen")
}

fn board_drop(c: &Call) -> Result<Reply, ServiceError> {
    board_state_change(c, "drop")
}

fn board_park(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        who: Who,
        #[serde(flatten)]
        park: board::Park,
        #[serde(default)]
        wake: bool,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    let wake = b.wake || c.caller.portal_session;
    let actor = c.caller.writer(b.who.actor, b.who.session);
    Reply::with(201, c.host.bot_board_park(&actor, name, &b.park, wake)?)
}

fn board_views(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    Reply::ok(c.host.bot_board_views(name)?)
}

fn board_view_set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        who: Who,
        #[serde(default)]
        thread: i64,
        #[serde(flatten)]
        edit: board::ViewEdit,
    }
    let name = c.req.param("name");
    let ch = c.req.param("channel");
    let chat_s = c.req.param("chat");
    let chat: i64 = chat_s
        .parse()
        .map_err(|_| ServiceError::bad_request(format!("chat {chat_s:?} is not a chat id")))?;
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    Reply::ok(
        c.host
            .bot_board_view_set(&actor, name, ch, chat, b.thread, &b.edit)?,
    )
}

fn channel_view(c: &Call, ch: channels::Channel) -> channels::View {
    let running = c.host.bot_channel_running(ch.id);
    channels::View::new(ch, running)
}

fn channels_list_all(c: &Call) -> Result<Reply, ServiceError> {
    let list = channels::list(&c.host.conn(true))?;
    let out: Vec<_> = list.into_iter().map(|ch| channel_view(c, ch)).collect();
    Reply::ok(json!({"channels": out}))
}

fn channel_list(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let list = {
        let conn = c.host.conn(true);
        bot::get(&conn, name).map_err(|e| ServiceError::not_found(format!("{e:#}")))?;
        channels::list(&conn)?
    };
    let out: Vec<_> = list
        .into_iter()
        .filter(|ch| ch.bot == name)
        .map(|ch| channel_view(c, ch))
        .collect();
    Reply::ok(json!({"channels": out}))
}

fn channel_events(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let kind = c.req.param("kind");
    channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let conn = c.host.conn(true);
    let ch = channels::for_bot(&conn, name, kind)?
        .ok_or_else(|| ServiceError::not_found(format!("bot {name} has no {kind} channel")))?;
    let limit = c
        .req
        .query("limit")
        .and_then(|l| l.parse().ok())
        .unwrap_or(50);
    Reply::ok(json!({"events": channels::events(&conn, ch.id, limit)?}))
}

fn channel_connect(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let kind = c.req.param("kind");
    channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let actor = c.writer()?;
    c.host
        .bot_channel_connect(name, kind, c.req.body.clone(), actor)
}

fn channel_set(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let kind = c.req.param("kind");
    channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let actor = c.writer()?;
    c.host
        .bot_channel_set(name, kind, c.req.body.clone(), actor)
}

fn channel_pair(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let kind = c.req.param("kind");
    channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let actor = c.writer()?;
    c.host.bot_channel_pair(name, kind, actor)
}

fn channel_rm(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let kind = c.req.param("kind");
    channels::check_kind(kind).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let actor = c.writer()?;
    c.host.bot_channel_rm(name, kind, actor)
}

fn tg_history(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let before = c
        .req
        .query("before")
        .map(|s| parse_i64(s, "before"))
        .transpose()?;
    let lim = limit_param(c.req, DEFAULT_RUNS_LIMIT)?;
    let conn = c.host.conn(true);
    Reply::ok(channel::history(
        &conn,
        name,
        lim,
        before,
        c.req.query("search"),
    )?)
}

fn tg_call(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    Reply::ok(c.host.bot_tg_action(name, action, c.req.body.clone())?)
}

fn tg_send(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "send")
}
fn tg_send_sealed(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "send-sealed")
}
fn tg_edit(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "edit")
}
fn tg_retro(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "retro")
}
fn tg_pin(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "pin")
}
fn tg_unpin(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "unpin")
}
fn tg_react(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "react")
}
fn tg_delete(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "delete")
}
fn tg_typing(c: &Call) -> Result<Reply, ServiceError> {
    tg_call(c, "typing")
}
