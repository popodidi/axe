//! One agent run as the log counts it, read from the database once the run
//! ended: the server knows the messages, the run's tokens and its end, and the
//! node told it the agent tool and the size of the system prompt with the
//! run's start. Every number becomes a range here ([`super::events::Ranges`]);
//! what is not known is left out.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::events::{self, range, Event};
use super::names::{self, Name, Outcome, SessionKind, Trigger, NONE};
use super::recorder::Key;

/// A later message is no answer any more.
const ANSWER_MS: i64 = 30 * 60 * 1000;
/// How many of a bot's newest runs to look through for one's start: more than
/// can begin while one goes on.
const STARTS: i64 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Bot,
    Task,
}

/// The run as the log takes it.
#[derive(Debug, Clone, PartialEq)]
pub struct Seen {
    pub harness: Name,
    pub model: Name,
    pub trigger: Name,
    pub session: Name,
    pub outcome: Outcome,
    /// The range each known number is in, and [`events::NO_REPLY`].
    pub fields: Vec<&'static str>,
}

/// Counts run `run`, which has just ended. A run that cannot be read is not
/// counted, and nothing else changes.
pub fn ended(conn: &Connection, kind: Kind, run: i64) {
    let Some(r) = super::on() else { return };
    match read(conn, kind, run) {
        Ok(s) => r.see_ranges(
            Key::new(
                Event::AgentRun,
                &[s.harness, s.model, s.trigger, s.session, s.outcome.name()],
            ),
            &s.fields,
        ),
        Err(e) => crate::info!("axe: {kind:?} run {run} is not in the activity log: {e:#}"),
    }
}

/// Reads an ended run.
pub fn read(conn: &Connection, kind: Kind, run: i64) -> Result<Seen> {
    let (of, mut s) = match kind {
        Kind::Bot => ("bot", bot(conn, run)?),
        Kind::Task => ("task", task(conn, run)?),
    };
    if let Some(Used {
        model,
        input,
        output,
    }) = usage(conn, of, run)?
    {
        s.model = names::model(&model);
        s.fields.extend(input.map(|n| range(events::INPUT, n)));
        s.fields.extend(output.map(|n| range(events::OUTPUT, n)));
    }
    Ok(s)
}

struct Used {
    /// The model that wrote most of the run.
    model: String,
    /// The tokens of all its models, where the agent tool reported them.
    input: Option<u64>,
    output: Option<u64>,
}

fn usage(conn: &Connection, kind: &str, run: i64) -> Result<Option<Used>> {
    let model: Option<String> = conn
        .query_row(
            "SELECT model FROM run_usage_models WHERE kind=?1 AND run_id=?2
             ORDER BY COALESCE(output, total_output) DESC, model LIMIT 1",
            params![kind, run],
            |r| r.get(0),
        )
        .optional()?;
    let Some(model) = model else { return Ok(None) };
    // A model whose own share of its session's totals is not known makes the
    // sum unknown.
    let sum = |what: &str| -> Result<Option<u64>> {
        let n: Option<i64> = conn.query_row(
            &format!(
                "SELECT CASE WHEN COUNT(*)=COUNT({what}) THEN SUM({what}) END
                 FROM run_usage_models m JOIN run_usage u ON u.kind=m.kind AND u.run_id=m.run_id
                 WHERE m.kind=?1 AND m.run_id=?2 AND u.status='known'"
            ),
            params![kind, run],
            |r| r.get(0),
        )?;
        Ok(n.and_then(|n| u64::try_from(n).ok()).filter(|n| *n > 0))
    };
    Ok(Some(Used {
        model,
        input: sum("m.input+m.cache_read+m.cache_write")?,
        output: sum("m.output")?,
    }))
}

/// What a run's start says of it: the agent tool and, of a bot, the size of
/// its system prompt.
fn started(start: &Value) -> (Name, Name, Option<&'static str>) {
    // `claude-code:opus:medium`: what the rule picked. A node from before
    // `harness` says only that.
    let mut uses = start["use"].as_str().unwrap_or_default().split(':');
    let picked = uses.next().filter(|h| !h.is_empty());
    let harness = start["harness"].as_str().or(picked);
    // Only for a run that reported no model: an alias (`opus`) is none.
    let model = uses.next().map(names::model);
    (
        harness.map_or(NONE, |h| names::HARNESSES.get(h)),
        model.filter(|m| *m != names::OTHER).unwrap_or(NONE),
        start["system_prompt_bytes"]
            .as_u64()
            .map(|n| range(events::PROMPT, n)),
    )
}

fn session(mode: &str) -> Name {
    match mode {
        "fresh" => SessionKind::Fresh.name(),
        "resume" => SessionKind::Resumed.name(),
        _ => NONE,
    }
}

fn ms(at: &str) -> Option<i64> {
    let t = chrono::DateTime::parse_from_rfc3339(at).ok()?;
    Some(t.timestamp_millis())
}

/// The range of how long a run took that did start.
fn ran(outcome: Outcome, from: &str, to: &str) -> Option<&'static str> {
    let took = ms(to)?.checked_sub(ms(from)?)?;
    let took = u64::try_from(took / 1000).ok()?;
    (outcome != Outcome::NotStarted).then(|| range(events::RAN, took))
}

fn task(conn: &Connection, run: i64) -> Result<Seen> {
    type Row = (i64, String, String, String, String, Option<i64>, String);
    let (task, claim, mode, from, to, code, reason): Row = conn.query_row(
        "SELECT task_id, claim, mode, started_at, ended_at, exit_code, COALESCE(end_reason,'')
         FROM runs WHERE id=?1 AND ended_at IS NOT NULL",
        [run],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        },
    )?;
    let event = |kind: &str| -> Result<Value> {
        let body: Option<Option<String>> = conn
            .query_row(
                "SELECT body FROM events WHERE task_id=?1 AND kind=?2 AND to_value=?3
                 ORDER BY id DESC LIMIT 1",
                params![task, kind, claim],
                |r| r.get(0),
            )
            .optional()?;
        let body = body.flatten().unwrap_or_default();
        Ok(serde_json::from_str(&body).unwrap_or_default())
    };
    let outcome = match reason.as_str() {
        "spawn_failed" => Outcome::NotStarted,
        "settled" => Outcome::Ok,
        // Pi exits 0 after a failed model call.
        "exit" if code == Some(0) && event("run_end")?["api_error"].is_null() => Outcome::Ok,
        "exit" => Outcome::Failed,
        _ => Outcome::Killed,
    };
    let (harness, model, _) = started(&event("run_start")?);
    Ok(Seen {
        harness,
        model,
        trigger: Trigger::Task.name(),
        session: session(&mode),
        outcome,
        fields: ran(outcome, &from, &to).into_iter().collect(),
    })
}

fn bot(conn: &Connection, run: i64) -> Result<Seen> {
    type Row = (i64, String, String, String, Option<i64>, String);
    let (bot, mode, from, to, code, reason): Row = conn.query_row(
        "SELECT bot_id, mode, started_at, ended_at, exit_code, COALESCE(stop_reason,'')
         FROM bot_runs WHERE id=?1 AND ended_at IS NOT NULL",
        [run],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        },
    )?;
    let start: Option<String> = conn
        .query_row(
            "SELECT body FROM (SELECT id, body FROM bot_events
               WHERE bot_id=?1 AND kind='run_start' ORDER BY id DESC LIMIT ?3)
             WHERE json_extract(body,'$.run')=?2 ORDER BY id DESC LIMIT 1",
            params![bot, run, STARTS],
            |r| r.get(0),
        )
        .optional()?;
    let begun = start.is_some();
    let start: Value = serde_json::from_str(&start.unwrap_or_default()).unwrap_or_default();
    let outcome = match reason.as_str() {
        "spawn_failed" => Outcome::NotStarted,
        "error" if !begun => Outcome::NotStarted,
        "settled" => Outcome::Ok,
        "exit" => match code {
            Some(0) => Outcome::Ok,
            Some(_) => Outcome::Failed,
            None => Outcome::Killed,
        },
        "stop" | "pause" | "dispatcher_stopped" | "fenced" => Outcome::Killed,
        _ => Outcome::Failed,
    };
    let (harness, model, prompt) = started(&start);
    let mut fields: Vec<_> = ran(outcome, &from, &to).into_iter().collect();
    fields.extend(prompt);
    fields.extend(answers(conn, bot, run, &from)?);
    Ok(Seen {
        harness,
        model,
        trigger: trigger(conn, run, &start)?,
        session: session(&mode),
        outcome,
        fields,
    })
}

/// What run `run` was started for: the wakes in its prompt. A failed run gave
/// them back, so its start's own list counts too.
fn trigger(conn: &Connection, run: i64, start: &Value) -> Result<Name> {
    let given = start["wakes"].to_string();
    let given = if start["wakes"].is_array() {
        &given
    } else {
        "[]"
    };
    let (wakes, chat, schedule): (i64, Option<bool>, Option<bool>) = conn.query_row(
        "SELECT COUNT(*),
           MAX(w.kind='button' OR t.direction='in' OR m.sender='owner'),
           MAX(substr(w.actor,1,length(?3))=?3)
         FROM bot_wakes w LEFT JOIN bot_messages t ON t.id=w.message_ref
           LEFT JOIN chat_messages m ON m.id=w.chat_message_ref
         WHERE (w.run_id=?1 AND w.delivered_via='prompt')
           OR w.id IN (SELECT value FROM json_each(?2))",
        params![run, given, crate::schedule::ACTOR_PREFIX],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(match (wakes, chat, schedule) {
        (0, ..) => NONE,
        (_, Some(true), _) => Trigger::Chat.name(),
        (_, _, Some(true)) => Trigger::Schedule.name(),
        _ => Trigger::Wake.name(),
    })
}

/// A person's message the run took.
struct Asked {
    id: i64,
    at: i64,
    /// An earlier run had it, and may have answered.
    again: bool,
}

/// A message the bot sent.
struct Sent {
    id: i64,
    at: i64,
    length: u64,
    /// The run that sent it, where that is kept (axe chat).
    run: Option<i64>,
}

/// The ranges of every answer in run `run` (what one is: the event's text in
/// `events.rs`), and of each message in it.
fn answers(conn: &Connection, bot: i64, run: i64, from: &str) -> Result<Vec<&'static str>> {
    let mut out = Vec::new();
    for telegram in [false, true] {
        // As `bot::unanswered` tells a question and an answer: a press or a
        // reaction asks nothing, and the server's own messages answer nothing.
        let (asked, sent) = match telegram {
            false => (
                "SELECT m.id, m.at, w.redelivered, m.chat_id FROM bot_wakes w
                   JOIN chat_messages m ON m.id=w.chat_message_ref
                 WHERE w.run_id=?1 AND m.kind='text' AND m.sender='owner'
                   AND json_type(m.flags,'$.deleted') IS NULL ORDER BY m.id",
                "SELECT m.id, m.at, length(m.text), json_extract(m.flags,'$.run') FROM chat_messages m 
                   JOIN bots b ON b.id=?1
                 WHERE m.chat_id IN (SELECT id FROM chats WHERE id=?2 OR parent_chat_id=?2)
                   AND m.sender='bot:'||b.name AND m.kind='text' AND m.id>?3 ORDER BY m.id",
            ),
            true => (
                "SELECT m.id, m.at, w.redelivered, m.chat_id FROM bot_wakes w
                   JOIN bot_messages m ON m.id=w.message_ref
                 WHERE w.run_id=?1 AND m.direction='in' AND m.kind NOT IN ('button','reaction')
                 ORDER BY m.id",
                "SELECT m.id, m.at, length(m.text), NULL FROM bot_messages m
                 WHERE m.bot_id=?1 AND m.chat_id=?2 AND m.direction='out' AND m.id>?3
                   AND (json_type(m.flags,'$.system') IS NULL
                     OR json_type(m.flags,'$.form') IS NOT NULL
                     OR json_type(m.flags,'$.sealed') IS NOT NULL) ORDER BY m.id",
            ),
        };
        let mut chat = None;
        let mut asks = Vec::new();
        let mut q = conn.prepare(asked)?;
        let mut rows = q.query([run])?;
        while let Some(r) = rows.next()? {
            let Some(at) = ms(&r.get::<_, String>(1)?) else {
                continue;
            };
            chat = Some(r.get::<_, i64>(3)?);
            asks.push(Asked {
                id: r.get(0)?,
                at,
                again: r.get(2)?,
            });
        }
        let (Some(chat), Some(first)) = (chat, asks.first()) else {
            continue;
        };
        let mut q = conn.prepare(sent)?;
        let mut sent = Vec::new();
        let mut rows = q.query(params![bot, chat, first.id])?;
        while let Some(r) = rows.next()? {
            let Some(at) = ms(&r.get::<_, String>(1)?) else {
                continue;
            };
            sent.push(Sent {
                id: r.get(0)?,
                at,
                length: r.get::<_, i64>(2)?.unsigned_abs(),
                run: r.get(3)?,
            });
        }
        let from = ms(from).unwrap_or(0);
        // Not what the bot said about something else, in another run.
        let ours = |s: &Sent| s.run.map_or(s.at >= from, |r| r == run);
        for (i, a) in asks.iter().enumerate() {
            let next = asks.get(i + 1).map_or(i64::MAX, |n| n.id);
            let answer: Vec<(i64, u64)> = sent
                .iter()
                .filter(|s| (a.id..next).contains(&s.id) && (a.again || ours(s)))
                .map(|s| ((s.at - a.at).max(0), s.length))
                .collect();
            let Some((begun, _)) = answer.first() else {
                if next == i64::MAX {
                    out.push(events::NO_REPLY);
                }
                continue;
            };
            let in_time: Vec<_> = answer.iter().filter(|(t, _)| *t <= ANSWER_MS).collect();
            let last = in_time.last().map_or(begun, |(t, _)| t);
            out.push(range(events::FIRST_REPLY, begun.unsigned_abs()));
            out.push(range(events::LAST_REPLY, last.unsigned_abs()));
            // A message with only a file has no length.
            let lengths = in_time.iter().map(|(_, n)| *n).filter(|n| *n > 0);
            out.extend(lengths.map(|n| range(events::REPLY_LENGTH, n)));
        }
    }
    Ok(out)
}
