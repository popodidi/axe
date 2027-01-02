//! How much there is on a server, once a day (UTC): its bots, routines,
//! services, nodes and tasks, and how many of them did something in the 24
//! hours before. Every number becomes a range here ([`Amount::of`]), and no
//! name is read. A kind that cannot be read has no line, and never a 0.
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};

use super::events::Event;
use super::names::{Amount, Item, NONE};
use super::recorder::Key;
use super::store::{self, DAY};
use crate::bot;
use crate::service::Status;

/// This process's part of the log: its folder and slot.
pub(super) static LOG: OnceLock<(PathBuf, String)> = OnceLock::new();
/// The day that is done with.
static DONE: Mutex<Option<u64>> = Mutex::new(None);

/// Records the day's lines unless the log has them already, so a server that
/// starts again the same day adds none. Cheap when there is nothing to do:
/// called all the time.
pub fn daily(db: &crate::db::Db) {
    let Some(r) = super::on() else { return };
    let now = super::now();
    let day = now / DAY;
    let mut done = DONE.lock().unwrap_or_else(|e| e.into_inner());
    // In the first seconds of a day the recorder is still at the last one's
    // end: the next call finds it there.
    if *done == Some(day) || r.day() != day {
        return;
    }
    if !LOG.get().is_some_and(|(dir, slot)| logged(dir, slot, day)) {
        let seen = read(&db.read().0, now as i64);
        let keys: Vec<Key> = seen.iter().map(Seen::key).collect();
        if !r.see_on(day, &keys) {
            return;
        }
    }
    *done = Some(day);
}

/// Whether `slot`'s log has the lines of `day`.
fn logged(dir: &std::path::Path, slot: &str, day: u64) -> bool {
    let (from, until) = (day * DAY, (day + 1) * DAY);
    let name = Event::Scale.shape().name;
    !store::read_slot(dir, slot, from, until, |e| e == name).is_empty()
}

/// One kind of thing. `active`: `None` when it is not known, or not counted
/// for that kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seen {
    pub item: Item,
    pub total: Amount,
    pub active: Option<Amount>,
}

impl Seen {
    fn key(&self) -> Key {
        let active = self.active.map_or(NONE, Amount::name);
        Key::new(Event::Scale, &[self.item.name(), self.total.name(), active])
    }
}

/// What there is at `now` (Unix seconds).
pub fn read(conn: &Connection, now: i64) -> Vec<Seen> {
    let since = now - DAY as i64;
    let known = |item, what: Result<(usize, Option<usize>)>| match what {
        Ok((total, active)) => Some(Seen {
            item,
            total: Amount::of(total),
            active: active.map(Amount::of),
        }),
        Err(e) => {
            crate::info!("axe: the number of {item:?}s is not in the activity log: {e:#}");
            None
        }
    };
    [
        known(Item::Bot, bots(conn, since)),
        known(Item::Routine, routines(conn, since)),
        known(Item::Service, services(conn, since)),
        known(Item::Node, nodes(conn)),
        known(Item::Task, tasks(conn, since)),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn ids(conn: &Connection, sql: &str, since: i64) -> Result<HashSet<i64>> {
    let mut stmt = conn.prepare(sql)?;
    let ids = stmt.query_map([bot::ts(since)], |r| r.get(0))?;
    Ok(ids.collect::<rusqlite::Result<_>>()?)
}

/// The bots that are not archived.
fn living(conn: &Connection) -> Result<HashSet<i64>> {
    let all = bot::list(conn)?.into_iter();
    Ok(all.filter(|b| !b.archived).map(|b| b.id).collect())
}

fn bots(conn: &Connection, since: i64) -> Result<(usize, Option<usize>)> {
    let all = living(conn)?;
    let ran = ids(
        conn,
        "SELECT DISTINCT bot_id FROM bot_runs WHERE ended_at IS NULL OR ended_at >= ?1",
        since,
    )?;
    Ok((all.len(), Some(all.intersection(&ran).count())))
}

/// Routines, and the schedules of bots: to a user both are work that comes
/// back by itself.
fn routines(conn: &Connection, since: i64) -> Result<(usize, Option<usize>)> {
    let (mut total, mut fired): (usize, usize) = conn.query_row(
        "SELECT COUNT(*), COUNT(CASE WHEN EXISTS (SELECT 1 FROM routine_occurrences o
             WHERE o.routine_id=r.id AND o.created_at >= ?1) THEN 1 END)
         FROM routines r WHERE r.archived=0",
        [bot::ts(since)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let living = living(conn)?;
    let mut stmt =
        conn.prepare("SELECT bot_id, COALESCE(last_fired_at >= ?1, 0) FROM bot_schedules")?;
    let schedules = stmt.query_map([bot::ts(since)], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?))
    })?;
    for s in schedules {
        let (bot, recent) = s?;
        if living.contains(&bot) {
            total += 1;
            fired += usize::from(recent);
        }
    }
    Ok((total, Some(fired)))
}

fn services(conn: &Connection, since: i64) -> Result<(usize, Option<usize>)> {
    let mut stmt = conn.prepare("SELECT status, schedule IS NOT NULL FROM services")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?;
    let (mut total, mut active) = (0, 0);
    for row in rows {
        let (status, scheduled) = row?;
        // What no node has reported yet.
        let status = match status.as_str() {
            "{}" => Status::default(),
            s => serde_json::from_str(s)?,
        };
        total += 1;
        active += usize::from(was_up(conn, &status, scheduled, since)?);
    }
    Ok((total, Some(active)))
}

/// Whether a service had a process after `since`.
fn was_up(conn: &Connection, s: &Status, scheduled: bool, since: i64) -> Result<bool> {
    let after = |at: &Option<String>| {
        let at = at.as_deref().and_then(|t| {
            let t = chrono::DateTime::parse_from_rfc3339(t).ok()?;
            Some(t.timestamp())
        });
        at.is_some_and(|t| t >= since)
    };
    if after(&s.started_at) || after(&s.finished_at) {
        return Ok(true);
    }
    if s.state == "running" {
        // Up for longer, as far as its node was heard from since.
        let heard: Option<i64> = conn
            .query_row(
                "SELECT expires FROM dispatcher WHERE id=?1",
                [&s.dispatcher],
                |r| r.get(0),
            )
            .optional()?;
        return Ok(heard.map_or(after(&s.reported_at), |t| t >= since));
    }
    // One that ran for longer and ended: the report that said so. A scheduled
    // one says when its run ended.
    Ok(!scheduled && s.started_at.is_some() && after(&s.reported_at))
}

fn nodes(conn: &Connection) -> Result<(usize, Option<usize>)> {
    let sql = "SELECT COUNT(*) FROM nodes WHERE state != 'removed'";
    Ok((conn.query_row(sql, [], |r| r.get(0))?, None))
}

fn tasks(conn: &Connection, since: i64) -> Result<(usize, Option<usize>)> {
    let total = conn.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))?;
    let ran = ids(
        conn,
        "SELECT DISTINCT task_id FROM runs WHERE ended_at IS NULL OR ended_at >= ?1",
        since,
    )?;
    Ok((total, Some(ran.len())))
}
