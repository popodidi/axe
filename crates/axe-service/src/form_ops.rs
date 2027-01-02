//! Sealed form operations (`form.*`): list, show (with optional long-poll
//! `?wait=`), ask (with security-config check for bot/task-run targets and
//! senders), and submit a sealed reply. A bot or task run sees and answers
//! only its own bot's or task's forms.
use std::time::Duration;

use axe_core::form::Form;
use axe_core::{iam, messaging, remote, sealed, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::host::security_denial;
use crate::op::Call;
use crate::{Class, Op, OpKind, Reply, Request, Route, ServiceError};

/// Longest `?wait=` long-poll on `GET /api/forms/{id}` (seconds).
const FORM_WAIT_MAX: u64 = 60;

/// `POST /api/forms` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ask {
    pub request: sealed::Request,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telegram: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

/// `POST /api/forms/{id}/submit` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Submit {
    pub sealed: String,
}

pub static LIST: Op = Op {
    id: "form.list",
    kind: OpKind::Read,
    summary: "List open and recently finished sealed forms",
    http: Route {
        method: "GET",
        path: "/api/forms",
    },
    legacy: &[],
    cli: Some(["form", "list"]),
    perm: "form.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static SHOW: Op = Op {
    id: "form.show",
    kind: OpKind::Read,
    summary: "Show one sealed form (optionally waiting for completion)",
    http: Route {
        method: "GET",
        path: "/api/forms/{id}",
    },
    legacy: &[],
    cli: Some(["form", "show"]),
    perm: "form.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static ASK: Op = Op {
    id: "form.ask",
    kind: OpKind::Write,
    summary: "Create and sign a sealed form request",
    http: Route {
        method: "POST",
        path: "/api/forms",
    },
    legacy: &[],
    cli: Some(["form", "ask"]),
    perm: "form.rw",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: Some(check_ask_security),
    handler: ask,
};

pub static SUBMIT: Op = Op {
    id: "form.submit",
    kind: OpKind::Write,
    summary: "Submit a sealed form reply for delivery to the node",
    http: Route {
        method: "POST",
        path: "/api/forms/{id}/submit",
    },
    legacy: &[],
    cli: Some(["form", "submit"]),
    perm: "form.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: submit,
};

/// Whether `target` is the bot or task run's own: its bot, or its task (a
/// bot: a task it owns).
fn own_target(conn: &Connection, ctx: &iam::Ctx, target: &sealed::Target) -> anyhow::Result<bool> {
    use sealed::Target;
    let me = iam::acts_as(conn, ctx)?;
    Ok(match target {
        Target::Bot { bot } => me == Some(format!("bot:{bot}")),
        Target::Task { task } => {
            ctx.task == Some(*task)
                || (me.is_some() && axe_core::db::task_owner(conn, *task)? == me)
        }
        Target::Reply | Target::Git { .. } | Target::Runtime { .. } => false,
    })
}

/// The bot or task run whose forms the call is limited to; `None`: any other
/// caller (the owner, or an open server).
fn limited_to<'c>(c: &'c Call) -> Option<&'c iam::Ctx> {
    c.caller
        .bot
        .as_ref()
        .filter(|_| c.caller.owned_work_gated())
}

/// Form `f` as the caller may see it. A bot or task run sees its own; of the
/// owner's reply key, which it may ask for, the state without the link to
/// answer it; of any other, nothing.
fn view_for(c: &Call, f: &Form) -> Result<Option<Value>, ServiceError> {
    let mut v = f.view(c.host.form_page());
    let Some(ctx) = limited_to(c) else {
        return Ok(Some(v));
    };
    if own_target(&c.host.conn(true), ctx, &f.spec.target)? {
        return Ok(Some(v));
    }
    if f.spec.target != sealed::Target::Reply {
        return Ok(None);
    }
    if let Some(o) = v.as_object_mut() {
        o.remove("link");
    }
    Ok(Some(v))
}

/// Bots and task runs may ask for a form only for their own bot or task (or
/// the owner's reply key), and only from their own bot.
fn check_ask_security(
    conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
) -> anyhow::Result<Option<(String, String)>> {
    #[derive(Deserialize)]
    struct CheckAsk {
        request: sealed::Request,
        bot: Option<String>,
    }
    let Ok(ask) = serde_json::from_value::<CheckAsk>(req.body.clone()) else {
        return Ok(None);
    };
    let who = &ctx.principal;
    let owner_sets = "only the owner changes it (the portal, or the owner's own CLI)";
    let me = iam::acts_as(conn, ctx)?;
    let target = ask.request.target.describe();
    if ask.request.target != sealed::Target::Reply && !own_target(conn, ctx, &ask.request.target)? {
        let why = format!(
            "{who} may not ask for a form for {target}: a bot asks only for its own bot's or task's secrets; {owner_sets}"
        );
        return Ok(Some((why, "form".into())));
    }
    let own_bot = me.as_deref().and_then(|m| m.strip_prefix("bot:"));
    match (own_bot, ask.bot.as_deref()) {
        (Some(own), Some(sender)) if own != sender => {
            let why = format!(
                "{who} may not send a form from bot {sender}: a bot's forms go from its own bot ({own})"
            );
            Ok(Some((why, format!("bot:{sender}"))))
        }
        _ => Ok(None),
    }
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let mut out = Vec::new();
    for f in c.host.forms().list(now) {
        out.extend(view_for(c, &f)?);
    }
    Reply::ok(out)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let id = c.req.param("id");
    let now = remote::epoch();
    let missing = || {
        ServiceError::not_found(format!(
            "no form {id} (unknown, or finished over an hour ago)"
        ))
    };
    let wait = match c.req.query("wait") {
        Some(w) => w
            .parse::<u64>()
            .map_err(|_| ServiceError::bad_request(format!("invalid wait {w:?}")))?
            .min(FORM_WAIT_MAX),
        None => 0,
    };
    // Whether the caller may see it is settled before any wait.
    let f = c.host.forms().get(id, now).ok_or_else(missing)?;
    let v = view_for(c, &f)?.ok_or_else(missing)?;
    if wait == 0 {
        return Reply::ok(v);
    }
    let f = c
        .host
        .forms()
        .wait(id, Duration::from_secs(wait), remote::epoch)
        .ok_or_else(missing)?;
    Reply::ok(view_for(c, &f)?.ok_or_else(missing)?)
}

fn ask(c: &Call) -> Result<Reply, ServiceError> {
    enum Channel {
        Chat(i64, String),
        Tg(String),
        Link,
    }
    let now = remote::epoch();
    let page = c.host.form_page();
    let b: Ask = c.req.json()?;
    if matches!(b.request.target, sealed::Target::Runtime { .. }) {
        return Err(ServiceError::bad_request(
            "runtime logins go through POST /api/runtimes/<name>/login (axe runtimes login)",
        ));
    }
    let tg = |bot: Option<String>| -> Result<Channel, ServiceError> {
        let bot = bot.ok_or_else(|| {
            ServiceError::bad_request("name the Telegram bot that sends the prompt (bot)")
        })?;
        c.host.form_sender_ok(&bot)?;
        Ok(Channel::Tg(bot))
    };
    let channel = match (b.channel.as_deref(), b.telegram) {
        (Some("chat"), _) => {
            let chat = b.chat.ok_or_else(|| {
                ServiceError::bad_request("name the chat that gets the form (chat)")
            })?;
            let conn = c.host.conn(true);
            let who = c
                .caller
                .chat_principal(&conn, b.actor.as_deref(), c.req.query("as"))?;
            let ch = messaging::get(&conn, &who, chat)?;
            if !ch.members.iter().any(|m| m.principal == who) {
                return Err(ServiceError::forbidden(format!(
                    "{who} is not a member of chat {chat}: a form goes only to a chat its sender is in"
                )));
            }
            Channel::Chat(chat, who)
        }
        (Some("tg"), _) => tg(b.bot)?,
        (Some(ch), _) => {
            return Err(ServiceError::bad_request(format!(
                "channel {ch:?}: use chat or tg"
            )));
        }
        (None, Some(false)) => Channel::Link,
        (None, _) => tg(b.bot)?,
    };
    // The sender of a Telegram prompt need not be the asking bot. Never
    // infer authority or identity from the free-text `from` on the spec.
    let asker = {
        use sealed::Target;
        let conn = c.host.conn(true);
        match &b.request.target {
            Target::Bot { bot } => axe_core::bot::bound_name(&conn, bot)?,
            Target::Task { task } => axe_core::db::task_owner(&conn, *task)?
                .and_then(|p| p.strip_prefix("bot:").map(str::to_owned)),
            Target::Reply => c
                .caller
                .acts_as(&conn)?
                .and_then(|p| p.strip_prefix("bot:").map(str::to_owned)),
            Target::Git { .. } | Target::Runtime { .. } => None,
        }
    };
    let f = c.host.form_sign(&b.request, asker, now)?;
    let mut out = f.view(page);
    out["telegram"] = match &channel {
        Channel::Tg(bot) => c.host.form_prompt(&f, bot),
        _ => json!({"sent": false, "reason": "not asked"}),
    };
    if let Channel::Chat(chat, who) = &channel {
        out["chat"] = c.host.form_post(&f, *chat, who, c.caller.chat_chain())?;
    }
    let fields: Vec<String> = f
        .spec
        .fields
        .iter()
        .map(|x| format!("{} ({})", x.name, x.kind.as_str()))
        .collect();
    c.host.form_event(
        &f,
        &format!(
            "asked: {}; fields {}; expires {}",
            f.spec.purpose,
            fields.join(", "),
            f.spec.expires
        ),
    );
    axe_core::info!(
        "axe server: form {}: asked for {}",
        f.spec.form,
        f.spec.target.describe()
    );
    Reply::with(201, out)
}

fn submit(c: &Call) -> Result<Reply, ServiceError> {
    let id = c.req.param("id");
    let b: Submit = c.req.json()?;
    let parsed = sealed::Sealed::parse(&b.sealed)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    if parsed.form != id {
        return Err(ServiceError::bad_request(
            "the sealed reply is for another form",
        ));
    }
    if let Some(ctx) = limited_to(c) {
        // An unknown form is `form_submit`'s 409.
        if let Some(f) = c.host.forms().get(id, remote::epoch()) {
            let own = own_target(&c.host.conn(true), ctx, &f.spec.target)?;
            if !own {
                let why = format!(
                    "{} may not answer a form for {}: a bot answers only forms for its own bot or task; the owner answers the others",
                    ctx.principal,
                    f.spec.target.describe()
                );
                return Err(security_denial(c.host, c.caller, ctx, c.req, &why, "form"));
            }
        }
    }
    let f = c
        .host
        .form_submit(&b.sealed)
        .map_err(|e| ServiceError::new(409, e.message))?;
    Reply::ok(f.view(c.host.form_page()))
}
