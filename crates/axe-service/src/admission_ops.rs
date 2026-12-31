//! Admission operations (`admission.*`): inspect node admission state, hold
//! and release task admission, and record a lapsed hold from the node.
use axe_core::db::{self, Actor, Changes};
use axe_core::{admission, bot, remote};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

/// `POST /api/admission/hold` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hold {
    pub until: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub long: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
}

/// `POST /api/admission/lapsed` request body (sent by the node).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Lapsed {
    pub hold: admission::Hold,
    #[serde(default)]
    pub live_tasks: u64,
}

pub static SHOW: Op = Op {
    id: "admission.show",
    kind: OpKind::Read,
    summary: "Show whether the node admits new task sessions and any active hold",
    http: Route {
        method: "GET",
        path: "/api/admission",
    },
    legacy: &[],
    cli: Some(["admission", "show"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static HOLD: Op = Op {
    id: "admission.hold",
    kind: OpKind::Write,
    summary: "Hold new task admission until a time or duration",
    http: Route {
        method: "POST",
        path: "/api/admission/hold",
    },
    legacy: &[],
    cli: Some(["admission", "hold"]),
    perm: "admission.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: hold,
};

pub static RELEASE: Op = Op {
    id: "admission.release",
    kind: OpKind::Destructive,
    summary: "End the active admission hold now",
    http: Route {
        method: "DELETE",
        path: "/api/admission/hold",
    },
    legacy: &[],
    cli: Some(["admission", "release"]),
    perm: "admission.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: release,
};

pub static LAPSED: Op = Op {
    id: "admission.lapsed",
    kind: OpKind::Write,
    summary: "Notify the holder when an admission hold lapses (node)",
    http: Route {
        method: "POST",
        path: "/api/admission/lapsed",
    },
    legacy: &[],
    cli: None,
    perm: "dispatcher.report",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: lapsed,
};

fn show(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(c.host.admission_view())
}

fn hold(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        hold: Hold,
        #[serde(flatten)]
        who: Who,
    }
    let b: Body = c.req.json()?;
    let until = db::parse_wake(&b.hold.until)?;
    let at = time::OffsetDateTime::parse(&until, &time::format_description::well_known::Rfc3339)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let reason = b.hold.reason.filter(|r| !r.trim().is_empty());
    admission::check_window(
        time::OffsetDateTime::now_utc(),
        at,
        b.hold.long,
        reason.as_deref(),
    )?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let hold = admission::Hold {
        until,
        reason,
        set_at: Some(db::now()),
        set_by: Some(actor.name),
        task: b.hold.task,
    };
    let out = c
        .host
        .admission_job(json!({"kind": "admission_hold", "hold": hold}))?;
    Reply::ok(out)
}

fn release(c: &Call) -> Result<Reply, ServiceError> {
    let out = c.host.admission_job(json!({"kind": "admission_release"}))?;
    Reply::ok(out)
}

fn lapsed(c: &Call) -> Result<Reply, ServiceError> {
    let b: Lapsed = c.req.json()?;
    let h = &b.hold;
    let note = admission::lapse_note(h, b.live_tasks);
    axe_core::info!("axe server: {note}");
    let key = format!(
        "admission-lapsed:{}:{}",
        h.set_at.as_deref().unwrap_or(""),
        h.until
    );
    let actor = Actor::new("dispatcher");
    // A node tells who set a hold the server knows of; of any other, only
    // its own task or bot.
    let work = match crate::node_access::limits(c, "bot.control")? {
        Some(w) if admission::lapse_known(&c.host.conn(false), &w, &c.caller.by, h)? => None,
        w => w,
    };
    let task = match (h.task, &work) {
        (Some(id), Some(w)) if !w.task(&c.host.conn(true), id)? => None,
        (id, _) => id,
    };
    let mut told = Vec::new();
    if let Some(id) = task {
        let tell = || -> anyhow::Result<()> {
            let mut conn = c.host.conn(false);
            let t = db::get_task(&conn, id)?;
            if t.state == "pending" && t.not_before.is_some() {
                let ch = Changes {
                    state: Some("pending".into()),
                    note: Some(note.clone()),
                    not_before: Some("2000-01-01T00:00:00Z".into()),
                    ..Default::default()
                };
                db::set_task(&mut conn, &actor, id, &ch)?;
            } else {
                db::append(&mut conn, &actor, id, "note", &note)?;
            }
            Ok(())
        };
        match tell() {
            Ok(()) => told.push(format!("task {id}")),
            Err(e) => axe_core::warn!("axe server: lapsed hold: task {id}: {e:#}"),
        }
    }
    let bot_name = h.set_by.as_deref().and_then(|a| a.strip_prefix("bot:"));
    let bot_name = match (bot_name, &work) {
        (Some(b), Some(w)) if !w.bot(&c.host.conn(true), b)? => None,
        (b, _) => b,
    };
    if let Some(bot_name) = bot_name {
        let now = remote::epoch();
        match bot::add_wake(
            &mut c.host.conn(false),
            &actor,
            bot_name,
            now,
            &note,
            Some(&key),
            now,
        ) {
            Ok(_) => told.push(format!("bot:{bot_name}")),
            Err(e) => axe_core::warn!("axe server: lapsed hold: bot {bot_name}: {e:#}"),
        }
    }
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Node,
        axe_core::topic::Topic::Runtimes,
    ]));
    Reply::ok(json!({"ok": true, "told": told}))
}
