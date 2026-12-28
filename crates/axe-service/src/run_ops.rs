//! Task runs and agent sessions (`run.list`, `run.log`, `run.meta`,
//! `session.list`, `session.show`).
use axe_core::db::{self, RunFilter, RunWindow};
use axe_core::{flow, routine, run_meta};
use serde_json::json;

use crate::catalog::query_params_of;
use crate::{Op, OpKind, Reply, Request, Route, ServiceError};

const DEFAULT_RUNS_LIMIT: i64 = 50;
const MAX_RUNS_LIMIT: i64 = 1000;

fn parse_id(s: &str) -> Result<i64, ServiceError> {
    s.trim_start_matches('#')
        .parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid task id {s:?}")))
}

/// The `since`, `until` and `before` of a run list (`run.list`, `bot.runs`).
pub(crate) fn run_window(req: &Request) -> Result<RunWindow, ServiceError> {
    let now = routine::now();
    let bound = |name: &str| {
        req.query(name)
            .map(|s| flow::parse_bound(s, now))
            .transpose()
            .map_err(|e| ServiceError::bad_request(format!("{name}: {e:#}")))
    };
    let (since, until) = (bound("since")?, bound("until")?);
    if since.zip(until).is_some_and(|(s, u)| s >= u) {
        return Err(ServiceError::bad_request("since must be before until"));
    }
    let before = req
        .query("before")
        .map(|b| {
            b.parse()
                .map_err(|_| ServiceError::bad_request(format!("invalid before {b:?}")))
        })
        .transpose()?;
    Ok(RunWindow {
        since,
        until,
        before,
    })
}

fn check_log_cursor(req: &Request) -> Result<(), ServiceError> {
    if req
        .query
        .iter()
        .any(|(k, _)| !["after", "before", "generation"].contains(&k.as_str()))
    {
        return Err(ServiceError::bad_request("unsupported log parameter"));
    }
    let offset = |key| -> Result<Option<u64>, ServiceError> {
        req.query(key)
            .map(|v| {
                v.parse()
                    .map_err(|_| ServiceError::bad_request("invalid log cursor"))
            })
            .transpose()
    };
    let after = offset("after")?;
    let before = offset("before")?;
    if after.is_some() && before.is_some() {
        return Err(ServiceError::bad_request("choose after or before"));
    }
    Ok(())
}

pub static RUN_LIST: Op = Op {
    id: "run.list",
    kind: OpKind::Read,
    summary: "List task runs",
    http: Route {
        method: "GET",
        path: "/api/runs",
    },
    legacy: &[],
    cli: None,
    perm: "task.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        call.req.only_query(query_params_of(&RUN_LIST))?;
        let task = call.req.query("task").map(parse_id).transpose()?;
        let limit = match call.req.query("limit") {
            Some(l) => l
                .parse::<i64>()
                .map_err(|_| ServiceError::bad_request(format!("invalid limit {l:?}")))?,
            None => DEFAULT_RUNS_LIMIT,
        };
        let f = RunFilter {
            task,
            live: call.req.flag("live"),
            window: run_window(call.req)?,
            limit: limit.clamp(1, MAX_RUNS_LIMIT),
        };
        Reply::ok(db::list_runs(&call.host.conn(true), &f)?)
    },
};

pub static RUN_LOG: Op = Op {
    id: "run.log",
    kind: OpKind::Read,
    summary: "Read a task run's log slice from its node",
    http: Route {
        method: "GET",
        path: "/api/runs/{id}/log",
    },
    legacy: &[],
    cli: None,
    perm: "task.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        check_log_cursor(call.req)?;
        let id = parse_id(call.req.param("id"))?;
        let (run, owner) = {
            let conn = call.host.conn(true);
            (db::get_run(&conn, id)?, db::run_owner(&conn, id)?)
        };
        let run_val = serde_json::to_value(run)
            .map_err(|e| ServiceError::new(500, format!("encoding run: {e:#}")))?;
        Reply::ok(call.host.run_log(run_val, owner, &call.req.query)?)
    },
};

pub static RUN_META: Op = Op {
    id: "run.meta",
    kind: OpKind::Read,
    summary: "Show a task run's metadata and log file info",
    http: Route {
        method: "GET",
        path: "/api/runs/{id}/meta",
    },
    legacy: &[],
    cli: None,
    perm: "task.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let id = parse_id(call.req.param("id"))?;
        let (mut meta, owner) = {
            let conn = call.host.conn(true);
            (run_meta::task_run(&conn, id)?, db::run_owner(&conn, id)?)
        };
        let run_id = meta["run"]["id"].as_i64().unwrap_or(id);
        meta["files"] = call.host.run_meta_files(run_id, owner);
        Reply::ok(meta)
    },
};

pub static SESSION_LIST: Op = Op {
    id: "session.list",
    kind: OpKind::Read,
    summary: "List resumable and known agent sessions",
    http: Route {
        method: "GET",
        path: "/api/sessions",
    },
    legacy: &[],
    cli: None,
    perm: "task.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let (resumable, known) = db::retention_sessions(&call.host.conn(true))?;
        Reply::ok(json!({"resumable": resumable, "known": known}))
    },
};

pub static SESSION_SHOW: Op = Op {
    id: "session.show",
    kind: OpKind::Read,
    summary: "Show one agent session by id",
    http: Route {
        method: "GET",
        path: "/api/sessions/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "task.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let sid = call.req.param("id");
        match db::find_session(&call.host.conn(true), sid)? {
            Some(s) => Reply::ok(s),
            None => Err(ServiceError::not_found(format!("session {sid} not found"))),
        }
    },
};
