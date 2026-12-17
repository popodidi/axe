//! Principal-owned subscriptions and notifications (store doc
//! harvis/docs/decisions/axe-desktop-notifications-design.md §1, §4):
//! `/api/subscriptions`, `/api/subscriptions/remove`, `/api/notifications`,
//! `/api/notifications/{id}`, `/api/notifications/{id}/read`,
//! `/api/notifications/read` and `/api/notification-sinks`. Each names a
//! principal (`?principal=` on a read, `principal` in a write's body; none:
//! the caller's own). The owner reads and changes every principal's; a bot
//! (or a task run, as its task's owner bot) only its own, or another bot's
//! with `bot.control`, and never the owner's. Writes are owned work
//! (`access::Work::Principal`), so the owned-work gate refuses the same.
use anyhow::Result;
use serde::Deserialize;
use serde_json::json;

use super::access::Cred;
use super::{chat_api, ok, HttpError, Request, Response, State, Who};
use crate::iam;
use crate::notification::{self, ReadWhat, SinkChange};
use crate::subscription::{self, Change, Target};

/// Whether `path` is one of this module's routes.
pub(super) fn is_notify_path(path: &[&str]) -> bool {
    matches!(
        path,
        [
            "api",
            "subscriptions" | "notifications" | "notification-sinks",
            ..
        ]
    )
}

/// The principal a request acts on (`given`, else the caller's own), once
/// the caller may: itself, anyone for the owner, another bot with
/// `bot.control` on it.
fn target(st: &State, req: &Request, given: Option<&str>) -> Result<String> {
    let me = chat_api::principal(st, req, None)?;
    let Some(p) = given.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(me);
    };
    let p = match p {
        "human" => iam::OWNER.to_string(),
        p => p.to_string(),
    };
    if p != iam::OWNER && !p.starts_with("bot:") {
        return Err(HttpError(400, format!("principal {p:?}: owner or bot:<name>")).into());
    }
    if me == p || me == iam::OWNER {
        return Ok(p);
    }
    let controls = match &req.auth(st).cred {
        Cred::Token { t, .. } if p.starts_with("bot:") => {
            iam::check(&st.conn(), &t.ctx(), "bot.control", &p)?
        }
        _ => false,
    };
    if controls {
        return Ok(p);
    }
    Err(HttpError(
        403,
        format!("{me} may not read or change {p}'s subscriptions and notifications: a principal manages its own"),
    )
    .into())
}

#[derive(Deserialize)]
struct SubscribeBody {
    principal: Option<String>,
    #[serde(flatten)]
    change: Change,
    why: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct RemoveBody {
    principal: Option<String>,
    label: Option<String>,
    #[serde(default)]
    all: bool,
    task: Option<i64>,
    service: Option<String>,
    routine: Option<String>,
    chat: Option<String>,
    bot: Option<String>,
    why: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ReadBody {
    principal: Option<String>,
    #[serde(flatten)]
    what: ReadWhat,
}

#[derive(Deserialize)]
struct SinkBody {
    principal: Option<String>,
    #[serde(flatten)]
    change: SinkChange,
}

/// A bot's subscription change records why; the owner's needs none.
fn why_of(principal: &str, why: Option<String>) -> Result<String> {
    match why.filter(|w| !w.trim().is_empty()) {
        Some(w) => Ok(w),
        None if principal == iam::OWNER => Ok(String::new()),
        None => Err(HttpError(400, "why is required for a bot's subscription".into()).into()),
    }
}

fn num(req: &Request, k: &str) -> Result<Option<i64>> {
    req.query(k)
        .map(|v| {
            v.trim_start_matches('#')
                .parse()
                .map_err(|_| HttpError(400, format!("invalid {k} {v:?}")).into())
        })
        .transpose()
}

fn id(s: &str) -> Result<i64> {
    s.parse()
        .map_err(|_| HttpError(404, format!("notification {s:?} not found")).into())
}

pub(super) fn route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    if !is_notify_path(path) {
        return Ok(None);
    }
    let now = crate::remote::epoch();
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "subscriptions"]) => {
            let p = target(st, req, req.query("principal"))?;
            let subs = subscription::list_of(&st.conn(), &p)?;
            ok(200, &json!({"principal": p, "subscriptions": subs}))?
        }
        ("POST", ["api", "subscriptions"]) => {
            let b: SubscribeBody = req.json()?;
            let p = target(st, req, b.principal.as_deref())?;
            let why = why_of(&p, b.why)?;
            let s = subscription::subscribe_as(
                &mut st.conn(),
                &b.who.actor(),
                &p,
                &b.change,
                &why,
                now,
            )?;
            ok(200, &s)?
        }
        ("POST", ["api", "subscriptions", "remove"]) => {
            let b: RemoveBody = req.json()?;
            let p = target(st, req, b.principal.as_deref())?;
            let why = why_of(&p, b.why)?;
            let t = match (&b.task, &b.service, &b.routine, &b.chat, &b.bot) {
                (Some(t), ..) => Target::Task(*t),
                (_, Some(s), ..) => Target::Service(s),
                (_, _, Some(r), ..) => Target::Routine(r),
                (_, _, _, Some(c), _) => Target::Chat(c),
                (.., Some(bt)) => Target::Bot(bt),
                _ if b.all => Target::All,
                _ => Target::Label(b.label.as_deref()),
            };
            subscription::unsubscribe_as(&mut st.conn(), &b.who.actor(), &p, &t, &why)?;
            ok(200, &json!({"removed": true}))?
        }
        ("GET", ["api", "notifications"]) => {
            let p = target(st, req, req.query("principal"))?;
            let q = notification::Query {
                unread: matches!(req.query("unread"), Some("1" | "true")),
                after: num(req, "after")?,
                limit: num(req, "limit")?,
            };
            let conn = st.conn();
            let list = notification::list(&conn, &p, &q)?;
            let cursor = notification::cursor(&conn, &p)?;
            ok(
                200,
                &json!({"principal": p, "notifications": list, "cursor": cursor}),
            )?
        }
        ("GET", ["api", "notifications", n]) => {
            let p = target(st, req, req.query("principal"))?;
            ok(200, &notification::get(&st.conn(), &p, id(n)?)?)?
        }
        ("POST", ["api", "notifications", "read"]) => {
            let b: ReadBody = req.json()?;
            let p = target(st, req, b.principal.as_deref())?;
            let read = notification::read(&mut st.conn(), &p, &b.what)?;
            ok(200, &json!({"read": read}))?
        }
        ("POST", ["api", "notifications", n, "read"]) => {
            let b: ReadBody = req.json().unwrap_or(ReadBody {
                principal: None,
                what: ReadWhat::default(),
            });
            let p = target(st, req, b.principal.as_deref())?;
            let what = ReadWhat {
                ids: vec![id(n)?],
                ..ReadWhat::default()
            };
            let read = notification::read(&mut st.conn(), &p, &what)?;
            ok(200, &json!({"read": read}))?
        }
        ("GET", ["api", "notification-sinks"]) => {
            let p = target(st, req, req.query("principal"))?;
            let sinks = notification::sinks(&st.conn(), &p)?;
            ok(200, &json!({"principal": p, "sinks": sinks}))?
        }
        ("POST", ["api", "notification-sinks"]) => {
            let b: SinkBody = req.json()?;
            let p = target(st, req, b.principal.as_deref())?;
            ok(200, &notification::set_sink(&mut st.conn(), &p, &b.change)?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(r))
}
