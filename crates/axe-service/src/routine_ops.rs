//! `routine`: task templates on a schedule (`axe_core::routine`).
use axe_core::routine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Request, Route, ServiceError, Work};

const PERM: &str = "routine.rw";

const fn read(
    id: &'static str,
    summary: &'static str,
    path: &'static str,
    legacy: &'static [Route],
    handler: fn(&Call) -> Result<Reply, ServiceError>,
    cli: [&'static str; 2],
) -> Op {
    Op {
        id,
        kind: OpKind::Read,
        summary,
        http: Route {
            method: "GET",
            path,
        },
        legacy,
        cli: Some(cli),
        perm: PERM,
        resource_of: None,
        class: None,
        work_of: None,
        security_check: None,
        handler,
    }
}

/// A change to routine `{id}` by `POST /api/routines/{id}/<verb>`.
const fn action(
    id: &'static str,
    summary: &'static str,
    path: &'static str,
    cli: [&'static str; 2],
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
        cli: Some(cli),
        perm: PERM,
        resource_of: None,
        class: Some(Class::Work),
        work_of: Some(routine_work),
        security_check: None,
        handler,
    }
}

pub static LIST: Op = read(
    "routine.list",
    "Every routine (`?owner=`, `?label=`, `?repo=`)",
    "/api/routines",
    &[],
    list,
    ["routine", "list"],
);

pub static SHOW: Op = read(
    "routine.show",
    "One routine: its template, schedule and state",
    "/api/routines/{id}",
    &[],
    show,
    ["routine", "show"],
);

pub static TASKS: Op = read(
    "routine.tasks",
    "The tasks a routine created, newest first (`?before=<task id>`)",
    "/api/routines/{id}/tasks",
    &[Route {
        method: "GET",
        path: "/api/routines/{id}/history",
    }],
    tasks,
    ["routine", "tasks"],
);

pub static LOG: Op = read(
    "routine.log",
    "A routine's events, newest first (`?before=<event id>`)",
    "/api/routines/{id}/events",
    &[],
    log,
    ["routine", "log"],
);

pub static ADD: Op = Op {
    id: "routine.add",
    kind: OpKind::Write,
    summary: "Create a routine from a complete template (`{\"template\"}`)",
    http: Route {
        method: "POST",
        path: "/api/routines",
    },
    legacy: &[],
    cli: Some(["routine", "add"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(|_| Work::NewRoutine),
    security_check: None,
    handler: save,
};

pub static SET: Op = Op {
    id: "routine.set",
    kind: OpKind::Write,
    summary: "Replace a routine's template (`{\"template\"}`)",
    http: Route {
        method: "PUT",
        path: "/api/routines/{id}",
    },
    legacy: &[],
    cli: Some(["routine", "set"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(routine_work),
    security_check: None,
    handler: save,
};

pub static PAUSE: Op = action(
    "routine.pause",
    "Stop creating tasks until resumed",
    "/api/routines/{id}/pause",
    ["routine", "pause"],
    |c| change(c, "pause"),
);

pub static RESUME: Op = action(
    "routine.resume",
    "Create tasks again after a pause",
    "/api/routines/{id}/resume",
    ["routine", "resume"],
    |c| change(c, "resume"),
);

pub static TRIGGER: Op = action(
    "routine.trigger",
    "Create its task now (`key`: a retry with the same key returns the same task); `{\"task_id\"}`",
    "/api/routines/{id}/trigger",
    ["routine", "trigger"],
    trigger,
);

pub static RM: Op = Op {
    id: "routine.rm",
    kind: OpKind::Destructive,
    summary: "Archive a routine: it creates no more tasks; its history stays",
    http: Route {
        method: "DELETE",
        path: "/api/routines/{id}",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/routines/{id}/archive",
    }],
    cli: Some(["routine", "rm"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(routine_work),
    security_check: None,
    handler: |c| change(c, "archive"),
};

fn routine_work(req: &Request) -> Work {
    Work::Routine(req.param("id").to_string())
}

/// `axe routine add` and `set`'s body: a complete template
/// (`routine::Template`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Save {
    pub template: Value,
}

/// `axe routine trigger`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Trigger {
    pub key: Option<String>,
}

fn routine_id(c: &Call) -> Result<i64, ServiceError> {
    let s = c.req.param("id");
    s.parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid task id {s:?}")))
}

/// The `before` cursor of a page (none: the newest).
fn before(c: &Call) -> Result<i64, ServiceError> {
    match c.req.query("before") {
        Some(b) => b
            .parse()
            .map_err(|e: std::num::ParseIntError| ServiceError::bad_request(e.to_string())),
        None => Ok(i64::MAX),
    }
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let labels = axe_core::db::label_filter(c.req.query("label"))?;
    let mut list = routine::list(&c.host.conn(true))?;
    list.retain(|r| r.matches(c.req.query("owner"), &labels, c.req.query("repo")));
    Reply::ok(list)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(routine::get(&c.host.conn(true), routine_id(c)?)?)
}

fn tasks(c: &Call) -> Result<Reply, ServiceError> {
    let before = before(c)?;
    Reply::ok(routine::history(
        &c.host.conn(true),
        routine_id(c)?,
        before,
    )?)
}

fn log(c: &Call) -> Result<Reply, ServiceError> {
    let before = before(c)?;
    Reply::ok(routine::events(&c.host.conn(true), routine_id(c)?, before)?)
}

/// `routine.add` (no `{id}`) and `routine.set`.
fn save(c: &Call) -> Result<Reply, ServiceError> {
    let b: Save = c.req.json()?;
    let template: routine::Template =
        serde_json::from_value(b.template).map_err(anyhow::Error::from)?;
    c.host.check_agent(template.agent.as_deref(), None)?;
    let id = match c.req.params.is_empty() {
        true => None,
        false => Some(routine_id(c)?),
    };
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    let id = routine::save(&mut conn, &actor, id, &template, routine::now())?;
    Reply::ok(routine::get(&conn, id)?)
}

/// A routine's state change (`pause`, `resume`, `archive`).
fn change(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    let id = routine_id(c)?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    routine::change(&mut conn, &actor, id, action, routine::now())?;
    Reply::ok(routine::get(&conn, id)?)
}

fn trigger(c: &Call) -> Result<Reply, ServiceError> {
    let id = routine_id(c)?;
    let b: Trigger = c.req.json()?;
    let key = b
        .key
        .ok_or_else(|| ServiceError::bad_request("manual trigger requires a retry key"))?;
    let actor = c.actor()?;
    let task = routine::trigger(&mut c.host.conn(false), &actor, id, &key)?;
    Reply::ok(json!({ "task_id": task }))
}
