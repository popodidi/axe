//! The owner's Inbox: the notification log as one group per thing. A group
//! is a task, a service, a routine, a chat, a thread, a node, a runtime or
//! the server itself; each event names its group as it is written
//! (`notifications.group_ref`), so there is no second table.
//!
//! What a thing is now, its name and whether it waits for the owner are not
//! stored either: each list asks the task, the service or the runtime.
use std::collections::{HashMap, HashSet};

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{bump, mark, row, Notification, COLUMNS, OWNER};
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

/// The Inbox ([`list`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Inbox {
    /// How many things have news: what a badge shows.
    pub count: i64,
    /// Those with news and those that wait for the owner, newest first, then
    /// the earlier ones, newest first.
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

/// Every group that is not archived and not muted, the one with the newest
/// event first.
fn heads(conn: &Connection) -> Result<Vec<Head>> {
    let mut all: Vec<Head> = conn
        .prepare_cached(
            "SELECT group_ref, MAX(id), COUNT(*)-COUNT(read_at) FROM notifications
             WHERE principal=?1 AND archived_at IS NULL GROUP BY group_ref",
        )?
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

/// The owner's Inbox. `runtimes` is what each runtime is now, by its group
/// ([`runtime_group`]), as the nodes last reported. With `before` (an
/// event's id), only earlier groups whose newest event came before it.
pub fn list(
    conn: &Connection,
    runtimes: &HashMap<String, String>,
    before: Option<i64>,
) -> Result<Inbox> {
    // One snapshot: a group read meanwhile is neither missing nor here twice.
    let tx = conn.unchecked_transaction()?;
    let mut waits: HashSet<String> = tx
        .prepare_cached("SELECT 'task:'||id FROM tasks WHERE state='escalated'")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let logins = runtimes.iter().filter(|(_, s)| *s == NEEDS_LOGIN);
    waits.extend(logins.map(|(g, _)| g.clone()));
    let all = heads(&tx)?;
    let count = all.iter().filter(|h| h.new > 0).count() as i64;
    let (now, earlier): (Vec<&Head>, Vec<&Head>) = all
        .iter()
        .partition(|h| h.new > 0 || waits.contains(&h.group));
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
        .map(|h| group(&tx, h, runtimes, waits.contains(&h.group)))
        .collect::<Result<_>>()?;
    Ok(Inbox {
        count,
        groups,
        next,
    })
}

/// A page of `group`'s events, newest first: those before `before`, or the
/// newest.
pub fn events(conn: &Connection, group: &str, before: Option<i64>) -> Result<Events> {
    let mut events = newest(conn, group, before, EVENTS_PAGE + 1)?;
    if events.is_empty() && before.is_none() {
        bail!("inbox group {group:?} not found");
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
    before: Option<i64>,
    limit: usize,
) -> Result<Vec<Notification>> {
    Ok(conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM notifications
             WHERE principal=?1 AND group_ref=?2 AND id<?3 AND archived_at IS NULL
             ORDER BY id DESC LIMIT ?4"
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
    runtimes: &HashMap<String, String>,
    waiting: bool,
) -> Result<Group> {
    let mut events = newest(conn, &h.group, None, NEWEST + 1)?;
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
            let known: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM notifications WHERE principal=?1 AND group_ref=?2)",
                params![OWNER, g],
                |r| r.get(0),
            )?;
            if !known {
                bail!("inbox group {g:?} not found");
            }
            vec![g.clone()]
        }
        None => heads(&tx)?
            .into_iter()
            .filter(|h| h.new > 0)
            .map(|h| h.group)
            .collect(),
    };
    let ids = mark(
        &tx,
        OWNER,
        "group_ref IN (SELECT value FROM json_each(?2,'$.groups')) AND id<=json_extract(?2,'$.upto')",
        &json!({"groups": groups, "upto": what.upto}),
    )?;
    let mut moved = Vec::new();
    for chat in groups.iter().filter_map(|g| chat_of(g)) {
        let seen: Option<i64> = tx.query_row(
            "SELECT MAX(json_extract(data,'$.message_id')) FROM notifications
             WHERE principal=?1 AND group_ref=?2 AND id<=?3",
            params![OWNER, chat_group(chat), what.upto],
            |r| r.get(0),
        )?;
        // No mark of the owner's in a chat between two bots.
        if let Some((from, to)) = seen
            .map(|m| messaging::move_read(&tx, OWNER, chat, m))
            .transpose()?
            .flatten()
        {
            if to > from {
                moved.push((chat, to));
            }
        }
    }
    tx.commit()?;
    for (chat, seq) in moved {
        sink.emit(CoreEvent::ReadCursorUpdated {
            chat,
            principal: OWNER.to_string(),
            seq,
        });
    }
    Ok(ids)
}

/// The thing of `group` changed without an event of its own (a task was
/// resumed, a service runs again, a runtime works): its row, if it has one,
/// shows it.
pub fn changed(conn: &Connection, group: &str) -> Result<()> {
    let has: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM notifications
             WHERE principal=?1 AND group_ref=?2 AND archived_at IS NULL)",
        )?
        .query_row(params![OWNER, group], |r| r.get(0))?;
    if has {
        bump();
    }
    Ok(())
}

/// Task `task` is not escalated any more: its question is settled, whoever
/// did it.
pub(crate) fn settled(conn: &Connection, task: i64) -> Result<()> {
    mark(
        conn,
        OWNER,
        "kind='task.escalated' AND group_ref=json_extract(?2,'$')",
        &json!(format!("task:{task}")),
    )?;
    Ok(())
}
