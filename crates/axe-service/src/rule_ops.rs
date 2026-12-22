//! `rule`: the selection rules that pick a run's harness, model and effort
//! (`axe_core::rule`).
use axe_core::rule::{self, NewRule};
use serde::Deserialize;

use crate::op::{Call, Reply, Who};
use crate::{Class, ExplainOn, Op, OpKind, Request, Route, ServiceError, Work};

pub static LIST: Op = Op {
    id: "rule.list",
    kind: OpKind::Read,
    summary: "Rules in the order they win",
    http: Route {
        method: "GET",
        path: "/api/rules",
    },
    legacy: &[],
    cli: Some(["rule", "list"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static ADD: Op = Op {
    id: "rule.add",
    kind: OpKind::Write,
    summary: "Add a rule (`{\"rule\": {\"match\", \"use\", \"priority\"}}`); a bot's is confined to its own area",
    http: Route {
        method: "POST",
        path: "/api/rules",
    },
    legacy: &[],
    cli: Some(["rule", "add"]),
    perm: "rule.rw",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(new_rule),
    security_check: None,
    handler: add,
};

pub static RM: Op = Op {
    id: "rule.rm",
    kind: OpKind::Destructive,
    summary: "Remove a rule (a bot: any rule confined to its own area)",
    http: Route {
        method: "DELETE",
        path: "/api/rules/{id}",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/rules/{id}/remove",
    }],
    cli: Some(["rule", "rm"]),
    perm: "rule.rw",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(|req| Work::Rule(req.param("id").to_string())),
    security_check: None,
    handler: rm,
};

pub static LOG: Op = Op {
    id: "rule.log",
    kind: OpKind::Read,
    summary: "Rule edits, newest first, 100 per page (`?before=<event id>`)",
    http: Route {
        method: "GET",
        path: "/api/rules/events",
    },
    legacy: &[],
    cli: Some(["rule", "log"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: log,
};

pub static EXPLAIN: Op = Op {
    id: "rule.explain",
    kind: OpKind::Read,
    summary: "The runtime config a task or bot resolves to (`?task=`, or `?bot=` with an optional `&channel=` or `&context=`) and what its node has of it",
    http: Route {
        method: "GET",
        path: "/api/runtime-config",
    },
    legacy: &[],
    cli: Some(["rule", "explain"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: explain,
};

fn new_rule(req: &Request) -> Work {
    Work::NewRule(
        req.body
            .get("rule")
            .cloned()
            .and_then(|r| serde_json::from_value::<NewRule>(r).ok()),
    )
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(rule::list(&c.host.conn(true))?)
}

fn add(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Add {
        rule: NewRule,
        #[serde(flatten)]
        who: Who,
    }
    let b: Add = c.req.json()?;
    // A bot's (or its task run's) rule is its own: for its own work (the
    // owned-work gate; `rule::check_bot_rule` again in core), or a
    // `bot=<target>` rule (alone or with `channel=`) delegated via `bot.runtime`/`bot.control` (owned by
    // `bot:<target>` and validated against `target`'s node's enabled runtimes).
    let caller_bot = c.caller.acts_as(&c.host.conn(true))?;
    let owner = match (caller_bot, b.rule.matcher.bot_only()) {
        (Some(_), Some(target)) => Some(format!("bot:{target}")),
        (o, _) => o,
    };
    let runtimes = c.host.rule_runtimes(owner.as_deref(), &b.rule)?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    Reply::ok(rule::add_owned(
        &mut c.host.conn(false),
        &actor,
        &b.rule,
        owner.as_deref(),
        &runtimes,
    )?)
}

fn rm(c: &Call) -> Result<Reply, ServiceError> {
    let id = c.req.param("id");
    let id: i64 = id
        .parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid rule id {id:?}")))?;
    let b: Who = c.req.json()?;
    let caller_bot = c.caller.acts_as(&c.host.conn(true))?;
    let by = match caller_bot {
        Some(me) => {
            let conn = c.host.conn(true);
            let r = rule::get(&conn, id).ok();
            match r {
                Some(r) if r.matcher.bot_only().is_some() => {
                    r.matcher.bot_only().map(|b| format!("bot:{b}"))
                }
                Some(r)
                    if r.owner
                        .as_deref()
                        .is_some_and(|o| o.starts_with("bot:") && o != me) =>
                {
                    r.owner
                }
                _ => Some(me),
            }
        }
        None => None,
    };
    let actor = c.caller.actor(b.actor, b.session);
    Reply::ok(rule::remove_owned(
        &mut c.host.conn(false),
        &actor,
        id,
        by.as_deref(),
    )?)
}

fn log(c: &Call) -> Result<Reply, ServiceError> {
    let before = match c.req.query("before") {
        Some(b) => b
            .parse()
            .map_err(|_| ServiceError::bad_request(format!("invalid before {b:?}")))?,
        None => i64::MAX,
    };
    Reply::ok(rule::events(&c.host.conn(true), before)?)
}

fn explain(c: &Call) -> Result<Reply, ServiceError> {
    let task = match c.req.query("task") {
        Some(t) => Some(
            t.parse()
                .map_err(|_| ServiceError::bad_request(format!("invalid task id {t:?}")))?,
        ),
        None => None,
    };
    let bot = c.req.query("bot");
    if task.is_some() == bot.is_some() {
        return Err(ServiceError::bad_request("give exactly one of task or bot"));
    }
    let on = match (c.req.query("channel"), c.req.query("context")) {
        (None, None) => ExplainOn::Any,
        (Some(_), Some(_)) => {
            return Err(ServiceError::bad_request(
                "give at most one of channel or context",
            ))
        }
        (Some(ch), None) => ExplainOn::Channel(ch),
        (None, Some(ctx)) => ExplainOn::Context(ctx),
    };
    if on != ExplainOn::Any && bot.is_none() {
        return Err(ServiceError::bad_request(
            "channel and context go with bot: a task has none",
        ));
    }
    Reply::ok(c.host.runtime_config(task, bot, on)?)
}
