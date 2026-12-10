//! Owner attention across the whole install: the portal's Attention view
//! (task 2859, decision store doc `harvis/docs/decisions/axe-attention-view.md`,
//! option A). One unit is one thing the owner did, read from logs axe
//! already keeps; nothing new is stored:
//!
//! - a Telegram message the owner sent any bot (`bot_messages`, inbound,
//!   from the Telegram owner identity): `message` (text, photo, file, ...),
//!   `voice` (voice note, audio, video note), `press` (a button) or
//!   `reaction`. An edit of a message already sent is not counted again;
//! - an `approval` a person gave outside Telegram (portal or CLI). A bot's
//!   `axe task approve` on the owner's message is that message, already
//!   counted, so approvals by `bot:` actors are left out.
//!
//! Asks (escalations and cards, [`crate::ask`]) are the demand side: what
//! bots asked of the owner, split by the owner's rating into needed,
//! avoidable (`could_decide`, `should_not_exist`) and unrated. Weekly goal
//! attention budgets come from [`crate::goal`].
//!
//! The activity heatmaps (task 2934) count the same interactions, and every
//! task and bot run by its start, per local calendar day and hour of day.
use std::collections::BTreeMap;

use anyhow::{bail, Result};
use chrono_tz::Tz;
use rusqlite::{params, Connection};
use serde::Serialize;

use crate::bot::{epoch_of, ts};

/// Interaction kinds, in display order.
pub const KINDS: [&str; 5] = ["message", "voice", "press", "reaction", "approval"];
/// Ask rating groups, in display order.
pub const RATINGS: [&str; 3] = ["needed", "avoidable", "unrated"];
/// The most local days a heatmap spans.
pub const MAX_HEATMAP_DAYS: i64 = 90;
/// The bot key of an approval or ask with no bot (a task no bot owns).
pub const NO_BOT: &str = crate::usage::NO_BOT;

/// The interaction kind of an inbound message kind; `None` is not counted.
pub fn kind_of(message_kind: &str) -> Option<&'static str> {
    match message_kind {
        "edit" => None,
        "button" => Some("press"),
        "reaction" => Some("reaction"),
        "voice" | "audio" | "video_note" => Some("voice"),
        _ => Some("message"),
    }
}

/// The rating group of an ask's rating.
pub fn rating_group(rating: Option<&str>) -> &'static str {
    match rating {
        Some("needed") => "needed",
        Some(r) if crate::ask::wasted(r) => "avoidable",
        _ => "unrated",
    }
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Tally {
    pub interactions: u64,
    /// Interactions per kind ([`KINDS`]).
    pub kinds: BTreeMap<String, u64>,
    pub asks: u64,
    /// Asks per rating group ([`RATINGS`]).
    pub ratings: BTreeMap<String, u64>,
}

impl Tally {
    fn interaction(&mut self, kind: &str) {
        self.interactions += 1;
        *self.kinds.entry(kind.into()).or_default() += 1;
    }
    fn ask(&mut self, group: &str) {
        self.asks += 1;
        *self.ratings.entry(group.into()).or_default() += 1;
    }
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Bucket {
    /// Epoch seconds, `[start, end)`.
    pub start: i64,
    pub end: i64,
    #[serde(flatten)]
    pub tally: Tally,
    /// Interactions per bot.
    pub bots: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct GoalBudget {
    pub name: String,
    pub labels: Vec<String>,
    /// Units spent over the 7 days before now ([`crate::goal::attention`]).
    pub spent: i64,
    pub week: i64,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Stats {
    pub since: i64,
    pub until: i64,
    pub total: Tally,
    /// Per bot, the bots with any interaction or ask in the period.
    pub bots: BTreeMap<String, Tally>,
    /// Rated asks that were needed, of all rated; `None` with none rated.
    pub needed_share: Option<f64>,
    /// Present when asked with `step_days`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<Series>,
    /// Active goals with a weekly attention budget.
    pub goals: Vec<GoalBudget>,
    /// Every bot with an interaction or ask in the period, for the filter.
    pub bot_options: Vec<String>,
    /// Present when asked with `heatmap_days`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heatmap: Option<Heatmap>,
}

/// Activity per local calendar day and hour of day over the last days up to
/// now, whatever the period: the owner's interactions and runs by start.
#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Heatmap {
    /// Local dates (`YYYY-MM-DD`), oldest first, ending today.
    pub days: Vec<String>,
    /// Per day, interactions per local hour 0-23.
    pub owner: Vec<[u64; 24]>,
    /// Per day, task and bot runs started per local hour 0-23.
    pub runs: Vec<[u64; 24]>,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Series {
    pub step_days: i64,
    pub buckets: Vec<Bucket>,
}

#[derive(Debug, Default, Clone)]
pub struct Query<'a> {
    pub since: i64,
    pub until: i64,
    /// Bucket width in calendar days of `tz`; no series when `None`.
    pub step_days: Option<i64>,
    pub tz: Option<Tz>,
    /// The owner's Telegram user id; `None` counts every inbound message.
    pub owner: Option<i64>,
    /// Only this bot (interactions and asks).
    pub bot: Option<&'a str>,
    /// Now, for the goal budgets' 7-day window and the heatmap's last day.
    pub now: i64,
    /// Local calendar days of the heatmap, ending today; none when `None`.
    pub heatmap_days: Option<i64>,
}

/// One counted interaction: when, which bot, which kind.
struct Event {
    at: i64,
    bot: String,
    kind: &'static str,
}

/// The owner's interactions in `[since, until)`, oldest first.
fn interactions(conn: &Connection, q: &Query) -> Result<Vec<Event>> {
    let mut out = Vec::new();
    // `at` is fixed-width UTC, so string bounds select the window.
    let mut stmt = conn.prepare(
        "SELECT b.name, m.kind, m.at FROM bot_messages m JOIN bots b ON b.id=m.bot_id
         WHERE m.direction='in' AND m.at >= ?1 AND m.at < ?2
           AND (?3 IS NULL OR m.from_id=?3)",
    )?;
    let mut rows = stmt.query(params![ts(q.since), ts(q.until), q.owner])?;
    while let Some(r) = rows.next()? {
        let kind: String = r.get(1)?;
        let (Some(kind), Some(at)) = (kind_of(&kind), epoch_of(&r.get::<_, String>(2)?)) else {
            continue;
        };
        out.push(Event {
            at,
            bot: r.get(0)?,
            kind,
        });
    }
    let mut stmt = conn.prepare(
        "SELECT e.at, t.owner FROM events e JOIN tasks t ON t.id=e.task_id
         WHERE e.kind='approval' AND e.actor NOT LIKE 'bot:%'",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let Some(at) = epoch_of(&r.get::<_, String>(0)?) else {
            continue;
        };
        if at < q.since || at >= q.until {
            continue;
        }
        let owner: Option<String> = r.get(1)?;
        let bot = owner
            .as_deref()
            .and_then(|o| o.strip_prefix("bot:"))
            .unwrap_or(NO_BOT)
            .to_string();
        out.push(Event {
            at,
            bot,
            kind: "approval",
        });
    }
    if let Some(b) = q.bot {
        out.retain(|e| e.bot == b);
    }
    out.sort_by_key(|e| e.at);
    Ok(out)
}

/// Owner attention over `[since, until)`: interactions by bot and kind, asks
/// by rating, per bucket of `step_days` local calendar days when asked.
pub fn stats(conn: &Connection, q: &Query) -> Result<Stats> {
    if q.since >= q.until {
        bail!("since must be before until");
    }
    let tz = q.tz.unwrap_or(Tz::UTC);
    let mut buckets: Vec<Bucket> = match q.step_days {
        None => Vec::new(),
        Some(d) => {
            let mut out = Vec::new();
            let mut start = q.since;
            for i in 1.. {
                if start >= q.until {
                    break;
                }
                let end = crate::usage::add_local_days(q.since, i * d, tz).min(q.until);
                out.push(Bucket {
                    start,
                    end,
                    ..Default::default()
                });
                start = end;
            }
            out
        }
    };
    let slot = |b: &[Bucket], at: i64| b.partition_point(|b| b.end <= at);
    let mut out = Stats {
        since: q.since,
        until: q.until,
        ..Default::default()
    };
    for e in interactions(conn, q)? {
        out.total.interaction(e.kind);
        out.bots
            .entry(e.bot.clone())
            .or_default()
            .interaction(e.kind);
        let i = slot(&buckets, e.at);
        if let Some(b) = buckets.get_mut(i) {
            b.tally.interaction(e.kind);
            *b.bots.entry(e.bot).or_default() += 1;
        }
    }
    let asks = crate::ask::list(
        conn,
        &crate::ask::Filter {
            since: q.since,
            until: q.until,
            bot: q.bot,
            ..Default::default()
        },
    )?;
    for a in &asks {
        let group = rating_group(a.rating.as_deref());
        out.total.ask(group);
        let bot = a.bot.clone().unwrap_or_else(|| NO_BOT.into());
        out.bots.entry(bot).or_default().ask(group);
        if let Some(i) = epoch_of(&a.at).map(|t| slot(&buckets, t)) {
            let Some(b) = buckets.get_mut(i) else {
                continue;
            };
            b.tally.ask(group);
        }
    }
    let rated = |g: &str| out.total.ratings.get(g).copied().unwrap_or(0);
    let all = rated("needed") + rated("avoidable");
    out.needed_share = (all > 0).then(|| rated("needed") as f64 / all as f64);
    // Archived bots leave Who and the filter (the totals keep their
    // interactions), unless the query names one.
    for b in crate::bot::list(conn)?.into_iter().filter(|b| b.archived) {
        if q.bot != Some(b.name.as_str()) {
            out.bots.remove(&b.name);
            for bucket in &mut buckets {
                bucket.bots.remove(&b.name);
            }
        }
    }
    out.bot_options = out.bots.keys().cloned().collect();
    out.series = q.step_days.map(|step_days| Series { step_days, buckets });
    out.heatmap = q
        .heatmap_days
        .map(|days| heatmap(conn, q, days, tz))
        .transpose()?;
    let spent = crate::goal::attention(conn, q.now - 7 * 86_400, q.now + 1)?;
    out.goals = crate::goal::rows(conn, None, Some("active"))?
        .into_iter()
        .filter(|g| q.bot.is_none_or(|b| g.bots.iter().any(|n| n == b)))
        .filter_map(|g| {
            Some(GoalBudget {
                spent: spent.get(&g.name).copied().unwrap_or(0),
                week: g.budget_attention_week?,
                name: g.name,
                labels: g.labels,
            })
        })
        .collect();
    Ok(out)
}

/// Start times of task and bot runs in `[since, until)`; with `bot`, only
/// that bot's runs and runs of tasks it owns.
fn run_starts(conn: &Connection, since: i64, until: i64, bot: Option<&str>) -> Result<Vec<i64>> {
    let mut out = Vec::new();
    // `started_at` is fixed-width UTC, so string bounds select the window.
    for sql in [
        "SELECT r.started_at FROM runs r JOIN tasks t ON t.id=r.task_id
         WHERE r.started_at >= ?1 AND r.started_at < ?2
           AND (?3 IS NULL OR t.owner='bot:'||?3)",
        "SELECT r.started_at FROM bot_runs r JOIN bots b ON b.id=r.bot_id
         WHERE r.started_at >= ?1 AND r.started_at < ?2
           AND (?3 IS NULL OR b.name=?3)",
    ] {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query(params![ts(since), ts(until), bot])?;
        while let Some(r) = rows.next()? {
            out.extend(epoch_of(&r.get::<_, String>(0)?));
        }
    }
    Ok(out)
}

/// The heatmap over the `days` local dates in `tz` ending with today's.
fn heatmap(conn: &Connection, q: &Query, days: i64, tz: Tz) -> Result<Heatmap> {
    use chrono::{Days, Timelike};
    let local = |t: i64| chrono::DateTime::from_timestamp(t, 0).map(|d| d.with_timezone(&tz));
    let Some(today) = local(q.now).map(|d| d.date_naive()) else {
        bail!("now out of range");
    };
    let dates: Vec<chrono::NaiveDate> = (0..days.max(1) as u64)
        .rev()
        .filter_map(|i| today.checked_sub_days(Days::new(i)))
        .collect();
    let mut out = Heatmap {
        days: dates.iter().map(|d| d.to_string()).collect(),
        owner: vec![[0; 24]; dates.len()],
        runs: vec![[0; 24]; dates.len()],
    };
    // A UTC window wide enough for any offset; local dates pick the cells.
    let since = dates[0].and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp() - 86_400;
    let until = q.now + 1;
    let cell = |t: i64| {
        let d = local(t)?;
        let day = dates.binary_search(&d.date_naive()).ok()?;
        Some((day, d.hour() as usize))
    };
    let window = Query {
        since,
        until,
        ..q.clone()
    };
    for e in interactions(conn, &window)? {
        if let Some((d, h)) = cell(e.at) {
            out.owner[d][h] += 1;
        }
    }
    for t in run_starts(conn, since, until, q.bot)? {
        if let Some((d, h)) = cell(t) {
            out.runs[d][h] += 1;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_map_message_kinds() {
        assert_eq!(kind_of("text"), Some("message"));
        assert_eq!(kind_of("photo"), Some("message"));
        assert_eq!(kind_of("document"), Some("message"));
        assert_eq!(kind_of("voice"), Some("voice"));
        assert_eq!(kind_of("button"), Some("press"));
        assert_eq!(kind_of("reaction"), Some("reaction"));
        assert_eq!(kind_of("edit"), None);
    }

    #[test]
    fn ratings_group() {
        assert_eq!(rating_group(Some("needed")), "needed");
        assert_eq!(rating_group(Some("could_decide")), "avoidable");
        assert_eq!(rating_group(Some("should_not_exist")), "avoidable");
        assert_eq!(rating_group(None), "unrated");
    }
}
