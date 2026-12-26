//! `rc`: remote control of a connected client's own UI (Axe Desktop).
//!
//! The server is a relay. It lists the clients connected over the chat
//! WebSocket with `?rc=1` ([`Host::rc_clients`]), picks one per call and
//! hands it the request with the verified caller ([`Host::rc_request`]).
//! The client owns everything else: what it supports (its manifest), the
//! schemas, validation and who may change what. No body is read here
//! beyond its envelope, and nothing is stored.
use std::time::Duration;

use axe_core::messaging::{self, Chain, Post};
use axe_core::topic::{Topic, Topics};
use axe_core::{iam, remote};
use serde_json::{json, Value};

use crate::op::{Call, Reply};
use crate::{Caller, Class, Host, Op, OpKind, Route, ServiceError};

pub static LIST: Op = Op {
    id: "rc.list",
    kind: OpKind::Read,
    summary: "The clients connected for remote control (`?rc=1` on the chat WebSocket)",
    http: Route {
        method: "GET",
        path: "/api/rc/clients",
    },
    legacy: &[],
    cli: Some(["rc", "list"]),
    perm: "rc.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static SHOW: Op = Op {
    id: "rc.show",
    kind: OpKind::Read,
    summary: "A client's manifest and state, from the client (`?paths=a,b` narrows it)",
    http: Route {
        method: "GET",
        path: "/api/rc/clients/{client}",
    },
    legacy: &[],
    cli: Some(["rc", "show"]),
    perm: "rc.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static SET: Op = Op {
    id: "rc.set",
    kind: OpKind::Write,
    summary: "Change a client's state (`{\"state\": {path: value}}`), as the client validates it",
    http: Route {
        method: "PATCH",
        path: "/api/rc/clients/{client}/state",
    },
    legacy: &[],
    cli: Some(["rc", "set"]),
    perm: "rc.drive",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: set,
};

pub static DO: Op = Op {
    id: "rc.do",
    kind: OpKind::Write,
    summary: "Run one of a client's actions (`{\"args\": {...}}`)",
    http: Route {
        method: "POST",
        path: "/api/rc/clients/{client}/actions/{action}",
    },
    legacy: &[],
    cli: Some(["rc", "do"]),
    perm: "rc.drive",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: act,
};

pub static RUN: Op = Op {
    id: "rc.run",
    kind: OpKind::Write,
    summary:
        "Run a list of steps on a client, each as one request of its own (`{\"steps\": [...]}`)",
    http: Route {
        method: "POST",
        path: "/api/rc/clients/{client}/run",
    },
    legacy: &[],
    cli: Some(["rc", "run"]),
    perm: "rc.drive",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: run,
};

pub static ASK: Op = Op {
    id: "rc.ask",
    kind: OpKind::Write,
    summary: "Ask the owner a question on a client and wait for the answer; unanswered, a bot's \
              goes on in the chat (`{\"question\": \"...\", \"buttons\": [...]}`)",
    http: Route {
        method: "POST",
        path: "/api/rc/clients/{client}/ask",
    },
    legacy: &[],
    cli: Some(["rc", "ask"]),
    perm: "rc.drive",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: ask,
};

pub static END: Op = Op {
    id: "rc.end",
    kind: OpKind::Write,
    summary: "End the caller's remote-control lease on a client",
    http: Route {
        method: "POST",
        path: "/api/rc/clients/{client}/lease/end",
    },
    legacy: &[],
    cli: Some(["rc", "end"]),
    perm: "rc.read",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: end,
};

/// The `{client}` that names no client: the only one connected.
pub const ONLY: &str = "-";

/// How long a client has to answer after consent is granted (or not needed),
/// by default and at most (`?timeout_ms=`).
pub const TIMEOUT: Duration = Duration::from_secs(5);
pub const TIMEOUT_MAX: Duration = Duration::from_secs(30);

/// How long a run of steps has, by default (at most [`TIMEOUT_MAX`]).
pub const RUN_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a question waits on the client for its answer, by default and at
/// most, and what may come on top there: the owner is typing (30 s), then the
/// pressed button's steps (15 s), and the way back.
pub const ASK_TIMEOUT: Duration = Duration::from_secs(60);
pub const ASK_EXTRA: Duration = Duration::from_secs(50);

/// How long a client may hold a bot consent prompt open, by default and at
/// most (`?consent_timeout_ms=`; `0` means no wait / immediate `rc_consent_pending`).
pub const CONSENT_TIMEOUT: Duration = Duration::from_secs(60);
pub const CONSENT_TIMEOUT_MAX: Duration = Duration::from_secs(120);

fn list(c: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(json!({"clients": c.host.rc_clients()}))
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let mut body = json!({});
    if let Some(p) = c.req.query("paths") {
        let paths: Vec<&str> = p.split(',').filter(|s| !s.is_empty()).collect();
        body["paths"] = json!(paths);
    }
    let reason = parse_reason(c.req.query("reason"))?;
    relay(c, "show", None, body, None, reason)
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    let state = c.req.body.get("state").cloned().unwrap_or(Value::Null);
    if !state.as_object().is_some_and(|o| !o.is_empty()) {
        return Err(ServiceError::bad_request(
            "give `state`: an object of path -> value (`axe rc set companion.form=side`)",
        ));
    }
    let if_rev = parse_if_rev(c.req.body.get("if_rev"))?;
    let reason = parse_reason_val(c.req.body.get("reason"))?;
    relay(c, "set", None, state, if_rev, reason)
}

fn act(c: &Call) -> Result<Reply, ServiceError> {
    let args = match c.req.body.get("args") {
        None | Some(Value::Null) => json!({}),
        Some(v @ Value::Object(_)) => v.clone(),
        Some(_) => return Err(ServiceError::bad_request("`args` is an object")),
    };
    let if_rev = parse_if_rev(c.req.body.get("if_rev"))?;
    let reason = parse_reason_val(c.req.body.get("reason"))?;
    relay(c, "do", Some(c.req.param("action")), args, if_rev, reason)
}

fn run(c: &Call) -> Result<Reply, ServiceError> {
    let steps = parse_steps(&c.req.body)?;
    let reason = parse_reason_val(c.req.body.get("reason"))?;
    relay(c, "run", None, steps, None, reason)
}

/// The `steps` of a run, as the client gets them; it checks each one.
pub fn parse_steps(body: &Value) -> Result<Value, ServiceError> {
    match body.get("steps") {
        Some(s) if s.as_array().is_some_and(|a| !a.is_empty()) => Ok(json!({"steps": s})),
        _ => Err(ServiceError::bad_request(
            "give `steps`: a list such as [{\"set\": {\"companion.form\": \"side\"}}]",
        )),
    }
}

fn ask(c: &Call) -> Result<Reply, ServiceError> {
    let ask = parse_ask(&c.req.body)?;
    let reason = parse_reason_val(c.req.body.get("reason"))?;
    relay(c, "ask", None, ask, None, reason)
}

/// The question of `rc.ask`, as the client gets it; it checks all of it.
pub fn parse_ask(body: &Value) -> Result<Value, ServiceError> {
    if !body["question"]
        .as_str()
        .is_some_and(|q| !q.trim().is_empty())
    {
        return Err(ServiceError::bad_request(
            "give `question`, and `buttons` ([{\"id\": \"yes\", \"label\": \"Yes\"}]) or `text` ({})",
        ));
    }
    let mut ask = body.clone();
    if let Some(o) = ask.as_object_mut() {
        // What every body of the CLI and the envelope carry beside it.
        for k in ["reason", "actor", "session"] {
            o.remove(k);
        }
    }
    Ok(ask)
}

/// Whether a question that ended with this error on the client goes on in the
/// chat: the window is not there (any more). Any other error is an answer.
pub fn goes_to_chat(e: &ServiceError) -> bool {
    matches!(
        e.code.as_ref(),
        "rc_offline" | "rc_unavailable" | "rc_timeout"
    )
}

/// Posts `actor`'s unanswered question as an ordinary message of the bot, its
/// buttons as chat buttons: a later press wakes the bot. In the chat the run
/// works for when the owner is in it, else in the bot's own chat with the
/// owner. The caller's answer then names the message.
pub fn move_to_chat(host: &dyn Host, actor: &Value, ask: &Value) -> Result<Value, ServiceError> {
    let failed = |e: &str| {
        rc_error(
            409,
            "rc_not_moved".into(),
            &format!("nobody answered in the window, and the question could not go to the chat: {e}"),
            Some("ask there with `axe chat send`"),
        )
    };
    let who = actor["principal"].as_str().unwrap_or_default();
    let (Some(bot), Some(run)) = (who.strip_prefix("bot:"), actor["run"].as_i64()) else {
        return Err(failed("only a bot run has a chat"));
    };
    let buttons = ask["buttons"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let post = Post {
        text: ask["question"].as_str().unwrap_or_default().trim().into(),
        buttons: buttons
            .iter()
            .filter_map(|b| Some((b["label"].as_str()?.into(), b["id"].as_str()?.into())))
            .collect(),
        client: "headless_cli".into(),
        ..Post::default()
    };
    let sink = host.chat_sink();
    let mut conn = host.conn(false);
    let mut send = || -> anyhow::Result<(i64, i64)> {
        let own = axe_core::bot_context::of_run(&conn, run)?
            .and_then(|(_, k)| messaging::chat_of_key(&k))
            .filter(|&c| {
                [who, iam::OWNER]
                    .iter()
                    .all(|p| messaging::is_member(&conn, c, p).unwrap_or(false))
            });
        let chat = match own {
            Some(c) => c,
            None => {
                messaging::pair(&mut conn, sink.as_ref(), iam::OWNER, bot, remote::epoch())?.id
            }
        };
        let m = messaging::post_from(
            &mut conn,
            sink.as_ref(),
            who,
            chat,
            &post,
            remote::epoch_ms(),
            Chain::Run(run),
        )?;
        Ok((chat, m.id))
    };
    let (chat, message) = send().map_err(|e| failed(&format!("{e:#}")))?;
    drop(conn);
    host.changed_on(&Topics::of([Topic::Chats]));
    Ok(json!({"answer": null, "moved": {"chat": chat, "message": message}}))
}

/// What the caller of a question that nobody answered gets.
pub fn unanswered(host: &dyn Host, actor: &Value, ask: &Value) -> Result<Value, ServiceError> {
    if actor["kind"] == "bot" {
        return move_to_chat(host, actor, ask);
    }
    Ok(json!({"answer": null, "timed_out": true}))
}

fn end(c: &Call) -> Result<Reply, ServiceError> {
    relay(c, "end", None, json!({}), None, None)
}

pub fn parse_if_rev(raw: Option<&Value>) -> Result<Option<u64>, ServiceError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| ServiceError::bad_request("`if_rev` must be a non-negative integer")),
    }
}

pub fn parse_reason(raw: Option<&str>) -> Result<Option<String>, ServiceError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(s) if s.chars().count() <= 200 && !s.chars().any(char::is_control) => {
            Ok(Some(s.to_string()))
        }
        Some(_) => Err(ServiceError::bad_request(
            "`reason` must be at most 200 printable characters",
        )),
    }
}

pub fn parse_reason_val(raw: Option<&Value>) -> Result<Option<String>, ServiceError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_str() {
            Some(s) => parse_reason(Some(s)),
            None => Err(ServiceError::bad_request("`reason` must be a string")),
        },
    }
}

/// Parses `?timeout_ms=`, clamping to `[100 ms, TIMEOUT_MAX]` (default
/// [`TIMEOUT`], a run of steps [`RUN_TIMEOUT`]); a question 1 s to
/// [`ASK_TIMEOUT`], its default.
pub fn parse_timeout(raw: Option<&str>, verb: &str) -> Result<Duration, ServiceError> {
    let (least, most) = match verb {
        "ask" => (Duration::from_secs(1), ASK_TIMEOUT),
        _ => (Duration::from_millis(100), TIMEOUT_MAX),
    };
    match raw {
        None if verb == "ask" => Ok(ASK_TIMEOUT),
        None if verb == "run" => Ok(RUN_TIMEOUT),
        None => Ok(TIMEOUT),
        Some(t) => Ok(t
            .parse::<u64>()
            .map(Duration::from_millis)
            .map_err(|_| ServiceError::bad_request(format!("invalid timeout_ms {t:?}")))?
            .clamp(least, most)),
    }
}

/// Parses `?consent_timeout_ms=`, clamping to `[0, CONSENT_TIMEOUT_MAX]`
/// (default [`CONSENT_TIMEOUT`]). `0` disables consent waiting (`--no-wait`).
pub fn parse_consent_timeout(raw: Option<&str>) -> Result<Duration, ServiceError> {
    match raw {
        None => Ok(CONSENT_TIMEOUT),
        Some(t) => Ok(t
            .parse::<u64>()
            .map(Duration::from_millis)
            .map_err(|_| ServiceError::bad_request(format!("invalid consent_timeout_ms {t:?}")))?
            .min(CONSENT_TIMEOUT_MAX)),
    }
}

/// One request to the client the call names, and its answer: the client's
/// reply as it sent it, or its error as a [`ServiceError`] (a 4xx: a
/// client never reports a server fault).
fn relay(
    c: &Call,
    verb: &str,
    path: Option<&str>,
    body: Value,
    if_rev: Option<u64>,
    reason: Option<String>,
) -> Result<Reply, ServiceError> {
    let timeout = parse_timeout(c.req.query("timeout_ms"), verb)?;
    let consent_timeout = if verb == "end" {
        Duration::ZERO
    } else {
        parse_consent_timeout(c.req.query("consent_timeout_ms"))?
    };
    let actor_val = actor(c.host, c.caller);
    let is_bot = actor_val["kind"].as_str() == Some("bot");
    let mut req = json!({
        "verb": verb,
        "actor": actor_val,
        "body": body,
        "timeout_ms": timeout.as_millis() as u64,
    });
    if is_bot && verb != "end" {
        req["consent_timeout_ms"] = json!(consent_timeout.as_millis() as u64);
    }
    if let Some(p) = path {
        req["path"] = json!(p);
    }
    if let Some(r) = if_rev {
        req["if_rev"] = json!(r);
    }
    if let Some(reason) = reason {
        req["reason"] = json!(reason);
    }
    let overall = overall(verb, is_bot, consent_timeout, timeout);
    let asked = (verb == "ask").then(|| (req["actor"].clone(), req["body"].clone()));
    let answer = match c.host.rc_request(c.req.param("client"), req, overall) {
        Ok(r) if r["ok"].as_bool() == Some(true) => {
            Ok(r.get("body").cloned().unwrap_or(Value::Null))
        }
        Ok(r) => Err(client_error(&r["error"])),
        Err(e) => Err(e),
    };
    match asked {
        Some((actor, ask)) => Reply::ok(settle_ask(c.host, &actor, &ask, answer)?),
        None => Reply::ok(answer?),
    }
}

/// How long the server waits for the client's answer to `verb`.
pub fn overall(verb: &str, is_bot: bool, consent: Duration, timeout: Duration) -> Duration {
    let work = match verb {
        "ask" => timeout + ASK_EXTRA,
        _ => timeout,
    };
    if is_bot && verb != "end" {
        consent + work
    } else {
        work
    }
}

/// The caller's answer from the client's: an unanswered question, and a bot's
/// whose window is gone, goes on in the chat.
pub fn settle_ask(
    host: &dyn Host,
    actor: &Value,
    ask: &Value,
    answer: Result<Value, ServiceError>,
) -> Result<Value, ServiceError> {
    match answer {
        Ok(b) if b["unanswered"] == true => unanswered(host, actor, ask),
        Err(e) if actor["kind"] == "bot" && goes_to_chat(&e) => move_to_chat(host, actor, ask),
        other => other,
    }
}

/// Who calls, as the client is told: the principal, its kind (`owner`,
/// `bot` or `task`, else `other`) and a run credential's run. The
/// credential's own principal, whether or not the server checks it; with no
/// credential (an open server) the owner, as the server treats it.
pub fn actor(host: &dyn Host, caller: &Caller) -> Value {
    let token = caller
        .by
        .token_id
        .and_then(|id| iam::get(&host.conn(true), id).ok().flatten());
    let principal = match (&token, &caller.checked) {
        (Some(t), _) => t.principal.clone(),
        (None, Some(ctx)) => ctx.principal.clone(),
        (None, None) => iam::OWNER.to_string(),
    };
    let kind = if principal == iam::OWNER {
        "owner"
    } else if principal.starts_with("bot:") {
        "bot"
    } else if principal == iam::AGENT {
        "task"
    } else {
        "other"
    };
    let run = token.and_then(|t| t.run_id);
    json!({"principal": principal, "kind": kind, "run": run})
}

/// A client's `{status, code, message, hint}` as a [`ServiceError`]: the
/// status clamped to 4xx, the code an `rc_` name (else `rc_error`).
pub fn client_error(e: &Value) -> ServiceError {
    let status = e["status"]
        .as_u64()
        .filter(|s| (400..500).contains(s))
        .unwrap_or(400) as u16;
    let code = e["code"]
        .as_str()
        .filter(|c| {
            c.len() <= 40
                && c.starts_with("rc_")
                && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        })
        .unwrap_or("rc_error")
        .to_string();
    let message: String = e["message"]
        .as_str()
        .unwrap_or("the client refused")
        .chars()
        .take(500)
        .collect();
    let hint = e["hint"]
        .as_str()
        .map(|h| h.chars().take(500).collect::<String>());
    let mut err = rc_error(status, code, &message, hint.as_deref());
    if let Some(ms) = e["retry_after_ms"].as_u64() {
        err = err.with("retry_after_ms", ms);
    }
    if let Some(rev) = e["rev"].as_u64() {
        err = err.with("rev", rev);
    }
    if let Some(reason) = e["reason"].as_str() {
        let r: String = reason.chars().take(64).collect();
        if !r.is_empty() {
            err = err.with("reason", r);
        }
    }
    if let Some(driver) = e.get("driver").filter(|v| v.is_object() || v.is_string()) {
        err = err.with("driver", driver.clone());
    }
    err
}

/// An rc error: its message reads `<code>: <message>` (plus the hint), so a
/// CLI that prints only `error` shows all three; `code` and `hint` are
/// fields too.
pub fn rc_error(status: u16, code: String, message: &str, hint: Option<&str>) -> ServiceError {
    let text = match hint {
        Some(h) if !h.is_empty() => format!("{code}: {message} ({h})"),
        _ => format!("{code}: {message}"),
    };
    let mut e = ServiceError::coded(status, code, text);
    if let Some(h) = hint.filter(|h| !h.is_empty()) {
        e = e.with("hint", h);
    }
    e
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_error_stays_a_client_error() {
        let e = client_error(&json!({"status": 500, "code": "rc_invalid",
            "message": "companion.form: must be one of pill, card, focus, side", "hint": "pill"}));
        assert_eq!((e.status, e.code.as_ref()), (400, "rc_invalid"));
        assert_eq!(
            e.body()["error"],
            "rc_invalid: companion.form: must be one of pill, card, focus, side (pill)"
        );
        assert_eq!(e.body()["hint"], "pill");
        let e = client_error(&json!({"status": 409, "code": "internal", "message": "x"}));
        assert_eq!((e.status, e.code.as_ref()), (409, "rc_error"));
        assert_eq!(e.body()["code"], "rc_error");
        let e = client_error(&json!(null));
        assert_eq!((e.status, e.code.as_ref()), (400, "rc_error"));
    }
}
