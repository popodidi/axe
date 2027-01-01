//! Notifications: durable, channel-independent records of what a principal
//! subscribed to hear (store doc
//! harvis/docs/decisions/axe-desktop-notifications-design.md §4). The
//! subscription engine (`subscription`) decides who hears an event; a match
//! on an `owner` subscription lands here as one `notifications` row, and
//! surfaces (Axe Desktop over `GET /api/chat/ws`, the Telegram sink, a
//! future inbox) subscribe to that log. Reading a notification on any
//! surface sets its `read_at` once, so no other surface repeats it.
//!
//! A row names its source (`source_ref`: `task:<id>`, `service:<name>`,
//! `routine:<id>`, `chat:<chat>:<message>`) and the channel it came from
//! (`origin_channel`: `axe_chat:<chat>`, or empty for an operational
//! event), so a surface never echoes an event back to where it started.
//! Each row also names its group, the thing it is about without the detail
//! (`group_ref`: [`inbox`]). A row that is `inbox_only` raises no banner: the
//! list, the cursor and the reads that Desktop follows leave it out.
//! Each read takes the next `read_seq`, the cursor a stream follows for
//! reads ([`reads_after`]). One marked unread again ([`inbox::unread`]) has no
//! `read_at` but keeps its `read_seq` until the next read.
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::bot::ts;

pub mod inbox;
pub mod notices;

/// The tables (v54): the log, the delivery subscribers of each principal
/// and the per-sink deliveries still to make.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS notifications (
 id INTEGER PRIMARY KEY, principal TEXT NOT NULL, kind TEXT NOT NULL,
 origin_channel TEXT NOT NULL DEFAULT '', source_ref TEXT NOT NULL,
 title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
 severity TEXT NOT NULL DEFAULT 'normal' CHECK (severity IN ('low','normal','high')),
 data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
 read_at TEXT, read_seq INTEGER, archived_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_principal ON notifications(principal, id);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications(principal, id)
 WHERE read_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_read_seq ON notifications(read_seq)
 WHERE read_seq IS NOT NULL;
CREATE TABLE IF NOT EXISTS notification_sinks (
 principal TEXT NOT NULL, sink TEXT NOT NULL CHECK (sink IN ('desktop','telegram')),
 enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}',
 updated_at TEXT NOT NULL,
 PRIMARY KEY (principal, sink)
);
CREATE TABLE IF NOT EXISTS notification_deliveries (
 id INTEGER PRIMARY KEY, notification_id INTEGER NOT NULL REFERENCES notifications(id),
 sink TEXT NOT NULL, due_at TEXT NOT NULL, sent_at TEXT, outcome TEXT,
 UNIQUE (notification_id, sink)
);
CREATE INDEX IF NOT EXISTS notification_deliveries_due ON notification_deliveries(due_at)
 WHERE sent_at IS NULL;
";

/// The only principal notifications are written for in v1: bots hear
/// their subscriptions as wakes (`bot_feed`), the owner as notifications.
pub const OWNER: &str = crate::iam::OWNER;
/// Delivery subscribers a principal can configure.
pub const SINKS: [&str; 2] = ["desktop", "telegram"];
/// Chat events an owner `chat` or `bot` subscription can name: a bot's
/// message in a chat the owner is in (`message`), one that names `@owner`
/// or replies to the owner (`mention`), and a message between two bots the
/// owner only reads (`observed`). An empty list mutes.
pub const CHAT_EVENTS: [&str; 3] = ["message", "mention", "observed"];
/// Longest body a chat notification keeps of its message.
const PREVIEW_CAP: usize = 280;
/// How much of a task's title stands before its question, and how much of
/// the question a banner shows and the record keeps.
const TITLE_CAP: usize = 80;
const BANNER_QUESTION_CAP: usize = 200;
const QUESTION_CAP: usize = 600;
/// Notifications one list returns at most.
pub const LIST_CAP: i64 = 500;

/// Moves on every write to the log (a new row, a read, an archive, an event
/// unread again or cleaned up): the server's
/// streams compare it to know when to look for frames. In-process only;
/// a rolled back write moves it too, which costs one empty look.
pub static GENERATION: AtomicU64 = AtomicU64::new(0);

fn bump() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

/// One notification.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Notification {
    pub id: i64,
    pub principal: String,
    /// `<source>.<event>`: `task.escalated`, `service.failed`,
    /// `routine.failed`, `chat.message`, `chat.mention`, `chat.observed`.
    pub kind: String,
    /// Where the event happened (`axe_chat:<chat>`), empty for an
    /// operational event.
    pub origin_channel: String,
    pub source_ref: String,
    pub title: String,
    pub body: String,
    /// `low`, `normal` or `high`.
    pub severity: String,
    /// What a surface needs to open the source (`task_id`, `chat_id`,
    /// `message_id`, `parent_chat_id`, ...).
    pub data: Value,
    pub created_at: String,
    #[serde(default)]
    pub read_at: Option<String>,
    #[serde(default)]
    pub read_seq: Option<i64>,
    #[serde(default)]
    pub archived_at: Option<String>,
}

const COLUMNS: &str = "id, principal, kind, origin_channel, source_ref, title, body, severity, \
     data, created_at, read_at, read_seq, archived_at";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Notification> {
    row_at(r, 0)
}

/// A notification read from the columns starting at `i` ([`COLUMNS`]).
fn row_at(r: &rusqlite::Row, i: usize) -> rusqlite::Result<Notification> {
    let data: String = r.get(i + 8)?;
    Ok(Notification {
        id: r.get(i)?,
        principal: r.get(i + 1)?,
        kind: r.get(i + 2)?,
        origin_channel: r.get(i + 3)?,
        source_ref: r.get(i + 4)?,
        title: r.get(i + 5)?,
        body: r.get(i + 6)?,
        severity: r.get(i + 7)?,
        data: serde_json::from_str(&data).unwrap_or_else(|_| json!({})),
        created_at: r.get(i + 9)?,
        read_at: r.get(i + 10)?,
        read_seq: r.get(i + 11)?,
        archived_at: r.get(i + 12)?,
    })
}

/// A notification to write ([`create`]).
pub(crate) struct New<'a> {
    pub principal: &'a str,
    pub kind: String,
    pub origin_channel: String,
    pub source_ref: String,
    pub title: String,
    pub body: String,
    pub severity: &'a str,
    pub data: Value,
    /// The thing it is about ([`inbox`]).
    pub group: String,
    /// Only the Inbox shows it.
    pub inbox_only: bool,
}

/// Writes one notification inside the caller's transaction.
pub(crate) fn create(conn: &Connection, n: &New) -> Result<i64> {
    let id = insert(conn, n)?;
    queue_telegram(conn, id, n)?;
    Ok(id)
}

/// Write the log alone. Server notices have their own immediate Telegram
/// route and must never enter the unread fallback queue.
fn insert(conn: &Connection, n: &New) -> Result<i64> {
    conn.execute(
        "INSERT INTO notifications (principal, kind, origin_channel, source_ref, title, body,
           severity, data, created_at, group_ref, inbox_only)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![
            n.principal,
            n.kind,
            n.origin_channel,
            n.source_ref,
            n.title,
            n.body,
            n.severity,
            n.data.to_string(),
            ts(crate::remote::epoch()),
            n.group,
            n.inbox_only
        ],
    )?;
    let id = conn.last_insert_rowid();
    bump();
    Ok(id)
}

/// Queues the Telegram delivery of notification `id` when its principal's
/// Telegram subscriber is on, due once it has stayed unread for
/// `delay_seconds` ([`DEFAULT_DELAY_SECONDS`] when unset). An event that
/// came from Telegram (`origin_channel` `telegram:<chat>`) never goes back.
fn queue_telegram(conn: &Connection, id: i64, n: &New) -> Result<()> {
    if n.origin_channel.starts_with("telegram:") {
        return Ok(());
    }
    let Some(t) = sinks(conn, n.principal)?
        .into_iter()
        .find(|s| s.sink == "telegram" && s.enabled)
    else {
        return Ok(());
    };
    let delay = t.config["delay_seconds"]
        .as_i64()
        .unwrap_or(DEFAULT_DELAY_SECONDS);
    conn.execute(
        "INSERT OR IGNORE INTO notification_deliveries (notification_id, sink, due_at)
         VALUES (?1, 'telegram', ?2)",
        params![id, ts(crate::remote::epoch() + delay)],
    )?;
    Ok(())
}

/// A Telegram delivery that is due: the notification is still unread and
/// has waited its delay. `bot` sends it to the owner's private chat.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Due {
    pub delivery: i64,
    pub bot: String,
    pub notification: Notification,
}

/// The Telegram deliveries due at `now` (epoch seconds), oldest first. One
/// whose subscriber was turned off meanwhile is settled `disabled` here.
pub fn due_telegram(conn: &Connection, now: i64) -> Result<Vec<Due>> {
    let rows: Vec<(i64, Notification)> = conn
        .prepare(&format!(
            "SELECT d.id, {} FROM notification_deliveries d
             JOIN notifications n ON n.id=d.notification_id
             WHERE d.sink='telegram' AND d.sent_at IS NULL AND d.due_at<=?1
               AND n.read_at IS NULL
             ORDER BY d.id LIMIT 50",
            COLUMNS
                .split(", ")
                .map(|c| format!("n.{c}"))
                .collect::<Vec<_>>()
                .join(", ")
        ))?
        .query_map(params![ts(now)], |r| {
            let n = row_at(r, 1)?;
            Ok((r.get(0)?, n))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for (delivery, n) in rows {
        let sink = sinks(conn, &n.principal)?
            .into_iter()
            .find(|s| s.sink == "telegram");
        match sink.filter(|s| s.enabled).and_then(|s| {
            s.config["bot"]
                .as_str()
                .map(|b| b.trim_start_matches("bot:").to_string())
        }) {
            Some(bot) => out.push(Due {
                delivery,
                // The sink names a bot, which may have been renamed since.
                bot: crate::bot::bound_name(conn, &bot)?.unwrap_or(bot),
                notification: n,
            }),
            None => settle(conn, delivery, "disabled")?,
        }
    }
    Ok(out)
}

/// Records how Telegram delivery `delivery` ended (`sent`, `failed: ...`,
/// `disabled`). One that was read meanwhile keeps its outcome, unless it was
/// sent all the same: undoing an archive must not send it twice.
pub fn settle(conn: &Connection, delivery: i64, outcome: &str) -> Result<()> {
    conn.execute(
        "UPDATE notification_deliveries SET sent_at=?2, outcome=?3
         WHERE id=?1 AND (sent_at IS NULL OR (outcome='read' AND ?3='sent'))",
        params![delivery, ts(crate::remote::epoch()), outcome],
    )?;
    Ok(())
}

/// The longest body Telegram sends; a longer one is cut with an ellipsis.
pub const TELEGRAM_BODY_CAP: usize = 1000;

/// The text Telegram sends for `n`: its title, then its body. It goes
/// without a `parse_mode`, so the plain body ([`preview`]) needs no
/// escaping: a `<` or `&` in it shows as written.
pub fn telegram_text(n: &Notification) -> String {
    let body = n.body.trim();
    if body.is_empty() {
        return n.title.clone();
    }
    let mut cut: String = body.chars().take(TELEGRAM_BODY_CAP).collect();
    if cut.len() < body.len() {
        cut.push('…');
    }
    format!("{}\n{}", n.title, cut)
}

/// Which notifications a list returns.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Query {
    /// Only unread ones.
    #[serde(default)]
    pub unread: bool,
    /// Only those after this id.
    #[serde(default)]
    pub after: Option<i64>,
    /// At most this many (default and cap [`LIST_CAP`]), newest first
    /// unless `after` is given (then oldest first).
    #[serde(default)]
    pub limit: Option<i64>,
}

/// `principal`'s notifications by `q`.
pub fn list(conn: &Connection, principal: &str, q: &Query) -> Result<Vec<Notification>> {
    let limit = q.limit.unwrap_or(LIST_CAP).clamp(1, LIST_CAP);
    let order = if q.after.is_some() { "ASC" } else { "DESC" };
    let unread = if q.unread { "AND read_at IS NULL" } else { "" };
    let rows = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM notifications
             WHERE principal=?1 AND id>?2 AND inbox_only=0 {unread} ORDER BY id {order} LIMIT ?3"
        ))?
        .query_map(params![principal, q.after.unwrap_or(0), limit], row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// One notification of `principal`.
pub fn get(conn: &Connection, principal: &str, id: i64) -> Result<Notification> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM notifications WHERE id=?1 AND principal=?2"),
        params![id, principal],
        row,
    )
    .optional()?
    .ok_or_else(|| anyhow::anyhow!("notification {id} not found"))
}

/// Where a principal's stream stands: its newest notification, its newest
/// read and how many are unread.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Cursor {
    pub last: i64,
    pub read_seq: i64,
    pub unread: i64,
}

pub fn cursor(conn: &Connection, principal: &str) -> Result<Cursor> {
    let (last, unread): (i64, i64) = conn.query_row(
        "SELECT COALESCE((SELECT MAX(id) FROM notifications WHERE principal=?1 AND inbox_only=0),0),
                (SELECT COUNT(*) FROM notifications
                 WHERE principal=?1 AND read_at IS NULL AND inbox_only=0)",
        [principal],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let read_seq: i64 = conn.query_row(
        "SELECT COALESCE(MAX(read_seq),0) FROM notifications",
        [],
        |r| r.get(0),
    )?;
    Ok(Cursor {
        last,
        read_seq,
        unread,
    })
}

/// One read: the notification and the `read_seq` it took.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Read {
    pub id: i64,
    pub read_seq: i64,
    pub read_at: String,
}

/// `principal`'s reads with a `read_seq` after `seq`, in order, but for those
/// unread again since.
pub fn reads_after(conn: &Connection, principal: &str, seq: i64) -> Result<Vec<Read>> {
    let rows = conn
        .prepare(
            "SELECT id, read_seq, read_at FROM notifications
             WHERE read_seq>?2 AND principal=?1 AND inbox_only=0 AND read_at IS NOT NULL
             ORDER BY read_seq LIMIT ?3",
        )?
        .query_map(params![principal, seq, LIST_CAP], |r| {
            Ok(Read {
                id: r.get(0)?,
                read_seq: r.get(1)?,
                read_at: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// Marks the unread notifications of `principal` that `filter` (an SQL
/// condition on `notifications`, with `?2` bound to `arg`) selects read,
/// inside the caller's transaction; the ids it marked. Pending deliveries
/// of each are dropped: read on one surface, no other repeats it.
fn mark(conn: &Connection, principal: &str, filter: &str, arg: &Value) -> Result<Vec<i64>> {
    let ids: Vec<i64> = conn
        .prepare(&format!(
            "SELECT id FROM notifications
             WHERE principal=?1 AND read_at IS NULL AND ({filter}) ORDER BY id"
        ))?
        .query_map(params![principal, arg.to_string()], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if ids.is_empty() {
        return Ok(ids);
    }
    let at = ts(crate::remote::epoch());
    let mut seq: i64 = conn.query_row(
        "SELECT COALESCE(MAX(read_seq),0) FROM notifications",
        [],
        |r| r.get(0),
    )?;
    for id in &ids {
        seq += 1;
        conn.execute(
            "UPDATE notifications SET read_at=?2, read_seq=?3 WHERE id=?1",
            params![id, at, seq],
        )?;
        conn.execute(
            "UPDATE notification_deliveries SET sent_at=?2, outcome='read'
             WHERE notification_id=?1 AND sent_at IS NULL",
            params![id, at],
        )?;
    }
    bump();
    Ok(ids)
}

/// What [`read`] marks: the given ids, every unread one, or those of one
/// source (`task:12`, `chat:4`, a `source_ref` or a prefix up to a `:`).
#[derive(Debug, Default, Clone, Deserialize, Serialize)]
pub struct ReadWhat {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ids: Vec<i64>,
    #[serde(default)]
    pub all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Marks `principal`'s notifications read; the ids newly marked.
pub fn read(conn: &mut Connection, principal: &str, what: &ReadWhat) -> Result<Vec<i64>> {
    let given = [!what.ids.is_empty(), what.all, what.source.is_some()];
    if given.iter().filter(|x| **x).count() != 1 {
        bail!("give ids, all or a source");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let marked = if what.all {
        mark(&tx, principal, "?2 IS NOT NULL", &json!(true))?
    } else if let Some(s) = &what.source {
        let s = s.trim();
        if s.is_empty() {
            bail!("source must not be empty");
        }
        mark(
            &tx,
            principal,
            "source_ref=json_extract(?2,'$') OR substr(source_ref,1,length(json_extract(?2,'$'))+1)
               = json_extract(?2,'$')||':'",
            &json!(s),
        )?
    } else {
        for id in &what.ids {
            get(&tx, principal, *id)?;
        }
        mark(
            &tx,
            principal,
            "id IN (SELECT value FROM json_each(?2))",
            &json!(what.ids),
        )?
    };
    tx.commit()?;
    Ok(marked)
}

/// A delivery subscriber of a principal: Axe Desktop (live frames on the
/// chat stream) or Telegram (`config`: `bot`, the bot that sends, and
/// `delay_seconds`, how long a notification stays unread before it goes).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Sink {
    pub principal: String,
    pub sink: String,
    pub enabled: bool,
    pub config: Value,
    pub updated_at: String,
}

/// `principal`'s delivery subscribers, every one of [`SINKS`]: Desktop is
/// on until turned off, Telegram off until set up.
pub fn sinks(conn: &Connection, principal: &str) -> Result<Vec<Sink>> {
    let mut out = Vec::new();
    for s in SINKS {
        let stored: Option<Sink> = conn
            .query_row(
                "SELECT enabled, config, updated_at FROM notification_sinks
                 WHERE principal=?1 AND sink=?2",
                params![principal, s],
                |r| {
                    let config: String = r.get(1)?;
                    Ok(Sink {
                        principal: principal.to_string(),
                        sink: s.to_string(),
                        enabled: r.get(0)?,
                        config: serde_json::from_str(&config).unwrap_or_else(|_| json!({})),
                        updated_at: r.get(2)?,
                    })
                },
            )
            .optional()?;
        let mut sink = stored.unwrap_or_else(|| Sink {
            principal: principal.to_string(),
            sink: s.to_string(),
            enabled: s == "desktop",
            config: json!({}),
            updated_at: String::new(),
        });
        if s == "desktop" && principal == OWNER && sink.config.get("server_notices").is_none() {
            sink.config = json!({"server_notices": notices::Delivery::Telegram});
        }
        out.push(sink);
    }
    Ok(out)
}

/// Longest Telegram fallback delay: a day.
pub const MAX_DELAY_SECONDS: i64 = 86_400;
/// How long a notification stays unread before Telegram sends it, when
/// the subscriber names no `delay_seconds`: time to see it on Desktop first.
pub const DEFAULT_DELAY_SECONDS: i64 = 300;

/// A change to one delivery subscriber; `None` keeps the stored value.
#[derive(Debug, Default, Clone, Deserialize, Serialize)]
pub struct SinkChange {
    pub sink: String,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub config: Option<Value>,
}

/// Sets one of `principal`'s delivery subscribers.
pub fn set_sink(conn: &mut Connection, principal: &str, c: &SinkChange) -> Result<Sink> {
    if !SINKS.contains(&c.sink.as_str()) {
        bail!("unknown sink {:?}; expected one of {SINKS:?}", c.sink);
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old = sinks(&tx, principal)?
        .into_iter()
        .find(|s| s.sink == c.sink)
        .expect("every sink listed");
    let config = c.config.clone().unwrap_or(old.config);
    let enabled = c.enabled.unwrap_or(old.enabled);
    if c.sink == "telegram" {
        check_telegram(&tx, &config, enabled)?;
    } else if config != json!({}) {
        if principal != OWNER || !config.as_object().is_some_and(|o| o.len() == 1) {
            bail!("desktop config takes only the owner's server_notices");
        }
        notices::delivery(&config)?;
    }
    tx.execute(
        "INSERT INTO notification_sinks (principal, sink, enabled, config, updated_at)
         VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT (principal, sink) DO UPDATE SET enabled=?3, config=?4, updated_at=?5",
        params![
            principal,
            c.sink,
            enabled,
            config.to_string(),
            ts(crate::remote::epoch())
        ],
    )?;
    let new = sinks(&tx, principal)?
        .into_iter()
        .find(|s| s.sink == c.sink)
        .expect("every sink listed");
    tx.commit()?;
    Ok(new)
}

fn check_telegram(conn: &Connection, config: &Value, enabled: bool) -> Result<()> {
    let Some(o) = config.as_object() else {
        bail!("telegram config must be an object");
    };
    for k in o.keys() {
        if !["bot", "delay_seconds"].contains(&k.as_str()) {
            bail!("unknown telegram config key {k:?}; expected bot or delay_seconds");
        }
    }
    if let Some(d) = o.get("delay_seconds") {
        let ok = d
            .as_i64()
            .is_some_and(|d| (0..=MAX_DELAY_SECONDS).contains(&d));
        if !ok {
            bail!("delay_seconds must be 0-{MAX_DELAY_SECONDS}");
        }
    }
    match o.get("bot").and_then(Value::as_str) {
        Some(b) => {
            crate::bot::get(conn, b.trim_start_matches("bot:"))?;
        }
        None if enabled => bail!("the telegram sink needs a bot to send through (config.bot)"),
        None => {}
    }
    Ok(())
}

/// A notification body from message or user text: plain text
/// ([`crate::board::plain_text`]: no HTML tags, entities or Markdown
/// markers), on one line, cut at `cap` chars.
fn preview(text: &str, cap: usize) -> String {
    flat(&crate::board::plain_text(text), cap)
}

fn flat(text: &str, cap: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match flat.char_indices().nth(cap) {
        Some((i, _)) => format!("{}...", &flat[..i]),
        None => flat,
    }
}

/// Whether `actor` is the owner acting (the human's CLI, portal or Desktop).
pub(crate) fn is_owner_actor(actor: &str) -> bool {
    actor == "human" || actor == OWNER
}

/// A task event the owner's subscriptions hear (`subscription::fan_out`).
/// The owner acting on a task reads its notifications instead. An escalation
/// comes with what it asks (`asks`, its note).
#[allow(clippy::too_many_arguments)]
pub(crate) fn task_event(
    conn: &Connection,
    actor: &str,
    task_id: i64,
    event: &str,
    title: &str,
    labels: &[String],
    hears: bool,
    asks: Option<&str>,
) -> Result<()> {
    if is_owner_actor(actor) {
        mark(
            conn,
            OWNER,
            "source_ref=json_extract(?2,'$')",
            &json!(format!("task:{task_id}")),
        )?;
        return Ok(());
    }
    if !hears {
        return Ok(());
    }
    let mut data = json!({"task_id": task_id, "event": event, "labels": labels});
    let mut body = preview(title, PREVIEW_CAP);
    if let Some(note) = asks.filter(|n| !n.trim().is_empty()) {
        data["question"] = json!(crate::ask::note_line(note, QUESTION_CAP));
        body = format!(
            "{} · {}",
            preview(title, TITLE_CAP),
            crate::ask::note_line(note, BANNER_QUESTION_CAP)
        );
    }
    create(
        conn,
        &New {
            principal: OWNER,
            kind: format!("task.{event}"),
            origin_channel: String::new(),
            source_ref: format!("task:{task_id}"),
            title: format!("{} · task #{task_id}", crate::form::capitalize(event)),
            body,
            severity: if matches!(event, "escalated" | "blocked") {
                "high"
            } else {
                "normal"
            },
            data,
            group: format!("task:{task_id}"),
            inbox_only: false,
        },
    )?;
    Ok(())
}

/// A service or routine event the owner's subscriptions hear
/// (`subscription::fan_out_source`), which happened `times` times.
pub(crate) fn source_event(
    conn: &Connection,
    kind: &str,
    id: &str,
    event: &str,
    line: &str,
    task_id: i64,
    times: i64,
) -> Result<()> {
    let mut data = json!({"event": event, kind: id});
    if times > 1 {
        data["times"] = json!(times);
    }
    if task_id > 0 {
        data["task_id"] = json!(task_id);
    }
    let name = match kind {
        "routine" => format!("routine #{id}"),
        k => format!("{k} {id}"),
    };
    create(
        conn,
        &New {
            principal: OWNER,
            kind: format!("{kind}.{event}"),
            origin_channel: String::new(),
            source_ref: format!("{kind}:{id}"),
            title: format!("{} · {name}", crate::form::capitalize(event)),
            body: preview(line, PREVIEW_CAP),
            severity: if matches!(event, "failed" | "crash_loop") {
                "high"
            } else {
                "normal"
            },
            data,
            group: format!("{kind}:{id}"),
            inbox_only: false,
        },
    )?;
    Ok(())
}

/// A message just posted in an `axe_chat` chat, inside its transaction
/// (bound as `crate::MESSAGE_SINK`): a bot's message notifies the owner
/// by the owner's chat subscriptions; the owner's own message (a reply)
/// reads the chat's notifications up to it.
pub(crate) fn message_posted(conn: &Connection, chat: i64, id: i64) -> Result<()> {
    let (sender, kind, text, reply_to, retro): (String, String, String, Option<i64>, bool) = conn.query_row(
        "SELECT sender, kind, text, reply_to, json_type(flags,'$.retro') IS NOT NULL FROM chat_messages WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    if sender == OWNER {
        return chat_read(conn, chat, OWNER, id);
    }
    let Some(bot) = sender.strip_prefix("bot:") else {
        return Ok(());
    };
    if !matches!(kind.as_str(), "text" | "button") {
        return Ok(());
    }
    let (chat_kind, parent): (String, Option<i64>) = conn.query_row(
        "SELECT kind, parent_chat_id FROM chats WHERE id=?1",
        [chat],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let member: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_members WHERE chat_id=?1 AND principal=?2
           AND left_at IS NULL)",
        params![chat, OWNER],
        |r| r.get(0),
    )?;
    let replied_to_owner = match reply_to {
        Some(r) => conn
            .query_row("SELECT sender FROM chat_messages WHERE id=?1", [r], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .is_some_and(|s| s == OWNER),
        None => false,
    };
    let mentioned = crate::messaging::mentions(&text, OWNER) || replied_to_owner;
    // The events this message is: `message` (or `observed`) and maybe
    // `mention`.
    let mut events = vec![if member { "message" } else { "observed" }];
    if member && mentioned {
        events.push("mention");
    }
    let chats: Vec<String> = [Some(chat), parent]
        .into_iter()
        .flatten()
        .map(|c| c.to_string())
        .collect();
    if !crate::subscription::owner_hears_chat(conn, &chats, bot, &events)? {
        return Ok(());
    }
    let event = if events.contains(&"mention") {
        "mention"
    } else {
        events[0]
    };
    let title = if chat_kind == crate::messaging::THREAD {
        format!("{bot} · thread")
    } else {
        bot.to_string()
    };
    // Retro delivery already accounts for Telegram, including Desktop-only.
    let notify = if retro { insert } else { create };
    notify(
        conn,
        &New {
            principal: OWNER,
            kind: format!("chat.{event}"),
            origin_channel: crate::messaging::context_key(chat),
            source_ref: format!("chat:{chat}:{id}"),
            title,
            body: preview(&text, PREVIEW_CAP),
            severity: if event == "mention" { "high" } else { "normal" },
            data: json!({"chat_id": chat, "message_id": id, "parent_chat_id": parent,
                "sender": sender}),
            group: inbox::chat_group(chat),
            inbox_only: false,
        },
    )?;
    Ok(())
}

/// `principal`'s read cursor of chat `chat` moved to `seq`, inside its
/// transaction (bound as `crate::READ_SINK`): the chat's notifications up
/// to that message are read.
pub(crate) fn chat_read(conn: &Connection, chat: i64, principal: &str, seq: i64) -> Result<()> {
    if principal != OWNER {
        return Ok(());
    }
    mark(
        conn,
        OWNER,
        "json_extract(data,'$.chat_id')=json_extract(?2,'$[0]')
           AND json_extract(data,'$.message_id')<=json_extract(?2,'$[1]')
           AND kind LIKE 'chat.%'",
        &json!([chat, seq]),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_previews_are_one_line() {
        assert_eq!(crate::form::capitalize("escalated"), "Escalated");
        assert_eq!(crate::form::capitalize(""), "");
        assert_eq!(flat("a\n b   c", 10), "a b c");
        assert_eq!(flat("abcdef", 3), "abc...");
    }

    #[test]
    fn previews_are_plain_text() {
        let cases = [
            (
                r#"Queued: <a href="https://example.com/tasks/7">thread focus button</a> (full-screen ...)"#,
                "Queued: thread focus button (full-screen ...)",
            ),
            // Nested tags, block tags between words, a self-closed one.
            (
                "<b>Done <i>with <code>x</code></i></b><br/>next<br>line",
                "Done with x next line",
            ),
            ("<blockquote>quoted</blockquote>after", "quoted after"),
            // Entities, decoded once.
            (
                "a &lt;b&gt; &amp; &quot;c&quot; &#39;d&#39; &#x2014; &#8212; &amp;lt;",
                "a <b> & \"c\" 'd' \u{2014} \u{2014} &lt;",
            ),
            ("AT&T &unknown; & 5 &#0;", "AT&T &unknown; & 5 &#0;"),
            // Plain text with angle brackets stays.
            ("a < b > c", "a < b > c"),
            ("Vec<String> and x<y", "Vec<String> and x<y"),
            (r#"<a href="x" unclosed"#, r#"<a href="x" unclosed"#),
            // Markdown.
            (
                "see [the docs](https://example.com/a_(b)) now",
                "see the docs now",
            ),
            ("![alt text](https://example.com/i.png)", "alt text"),
            ("<https://example.com/x>", "https://example.com/x"),
            (
                "**bold** __strong__ *it* _em_ ~~gone~~ `code_x` ``a`b``",
                "bold strong it em gone code_x a`b",
            ),
            ("**bold _and it_**", "bold and it"),
            (
                "# Title\n## Sub\n> quoted\n>> deeper",
                "Title Sub quoted deeper",
            ),
            ("```rust\nlet *a* = 1;\n```\nafter", "let *a* = 1; after"),
            (
                "- item one\n* item two\n1. three",
                "- item one * item two 1. three",
            ),
            (r"Done\. See task\-7\!", "Done. See task-7!"),
            // Not emphasis.
            (
                "snake_case_name 2 * 3 * 4 a*b ** x",
                "snake_case_name 2 * 3 * 4 a*b ** x",
            ),
            ("#hashtag and C#", "#hashtag and C#"),
            ("~/a and ~/b", "~/a and ~/b"),
            // Markup written as entities stays text.
            ("&#42;not it&#42; &lt;b&gt;", "*not it* <b>"),
        ];
        for (input, want) in cases {
            assert_eq!(preview(input, PREVIEW_CAP), want, "{input:?}");
        }
    }

    #[test]
    fn preview_cut_keeps_whole_chars() {
        let text = format!("<b>{}</b>", "é漢🙂".repeat(200));
        let p = preview(&text, PREVIEW_CAP);
        assert_eq!(p.chars().count(), PREVIEW_CAP + 3);
        assert!(p.starts_with("é漢🙂") && p.ends_with("..."));
        // Past the input bound: still a whole-char cut.
        let huge = "🙂".repeat(20_000);
        assert_eq!(preview(&huge, 5), "🙂🙂🙂🙂🙂...");
    }

    #[test]
    fn telegram_keeps_plain_angle_brackets() {
        let n = Notification {
            id: 1,
            principal: OWNER.into(),
            kind: "chat.message".into(),
            origin_channel: String::new(),
            source_ref: String::new(),
            title: "bot".into(),
            body: preview("<b>a</b> &lt; b &amp;&amp; c > d", PREVIEW_CAP),
            severity: "normal".into(),
            data: json!({}),
            created_at: String::new(),
            read_at: None,
            read_seq: None,
            archived_at: None,
        };
        assert_eq!(telegram_text(&n), "bot\na < b && c > d");
    }
}
