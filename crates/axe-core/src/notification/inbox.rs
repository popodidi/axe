//! The owner's Inbox: the notification log as one group per thing. A group
//! is a task, a service, a routine, a chat, a thread, a node, a runtime or
//! the server itself; each event names its group as it is written
//! (`notifications.group_ref`), so there is no second table.
//!
//! What a thing is now, its name and whether it waits for the owner are not
//! stored either: each list asks the task, the service or the runtime.
//!
//! An archived event is out of the Inbox and in its archive ([`View`]). A group
//! is archived up to an event, so what comes later brings it back, with only
//! the new events. Old events go by themselves ([`prune`]).
use std::collections::{HashMap, HashSet};

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{bump, mark, row, Notification, COLUMNS, OWNER};
use crate::bot::ts;
use crate::db::has_column;
use crate::messaging::{self, CoreEvent, EventSink};
use crate::runtime::NEEDS_LOGIN;
use crate::subscription::Mutes;

/// The group of what the server says about itself.
pub const SERVER: &str = "server";
/// Events a group in the list carries: unfolding it needs no second request.
pub const NEWEST: usize = 5;
/// Groups with news, or that wait for the owner, one list returns at most.
pub const NEW_CAP: usize = 200;
/// Earlier groups on one page.
pub const PAGE: usize = 50;
/// Events of one group on one page.
pub const EVENTS_PAGE: usize = 20;
/// How long an event stays after it was read or archived, whichever came
/// later, and how long one nobody read does.
pub const KEEP_READ_DAYS: i64 = 90;
pub const KEEP_UNREAD_DAYS: i64 = 365;
/// Events one [`prune`] call drops at most.
pub const PRUNE_BATCH: usize = 500;

/// The group of each event stored before groups were: what [`super::New`]
/// gives an event of its kind today.
const FILL: &str = "UPDATE notifications SET group_ref=COALESCE(CASE
   WHEN kind LIKE 'chat.%' THEN 'chat:'||json_extract(data,'$.chat_id')
   WHEN kind IN ('server.runtime','server.runtime_result','server.nearly_out')
     THEN 'runtime:'||json_extract(data,'$.node')||':'||json_extract(data,'$.runtime')
   END, source_ref)";

/// v69: each event's group, and whether only the Inbox shows it. The index
/// answers the list's question about every group without reading a row.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    if !has_column(tx, "notifications", "group_ref")? {
        tx.execute_batch(
            "ALTER TABLE notifications ADD COLUMN group_ref TEXT NOT NULL DEFAULT ''",
        )?;
        tx.execute_batch(FILL)?;
    }
    if !has_column(tx, "notifications", "inbox_only")? {
        tx.execute_batch(
            "ALTER TABLE notifications ADD COLUMN inbox_only INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS notifications_group
           ON notifications(principal, group_ref, id, read_at, archived_at)",
    )?;
    Ok(())
}

/// The group of chat or thread `chat`.
pub(crate) fn chat_group(chat: i64) -> String {
    format!("chat:{chat}")
}

/// The group of runtime `name` of node `node`.
pub fn runtime_group(node: &str, name: &str) -> String {
    format!("runtime:{node}:{name}")
}

/// One thing with news for the owner, now or before.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Group {
    /// `task:12`, `service:feed`, `routine:3`, `chat:4`, `node:<id>`,
    /// `runtime:<node>:<name>` or `server`.
    pub group: String,
    /// `task`, `service`, `routine`, `chat`, `thread`, `node`, `runtime` or
    /// `server`.
    pub kind: String,
    /// What the thing is called now.
    pub name: String,
    /// How many of its events are new.
    pub new: i64,
    /// A service's new failures, added up: one event can report several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failures: Option<i64>,
    /// What a task, a service or a runtime is now (`escalated`, `running`,
    /// `needs_login`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// It waits for the owner now: an escalated task, or a runtime that
    /// needs a login.
    pub waiting: bool,
    /// Its newest events ([`NEWEST`]), newest first, read ones too.
    pub events: Vec<Notification>,
    /// It has events before these ([`events`]).
    pub more: bool,
}

/// Which events are asked for: those in the Inbox, or the archived ones. A
/// group that came back is in both, each with its own events.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum View {
    #[default]
    Inbox,
    Archive,
}

impl View {
    /// The condition on `notifications` of its events.
    fn sql(self) -> &'static str {
        match self {
            View::Inbox => "archived_at IS NULL",
            View::Archive => "archived_at IS NOT NULL",
        }
    }
}

/// The Inbox, or its archive ([`list`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Inbox {
    /// How many things in the Inbox have news, also with the archive: what a
    /// badge shows.
    pub count: i64,
    /// Those with news and those that wait for the owner, newest first, then
    /// the earlier ones, newest first. In the archive all are earlier ones.
    pub groups: Vec<Group>,
    /// What to pass as `before` for the next page of earlier groups; none:
    /// this is the last one.
    pub next: Option<i64>,
}

/// One page of a group's events ([`events`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Events {
    pub group: String,
    pub events: Vec<Notification>,
    /// What to pass as `before` for the next page; none: this is the last.
    pub next: Option<i64>,
}

/// A group before it is looked up: its newest event and how many are new.
struct Head {
    group: String,
    newest: i64,
    new: i64,
}

/// Every group of `view` that is not muted, the one with the newest event
/// first.
fn heads(conn: &Connection, view: View) -> Result<Vec<Head>> {
    let mut all: Vec<Head> = conn
        .prepare_cached(&format!(
            "SELECT group_ref, MAX(id), COUNT(*)-COUNT(read_at) FROM notifications
             WHERE principal=?1 AND {} GROUP BY group_ref",
            view.sql()
        ))?
        .query_map([OWNER], |r| {
            Ok(Head {
                group: r.get(0)?,
                newest: r.get(1)?,
                new: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    all.sort_unstable_by_key(|h| std::cmp::Reverse(h.newest));
    let mutes = Mutes::of_owner(conn)?;
    if !mutes.is_empty() {
        let mut shown = Vec::with_capacity(all.len());
        for h in all {
            if !muted(conn, &mutes, &h)? {
                shown.push(h);
            }
        }
        all = shown;
    }
    Ok(all)
}

fn muted(conn: &Connection, mutes: &Mutes, h: &Head) -> Result<bool> {
    let Some(chat) = chat_of(&h.group) else {
        return Ok(false);
    };
    let (sender, parent): (Option<String>, Option<i64>) = conn
        .prepare_cached(
            "SELECT json_extract(n.data,'$.sender'), c.parent_chat_id FROM notifications n
             LEFT JOIN chats c ON c.id=?2 WHERE n.id=?1",
        )?
        .query_row(params![h.newest, chat], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let bot = sender.unwrap_or_default();
    Ok(mutes.chat(chat, parent, bot.trim_start_matches("bot:")))
}

fn chat_of(group: &str) -> Option<i64> {
    group.strip_prefix("chat:")?.parse().ok()
}

/// The groups that wait for the owner now.
fn waiting(conn: &Connection, runtimes: &HashMap<String, String>) -> Result<HashSet<String>> {
    let mut waits: HashSet<String> = conn
        .prepare_cached("SELECT 'task:'||id FROM tasks WHERE state='escalated'")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let logins = runtimes.iter().filter(|(_, s)| *s == NEEDS_LOGIN);
    waits.extend(logins.map(|(g, _)| g.clone()));
    Ok(waits)
}

/// The owner's Inbox, or its archive. `runtimes` is what each runtime is now,
/// by its group ([`runtime_group`]), as the nodes last reported. With `before`
/// (an event's id), only earlier groups whose newest event came before it.
pub fn list(
    conn: &Connection,
    runtimes: &HashMap<String, String>,
    view: View,
    before: Option<i64>,
) -> Result<Inbox> {
    // One snapshot: a group read meanwhile is neither missing nor here twice.
    let tx = conn.unchecked_transaction()?;
    let waits = waiting(&tx, runtimes)?;
    let mut all = heads(&tx, View::Inbox)?;
    let count = all.iter().filter(|h| h.new > 0).count() as i64;
    if view == View::Archive {
        all = heads(&tx, view)?;
    }
    let (now, earlier): (Vec<&Head>, Vec<&Head>) = all
        .iter()
        .partition(|h| view == View::Inbox && (h.new > 0 || waits.contains(&h.group)));
    let mut earlier = earlier
        .into_iter()
        .filter(|h| before.is_none_or(|b| h.newest < b))
        .peekable();
    let mut page: Vec<&Head> = match before {
        Some(_) => vec![],
        None => now.into_iter().take(NEW_CAP).collect(),
    };
    let old: Vec<&Head> = earlier.by_ref().take(PAGE).collect();
    let next = match (earlier.peek(), old.last()) {
        (Some(_), Some(last)) => Some(last.newest),
        _ => None,
    };
    page.extend(old);
    let groups = page
        .into_iter()
        .map(|h| group(&tx, h, view, runtimes, waits.contains(&h.group)))
        .collect::<Result<_>>()?;
    Ok(Inbox {
        count,
        groups,
        next,
    })
}

/// A page of `group`'s events in `view`, newest first: those before `before`,
/// or the newest.
pub fn events(conn: &Connection, group: &str, view: View, before: Option<i64>) -> Result<Events> {
    let mut events = newest(conn, group, view, before, EVENTS_PAGE + 1)?;
    if events.is_empty() && before.is_none() {
        match view {
            View::Inbox => bail!("inbox group {group:?} not found"),
            View::Archive => bail!("archived inbox group {group:?} not found"),
        }
    }
    let more = events.len() > EVENTS_PAGE;
    events.truncate(EVENTS_PAGE);
    Ok(Events {
        group: group.to_string(),
        next: events.last().filter(|_| more).map(|n| n.id),
        events,
    })
}

fn newest(
    conn: &Connection,
    group: &str,
    view: View,
    before: Option<i64>,
    limit: usize,
) -> Result<Vec<Notification>> {
    Ok(conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM notifications
             WHERE principal=?1 AND group_ref=?2 AND id<?3 AND {}
             ORDER BY id DESC LIMIT ?4",
            view.sql()
        ))?
        .query_map(
            params![OWNER, group, before.unwrap_or(i64::MAX), limit as i64],
            row,
        )?
        .collect::<rusqlite::Result<_>>()?)
}

fn group(
    conn: &Connection,
    h: &Head,
    view: View,
    runtimes: &HashMap<String, String>,
    waiting: bool,
) -> Result<Group> {
    let mut events = newest(conn, &h.group, view, None, NEWEST + 1)?;
    let more = events.len() > NEWEST;
    events.truncate(NEWEST);
    let (kind, id) = h.group.split_once(':').unwrap_or((&h.group, ""));
    let mut kind = kind;
    let mut state = None;
    let mut failures = None;
    let mut name = None;
    match kind {
        "task" => {
            let found: Option<(String, String)> = conn
                .prepare_cached("SELECT title, state FROM tasks WHERE id=?1")?
                .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            (name, state) = found.unzip();
        }
        "service" => {
            name = Some(id.to_string());
            state = conn
                .prepare_cached(
                    "SELECT json_extract(status,'$.state') FROM services WHERE name=?1",
                )?
                .query_row([id], |r| r.get(0))
                .optional()?
                .flatten();
            if h.new > 0 {
                failures = conn
                    .prepare_cached(
                        "SELECT SUM(COALESCE(json_extract(data,'$.times'),1)) FROM notifications
                         WHERE principal=?1 AND group_ref=?2 AND read_at IS NULL
                           AND archived_at IS NULL AND kind='service.failed'",
                    )?
                    .query_row(params![OWNER, h.group], |r| r.get(0))?;
            }
        }
        "routine" => {
            name = conn
                .prepare_cached("SELECT json_extract(config,'$.name') FROM routines WHERE id=?1")?
                .query_row([id], |r| r.get(0))
                .optional()?
                .flatten();
        }
        "chat" => {
            let chat = chat_of(&h.group).unwrap_or_default();
            if let Some((title, thread)) = messaging::named(conn, chat)? {
                name = Some(title);
                if thread {
                    kind = messaging::THREAD;
                }
            }
        }
        "runtime" => {
            name = id.rsplit_once(':').map(|(_, n)| n.to_string());
            state = runtimes.get(&h.group).cloned();
        }
        "node" => name = Some(id.to_string()),
        _ => name = Some("Server".into()),
    }
    let name = name.filter(|n| !n.is_empty());
    Ok(Group {
        group: h.group.clone(),
        kind: kind.to_string(),
        name: name.unwrap_or_else(|| h.group.clone()),
        new: h.new,
        failures,
        state,
        waiting,
        events,
        more,
    })
}

/// What [`read`] marks: one group, or everything the Inbox shows, up to the
/// newest event the reader saw. What came later stays new.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReadWhat {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all: bool,
    /// The newest event the reader saw.
    pub upto: i64,
}

/// Whether the log has anything of `group`; an error if not.
fn known(conn: &Connection, group: &str) -> Result<()> {
    let known: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM notifications WHERE principal=?1 AND group_ref=?2)",
        params![OWNER, group],
        |r| r.get(0),
    )?;
    if !known {
        bail!("inbox group {group:?} not found");
    }
    Ok(())
}

/// The owner's read mark in chat `chat` moved forward: as if it was read
/// there.
fn tell_read(sink: &dyn EventSink, chat: i64, seq: i64) {
    sink.emit(CoreEvent::ReadCursorUpdated {
        chat,
        principal: OWNER.to_string(),
        seq,
    });
}

/// The events newly read, and each chat whose read mark moved.
type NewlyRead = (Vec<i64>, Vec<(i64, Mark)>);

/// Marks `groups` read up to event `upto`, inside the caller's transaction:
/// the events newly read, and each chat whose read mark moved, with from
/// where to where.
fn read_in(tx: &Transaction, groups: &[String], upto: i64) -> Result<NewlyRead> {
    let ids = mark(
        tx,
        OWNER,
        "group_ref IN (SELECT value FROM json_each(?2,'$.groups')) AND id<=json_extract(?2,'$.upto')",
        &json!({"groups": groups, "upto": upto}),
    )?;
    let mut moved = Vec::new();
    for chat in groups.iter().filter_map(|g| chat_of(g)) {
        let seen: Option<i64> = tx.query_row(
            "SELECT MAX(json_extract(data,'$.message_id')) FROM notifications
             WHERE principal=?1 AND group_ref=?2 AND id<=?3",
            params![OWNER, chat_group(chat), upto],
            |r| r.get(0),
        )?;
        // No mark of the owner's in a chat between two bots.
        if let Some((from, to)) = seen
            .map(|m| messaging::move_read(tx, OWNER, chat, m))
            .transpose()?
            .flatten()
        {
            if to > from {
                moved.push((chat, Mark { from, to }));
            }
        }
    }
    Ok((ids, moved))
}

/// Marks a group, or all, read; the events newly read. A chat's read mark
/// moves along, in the same transaction.
pub fn read(conn: &mut Connection, sink: &dyn EventSink, what: &ReadWhat) -> Result<Vec<i64>> {
    if what.group.is_some() == what.all {
        bail!("give a group or all");
    }
    if what.upto < 1 {
        bail!("upto: the id of the newest event you saw");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let groups: Vec<String> = match &what.group {
        Some(g) => {
            known(&tx, g)?;
            vec![g.clone()]
        }
        None => heads(&tx, View::Inbox)?
            .into_iter()
            .filter(|h| h.new > 0)
            .map(|h| h.group)
            .collect(),
    };
    let (ids, moved) = read_in(&tx, &groups, what.upto)?;
    tx.commit()?;
    for (chat, m) in moved {
        tell_read(sink, chat, m.to);
    }
    Ok(ids)
}

/// Which group [`archive`] takes, up to the newest event the reader saw.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArchiveWhat {
    pub group: String,
    pub upto: i64,
}

/// The owner's read mark in a chat: where it was and where it went.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Mark {
    pub from: i64,
    pub to: i64,
}

/// What [`archive`] changed. Given to [`unarchive`] as it is, it undoes that.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Archived {
    pub group: String,
    /// The events it archived. Left out in [`unarchive`]: all archived ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<Vec<i64>>,
    /// Those of them that were new.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub read: Vec<i64>,
    /// How far it moved the owner's read mark, if the group is a chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark: Option<Mark>,
}

/// Archives a group up to the newest event the reader saw, which reads it as
/// [`read`] does. What came later stays, and what comes brings the group back.
pub fn archive(
    conn: &mut Connection,
    sink: &dyn EventSink,
    what: &ArchiveWhat,
) -> Result<Archived> {
    if what.upto < 1 {
        bail!("upto: the id of the newest event you saw");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    known(&tx, &what.group)?;
    let (read, moved) = read_in(&tx, std::slice::from_ref(&what.group), what.upto)?;
    let mut archived: Vec<i64> = tx
        .prepare(
            "UPDATE notifications SET archived_at=?4
             WHERE principal=?1 AND group_ref=?2 AND id<=?3 AND archived_at IS NULL RETURNING id",
        )?
        .query_map(
            params![OWNER, what.group, what.upto, ts(crate::remote::epoch())],
            |r| r.get(0),
        )?
        .collect::<rusqlite::Result<_>>()?;
    archived.sort_unstable();
    if !archived.is_empty() {
        bump();
    }
    tx.commit()?;
    for (chat, m) in &moved {
        tell_read(sink, *chat, m.to);
    }
    Ok(Archived {
        group: what.group.clone(),
        archived: Some(archived),
        read,
        mark: moved.first().map(|(_, m)| *m),
    })
}

/// Brings a group back from the archive; the events it brought back. With
/// what [`archive`] answered, only those events: the ones that were new are
/// new again, and a chat's read mark is back where it was, unless the owner
/// read on in the chat meanwhile. Doing it twice changes nothing more.
pub fn unarchive(conn: &mut Connection, sink: &dyn EventSink, what: &Archived) -> Result<Vec<i64>> {
    if what.archived.is_none() && (!what.read.is_empty() || what.mark.is_some()) {
        bail!("archived: the events to bring back, with read or mark");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    known(&tx, &what.group)?;
    let mut back: Vec<i64> = tx
        .prepare(
            "UPDATE notifications SET archived_at=NULL
             WHERE principal=?1 AND group_ref=?2 AND archived_at IS NOT NULL
               AND (?3 IS NULL OR id IN (SELECT value FROM json_each(?3))) RETURNING id",
        )?
        .query_map(
            params![
                OWNER,
                what.group,
                what.archived.as_ref().map(|a| json!(a).to_string())
            ],
            |r| r.get(0),
        )?
        .collect::<rusqlite::Result<_>>()?;
    back.sort_unstable();
    if back.is_empty() {
        return Ok(back);
    }
    let chat = chat_of(&what.group);
    let mut now = match chat {
        Some(chat) => messaging::read_mark(&tx, OWNER, chat)?,
        None => None,
    };
    let mut moved = false;
    if let (Some(chat), Some(at), Some(m)) = (chat, now, what.mark) {
        if at == m.to && m.from < m.to {
            messaging::put_read_back(&tx, OWNER, chat, m.from)?;
            now = Some(m.from);
            moved = true;
        }
    }
    // The reminder on Telegram that the archive called off is due again. One
    // called off by an earlier read, before the event was marked unread, is not.
    let again = json!(what
        .read
        .iter()
        .filter(|i| back.contains(i))
        .collect::<Vec<_>>())
    .to_string();
    let seen = now.unwrap_or(0);
    // Not what was settled while it was archived ([`settled`]).
    const NEW: &str = "id IN (SELECT value FROM json_each(?1)) AND read_at IS NOT NULL
       AND COALESCE(json_extract(data,'$.message_id'),?2+1)>?2
       AND json_extract(data,'$.settled') IS NOT read_seq";
    tx.execute(
        &format!(
            "UPDATE notification_deliveries SET sent_at=NULL, outcome=NULL
             WHERE outcome='read' AND EXISTS(SELECT 1 FROM notifications n
               WHERE n.id=notification_id AND n.read_at=sent_at AND n.{NEW})"
        ),
        params![again, seen],
    )?;
    tx.execute(
        &format!("UPDATE notifications SET read_at=NULL WHERE {NEW}"),
        params![again, seen],
    )?;
    bump();
    tx.commit()?;
    if let (Some(chat), true) = (chat, moved) {
        sink.emit(CoreEvent::ChatChanged { chat });
    }
    Ok(back)
}

/// Marks a group unread: its newest event is new again, and the owner's read
/// mark in its chat is before that message. The event, unless the group has
/// news already.
pub fn unread(conn: &mut Connection, sink: &dyn EventSink, group: &str) -> Result<Vec<i64>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    known(&tx, group)?;
    let (newest, new): (Option<i64>, i64) = tx.query_row(
        "SELECT MAX(id), COUNT(*)-COUNT(read_at) FROM notifications
         WHERE principal=?1 AND group_ref=?2 AND archived_at IS NULL",
        params![OWNER, group],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let Some(id) = newest else {
        bail!("inbox group {group:?} is archived: unarchive it first");
    };
    if new > 0 {
        return Ok(vec![]);
    }
    let mut moved = None;
    if let Some(chat) = chat_of(group) {
        if let Some(at) = messaging::read_mark(&tx, OWNER, chat)? {
            let (message, before): (i64, i64) = tx.query_row(
                "SELECT m.id, COALESCE((SELECT MAX(id) FROM chat_messages
                   WHERE chat_id=?2 AND id<m.id),0)
                 FROM (SELECT json_extract(data,'$.message_id') AS id FROM notifications
                       WHERE id=?1) m",
                params![id, chat],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if at >= message {
                messaging::put_read_back(&tx, OWNER, chat, before)?;
                moved = Some(chat);
            }
        }
    }
    // Its delivery stays settled: the owner has seen it, Telegram does not
    // repeat it.
    tx.execute("UPDATE notifications SET read_at=NULL WHERE id=?1", [id])?;
    bump();
    tx.commit()?;
    if let Some(chat) = moved {
        sink.emit(CoreEvent::ChatChanged { chat });
    }
    Ok(vec![id])
}

/// Drops events whose time is over ([`KEEP_READ_DAYS`], [`KEEP_UNREAD_DAYS`])
/// at `now`, at most `limit`, with their deliveries; how many. What still
/// waits for the owner stays, and what was marked unread, until it is read. So
/// does the newest event of each kind of a runtime whose state no node has
/// reported yet: it may wait. New ids and read numbers follow the highest, so
/// the events that hold them stay too.
pub fn prune(
    conn: &mut Connection,
    runtimes: &HashMap<String, String>,
    now: i64,
    limit: usize,
) -> Result<usize> {
    const DAY: i64 = 86_400;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let waits = waiting(&tx, runtimes)?;
    // Both halves start from an index: the read ones are found without their
    // rows, and few are unread.
    let old: Vec<i64> = tx
        .prepare(
            "WITH kept(id) AS (
               SELECT MAX(id) FROM notifications
               UNION ALL SELECT id FROM notifications
                 WHERE read_seq=(SELECT MAX(read_seq) FROM notifications)
               UNION ALL SELECT MAX(id) FROM notifications
                 WHERE principal=?1 AND group_ref LIKE 'runtime:%'
                   AND group_ref NOT IN (SELECT value FROM json_each(?5)) GROUP BY group_ref, kind),
             old(id, group_ref) AS (
               SELECT id, group_ref FROM notifications INDEXED BY notifications_group
                 WHERE principal=?1 AND read_at<?2 AND COALESCE(archived_at,'')<?2
               UNION ALL SELECT id, group_ref FROM notifications INDEXED BY notifications_unread
                 WHERE principal=?1 AND read_at IS NULL AND read_seq IS NULL AND created_at<?3)
             SELECT id FROM old WHERE group_ref NOT IN (SELECT value FROM json_each(?4))
               AND id NOT IN (SELECT id FROM kept WHERE id IS NOT NULL) LIMIT ?6",
        )?
        .query_map(
            params![
                OWNER,
                ts(now - KEEP_READ_DAYS * DAY),
                ts(now - KEEP_UNREAD_DAYS * DAY),
                json!(waits).to_string(),
                json!(runtimes.keys().collect::<Vec<_>>()).to_string(),
                limit as i64
            ],
            |r| r.get(0),
        )?
        .collect::<rusqlite::Result<_>>()?;
    if old.is_empty() {
        return Ok(0);
    }
    let ids = json!(old).to_string();
    tx.execute(
        "DELETE FROM notification_deliveries
         WHERE notification_id IN (SELECT value FROM json_each(?1))",
        [&ids],
    )?;
    tx.execute(
        "DELETE FROM notifications WHERE id IN (SELECT value FROM json_each(?1))",
        [&ids],
    )?;
    bump();
    tx.commit()?;
    Ok(old.len())
}

/// The thing of `group` changed without an event of its own (a task was
/// resumed, a service runs again, a runtime works): its row, in the Inbox or
/// the archive, shows it.
pub fn changed(conn: &Connection, group: &str) -> Result<()> {
    let has: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM notifications
             WHERE principal=?1 AND group_ref=?2)",
        )?
        .query_row(params![OWNER, group], |r| r.get(0))?;
    if has {
        bump();
    }
    Ok(())
}

/// Task `task` is not escalated any more: its question is settled, whoever
/// did it. One that is archived was read by that: undoing the archive does not
/// make it new again.
pub(crate) fn settled(conn: &Connection, task: i64) -> Result<()> {
    let group = format!("task:{task}");
    mark(
        conn,
        OWNER,
        "kind='task.escalated' AND group_ref=json_extract(?2,'$')",
        &json!(group),
    )?;
    conn.execute(
        "UPDATE notifications SET data=json_set(data,'$.settled',read_seq)
         WHERE principal=?1 AND group_ref=?2 AND kind='task.escalated'
           AND archived_at IS NOT NULL",
        params![OWNER, group],
    )?;
    Ok(())
}
