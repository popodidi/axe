//! `goal`: outcomes bots pursue, with their budgets and trajectory
//! (`axe_core::goal`).
use axe_core::goal::{self, Edit, NewGoal};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Request, Route, ServiceError, Work};

const PERM: &str = "goal.rw";

/// The most events one `goal.log` page holds.
const MAX_LIMIT: i64 = 1000;

const fn read(
    id: &'static str,
    summary: &'static str,
    path: &'static str,
    cli: [&'static str; 2],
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
        cli: Some(cli),
        perm: PERM,
        resource_of: None,
        class: None,
        work_of: None,
        security_check: None,
        handler,
    }
}

/// A change to goal `{name}` by `POST /api/goals/{name}/<verb>`.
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
        work_of: Some(goal_work),
        security_check: None,
        handler,
    }
}

pub static LIST: Op = read(
    "goal.list",
    "Goals (`?bot=`, `?state=`, `?label=`)",
    "/api/goals",
    ["goal", "list"],
    list,
);

pub static SHOW: Op = read(
    "goal.show",
    "One goal with its bots, tasks, budget and recent events",
    "/api/goals/{name}",
    ["goal", "show"],
    show,
);

pub static LOG: Op = read(
    "goal.log",
    "A goal's events, newest first (`?limit=`, `?trajectory=1`)",
    "/api/goals/{name}/events",
    ["goal", "log"],
    log,
);

pub static ADD: Op = Op {
    id: "goal.add",
    kind: OpKind::Write,
    summary: "Propose a goal (`{\"goal\", \"owner_ref\"}`); 201",
    http: Route {
        method: "POST",
        path: "/api/goals",
    },
    legacy: &[],
    cli: Some(["goal", "add"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(|_| Work::NewGoal),
    security_check: None,
    handler: add,
};

pub static SET: Op = Op {
    id: "goal.set",
    kind: OpKind::Write,
    summary: "Edit a goal's intent, deadline, budgets or labels, with `why`",
    http: Route {
        method: "PATCH",
        path: "/api/goals/{name}",
    },
    legacy: &[],
    cli: Some(["goal", "set"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(goal_work),
    security_check: None,
    handler: set,
};

pub static ACTIVATE: Op = action(
    "goal.activate",
    "Activate a proposed or paused goal, with `why`",
    "/api/goals/{name}/activate",
    ["goal", "activate"],
    |c| state(c, "activate"),
);

pub static PAUSE: Op = action(
    "goal.pause",
    "Pause a goal, with `why`",
    "/api/goals/{name}/pause",
    ["goal", "pause"],
    |c| state(c, "pause"),
);

pub static RESUME: Op = action(
    "goal.resume",
    "Resume a paused goal, with `why`",
    "/api/goals/{name}/resume",
    ["goal", "resume"],
    |c| state(c, "resume"),
);

pub static DONE: Op = action(
    "goal.done",
    "Mark a goal done, with `why`",
    "/api/goals/{name}/done",
    ["goal", "done"],
    |c| state(c, "done"),
);

pub static RM: Op = Op {
    id: "goal.rm",
    kind: OpKind::Destructive,
    summary: "Drop a goal, with `why` (its history stays)",
    http: Route {
        method: "DELETE",
        path: "/api/goals/{name}",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/goals/{name}/drop",
    }],
    cli: Some(["goal", "rm"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(goal_work),
    security_check: None,
    handler: |c| state(c, "drop"),
};

pub static JOIN: Op = action(
    "goal.join",
    "Attach a bot (`bot`) to a goal, with `why`",
    "/api/goals/{name}/join",
    ["goal", "join"],
    |c| membership(c, "join"),
);

pub static LEAVE: Op = action(
    "goal.leave",
    "Detach a bot (`bot`) from a goal, with `why`",
    "/api/goals/{name}/leave",
    ["goal", "leave"],
    |c| membership(c, "leave"),
);

pub static RENAME: Op = action(
    "goal.rename",
    "Rename a goal (`to`), with `why`",
    "/api/goals/{name}/rename",
    ["goal", "rename"],
    rename,
);

pub static RECORD: Op = Op {
    id: "goal.record",
    kind: OpKind::Write,
    summary: "Record a trajectory event (`kind`, `body`, `task_id`); 201 with `{\"event\"}`",
    http: Route {
        method: "POST",
        path: "/api/goals/{name}/events",
    },
    legacy: &[],
    cli: Some(["goal", "record"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(goal_work),
    security_check: None,
    handler: record,
};

fn goal_work(req: &Request) -> Work {
    Work::Goal(req.param("name").to_string())
}

/// `axe goal add`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Add {
    pub goal: NewGoal,
    pub owner_ref: Option<String>,
}

/// `axe goal set`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Set {
    #[serde(flatten)]
    pub edit: Edit,
    pub why: String,
    pub owner_ref: Option<String>,
}

/// The body of a goal's state change or membership change: why, the owner
/// decision it cites, and (`join`, `leave`) the bot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Change {
    pub why: String,
    pub owner_ref: Option<String>,
    /// The bot to attach or detach (`join`, `leave`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
}

/// `axe goal rename`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Rename {
    pub to: String,
    pub why: String,
    pub owner_ref: Option<String>,
}

/// `axe goal record`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Record {
    pub kind: String,
    pub task_id: Option<i64>,
    pub body: String,
}

fn name<'c>(c: &'c Call) -> &'c str {
    c.req.param("name")
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let labels = axe_core::db::label_filter(c.req.query("label"))?;
    Reply::ok(goal::list_labeled(
        &c.host.conn(true),
        c.req.query("bot"),
        c.req.query("state"),
        &labels,
    )?)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(goal::detail(&c.host.conn(true), name(c))?)
}

fn log(c: &Call) -> Result<Reply, ServiceError> {
    let limit = match c.req.query("limit") {
        Some(l) => l
            .parse::<i64>()
            .map_err(|_| ServiceError::bad_request(format!("invalid limit {l:?}")))?,
        None => 50,
    }
    .clamp(1, MAX_LIMIT);
    Reply::ok(goal::events(
        &c.host.conn(true),
        name(c),
        limit,
        c.req.flag("trajectory"),
    )?)
}

fn add(c: &Call) -> Result<Reply, ServiceError> {
    // A client before v35 may send the goal's `project`: it joins its labels.
    let mut v = c.req.body.clone();
    if let Some(g) = v.get_mut("goal") {
        axe_core::db::fold_project(g);
    }
    let b: Add = serde_json::from_value(v)
        .map_err(|e| ServiceError::bad_request(format!("invalid JSON body: {e}")))?;
    let actor = c.actor()?;
    Reply::with(
        201,
        goal::propose(
            &mut c.host.conn(false),
            &actor,
            &b.goal,
            b.owner_ref.as_deref(),
            axe_core::remote::epoch(),
        )?,
    )
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    let b: Set = c.req.json()?;
    let actor = c.actor()?;
    Reply::ok(goal::edit(
        &mut c.host.conn(false),
        &actor,
        name(c),
        &b.edit,
        &b.why,
        b.owner_ref.as_deref(),
    )?)
}

/// A goal's state change (`activate`, `pause`, `resume`, `done`, `drop`).
fn state(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    let b: Change = c.req.json()?;
    let actor = c.actor()?;
    Reply::ok(goal::change(
        &mut c.host.conn(false),
        &actor,
        name(c),
        action,
        &b.why,
        b.owner_ref.as_deref(),
    )?)
}

fn membership(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    let b: Change = c.req.json()?;
    let bot = b
        .bot
        .as_deref()
        .ok_or_else(|| ServiceError::bad_request("bot is required"))?;
    let actor = c.actor()?;
    Reply::ok(goal::membership(
        &mut c.host.conn(false),
        &actor,
        name(c),
        action,
        bot,
        &b.why,
        b.owner_ref.as_deref(),
    )?)
}

fn rename(c: &Call) -> Result<Reply, ServiceError> {
    let b: Rename = c.req.json()?;
    let actor = c.actor()?;
    Reply::ok(goal::rename(
        &mut c.host.conn(false),
        &actor,
        name(c),
        b.to.trim(),
        &b.why,
        b.owner_ref.as_deref(),
    )?)
}

fn record(c: &Call) -> Result<Reply, ServiceError> {
    let b: Record = c.req.json()?;
    let actor = c.actor()?;
    let id = goal::record(
        &mut c.host.conn(false),
        &actor,
        name(c),
        &b.kind,
        b.task_id,
        &b.body,
    )?;
    Reply::with(201, json!({ "event": id }))
}
