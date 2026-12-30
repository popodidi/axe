//! Archiving a bot (task 3032): a reversible retire that keeps all its data.
//!
//! [`archive`] turns off everything that makes a bot act or show, in one
//! transaction: it pauses the bot (the node kills a live run, `bot::control`,
//! and no wake starts a run), cancels its queued wakes, pauses its enabled
//! schedules and disables its live Telegram channel (it owns no services by
//! then: they are open work, below) (token, chats and routing stay stored; the server stops the
//! poller). The `archive` event records exactly what it turned off, and the
//! bot reads as archived while that is its latest `archive`/`unarchive`
//! event ([`crate::bot::Bot::archived`]), so archiving needs no column.
//!
//! [`unarchive`] turns back on only what that event lists and is still off:
//! the bot's state (active again only if archive paused it), the schedules,
//! the services and the Telegram channel. Wakes queued while it was
//! archived (task events of its subscriptions, a killed run's returned
//! prompt) are dropped, so it does not wake on a backlog.
//!
//! Nothing is deleted: runs, messages, notes, board, events and the
//! declarations stay. Hard delete is a separate owner decision.
//!
//! Work is always owned by an active bot (store doc
//! harvis/docs/decisions/axe-bot-owned-primitives.md §1), so [`archive`]
//! refuses a bot that owns open work ([`OpenWork`]: open tasks, goals not
//! done or dropped, routines not archived, services, open tunnels) and lists
//! it; `--transfer-to bot:<other>` gives all of it to another active bot in
//! the same transaction first.
use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::bot::{self, ts};
use crate::channels::{self, ACTIVE, DISABLED, PAIRING, TELEGRAM};
use crate::db::Actor;
use crate::service::{self, Tunnels};

/// What [`archive`] turned off, or what [`unarchive`] turned back on. The
/// body of the `archive` and `unarchive` events.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BotArchiveChange"))]
pub struct Change {
    pub bot: String,
    /// The bot's state before archiving (`active` or `paused`); on
    /// unarchive, the state it is in now.
    pub state: String,
    /// The live run the node kills (archive only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub live_run: Option<i64>,
    /// Queued wakes cancelled (archive) or dropped as backlog (unarchive).
    #[serde(default)]
    pub wakes: usize,
    /// Schedules paused (archive) or resumed (unarchive).
    #[serde(default)]
    pub schedules: Vec<String>,
    /// Services started (unarchive) that an archive from before task 3390
    /// stopped; an archive now refuses a bot with services.
    #[serde(default)]
    pub services: Vec<String>,
    /// The Telegram channel's state before it was disabled (archive), or
    /// the state it is back in (unarchive); `None`: left alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub telegram: Option<String>,
    /// The bot the open work went to (archive `--transfer-to`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub transfer_to: Option<String>,
    /// The open work given to `transfer_to`.
    #[serde(default, skip_serializing_if = "OpenWork::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<OpenWork>", optional))]
    pub transferred: OpenWork,
}

/// The open work a bot owns: what refuses its archive.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct OpenWork {
    /// Tasks not done.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<i64>>", optional))]
    pub tasks: Vec<i64>,
    /// Goals not done or dropped, by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub goals: Vec<String>,
    /// Routines not archived, by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<i64>>", optional))]
    pub routines: Vec<i64>,
    /// Services, by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub services: Vec<String>,
    /// Open tunnels of its own (not a service's), by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub tunnels: Vec<String>,
}

impl OpenWork {
    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty()
            && self.goals.is_empty()
            && self.routines.is_empty()
            && self.services.is_empty()
            && self.tunnels.is_empty()
    }

    /// `2 open tasks (#3162, #3201) and 1 service (sync)`.
    pub fn describe(&self) -> String {
        fn part(n: usize, one: &str, many: &str, items: Vec<String>) -> Option<String> {
            (n > 0).then(|| {
                let what = if n == 1 { one } else { many };
                format!("{n} {what} ({})", items.join(", "))
            })
        }
        let parts: Vec<String> = [
            part(
                self.tasks.len(),
                "open task",
                "open tasks",
                self.tasks.iter().map(|t| format!("#{t}")).collect(),
            ),
            part(
                self.goals.len(),
                "open goal",
                "open goals",
                self.goals.clone(),
            ),
            part(
                self.routines.len(),
                "routine",
                "routines",
                self.routines.iter().map(|r| format!("#{r}")).collect(),
            ),
            part(
                self.services.len(),
                "service",
                "services",
                self.services.clone(),
            ),
            part(
                self.tunnels.len(),
                "open tunnel",
                "open tunnels",
                self.tunnels.clone(),
            ),
        ]
        .into_iter()
        .flatten()
        .collect();
        match parts.split_last() {
            None => "nothing".into(),
            Some((last, [])) => last.clone(),
            Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        }
    }
}

/// The open work bot `name` owns ([`OpenWork`]).
pub fn open_work(conn: &Connection, name: &str) -> Result<OpenWork> {
    let owner = format!("bot:{name}");
    let ids = |sql: &str| -> Result<Vec<String>> {
        Ok(conn
            .prepare(sql)?
            .query_map([&owner], |r| r.get::<_, rusqlite::types::Value>(0))?
            .map(|v| {
                v.map(|v| match v {
                    rusqlite::types::Value::Integer(i) => i.to_string(),
                    rusqlite::types::Value::Text(t) => t,
                    _ => String::new(),
                })
            })
            .collect::<rusqlite::Result<_>>()?)
    };
    let mut routines = Vec::new();
    for r in crate::routine::list(conn)? {
        if !r.archived && crate::routine::owner(conn, &r)? == owner {
            routines.push(r.id);
        }
    }
    Ok(OpenWork {
        tasks: ids("SELECT id FROM tasks WHERE owner=?1 AND state!='done' ORDER BY id")?
            .iter()
            .filter_map(|i| i.parse().ok())
            .collect(),
        goals: ids(
            "SELECT name FROM goals WHERE owner=?1 AND state NOT IN ('done','dropped') ORDER BY id",
        )?,
        routines,
        services: ids("SELECT name FROM services WHERE owner=?1 ORDER BY name")?,
        tunnels: ids(
            "SELECT t.id FROM tunnels t WHERE t.owner=?1 AND t.state='open'
               AND NOT EXISTS (SELECT 1 FROM services s WHERE s.tunnel_id = t.id)
             ORDER BY t.created_at, t.id",
        )?,
    })
}

/// Gives `work` (bot `from`'s) to `to` (`bot:<name>`, checked): each task,
/// goal and routine gets its owner event; each service moves as `axe
/// service set --owner` does (restarted in the new bot's run folder).
fn transfer(
    tx: &Transaction,
    actor: &Actor,
    from: &str,
    to: &str,
    work: &OpenWork,
    tunnels: Option<&Tunnels>,
) -> Result<()> {
    let from = format!("bot:{from}");
    for &id in &work.tasks {
        tx.execute("UPDATE tasks SET owner=?2 WHERE id=?1", params![id, to])?;
        crate::db::write_event(tx, actor, id, "owner", Some(&from), Some(to), None)?;
    }
    let at = ts(crate::remote::epoch());
    for name in &work.goals {
        let g = crate::goal::get(tx, name)?;
        tx.execute(
            "UPDATE goals SET owner=?2, updated_at=?3 WHERE id=?1",
            params![g.id, to, at],
        )?;
        let body = json!({"from": from, "to": to, "why": "bot archived"}).to_string();
        crate::goal::event(tx, g.id, actor, "owner", None, None, &body, &at)?;
    }
    for &id in &work.routines {
        crate::routine::give(tx, actor, id, &from, to)?;
    }
    for name in &work.services {
        let s = service::get(tx, name)?;
        let d = service::Declare {
            owner: Some(to.to_string()),
            ..Default::default()
        };
        service::declare_in(tx, actor, name, &s.spec, &d, tunnels)?;
    }
    for id in &work.tunnels {
        tx.execute("UPDATE tunnels SET owner=?2 WHERE id=?1", params![id, to])?;
    }
    Ok(())
}

/// Cancels every queued wake of bot `id` (and the task events batched into
/// them); returns how many.
fn drop_queued(tx: &Transaction, id: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM bot_feed WHERE wake_id IN
           (SELECT id FROM bot_wakes WHERE bot_id=?1 AND run_id IS NULL)",
        [id],
    )?;
    Ok(tx.execute(
        "DELETE FROM bot_wakes WHERE bot_id=?1 AND run_id IS NULL",
        [id],
    )?)
}

/// Archives bot `name` (refused when it already is); returns what it
/// turned off. Refused while it owns open work ([`open_work`]), unless
/// `transfer_to` (`bot:<other>`, an active bot) takes it over first. The
/// caller stops the Telegram poller when `telegram` is set.
pub fn archive(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    transfer_to: Option<&str>,
    tunnels: Option<&Tunnels>,
) -> Result<Change> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let b = bot::get(&tx, name)?;
    if b.archived {
        bail!("bot {name} is already archived");
    }
    if let Some(to) = transfer_to {
        if to == format!("bot:{}", b.name) {
            bail!("--transfer-to {to}: give the work to another bot than the one archived");
        }
        crate::db::check_work_owner(&tx, to)?;
    }
    let work = open_work(&tx, &b.name)?;
    if !work.is_empty() {
        let Some(to) = transfer_to else {
            bail!(
                "cannot archive bot:{}: owns {}; pass --transfer-to bot:<other> to reassign them",
                b.name,
                work.describe()
            );
        };
        transfer(&tx, actor, &b.name, to, &work, tunnels)?;
    }
    let now = ts(crate::remote::epoch());
    let mut c = Change {
        bot: b.name.clone(),
        state: b.state.clone(),
        live_run: b.live_run,
        transfer_to: transfer_to.filter(|_| !work.is_empty()).map(String::from),
        transferred: work,
        ..Default::default()
    };
    if b.state != "paused" {
        tx.execute(
            "UPDATE bots SET state='paused', updated_at=?1 WHERE id=?2",
            params![now, b.id],
        )?;
    }
    c.wakes = drop_queued(&tx, b.id)?;
    c.schedules = tx
        .prepare("SELECT name FROM bot_schedules WHERE bot_id=?1 AND enabled=1 ORDER BY name")?
        .query_map([b.id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    tx.execute(
        "UPDATE bot_schedules SET enabled=0, updated_at=?1 WHERE bot_id=?2 AND enabled=1",
        params![now, b.id],
    )?;
    if let Some(ch) = channels::for_bot(&tx, &b.name, TELEGRAM)? {
        if ch.state == ACTIVE || ch.state == PAIRING {
            channels::set_state(&tx, ch.id, DISABLED, None)?;
            channels::event(
                &tx,
                Some(ch.id),
                "disable",
                actor,
                &json!({"why": "bot archived"}),
            )?;
            c.telegram = Some(ch.state);
        }
    }
    bot::event(&tx, b.id, actor, "archive", &serde_json::to_string(&c)?)?;
    crate::search::upsert_bot(&tx, &b.name)?;
    tx.commit()?;
    Ok(c)
}

/// What the bot's latest `archive` event turned off.
fn archived_change(conn: &Connection, id: i64) -> Result<Change> {
    let body: Option<String> = conn
        .query_row(
            "SELECT body FROM bot_events WHERE bot_id=?1 AND kind='archive'
             ORDER BY id DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(body
        .and_then(|b| serde_json::from_str(&b).ok())
        .unwrap_or_default())
}

/// Unarchives bot `name` (refused when it is not archived): turns back on
/// what [`archive`] turned off and is still off. The caller starts the
/// Telegram poller when `telegram` is set.
pub fn unarchive(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    tunnels: Option<&Tunnels>,
) -> Result<Change> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let b = bot::get(&tx, name)?;
    if !b.archived {
        bail!("bot {name} is not archived");
    }
    let off = archived_change(&tx, b.id)?;
    let epoch = crate::remote::epoch();
    let now = ts(epoch);
    let mut c = Change {
        bot: b.name.clone(),
        state: b.state.clone(),
        ..Default::default()
    };
    // Dropped before the state changes, so no backlog wake starts a run.
    c.wakes = drop_queued(&tx, b.id)?;
    if off.state == "active" && b.state == "paused" {
        tx.execute(
            "UPDATE bots SET state='active', updated_at=?1 WHERE id=?2",
            params![now, b.id],
        )?;
        c.state = "active".into();
    }
    for name in &off.schedules {
        let s: Option<(i64, String, String)> = tx
            .query_row(
                "SELECT id, cron, timezone FROM bot_schedules
                 WHERE bot_id=?1 AND name=?2 AND enabled=0",
                params![b.id, name],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((id, cron, tz)) = s else { continue };
        let next = ts(crate::routine::next_after(&cron, &tz, epoch)?);
        tx.execute(
            "UPDATE bot_schedules SET enabled=1, next_at=?1, updated_at=?2 WHERE id=?3",
            params![next, now, id],
        )?;
        c.schedules.push(name.clone());
    }
    let services = service::list(&tx, Some(&b.name))?;
    for name in &off.services {
        if services.iter().any(|s| &s.name == name && !s.enabled) {
            service::set_enabled_in(&tx, actor, name, true, tunnels)?;
            c.services.push(name.clone());
        }
    }
    if let (Some(_), Some(ch)) = (&off.telegram, channels::for_bot(&tx, &b.name, TELEGRAM)?) {
        if ch.state == DISABLED {
            let next = if ch.chats.is_empty() { PAIRING } else { ACTIVE };
            channels::set_state(&tx, ch.id, next, None)?;
            channels::event(
                &tx,
                Some(ch.id),
                "enable",
                actor,
                &json!({"why": "bot unarchived"}),
            )?;
            c.telegram = Some(next.into());
        }
    }
    bot::event(&tx, b.id, actor, "unarchive", &serde_json::to_string(&c)?)?;
    crate::search::upsert_bot(&tx, &b.name)?;
    tx.commit()?;
    Ok(c)
}
