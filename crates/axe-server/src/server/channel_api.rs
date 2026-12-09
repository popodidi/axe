//! API-managed channels on the server (store doc
//! `harvis/docs/decisions/axe-channels-and-cloud-login.md`, sections
//! 3.4.4-3.4.7): the startup import of `[telegram]`, starting each stored
//! channel in the gateway supervisor, and the channel and owner identity
//! routes. Storage is `channels.rs`; the pollers are `telegram.rs`.
// Without the gateway, only the reads and deletes are live.
#![cfg_attr(not(feature = "telegram"), allow(dead_code, unused_imports))]
use std::sync::Arc;

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ok, writer, HttpError, Request, Response, State};
use crate::channels::{self, Channel, Key, Options, ACTIVE, DISABLED, ERROR, PAIRING, TELEGRAM};
use crate::db::Actor;

#[cfg(feature = "telegram")]
use crate::telegram::{self, ChannelSpec, Gateway};

/// The Bot API base URL: `AXE_TELEGRAM_API_BASE` (test stubs), else the
/// leftover `[telegram] api_base`, else Telegram's.
pub(super) fn api_base(cfg: &crate::config::Config) -> String {
    std::env::var("AXE_TELEGRAM_API_BASE")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| cfg.telegram.as_ref().map(|t| t.api_base.clone()))
        .unwrap_or_else(|| "https://api.telegram.org".into())
}

/// The long-poll timeout: the leftover `[telegram] poll_timeout`, else 30 s.
pub(super) fn poll_timeout(cfg: &crate::config::Config) -> u64 {
    cfg.telegram.as_ref().map_or(30, |t| t.poll_timeout)
}

/// Wakes the change stream (`/api/events`): the portal refetches.
fn changed(st: &State) {
    crate::core::Axe::changed(st);
}

fn key(st: &State) -> Result<Key> {
    Key::load_or_create(&Key::path_for(&st.db_path))
}

fn conflict(msg: impl Into<String>) -> anyhow::Error {
    HttpError(409, msg.into()).into()
}

fn bad(msg: impl Into<String>) -> anyhow::Error {
    HttpError(400, msg.into()).into()
}

/// A channel for the API: the stored row plus whether its poller runs.
fn view(st: &State, c: &Channel) -> Value {
    let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
    v["running"] = json!(running(st, c.id));
    v
}

#[cfg(feature = "telegram")]
fn running(st: &State, id: i64) -> bool {
    st.telegram.as_ref().is_some_and(|g| g.is_running(id))
}

#[cfg(not(feature = "telegram"))]
fn running(_: &State, _: i64) -> bool {
    false
}

// ---------------------------------------------------------------------------
// Startup.

/// Imports `[telegram]` (bots not imported before whose axe bot exists),
/// printing what it did; `[telegram]` itself is otherwise ignored.
#[cfg(feature = "telegram")]
fn import_config(st: &State) {
    let Some(t) = &st.cfg.telegram else {
        return;
    };
    for w in t.warnings() {
        eprintln!("telegram: {w}");
    }
    let r = key(st).and_then(|k| channels::import(&mut st.conn(), &k, t, &Actor::new("import")));
    match r {
        Ok(plan) => {
            for b in plan.importing() {
                eprintln!(
                    "axe server: imported [[telegram.bot]] {} into the database ({})",
                    b.config, b.action
                );
            }
            for b in plan.bots.iter().filter(|b| b.action.starts_with("wait")) {
                eprintln!(
                    "axe server: [[telegram.bot]] {}: no axe bot of that name yet; imported when it is created",
                    b.config
                );
            }
            if plan.importing().next().is_some() {
                changed(st);
            } else if plan.settled() {
                eprintln!(
                    "axe server: [telegram] was imported into the database{}; remove it from config.toml. \
                     Manage channels with `axe bot channel` or the portal.",
                    imported_on(st).map(|d| format!(" on {d}")).unwrap_or_default()
                );
            }
        }
        Err(e) => {
            eprintln!("axe server: [telegram] import failed, retried at the next start: {e:#}")
        }
    }
}

/// When the first `[telegram]` import ran.
#[cfg(feature = "telegram")]
fn imported_on(st: &State) -> Option<String> {
    channels::first_import(&st.conn()).ok().flatten()
}

/// At server start: imports `[telegram]`, sets the owner, starts every
/// `active` and `pairing` channel, then the gateway's threads.
#[cfg(feature = "telegram")]
pub(super) fn startup(st: &Arc<State>) {
    let Some(gw) = st.telegram.clone() else {
        return;
    };
    import_config(st);
    match channels::telegram_owner(&st.conn()) {
        Ok(o) => gw.set_owner(o),
        Err(e) => eprintln!("axe server: owner identity: {e:#}"),
    }
    let list = channels::list(&st.conn()).unwrap_or_else(|e| {
        eprintln!("axe server: channels: {e:#}");
        Vec::new()
    });
    for c in list
        .iter()
        .filter(|c| c.state == ACTIVE || c.state == PAIRING)
    {
        start(st, &gw, c);
    }
    eprintln!("axe server: telegram gateway for bots {:?}", gw.names());
    gw.start(Arc::clone(st) as Arc<dyn crate::core::Axe>);
}

#[cfg(not(feature = "telegram"))]
pub(super) fn startup(st: &Arc<State>) {
    if st.cfg.telegram.is_some() {
        eprintln!(
            "axe server: [telegram] is configured but {}; ignoring it",
            super::NO_TELEGRAM
        );
    }
}

/// Starts channel `c` in the gateway; a token that cannot be unsealed
/// turns it `error` (replace token) instead.
#[cfg(feature = "telegram")]
fn start(st: &State, gw: &Arc<Gateway>, c: &Channel) {
    let token = (|| -> Result<String> {
        let sealed = channels::secret(&st.conn(), c.id)?
            .ok_or_else(|| anyhow::anyhow!("{}", channels::TOKEN_MISSING))?;
        key(st)?.open(c.id, &sealed)
    })();
    match token {
        Ok(token) => gw.start_channel(ChannelSpec {
            id: c.id,
            bot: c.bot.clone(),
            token,
            chats: c.chats.clone(),
            pairing: c.state == PAIRING,
            ops: c.ops,
            options: c.options.clone(),
        }),
        Err(e) => {
            let msg = format!("{e:#}");
            eprintln!("axe server: bot {}: telegram channel: {msg}", c.bot);
            let conn = st.conn();
            let _ = channels::set_state(&conn, c.id, ERROR, Some(&msg));
            let _ = channels::event(
                &conn,
                Some(c.id),
                "error",
                &Actor::new("server"),
                &json!({"error": msg}),
            );
            drop(conn);
            changed(st);
            // Once through any working channel (progressive setup's
            // `attention`, task 2996); the portal shows it on the bot.
            let _ = super::owner_alert(
                st,
                &c.bot,
                &format!("Telegram channel of bot {} stopped: {msg}", c.bot),
            );
        }
    }
}

/// After bot `name` is created: imports its `[[telegram.bot]]`, if the
/// config has one not imported yet, and starts it.
#[cfg(feature = "telegram")]
pub(super) fn bot_created(st: &State, name: &str) {
    let (Some(t), Some(gw)) = (&st.cfg.telegram, &st.telegram) else {
        return;
    };
    let pending = channels::import_plan(&st.conn(), t)
        .map(|p| p.importing().any(|b| b.bot.as_deref() == Some(name)))
        .unwrap_or(false);
    if !pending {
        return;
    }
    import_config(st);
    let owner = channels::telegram_owner(&st.conn());
    if let Ok(o) = owner {
        gw.set_owner(o);
    }
    // Not in the `if let`: its guard would still hold the connection.
    let c = channels::for_bot(&st.conn(), name, TELEGRAM);
    if let Ok(Some(c)) = c {
        if c.state == ACTIVE || c.state == PAIRING {
            start(st, gw, &c);
        }
    }
}

#[cfg(not(feature = "telegram"))]
pub(super) fn bot_created(_: &State, _: &str) {}

/// After bot `name` is archived or unarchived: its Telegram poller follows
/// its channel's state (a disabled channel stops, a re-enabled one starts).
#[cfg(feature = "telegram")]
pub(super) fn bot_archived(st: &State, name: &str) {
    let Some(gw) = &st.telegram else {
        return;
    };
    // Not in the `if let`: its guard would still hold the connection.
    let c = channels::for_bot(&st.conn(), name, TELEGRAM);
    if let Ok(Some(c)) = c {
        if c.state == ACTIVE || c.state == PAIRING {
            start(st, gw, &c);
        } else {
            gw.stop_channel(c.id);
        }
    }
}

#[cfg(not(feature = "telegram"))]
pub(super) fn bot_archived(_: &State, _: &str) {}

// ---------------------------------------------------------------------------
// Routes.

#[derive(Deserialize)]
struct Connect {
    token: String,
    #[serde(default)]
    take_over: bool,
    /// Escape hatch: no pairing; the owner's user id and the chats.
    #[serde(default)]
    owner_user_id: Option<i64>,
    #[serde(default)]
    chats: Vec<i64>,
    #[serde(default)]
    ops: bool,
    #[serde(default)]
    options: Option<OptionsPatch>,
}

#[derive(Deserialize, Default)]
struct OptionsPatch {
    web_links: Option<bool>,
    thinking_activity: Option<bool>,
}

impl OptionsPatch {
    fn apply(&self, mut o: Options) -> Options {
        if let Some(v) = self.web_links {
            o.web_links = v;
        }
        if let Some(v) = self.thinking_activity {
            o.thinking_activity = v;
        }
        o
    }
}

#[derive(Deserialize)]
struct Patch {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    ops: Option<bool>,
    #[serde(default)]
    options: Option<OptionsPatch>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    new_bot: bool,
    #[serde(default)]
    take_over: bool,
}

/// The channel and owner identity routes; `None` when the path is not one.
pub(super) fn route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "channels"]) => {
            let list = channels::list(&st.conn())?;
            let out: Vec<Value> = list.iter().map(|c| view(st, c)).collect();
            ok(200, &json!({"channels": out}))
        }
        ("GET", ["api", "bots", name, "channels"]) => {
            crate::bot::get(&st.conn(), name).map_err(|e| HttpError(404, format!("{e:#}")))?;
            let list = channels::list(&st.conn())?;
            let out: Vec<Value> = list
                .iter()
                .filter(|c| c.bot == *name)
                .map(|c| view(st, c))
                .collect();
            ok(200, &json!({"channels": out}))
        }
        ("GET", ["api", "bots", name, "channels", kind, "events"]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let c = channel_of(st, name, kind)?;
            let limit = req
                .query("limit")
                .and_then(|l| l.parse().ok())
                .unwrap_or(50);
            ok(
                200,
                &json!({"events": channels::events(&st.conn(), c.id, limit)?}),
            )
        }
        ("PUT", ["api", "bots", name, "channels", kind]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let actor = writer(st, req, req.json()?);
            connect(st, name, req.json()?, actor)
        }
        ("PATCH", ["api", "bots", name, "channels", kind]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let actor = writer(st, req, req.json()?);
            patch(st, name, req.json()?, actor)
        }
        ("POST", ["api", "bots", name, "channels", kind, "pair"]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let actor = writer(st, req, req.json()?);
            repair(st, name, actor)
        }
        ("DELETE", ["api", "bots", name, "channels", kind]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let actor = writer(st, req, req.json()?);
            remove(st, name, actor)
        }
        ("GET", ["api", "owner", "identities"]) => ok(
            200,
            &json!({"identities": channels::identities(&st.conn())?}),
        ),
        ("DELETE", ["api", "owner", "identities", kind]) => {
            channels::check_kind(kind).map_err(|e| bad(format!("{e:#}")))?;
            let actor = writer(st, req, req.json()?);
            let removed = {
                let conn = st.conn();
                let removed = channels::delete_owner(&conn, kind)?;
                if removed {
                    channels::event(&conn, None, "owner_reset", &actor, &json!({"kind": kind}))?;
                }
                removed
            };
            #[cfg(feature = "telegram")]
            if let Some(gw) = &st.telegram {
                gw.set_owner(None);
            }
            changed(st);
            ok(200, &json!({"removed": removed}))
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

fn channel_of(st: &State, bot: &str, kind: &str) -> Result<Channel> {
    crate::bot::get(&st.conn(), bot).map_err(|e| HttpError(404, format!("{e:#}")))?;
    channels::for_bot(&st.conn(), bot, kind)?.ok_or_else(|| {
        HttpError(
            404,
            format!("bot {bot} has no {kind} channel; connect one with `axe bot channel {kind} connect {bot}`"),
        )
        .into()
    })
}

/// What `getMe` and `getWebhookInfo` say about a token.
#[cfg(feature = "telegram")]
struct Checked {
    id: String,
    username: Option<String>,
}

/// Checks a token against Telegram: `getMe` must answer (400 invalid
/// token), and no webhook may be set (409) unless `take_over`, which
/// deletes it. The token never appears in an error.
#[cfg(feature = "telegram")]
fn check(st: &State, token: &str, take_over: bool) -> Result<Checked> {
    channels::check_token(token).map_err(|e| bad(format!("{e:#}")))?;
    let api = telegram::Api::new(&super::channel_api::api_base(&st.cfg), token, 0);
    let me = api.call("getMe", &json!({})).map_err(|e| match e.code {
        Some(401 | 404) => bad(format!("invalid token: Telegram says {}", e.description)),
        _ => HttpError(502, format!("Telegram getMe failed: {e}")).into(),
    })?;
    if me["is_bot"] == false {
        return Err(bad("invalid token: not a bot"));
    }
    let id = me["id"]
        .as_i64()
        .ok_or_else(|| HttpError(502, "Telegram getMe returned no id".into()))?
        .to_string();
    let hook = api
        .call("getWebhookInfo", &json!({}))
        .map_err(|e| HttpError(502, format!("Telegram getWebhookInfo failed: {e}")))?;
    if hook["url"].as_str().is_some_and(|u| !u.is_empty()) {
        if !take_over {
            return Err(conflict(
                "webhook set: this token delivers updates to a webhook; pass take_over (--take-over) to delete it and poll here",
            ));
        }
        api.call("deleteWebhook", &json!({}))
            .map_err(|e| HttpError(502, format!("Telegram deleteWebhook failed: {e}")))?;
    }
    Ok(Checked {
        id,
        username: me["username"].as_str().map(String::from),
    })
}

/// The `pair_url` for a code.
fn pair_url(username: Option<&str>, code: &str) -> String {
    format!(
        "https://t.me/{}?start={code}",
        username.unwrap_or("<your bot>")
    )
}

#[cfg(not(feature = "telegram"))]
fn connect(_: &State, _: &str, _: Connect, _: Actor) -> Result<Response> {
    Err(conflict(super::NO_TELEGRAM))
}

/// `PUT /api/bots/{n}/channels/telegram`.
#[cfg(feature = "telegram")]
fn connect(st: &State, name: &str, b: Connect, actor: Actor) -> Result<Response> {
    let gw = st
        .telegram
        .clone()
        .ok_or_else(|| conflict("the telegram gateway is not running"))?;
    let bot = crate::bot::get(&st.conn(), name).map_err(|e| HttpError(404, format!("{e:#}")))?;
    if channels::for_bot(&st.conn(), name, TELEGRAM)?.is_some() {
        return Err(conflict(format!(
            "bot {name} already has a telegram channel; replace its token with PATCH (`axe bot channel telegram rotate {name}`)"
        )));
    }
    let token = b.token.trim().to_string();
    let me = check(st, &token, b.take_over)?;
    let options = b
        .options
        .as_ref()
        .map(|o| o.apply(Options::default()))
        .unwrap_or_default();
    let direct = b.owner_user_id;
    if let Some(o) = direct {
        if o <= 0 {
            return Err(bad(
                "owner_user_id must be the owner's numeric Telegram user id",
            ));
        }
    }
    let chats: Vec<i64> = match (direct, b.chats.is_empty()) {
        (Some(o), true) => vec![o],
        _ => b.chats.clone(),
    };
    if direct.is_none() && !chats.is_empty() {
        return Err(bad("chats need owner_user_id (or pair instead)"));
    }
    let k = key(st)?;
    let (id, pairing) = {
        let mut conn = st.conn();
        let tx = conn.transaction()?;
        if let Some(other) = channels::by_external(&tx, TELEGRAM, &me.id)? {
            let c = channels::get(&tx, other)?;
            return Err(conflict(format!(
                "this Telegram bot is already connected to axe bot {}",
                c.bot
            )));
        }
        if let (Some(o), Some(cur)) = (direct, channels::owner(&tx, TELEGRAM)?) {
            if cur.external_user_id != o.to_string() {
                return Err(conflict(
                    "owner_user_id differs from this axe's owner; reset the owner first (DELETE /api/owner/identities/telegram)",
                ));
            }
        }
        let id = channels::insert(
            &tx,
            &channels::NewChannel {
                bot_id: bot.id,
                kind: TELEGRAM,
                external_id: Some(me.id.clone()),
                username: me.username.clone(),
                state: if direct.is_some() { ACTIVE } else { PAIRING },
                ops: b.ops,
                options,
                last_error: None,
            },
        )?;
        channels::set_secret(&tx, id, &k.seal(id, &token))?;
        if let Some(o) = direct {
            if channels::owner(&tx, TELEGRAM)?.is_none() {
                channels::set_owner(&tx, TELEGRAM, &o.to_string(), None)?;
            }
            for c in &chats {
                channels::add_chat(&tx, id, *c, None)?;
            }
        }
        let pairing = match direct {
            Some(_) => None,
            None => Some(channels::new_pairing(&tx, id, crate::remote::epoch())?),
        };
        channels::event(
            &tx,
            Some(id),
            "connect",
            &actor,
            &json!({"bot_user": me.id, "username": me.username, "paired": direct.is_some(), "chats": chats}),
        )?;
        tx.commit()?;
        (id, pairing)
    };
    let owner = channels::telegram_owner(&st.conn());
    if let Ok(o) = owner {
        gw.set_owner(o);
    }
    let c = channels::get(&st.conn(), id)?;
    start(st, &gw, &c);
    changed(st);
    let mut out = view(st, &c);
    if let Some((code, expires)) = pairing {
        out["pair_url"] = json!(pair_url(me.username.as_deref(), &code));
        out["expires_at"] = json!(expires);
    }
    ok(201, &out)
}

#[cfg(not(feature = "telegram"))]
fn patch(_: &State, _: &str, _: Patch, _: Actor) -> Result<Response> {
    Err(conflict(super::NO_TELEGRAM))
}

/// `PATCH /api/bots/{n}/channels/telegram`: enable or disable, the ops
/// flag, options, or a new token; restarts only that channel's poller.
#[cfg(feature = "telegram")]
fn patch(st: &State, name: &str, b: Patch, actor: Actor) -> Result<Response> {
    let gw = st
        .telegram
        .clone()
        .ok_or_else(|| conflict("the telegram gateway is not running"))?;
    let c = channel_of(st, name, TELEGRAM)?;
    let mut pairing = None;
    let mut changes = serde_json::Map::new();
    if let Some(token) = &b.token {
        let token = token.trim().to_string();
        let me = check(st, &token, b.take_over)?;
        let same = c.external_id.as_deref().is_none_or(|e| e == me.id);
        if !same && !b.new_bot {
            return Err(conflict(
                "this token is for a different Telegram bot; pass new_bot (--new-bot) to switch bots (the owner pairs again)",
            ));
        }
        let k = key(st)?;
        let mut conn = st.conn();
        let tx = conn.transaction()?;
        if let Some(other) = channels::by_external(&tx, TELEGRAM, &me.id)?.filter(|o| *o != c.id) {
            let o = channels::get(&tx, other)?;
            return Err(conflict(format!(
                "this Telegram bot is already connected to axe bot {}",
                o.bot
            )));
        }
        channels::set_secret(&tx, c.id, &k.seal(c.id, &token))?;
        channels::set_identity_fields(&tx, c.id, Some(&me.id), me.username.as_deref())?;
        if same {
            if c.state == ERROR {
                let next = if c.chats.is_empty() { PAIRING } else { ACTIVE };
                channels::set_state(&tx, c.id, next, None)?;
            }
        } else {
            // A different Telegram bot: its chats are not known to it.
            channels::clear_chats(&tx, c.id)?;
            channels::set_state(&tx, c.id, PAIRING, None)?;
            pairing = Some(channels::new_pairing(&tx, c.id, crate::remote::epoch())?);
        }
        channels::event(
            &tx,
            Some(c.id),
            "rotate",
            &actor,
            &json!({"bot_user": me.id, "username": me.username, "new_bot": !same}),
        )?;
        tx.commit()?;
        changes.insert("token".into(), json!(true));
    }
    {
        let conn = st.conn();
        if let Some(on) = b.ops {
            channels::set_ops(&conn, c.id, TELEGRAM, on)?;
            changes.insert("ops".into(), json!(on));
        }
        if let Some(o) = &b.options {
            let next = o.apply(c.options.clone());
            channels::set_options(&conn, c.id, &next)?;
            changes.insert("options".into(), serde_json::to_value(&next)?);
        }
        if let Some(on) = b.enabled {
            if on && crate::bot::get(&conn, name)?.archived {
                return Err(conflict(format!(
                    "bot {name} is archived; unarchive it to turn its channel back on"
                )));
            }
            let cur: String = channels::get(&conn, c.id)?.state;
            if on && cur == DISABLED {
                let next = if c.chats.is_empty() { PAIRING } else { ACTIVE };
                channels::set_state(&conn, c.id, next, None)?;
                channels::event(&conn, Some(c.id), "enable", &actor, &json!({}))?;
            } else if on && cur == ERROR {
                let next = if c.chats.is_empty() { PAIRING } else { ACTIVE };
                channels::set_state(&conn, c.id, next, None)?;
                channels::event(
                    &conn,
                    Some(c.id),
                    "enable",
                    &actor,
                    &json!({"from": "error"}),
                )?;
            } else if !on && cur != DISABLED {
                channels::set_state(&conn, c.id, DISABLED, None)?;
                channels::event(&conn, Some(c.id), "disable", &actor, &json!({}))?;
            }
            changes.insert("enabled".into(), json!(on));
        }
        if b.ops.is_some() || b.options.is_some() {
            channels::event(
                &conn,
                Some(c.id),
                "set",
                &actor,
                &Value::Object(changes.clone()),
            )?;
        }
    }
    if changes.is_empty() {
        return Err(bad(
            "nothing to change: give enabled, ops, options or token",
        ));
    }
    let c = channels::get(&st.conn(), c.id)?;
    if c.state == ACTIVE || c.state == PAIRING {
        start(st, &gw, &c);
    } else {
        gw.stop_channel(c.id);
    }
    changed(st);
    let c = channels::get(&st.conn(), c.id)?;
    let mut out = view(st, &c);
    if let Some((code, expires)) = pairing {
        out["pair_url"] = json!(pair_url(c.username.as_deref(), &code));
        out["expires_at"] = json!(expires);
    }
    ok(200, &out)
}

/// `POST /api/bots/{n}/channels/telegram/pair`: a new owner pairing code.
fn repair(st: &State, name: &str, actor: Actor) -> Result<Response> {
    let c = channel_of(st, name, TELEGRAM)?;
    if c.state == DISABLED || c.state == ERROR {
        return Err(conflict(format!(
            "the channel is {}; enable it (or replace its token) first",
            c.state
        )));
    }
    let (code, expires) = {
        let conn = st.conn();
        let p = channels::new_pairing(&conn, c.id, crate::remote::epoch())?;
        channels::event(
            &conn,
            Some(c.id),
            "pair_code",
            &actor,
            &json!({"expires_at": p.1}),
        )?;
        p
    };
    changed(st);
    let mut out = view(st, &c);
    out["pair_url"] = json!(pair_url(c.username.as_deref(), &code));
    out["expires_at"] = json!(expires);
    ok(200, &out)
}

/// `DELETE /api/bots/{n}/channels/telegram`: stops the poller and deletes
/// the channel, its secret and pairings; message history stays.
fn remove(st: &State, name: &str, actor: Actor) -> Result<Response> {
    let c = channel_of(st, name, TELEGRAM)?;
    #[cfg(feature = "telegram")]
    if let Some(gw) = &st.telegram {
        gw.stop_channel(c.id);
    }
    {
        let mut conn = st.conn();
        let tx = conn.transaction()?;
        channels::delete(&tx, c.id)?;
        channels::event(
            &tx,
            Some(c.id),
            "delete",
            &actor,
            &json!({"bot": c.bot, "username": c.username}),
        )?;
        tx.commit()?;
    }
    changed(st);
    ok(200, &json!({"deleted": true, "bot": c.bot, "kind": c.kind}))
}
