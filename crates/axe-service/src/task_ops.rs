//! `task`: the queue's work items (`axe_core::db`). The node's own claim
//! (`POST /api/claim`) and its protocol (`/api/dispatcher/*`) stay with the
//! server.
use axe_core::db::{self, Changes, Filter, ListShape, NewTask};
use axe_core::{remote, routine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Request, Route, ServiceError, Work};

const PERM: &str = "task.rw";

/// A read of the task noun.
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

/// A change to task `{id}` by `POST /api/tasks/{id}/<verb>`.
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
        work_of: Some(task_work),
        security_check: None,
        handler,
    }
}

pub static LIST: Op = read(
    "task.list",
    "Open tasks (`?state=`, `?label=`, `?owner=`, `?repo=`, `?node=`, `?all=1` with done; `?q=` searches id, title and spec; `?fields=list` leaves the specs out, `?fields=id` returns ids; `?since=` for the portal)",
    "/api/tasks",
    Some(["task", "list"]),
    list,
);

pub static SHOW: Op = read(
    "task.show",
    "One task",
    "/api/tasks/{id}",
    Some(["task", "show"]),
    show,
);

pub static STATES: Op = read(
    "task.states",
    "State, done time and last run of up to 500 tasks (`?ids=1,2`): `{\"tasks\", \"missing\"}`",
    "/api/tasks/states",
    None,
    states,
);

pub static LOG: Op = read(
    "task.log",
    "A task's events, oldest first (`?after=<event id>`: only later ones)",
    "/api/tasks/{id}/events",
    Some(["task", "log"]),
    log,
);

pub static ROUTINE: Op = read(
    "task.routine",
    "The routine that made a task, if any",
    "/api/tasks/{id}/routine",
    None,
    routine_of,
);

pub static ADD: Op = Op {
    id: "task.add",
    kind: OpKind::Write,
    summary: "Queue a task; 201 with `{\"id\", \"task\"}`",
    http: Route {
        method: "POST",
        path: "/api/tasks",
    },
    legacy: &[],
    cli: Some(["task", "add"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(|_| Work::NewTask),
    security_check: None,
    handler: add,
};

pub static SET: Op = Op {
    id: "task.set",
    kind: OpKind::Write,
    summary: "Change a task's fields or state; `{\"changed\", \"task\"}`",
    http: Route {
        method: "PATCH",
        path: "/api/tasks/{id}",
    },
    legacy: &[],
    cli: Some(["task", "set"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(task_work),
    security_check: None,
    handler: set,
};

pub static DONE: Op = action(
    "task.done",
    "Mark a task done, with a note (as `PATCH` with `state: done`)",
    "/api/tasks/{id}/done",
    ["task", "done"],
    done,
);

pub static NOTE: Op = action(
    "task.note",
    "Add a note; 201",
    "/api/tasks/{id}/notes",
    ["task", "note"],
    note,
);

pub static ARTIFACT: Op = action(
    "task.artifact",
    "Add an artifact; 201",
    "/api/tasks/{id}/artifacts",
    ["task", "artifact"],
    artifact,
);

pub static CLASSIFY: Op = action(
    "task.classify",
    "Classify an escalation, episode or workload",
    "/api/tasks/{id}/classify",
    ["task", "classify"],
    classify,
);

pub static PROTECT: Op = action(
    "task.protect",
    "Protect a task's run from a drain, or clear it",
    "/api/tasks/{id}/protect",
    ["task", "protect"],
    protect,
);

pub static WAIT: Op = action(
    "task.wait",
    "Wait on tasks or until a time",
    "/api/tasks/{id}/wait",
    ["task", "wait"],
    wait,
);

pub static ESCALATE: Op = action(
    "task.escalate",
    "Hold a task for a human",
    "/api/tasks/{id}/escalate",
    ["task", "escalate"],
    escalate,
);

pub static DEPS: Op = action(
    "task.deps",
    "Add or remove prerequisites",
    "/api/tasks/{id}/deps",
    ["task", "deps"],
    deps,
);

pub static APPROVE: Op = action(
    "task.approve",
    "Approve shipping a head; never from a node credential",
    "/api/tasks/{id}/approve",
    ["task", "approve"],
    approve,
);

pub static ABORT: Op = action(
    "task.abort",
    "Abort a task's run; 200 once confirmed, else 202",
    "/api/tasks/{id}/abort",
    ["task", "abort"],
    abort,
);

fn task_work(req: &Request) -> Work {
    Work::Task(req.param("id").to_string())
}

/// `axe task add`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Add {
    pub agent: Option<String>,
    pub title: String,
    #[serde(default)]
    pub detail: String,
    pub state: Option<String>,
    /// Prerequisite task ids, created atomically with the task.
    #[serde(default)]
    pub blocked_by: Vec<i64>,
    pub workload: Option<String>,
    /// Goal name to link the task to.
    pub goal: Option<String>,
    pub owner: Option<String>,
    /// The run workspace's repos; omitted, null or empty: none.
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    pub labels: Vec<String>,
    /// The task's `use` list (`HARNESS[:MODEL[:EFFORT]]` entries), the most
    /// specific input of the rule resolver.
    #[serde(rename = "use", default, skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<String>>,
    /// The node it must run on (`--node`): one of its owner's allowed nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// `axe task set`'s body: `None` keeps a field.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Set {
    #[serde(default)]
    pub reset_runs: bool,
    /// Clear the task's legacy agent/runtime pin (refused for live node claims).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clear_agent: bool,
    pub state: Option<String>,
    pub title: Option<String>,
    pub detail: Option<String>,
    pub note: Option<String>,
    pub not_before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalation_class: Option<String>,
    pub goal: Option<String>,
    /// New owner, or "none" to clear it.
    pub owner: Option<String>,
    /// Replaces the repo list.
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    pub add_labels: Vec<String>,
    #[serde(default)]
    pub remove_labels: Vec<String>,
    /// Replaces the task's `use` list (`HARNESS[:MODEL[:EFFORT]]` entries);
    /// `[]` clears it.
    #[serde(rename = "use", default, skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<String>>,
    /// The node it must run on before its first run (`--node`; `none`
    /// clears).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// `--unpin-node --reset-session` (together): leave its pinned node with
    /// a fresh session.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unpin_node: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reset_session: bool,
}

/// `axe task done`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Done {
    pub note: Option<String>,
}

/// `axe task note`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Note {
    pub body: String,
}

/// `axe task artifact`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Artifact {
    pub value: String,
}

/// `axe task classify`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Classify {
    pub escalation: Option<String>,
    pub episode: Option<i64>,
    pub workload: Option<String>,
}

/// `axe task protect`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Protect {
    #[serde(default)]
    pub clear: bool,
    pub note: Option<String>,
}

/// `axe task wait`'s body: `on` tasks, or `until` a time.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Wait {
    #[serde(default)]
    pub on: Vec<i64>,
    pub until: Option<String>,
    #[serde(default)]
    pub note: String,
}

/// `axe task escalate`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Escalate {
    pub blocked: String,
    pub resolver: String,
    pub resume: String,
    pub class: String,
}

/// `axe task deps`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Deps {
    #[serde(default)]
    pub add: Vec<i64>,
    #[serde(default)]
    pub remove: Vec<i64>,
}

/// `axe task approve`'s body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Approve {
    pub sha: String,
    pub scope: String,
    pub note: Option<String>,
    pub approval_ref: Option<String>,
}

/// `axe task abort`'s body: the run to abort.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Abort {
    pub run: i64,
}

fn task_id(c: &Call) -> Result<i64, ServiceError> {
    let s = c.req.param("id");
    s.parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid task id {s:?}")))
}

/// A body's `use` entries, parsed as `--use` takes them and checked to save.
fn uses_of(entries: Option<&[String]>) -> Result<Option<Vec<axe_core::rule::Use>>, ServiceError> {
    Ok(entries.map(axe_core::rule::checked_uses).transpose()?)
}

/// The task after a change, as `{"task": ...}` with `extra` fields first.
fn with_task(
    conn: &axe_core::Connection,
    id: i64,
    mut extra: Value,
) -> Result<Value, ServiceError> {
    extra["task"] = json!(db::get_task(conn, id)?);
    Ok(extra)
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let q = |k| c.req.query(k);
    let state = q("state");
    if let Some(s) = state {
        db::validate_state(s)?;
    }
    let labels = db::label_filter(q("label"))?;
    // `node`: an id or `node:<id>`, matched against the pinned, else
    // requested, node.
    let node = q("node")
        .map(axe_core::node_bind::parse)
        .transpose()
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let filter = Filter {
        state,
        include_done: c.req.flag("all"),
        labels: &labels,
        owner: q("owner"),
        repo: q("repo"),
        node: node.as_deref(),
    };
    // `fields` picks the shapes without specs (task 3549); without it the
    // full array scripts read. `q` works with each.
    let fields = q("fields");
    let search = q("q");
    let since = match q("since") {
        None => None,
        Some(s) => {
            let whole = filter.include_done
                && state.is_none()
                && labels.is_empty()
                && filter.owner.is_none()
                && filter.repo.is_none()
                && filter.node.is_none()
                && search.is_none();
            if fields != Some("list") || !whole {
                return Err(ServiceError::bad_request(
                    "since needs fields=list and all=1 with no other filter",
                ));
            }
            Some(
                s.parse::<i64>()
                    .ok()
                    .filter(|n| *n >= 0)
                    .ok_or_else(|| ServiceError::bad_request(format!("invalid since: {s}")))?,
            )
        }
    };
    let shape = match fields {
        None => ListShape::Full,
        Some("list") => ListShape::Summary,
        Some("id") => {
            let ids = db::search_task_ids(&c.host.conn(true), &filter, search.unwrap_or(""))?;
            return Reply::ok(ids);
        }
        Some(f) => {
            return Err(ServiceError::bad_request(format!(
                "invalid fields: {f} (list or id)"
            )))
        }
    };
    // Written straight from the database: the whole list is never a value.
    let mut body = Vec::new();
    db::write_task_list(&c.host.conn(true), &filter, shape, since, search, &mut body)?;
    Ok(Reply::encoded(body))
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(db::get_task(&c.host.conn(true), task_id(c)?)?)
}

/// Ids no task has are answered in `missing`; for a node, also the tasks
/// that are not its own (its housekeeping then leaves their files). Reading a task takes one
/// permission for all of them, so a caller without it gets the 403 of
/// `task.show` for the whole request.
fn states(c: &Call) -> Result<Reply, ServiceError> {
    let mut ids = Vec::new();
    for s in c.req.query("ids").unwrap_or("").split(',') {
        let id: i64 = s
            .trim()
            .parse()
            .map_err(|_| ServiceError::bad_request(format!("invalid task id {s:?} in ids")))?;
        ids.push(id);
    }
    if ids.len() > db::TASK_STATES_MAX {
        return Err(ServiceError::bad_request(format!(
            "{} ids: at most {} in one request",
            ids.len(),
            db::TASK_STATES_MAX
        )));
    }
    ids.sort_unstable();
    ids.dedup();
    let work = crate::node_access::limits(c, STATES.perm)?;
    let conn = c.host.conn(true);
    let mut missing = Vec::new();
    if let Some(w) = work {
        let mut own = Vec::new();
        for id in ids {
            match w.task_state(&conn, id)? {
                true => own.push(id),
                false => missing.push(id),
            }
        }
        ids = own;
    }
    let mut found = db::task_states(&conn, &ids)?;
    found.missing.extend(missing);
    Reply::ok(found)
}

fn log(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let after = match c.req.query("after") {
        Some(a) => a
            .parse()
            .map_err(|_| ServiceError::bad_request(format!("invalid event id {a:?}")))?,
        None => 0,
    };
    let conn = c.host.conn(true);
    db::get_task(&conn, id)?;
    Reply::ok(db::events_after(&conn, id, after)?)
}

fn routine_of(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(routine::backlink(&c.host.conn(true), task_id(c)?)?)
}

fn add(c: &Call) -> Result<Reply, ServiceError> {
    let b: Add = serde_json::from_value(c.req.body.clone())
        .map_err(|e| ServiceError::bad_request(format!("invalid JSON body: {e}")))?;
    let actor = c.actor()?;
    if let Some(agent) = &b.agent {
        let owner = db::work_owner(&c.host.conn(true), &actor, b.owner.as_deref())?;
        c.host.check_agent(Some(agent), Some(&owner))?;
    }
    let mut conn = c.host.conn(false);
    let id = db::add_task_full(
        &mut conn,
        &actor,
        &NewTask {
            agent: b.agent.as_deref(),
            title: &b.title,
            detail: &b.detail,
            state: b.state.as_deref().unwrap_or("pending"),
        },
        &b.blocked_by,
        b.workload.as_deref(),
        b.goal.as_deref(),
        &db::Fields {
            owner: b.owner,
            repos: b.repos,
            labels: b.labels,
            uses: uses_of(b.uses.as_deref())?,
            node: b.node,
        },
    )?;
    Reply::with(201, with_task(&conn, id, json!({ "id": id }))?)
}

/// Applies `changes` to task `{id}`: `{"changed", "task"}`.
fn change(c: &Call, changes: &Changes) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    let changed = db::set_task(&mut conn, &actor, id, changes)?;
    Reply::ok(with_task(&conn, id, json!({ "changed": changed }))?)
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    let b: Set = c.req.json()?;
    change(
        c,
        &Changes {
            reset_runs: b.reset_runs,
            clear_agent: b.clear_agent,
            state: b.state,
            title: b.title,
            detail: b.detail,
            note: b.note,
            not_before: b.not_before,
            escalation_class: b.escalation_class,
            goal: b.goal,
            owner: b.owner,
            repos: b.repos,
            add_labels: b.add_labels,
            remove_labels: b.remove_labels,
            uses: match b.uses.as_deref() {
                Some([]) => Some(Vec::new()),
                u => uses_of(u)?,
            },
            node: b.node,
            unpin_node: b.unpin_node,
            reset_session: b.reset_session,
        },
    )
}

fn done(c: &Call) -> Result<Reply, ServiceError> {
    let b: Done = c.req.json()?;
    change(
        c,
        &Changes {
            state: Some("done".into()),
            note: b.note,
            ..Default::default()
        },
    )
}

/// Appends an event of `kind` to task `{id}`: 201 with `{"task"}`.
fn append(c: &Call, kind: &str, body: &str) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    db::append(&mut conn, &actor, id, kind, body)?;
    Reply::with(201, with_task(&conn, id, json!({}))?)
}

fn note(c: &Call) -> Result<Reply, ServiceError> {
    let b: Note = c.req.json()?;
    append(c, "note", &b.body)
}

fn artifact(c: &Call) -> Result<Reply, ServiceError> {
    let b: Artifact = c.req.json()?;
    append(c, "artifact", &b.value)
}

fn classify(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let b: Classify = c.req.json()?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    db::classify(
        &mut conn,
        &actor,
        id,
        b.escalation.as_deref(),
        b.workload.as_deref(),
        b.episode,
    )?;
    Reply::ok(with_task(&conn, id, json!({}))?)
}

fn protect(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let b: Protect = c.req.json()?;
    let actor = c.actor()?;
    let conn = c.host.conn(false);
    Reply::ok(remote::protect(
        &conn,
        id,
        b.clear,
        b.note.as_deref(),
        &actor,
    )?)
}

fn wait(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let b: Wait = c.req.json()?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    db::wait(&mut conn, &actor, id, &b.on, b.until.as_deref(), &b.note)?;
    Reply::ok(with_task(&conn, id, json!({}))?)
}

fn escalate(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let b: Escalate = c.req.json()?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    let changed = db::escalate(
        &mut conn,
        &actor,
        id,
        &b.blocked,
        &b.resolver,
        &b.resume,
        &b.class,
    )?;
    Reply::ok(with_task(&conn, id, json!({ "changed": changed }))?)
}

fn deps(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    let b: Deps = c.req.json()?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    let changed = db::edit_deps(&mut conn, &actor, id, &b.add, &b.remove)?;
    Reply::ok(with_task(&conn, id, json!({ "changed": changed }))?)
}

fn approve(c: &Call) -> Result<Reply, ServiceError> {
    let id = task_id(c)?;
    // Who may change the task is the owned-work gate's; the node only runs
    // work and never approves it.
    if c.caller.node {
        return Err(ServiceError::forbidden("the node cannot approve a task"));
    }
    let b: Approve = c.req.json()?;
    let actor = c.actor()?;
    let mut conn = c.host.conn(false);
    db::approve(
        &mut conn,
        &actor,
        id,
        &b.sha,
        &b.scope,
        b.note.as_deref(),
        b.approval_ref.as_deref(),
    )?;
    Reply::ok(with_task(&conn, id, json!({}))?)
}

fn abort(c: &Call) -> Result<Reply, ServiceError> {
    let id: i64 = c
        .req
        .param("id")
        .parse()
        .map_err(|e: std::num::ParseIntError| ServiceError::bad_request(e.to_string()))?;
    let run = c.req.body["run"]
        .as_i64()
        .ok_or_else(|| ServiceError::bad_request("missing run"))?;
    let actor = c.actor()?;
    let result = remote::abort(&c.host.conn(false), id, run, &actor)?;
    let status = if result["status"] == "confirmed" {
        200
    } else {
        202
    };
    Reply::with(status, result)
}
