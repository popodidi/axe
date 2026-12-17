//! `repo`: the registry of repo names to clone URLs (`axe_core::repo`).
use axe_core::repo::{self, NewRepo};
use serde_json::Value;

use crate::op::Call;
use crate::{Class, Op, OpKind, Route, ServiceError};

pub static LIST: Op = Op {
    id: "repo.list",
    kind: OpKind::Read,
    summary: "Every registered repo, by name",
    http: Route {
        method: "GET",
        path: "/api/repos",
    },
    legacy: &[],
    cli: Some(["repo", "list"]),
    perm: "stats.read",
    class: None,
    work_of: None,
    handler: list,
};

pub static SHOW: Op = Op {
    id: "repo.show",
    kind: OpKind::Read,
    summary: "One registered repo (404 when none)",
    http: Route {
        method: "GET",
        path: "/api/repos/{name}",
    },
    legacy: &[],
    cli: Some(["repo", "show"]),
    perm: "stats.read",
    class: None,
    work_of: None,
    handler: show,
};

pub static SET: Op = Op {
    id: "repo.set",
    kind: OpKind::Write,
    summary: "Register a repo's clone URL, or replace it (`{\"url\", \"default_branch\"}`)",
    http: Route {
        method: "PUT",
        path: "/api/repos/{name}",
    },
    legacy: &[],
    cli: Some(["repo", "set"]),
    perm: "repo.rw",
    class: Some(Class::Security),
    work_of: None,
    handler: set,
};

pub static RM: Op = Op {
    id: "repo.rm",
    kind: OpKind::Destructive,
    summary: "Remove a repo from the registry (clones are untouched); returns what it held",
    http: Route {
        method: "DELETE",
        path: "/api/repos/{name}",
    },
    legacy: &[],
    cli: Some(["repo", "rm"]),
    perm: "repo.rw",
    class: Some(Class::Security),
    work_of: None,
    handler: rm,
};

fn to_value(v: impl serde::Serialize) -> Result<Value, ServiceError> {
    serde_json::to_value(v).map_err(|e| ServiceError::new(500, format!("{e:#}")))
}

fn list(c: &Call) -> Result<Value, ServiceError> {
    to_value(repo::list(&c.host.conn(true))?)
}

fn show(c: &Call) -> Result<Value, ServiceError> {
    let name = c.req.param("name");
    match repo::get(&c.host.conn(true), name)? {
        Some(r) => to_value(r),
        None => Err(ServiceError::not_found(format!("repo {name} not found"))),
    }
}

fn set(c: &Call) -> Result<Value, ServiceError> {
    let new: NewRepo = c.req.json()?;
    to_value(repo::put(&c.host.conn(false), c.req.param("name"), &new)?)
}

fn rm(c: &Call) -> Result<Value, ServiceError> {
    to_value(repo::remove(&c.host.conn(false), c.req.param("name"))?)
}
