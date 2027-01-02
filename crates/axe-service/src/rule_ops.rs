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
    summary: "Add a rule (`{\"rule\": {\"match\", \"use\", \"priority\"}}`); a bot needs its own area or a runtime grant",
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
    summary: "Remove a rule (a bot: its own area or a delegated rule)",
    http: Route {
        method: "DELETE",
        path: "/api/rules/{id}",
    },
    legacy: &[],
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

/// Who made the edit and the bot area core should enforce. A shared
/// label rule has no bot owner, even when a bot made the change.
struct Edit {
    actor: axe_core::db::Actor,
    area: Option<String>,
    why: Option<String>,
}

fn edit(
    conn: &axe_core::Connection,
    caller: &crate::Caller,
    who: Who,
    why: Option<String>,
    m: &rule::Match,
    stored_owner: Option<&str>,
) -> Result<Edit, ServiceError> {
    let mut edit = Edit {
        actor: caller.actor(who.actor, who.session),
        area: None,
        why,
    };
    let Some(ctx) = &caller.bot else {
        return Ok(edit);
    };
    let me = axe_core::iam::acts_as(conn, ctx)?
        .ok_or_else(|| ServiceError::forbidden("this run acts for no bot"))?;
    edit.area = if let Some(label) = m.label_rule() {
        // Recheck under the writer lock. A rename or a reused id can change
        // the match since the gate, and core has no bot to check for shared rules.
        if let Some(no) = crate::host::label_rule_denial(conn, ctx, &me, label, m.owner.as_deref())?
        {
            return Err(no.error());
        }
        if m.owner.as_deref() != Some(&me) {
            // As for bot runtime edits, attribute a task run's grant to its
            // owning bot, keeping the session. With no supplied reason, log
            // the authority used rather than guessing the caller's intent.
            edit.actor.name = me;
            if edit.why.as_deref().is_none_or(|s| s.trim().is_empty()) {
                let mut why = format!("label.runtime on label:{label}");
                if let Some(target) = &m.owner {
                    why.push_str(&format!(" and bot.runtime on {target}"));
                }
                edit.why = Some(why);
            }
        }
        m.owner.clone()
    } else if let Some(target) = m.bot_only() {
        Some(format!("bot:{target}"))
    } else {
        Some(stored_owner.unwrap_or(&me).to_string())
    };
    Ok(edit)
}

fn add(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Add {
        rule: NewRule,
        why: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let b: Add = c.req.json()?;
    let caller_bot = c.caller.bot.as_ref().map(|ctx| ctx.principal.as_str());
    let runtimes = c.host.rule_runtimes(caller_bot, &b.rule)?;
    let mut conn = c.host.conn(false);
    let edit = edit(&conn, c.caller, b.who, b.why, &b.rule.matcher, None)?;
    Reply::ok(rule::add_owned(
        &mut conn,
        &edit.actor,
        &b.rule,
        edit.area.as_deref(),
        &runtimes,
        edit.why.as_deref(),
    )?)
}

fn rm(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Remove {
        why: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let id = c.req.param("id");
    let id: i64 = id
        .parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid rule id {id:?}")))?;
    let b: Remove = c.req.json()?;
    let mut conn = c.host.conn(false);
    let r = rule::get(&conn, id)?;
    let edit = edit(
        &conn,
        c.caller,
        b.who,
        b.why,
        &r.matcher,
        r.owner.as_deref(),
    )?;
    Reply::ok(rule::remove_owned(
        &mut conn,
        &edit.actor,
        id,
        edit.area.as_deref(),
        edit.why.as_deref(),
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
