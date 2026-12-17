//! `repo`: the registry of repo names to clone URLs (`axe_core::repo`).
use axe_core::repo::{self, NewRepo};

use crate::op::{Call, Reply};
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
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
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
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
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
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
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
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: rm,
};

fn list(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(repo::list(&c.host.conn(true))?)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    match repo::get(&c.host.conn(true), name)? {
        Some(r) => Reply::ok(r),
        None => Err(ServiceError::not_found(format!("repo {name} not found"))),
    }
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    let new: NewRepo = c.req.json()?;
    Reply::ok(repo::put(&c.host.conn(false), c.req.param("name"), &new)?)
}

fn rm(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(repo::remove(&c.host.conn(false), c.req.param("name"))?)
}
