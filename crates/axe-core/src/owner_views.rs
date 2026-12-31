//! Read-only owner commands of a bot's Telegram chat, `/cost`, `/goals`,
//! `/services`, `/routines`, `/node` and `/status`: a small slice of the web
//! dashboard for when the owner has no web access. Each reply is one
//! Telegram HTML message (links to the web pages when the server has a
//! public URL), rendered from the same store queries as the dashboard: the
//! Cost view's aggregate (`usage::cost_stats`), the goal pins' lines (`goal_board`), the bot's
//! services and the routines it owns, and `/status` (state, wakes, services
//! and schedules, times as a short Taipei clock plus how far off). Nothing
//! here writes.
use std::collections::HashMap;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::Value;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use chrono::TimeZone;

use crate::board::{cap, escape, utf16, FOOTER_ROOM, TEXT_LIMIT};
use crate::bot;
use crate::goal_board::{self, cells, day};
use crate::usage::{cost_stats_with_nodes, CostQuery};

/// Days `/cost` covers: the web Cost view's default "Last 7 days".
pub const COST_DAYS: i64 = 7;
const DAY: i64 = 86_400;

/// Adds `lines` under `head` while the message fits [`TEXT_LIMIT`], then a
/// `+N more` line for the rest.
fn fit(head: String, lines: Vec<String>, tail: Option<String>) -> String {
    let mut out = head;
    let room = TEXT_LIMIT - FOOTER_ROOM - tail.as_deref().map_or(0, |t| utf16(t) + 1);
    let total = lines.len();
    for (i, line) in lines.into_iter().enumerate() {
        if utf16(&out) + 1 + utf16(&line) > room {
            out.push_str(&format!("\n+{} more", total - i));
            break;
        }
        out.push('\n');
        out.push_str(&line);
    }
    if let Some(t) = tail {
        out.push('\n');
        out.push_str(&t);
    }
    out
}

fn plural(n: i64, word: &str) -> String {
    if n == 1 {
        word.to_string()
    } else {
        format!("{word}s")
    }
}

fn usd(n: f64) -> String {
    if n > 0.0 && n < 0.01 {
        "<$0.01".into()
    } else {
        format!("${n:.2}")
    }
}

/// Rows a `/cost` breakdown shows, costliest first; more keys than one
/// past this fold the rest into one `others` line.
const COST_ROWS: usize = 5;

/// The `/cost` breakdowns a button opens: (aggregate group, button label,
/// title). A bot's own view (`/cost <bot>`) has no `owner` split.
pub const COST_SPLITS: [(&str, &str, &str); 4] = [
    ("owner", "Bot", "By bot (its runs and the tasks it owns)"),
    (
        "label",
        "Label",
        "By label (a task counts under each of its labels: rows overlap)",
    ),
    ("model", "Model", "By model"),
    ("agent", "Runtime", "By runtime"),
];

/// The `/cost` argument: an optional bot name and an optional `by=SPLIT`
/// (a [`COST_SPLITS`] group), in either order.
pub fn cost_arg(arg: &str) -> Result<(Option<&str>, Option<&'static str>)> {
    let (mut bot, mut split) = (None, None);
    for w in arg.split_whitespace() {
        if let Some(k) = w.strip_prefix("by=") {
            let Some(s) = COST_SPLITS.iter().find(|s| s.0 == k) else {
                let keys: Vec<&str> = COST_SPLITS.iter().map(|s| s.0).collect();
                anyhow::bail!(
                    "unknown breakdown {k:?} (expected one of {})",
                    keys.join(", ")
                );
            };
            split = Some(s.0);
        } else if bot.replace(w).is_some() {
            anyhow::bail!("usage: /cost [BOT] [by=SPLIT]");
        }
    }
    if bot.is_some() && split == Some("owner") {
        anyhow::bail!("by=owner splits the whole install: drop the bot name");
    }
    Ok((bot, split))
}

/// The breakdowns `/cost` with `arg` offers as buttons: every
/// [`COST_SPLITS`] group but the one shown, and `owner` only for the whole
/// install. Each is (group, label).
pub fn cost_buttons(arg: &str) -> Vec<(&'static str, &'static str)> {
    let Ok((bot, split)) = cost_arg(arg) else {
        return Vec::new();
    };
    COST_SPLITS
        .iter()
        .filter(|s| Some(s.0) != split && !(bot.is_some() && s.0 == "owner"))
        .map(|s| (s.0, s.1))
        .collect()
}

/// `/cost`: the whole install's spend over the web Cost view's "Last 7 days"
/// (UTC days, today included) at `now`, from the same aggregate. One line
/// of headline (total, and how many runs have unknown usage, so the total
/// is a lower bound), then one monospace bar per day, newest first, scaled
/// to the costliest day, like the goal pin. No run counts: they mean
/// nothing next to cost (owner msg #9367). `/cost <bot>` (`arg`) is that
/// bot's own runs only. With `by=SPLIT` in `arg` (a Telegram button,
/// [`cost_buttons`]) the bars give way to that one breakdown: bot (its own
/// runs plus the tasks it owns, [`usage::owner_bot`]), label, model or
/// runtime. A run with unknown usage is counted, never shown as $0; nor is
/// one on a model with no price ([`usage::unpriced`]). No web link (owner
/// msg #5756).
///
/// [`usage::owner_bot`]: crate::usage::owner_bot
/// [`usage::unpriced`]: crate::usage::unpriced
pub fn cost(conn: &Connection, arg: &str, now: i64) -> Result<String> {
    cost_named(conn, arg, now, &Default::default())
}

pub(crate) fn cost_named(
    conn: &Connection,
    arg: &str,
    now: i64,
    names: &crate::usage::RuntimeNames,
) -> Result<String> {
    let (bot, split) = cost_arg(arg)?;
    if let Some(name) = bot {
        bot::get(conn, name)?;
    }
    let until = now.div_euclid(DAY) * DAY + DAY;
    let since = until - COST_DAYS * DAY;
    let query = CostQuery {
        bot,
        ..Default::default()
    };
    let mut stats = cost_stats_with_nodes(conn, since, until, None, &query)?;
    crate::usage::label_cost(&mut stats, names);
    let total = &stats["total"];
    let runs = total["runs"].as_i64().unwrap_or(0);
    let who = match bot {
        Some(name) => format!("bot {}", escape(name)),
        None => "axe".to_string(),
    };
    let mut s = format!(
        "<b>{who} cost, last {COST_DAYS} days: {}</b>",
        escape(&usd(total["cost"].as_f64().unwrap_or(0.0)))
    );
    if runs == 0 {
        return Ok(s);
    }
    let unknown = total["unknown_runs"].as_i64().unwrap_or(0);
    if unknown > 0 {
        s.push_str(&format!(" · {unknown} unknown cost"));
    }
    let unpriced = total["unpriced_runs"].as_i64().unwrap_or(0);
    if unpriced > 0 {
        s.push_str(&format!(" · {unpriced} unpriced"));
    }
    if let Some(key) = split {
        let title = COST_SPLITS.iter().find(|g| g.0 == key).map_or(key, |g| g.2);
        let additive = stats["additive"][key].as_bool() != Some(false);
        s.push_str(&breakdown(&stats["breakdowns"][key], title, additive));
        return Ok(s);
    }
    let by_day: HashMap<&str, &Value> = stats["breakdowns"]["day"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|d| Some((d["key"].as_str()?, d)))
                .collect()
        })
        .unwrap_or_default();
    // Every day of the range, newest first, zero where nothing ran.
    let days: Vec<(String, f64)> = (0..COST_DAYS)
        .rev()
        .map(|i| {
            let key = OffsetDateTime::from_unix_timestamp(since + i * DAY)?
                .date()
                .to_string();
            let d = by_day.get(key.as_str());
            let cost = d.and_then(|d| d["cost"].as_f64()).unwrap_or(0.0);
            Ok((key, cost))
        })
        .collect::<Result<_>>()?;
    let max = days.iter().map(|d| d.1).fold(0.0, f64::max);
    let amounts: Vec<String> = days.iter().map(|d| usd(d.1)).collect();
    let width = amounts.iter().map(|a| a.chars().count()).max().unwrap_or(0);
    for ((key, cost), amount) in days.iter().zip(&amounts) {
        let ratio = if max > 0.0 { cost / max } else { 0.0 };
        let line = format!("{:<6} {}  {amount:>width$}", day(key), cells(ratio));
        s.push_str(&format!("\n<code>{}</code>", escape(&line)));
    }
    Ok(s)
}

/// One `/cost` breakdown: a bold title, then a monospace line per key,
/// costliest first (keys with only unknown usage last), its amount (no run
/// count, owner msg #9367), the top [`COST_ROWS`] and an `others` line summing the rest (a
/// non-`additive` one, whose rows overlap, only counts them). A key whose
/// runs all have unknown usage shows `?` for its amount; one with some
/// shows how many runs are unknown. A key whose known runs spent tokens on a
/// model with no price shows `unpriced` for a zero amount, else how many
/// runs are unpriced (the amount is then a lower bound). A model used only inside runs counted
/// under a costlier one (`sub_runs`, such as Haiku sub-calls) shows its
/// amount and `sub-calls`.
fn breakdown(rows: &Value, title: &str, additive: bool) -> String {
    let mut rows: Vec<&Value> = rows
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    let num = |r: &Value, k: &str| r[k].as_i64().unwrap_or(0);
    let cost = |r: &Value| r["cost"].as_f64().unwrap_or(0.0);
    // Known usage: runs counted here, or runs counted under another model.
    let known = |r: &Value| num(r, "known_runs") + num(r, "sub_runs");
    rows.sort_by(|a, b| {
        (known(b) > 0)
            .cmp(&(known(a) > 0))
            .then(cost(b).total_cmp(&cost(a)))
            .then(num(b, "runs").cmp(&num(a, "runs")))
    });
    struct Line {
        key: String,
        cost: f64,
        /// Runs with known usage (counted here or under another model),
        /// runs with unknown usage.
        known: i64,
        unknown: i64,
        /// Runs with known usage on a model with no price.
        unpriced: i64,
        /// Only sub-calls: no run counts under this model.
        sub: bool,
    }
    let mut lines: Vec<Line> = rows
        .iter()
        .map(|r| Line {
            key: r["display_name"]
                .as_str()
                .map_or_else(|| cap(r["key"].as_str().unwrap_or("?"), 18), str::to_owned),
            cost: cost(r),
            known: known(r),
            unknown: num(r, "unknown_runs"),
            unpriced: num(r, "unpriced_runs"),
            sub: num(r, "runs") == 0 && num(r, "sub_runs") > 0,
        })
        .collect();
    let mut more = 0;
    if !additive && lines.len() > COST_ROWS + 1 {
        more = lines.split_off(COST_ROWS).len();
    }
    if lines.len() > COST_ROWS + 1 {
        let rest = lines.split_off(COST_ROWS);
        let n = rest.len();
        let start = Line {
            key: format!("{n} others"),
            cost: 0.0,
            known: 0,
            unknown: 0,
            unpriced: 0,
            sub: false,
        };
        lines.push(rest.into_iter().fold(start, |a, l| Line {
            cost: a.cost + l.cost,
            known: a.known + l.known,
            unknown: a.unknown + l.unknown,
            unpriced: a.unpriced + l.unpriced,
            ..a
        }));
    }
    let amounts: Vec<String> = lines
        .iter()
        .map(|l| {
            if l.known == 0 {
                "?".to_string()
            } else if l.unpriced > 0 && l.cost <= 0.0 {
                "unpriced".to_string()
            } else {
                usd(l.cost)
            }
        })
        .collect();
    let kw = lines
        .iter()
        .map(|l| l.key.chars().count().min(18))
        .max()
        .unwrap_or(0);
    let aw = amounts.iter().map(|a| a.chars().count()).max().unwrap_or(0);
    let mut s = format!("\n<b>{}</b>", escape(title));
    for (l, amount) in lines.iter().zip(&amounts) {
        let mut line = format!("{:<kw$}  {amount:>aw$}", l.key);
        if l.unknown > 0 {
            line.push_str(&format!("  {} unknown", l.unknown));
        }
        if l.unpriced > 0 && l.cost > 0.0 {
            line.push_str(&format!("  {} unpriced", l.unpriced));
        }
        if l.sub {
            line.push_str("  sub-calls");
        }
        s.push_str(&format!("\n<code>{}</code>", escape(&line)));
    }
    if more > 0 {
        s.push_str(&format!("\n<code>+{more} more</code>"));
    }
    s
}

/// `s` percent-encoded for a URL query value.
fn encode(s: &str) -> String {
    let mut q = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            q.push(b as char);
        } else {
            q.push_str(&format!("%{b:02X}"));
        }
    }
    q
}

/// `\n<a href="<web>/<path>">label</a>` (a dashboard view's path, such as
/// `goals` or `services?q=atlas`), or nothing without a public URL.
fn view_link(web: Option<&str>, path: &str, label: &str) -> String {
    match web {
        Some(w) => {
            let url = format!("{}/{path}", w.trim_end_matches('/'));
            format!(
                "\n<a href=\"{}\">{label}</a>",
                escape(&url).replace('"', "&quot;")
            )
        }
        None => String::new(),
    }
}

/// The owner's time zone: `/status` shows the bot's own times (wakes, runs)
/// as wall time here.
pub const OWNER_TZ: chrono_tz::Tz = chrono_tz::Asia::Taipei;

/// A short wall clock for epoch `at` in `tz`: `16:50` on `now`'s day,
/// `Thu 16:50` within six days, else `Nov 26 16:50`.
pub fn clock(at: i64, tz: chrono_tz::Tz, now: i64) -> String {
    let (Some(t), Some(n)) = (
        tz.timestamp_opt(at, 0).single(),
        tz.timestamp_opt(now, 0).single(),
    ) else {
        return bot::ts(at);
    };
    let fmt = if t.date_naive() == n.date_naive() {
        "%H:%M"
    } else if (at - now).abs() < 6 * DAY {
        "%a %H:%M"
    } else {
        "%b %-d %H:%M"
    };
    t.format(fmt).to_string()
}

/// `in 35m` or `2h ago`: how far epoch `at` is from `now`.
pub fn relative(at: i64, now: i64) -> String {
    if at >= now {
        format!("in {}", crate::board::age(at - now))
    } else {
        format!("{} ago", crate::board::age(now - at))
    }
}

/// `16:50 (in 35m)`: [`clock`] in the owner's zone and [`relative`].
fn when(at: i64, now: i64) -> String {
    format!("{} ({})", clock(at, OWNER_TZ, now), relative(at, now))
}

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// A cron day-of-week field as day numbers (0 Sunday), or `None` for what
/// it does not read: numbers 0-7, `SUN`..`SAT`, ranges and lists.
fn weekdays(field: &str) -> Option<Vec<usize>> {
    let day = |s: &str| -> Option<usize> {
        let n = match s.parse::<usize>() {
            Ok(n) if n <= 7 => n % 7,
            Ok(_) => return None,
            Err(_) => DAYS.iter().position(|d| d.eq_ignore_ascii_case(s))?,
        };
        Some(n)
    };
    let mut out = Vec::new();
    for part in field.split(',') {
        match part.split_once('-') {
            Some((a, b)) => {
                let (a, b) = (day(a)?, day(b)?);
                let b = if b == 0 && a > 0 { 7 } else { b };
                if a > b {
                    return None;
                }
                out.extend((a..=b).map(|d| d % 7));
            }
            None => out.push(day(part)?),
        }
    }
    out.sort_unstable();
    out.dedup();
    Some(out)
}

/// `cron` (five fields) in words for the common patterns: `daily 09:00`,
/// `weekdays 09:00`, `Mon, Thu 10:00`, `every 6h`, `hourly at :15`,
/// `every 15m`, `monthly on day 1 09:00`; `None` for anything else.
pub fn cron_words(cron: &str) -> Option<String> {
    let f: Vec<&str> = cron.split_whitespace().collect();
    let [min, hour, dom, month, dow] = f[..] else {
        return None;
    };
    let num = |s: &str, max: u32| s.parse::<u32>().ok().filter(|n| *n <= max);
    let step = |s: &str| {
        s.strip_prefix("*/")
            .or_else(|| s.strip_prefix("0/"))
            .and_then(|n| n.parse::<u32>().ok())
            .filter(|n| *n > 0)
    };
    if month != "*" {
        return None;
    }
    let all_days = dom == "*" && dow == "*";
    // Sub-daily: every N minutes, hourly, every N hours.
    if all_days {
        if hour == "*" {
            if let Some(n) = step(min) {
                return Some(if n == 1 {
                    "every minute".into()
                } else {
                    format!("every {n}m")
                });
            }
            return match num(min, 59)? {
                0 => Some("hourly".into()),
                m => Some(format!("hourly at :{m:02}")),
            };
        }
        if let Some(n) = step(hour) {
            let m = num(min, 59)?;
            let every = if n == 1 {
                "hourly".into()
            } else {
                format!("every {n}h")
            };
            return Some(if m == 0 {
                every
            } else {
                format!("{every} at :{m:02}")
            });
        }
    }
    // At fixed times of day.
    let m = num(min, 59)?;
    let hours: Vec<u32> = hour.split(',').map(|h| num(h, 23)).collect::<Option<_>>()?;
    let times = hours
        .iter()
        .map(|h| format!("{h:02}:{m:02}"))
        .collect::<Vec<_>>()
        .join(", ");
    let days = match (dom, dow) {
        ("*", "*") => "daily".to_string(),
        ("*", d) => {
            let d = weekdays(d)?;
            match d[..] {
                [1, 2, 3, 4, 5] => "weekdays".into(),
                [0, 6] => "weekends".into(),
                [0, 1, 2, 3, 4, 5, 6] => "daily".into(),
                _ => d.iter().map(|&i| DAYS[i]).collect::<Vec<_>>().join(", "),
            }
        }
        (d, "*") => format!("monthly on day {}", num(d, 31).filter(|n| *n > 0)?),
        _ => return None,
    };
    Some(format!("{days} {times}"))
}

/// When a schedule fires, for an owner line: its cron in words (else the
/// raw cron in `<code>`), with the time zone unless it is the owner's.
pub fn schedule_words(cron: &str, timezone: &str) -> String {
    let mut s = match cron_words(cron) {
        Some(w) => w,
        None => format!("<code>{}</code>", escape(cron)),
    };
    let tz = timezone.parse::<chrono_tz::Tz>().ok();
    if tz != Some(OWNER_TZ) {
        s.push(' ');
        s.push_str(&escape(timezone));
    }
    s
}

/// `next in 9h`, or `due now` once `at` has passed.
fn next_in(at: i64, now: i64) -> String {
    if at > now {
        format!("next in {}", crate::board::age(at - now))
    } else {
        "due now".into()
    }
}

/// Adds each block of `blocks` under `head` while the message fits
/// [`TEXT_LIMIT`], then a `+N more` line, then `tail`.
fn fit_blocks(head: String, blocks: Vec<String>, tail: String) -> String {
    let mut out = head;
    let room = TEXT_LIMIT - FOOTER_ROOM - utf16(&tail);
    let total = blocks.len();
    for (i, b) in blocks.into_iter().enumerate() {
        if utf16(&out) + utf16(&b) > room {
            out.push_str(&format!("\n\n+{} more", total - i));
            break;
        }
        out.push_str(&b);
    }
    out.push_str(&tail);
    out
}

/// The empty `/goals` reply: what a goal is, in plain words, no commands.
pub const EMPTY_GOALS: &str = "<b>No open goals.</b> A goal is an outcome you want, with a weekly \
     budget I work toward and report on. Tell me what you want to achieve and I'll propose one.";
/// The empty `/services` reply.
pub const EMPTY_SERVICES: &str = "<b>No services.</b> A service keeps a program running for this \
     bot (a watcher, a trading loop, a local server) and restarts it if it stops. \
     Ask me to set one up.";
/// The empty `/routines` reply.
pub const EMPTY_ROUTINES: &str = "<b>No routines.</b> A routine creates a task on a schedule \
     (a weekly report, a daily check) for me to carry out. Ask me to set one up.";

/// `/goals`: the open goals (proposed, active, paused) bot `name` is
/// attached to, each laid out as its goal pin: name, status line, Next and
/// Needs you, and the cost and attention bars against the weekly budgets.
pub fn goals(conn: &Connection, name: &str, web: Option<&str>) -> Result<String> {
    bot::get(conn, name)?;
    let lines = goal_board::lines(conn, name, web)?;
    let link = view_link(web, "goals", "Open goals");
    if lines.is_empty() {
        return Ok(format!("{EMPTY_GOALS}{link}"));
    }
    let n = lines.len() as i64;
    let head = format!("<b>bot {}: {n} {}</b>", escape(name), plural(n, "goal"));
    let tail = if link.is_empty() {
        link
    } else {
        format!("\n{link}")
    };
    Ok(fit_blocks(
        head,
        lines.iter().map(goal_board::block).collect(),
        tail,
    ))
}

/// One `/services` (and `/status`) bullet: name (bold when `bold`), state,
/// the schedule or the restart policy, then the last run or exit.
fn service_line(svc: &crate::service::Service, now: i64, bold: bool) -> String {
    let st = &svc.status;
    let ago = |at: &Option<String>| {
        at.as_deref()
            .and_then(bot::epoch_of)
            .map(|t| crate::board::age(now - t))
    };
    let state = svc.display_state();
    let name = if bold {
        format!("<b>{}</b>", escape(&svc.name))
    } else {
        escape(&svc.name)
    };
    let mut parts = vec![format!("• {name}"), escape(state)];
    if !svc.enabled && state != "stopped" {
        parts.push("turned off".into());
    }
    match &svc.spec.schedule {
        Some(s) => {
            parts.push(schedule_words(&s.cron, &s.timezone));
            parts.push(match (ago(&st.started_at), state) {
                (Some(at), "running") => format!("running {at}"),
                (Some(at), _) => format!(
                    "last run {at} ago: {}",
                    escape(st.last_exit.as_deref().unwrap_or("no exit"))
                ),
                (None, _) => "no run yet".into(),
            });
            if let Some(at) = st.next_run_at.as_deref().and_then(bot::epoch_of) {
                if svc.enabled {
                    parts.push(format!("next in {}", crate::board::age(at - now)));
                }
            }
        }
        None => {
            parts.push(format!("restart {}", escape(&svc.spec.restart)));
            if state == "running" {
                if let Some(up) = ago(&st.started_at) {
                    parts.push(format!("up {up}"));
                }
            }
            parts.push(match &st.last_exit {
                Some(e) => format!("last {}", escape(e)),
                None => "no exit yet".into(),
            });
        }
    }
    if let Some(e) = &st.error {
        parts.push(format!("error: {}", escape(&crate::board::cap(e, 200))));
    }
    parts.join(" · ")
}

/// `/services`: bot `name`'s services, one line each: name, state, schedule
/// or restart policy, and the last run or exit.
pub fn services(conn: &Connection, name: &str, web: Option<&str>, now: i64) -> Result<String> {
    bot::get(conn, name)?;
    let list = crate::service::list(conn, Some(name))?;
    let link = view_link(
        web,
        &format!("services?q={}", encode(name)),
        "Open services",
    );
    if list.is_empty() {
        return Ok(format!("{EMPTY_SERVICES}{link}"));
    }
    let n = list.len() as i64;
    let head = format!("<b>bot {}: {n} {}</b>", escape(name), plural(n, "service"));
    let lines = list.iter().map(|s| service_line(s, now, true)).collect();
    Ok(fit(
        head,
        lines,
        (!link.is_empty()).then(|| link[1..].to_string()),
    ))
}

/// `/routines`: the routines whose tasks bot `name` owns (`owner`
/// `bot:<name>`), archived ones left out, one bullet each: name, when it
/// fires in words, and the next fire or `paused`.
pub fn routines(conn: &Connection, name: &str, web: Option<&str>, now: i64) -> Result<String> {
    bot::get(conn, name)?;
    let owner = format!("bot:{name}");
    let mut list: Vec<crate::routine::Routine> = crate::routine::list(conn)?
        .into_iter()
        .filter(|r| !r.archived && r.template.owner.as_deref() == Some(owner.as_str()))
        .collect();
    list.sort_by(|a, b| a.template.name.cmp(&b.template.name));
    let link = view_link(web, "routines", "Open routines");
    if list.is_empty() {
        return Ok(format!("{EMPTY_ROUTINES}{link}"));
    }
    let n = list.len() as i64;
    let head = format!("<b>bot {}: {n} {}</b>", escape(name), plural(n, "routine"));
    let lines = list
        .iter()
        .map(|r| {
            let t = &r.template;
            let next = if r.enabled {
                next_in(r.next_at, now)
            } else {
                "<i>paused</i>".into()
            };
            format!(
                "• <b>{}</b> · {} · {next}",
                escape(&t.name),
                schedule_words(&t.cron, &t.timezone)
            )
        })
        .collect();
    Ok(fit(
        head,
        lines,
        (!link.is_empty()).then(|| link[1..].to_string()),
    ))
}

/// Characters of the live run's activity `/status` shows.
const ACTIVITY_CAP: usize = 80;

/// `/status`, HTML for a phone, about this bot only (the machine it runs
/// on is `/node`): a bold headline with the bot's state and
/// what it is doing, one line of wakes and the last run (Taipei clock and
/// how far off), then its services and its schedules (when each fires in
/// words, the next fire; soonest first, paused last).
///
/// `runtimes` is the node's runtime view (`runtime::view`, `Null` outside a
/// server): a wake its limited primary holds shows as held, not due.
pub fn status(conn: &Connection, name: &str, now: i64, runtimes: &Value) -> Result<String> {
    let b = bot::get(conn, name)?;
    let doing = match b.live_run {
        Some(r) => {
            let run = bot::get_run(conn, r)?;
            let what = run
                .current_activity
                .as_deref()
                .map(str::trim)
                .filter(|a| !a.is_empty())
                .unwrap_or("starting");
            let mut d = format!("running: {}", escape(&cap(what, ACTIVITY_CAP)));
            if let Some(at) = bot::epoch_of(&run.started_at) {
                d.push_str(&format!(", {}", crate::board::age(now - at)));
            }
            d
        }
        None => "idle".into(),
    };
    let mut s = format!(
        "<b>{} · {}</b> · {doing}",
        escape(&b.name),
        escape(&b.state)
    );
    if b.attention {
        s.push_str(&format!(
            "\nNeeds attention: {} failed {} in a row",
            b.failures,
            plural(b.failures, "run")
        ));
    }
    let mut line = Vec::new();
    let list = runtimes["runtimes"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    // Its list as its node gets it (tuples elsewhere dropped).
    let rule_uses = bot::next_wake_layers(conn, &b.name, b.node.as_deref())
        .map(|l| {
            crate::runtime_config::RuntimeConfig::resolve(&l, crate::runtime_config::Limits::ANY)
                .uses
        })
        .unwrap_or_default();
    let hold = crate::runtime::wake_hold(list, &b.agent, b.backup.as_deref(), &rule_uses, now);
    match (b.next_wake.as_deref().and_then(bot::epoch_of), hold) {
        // Due before the hold ends: it waits for the runtime (task 3126).
        (Some(at), Some(h)) if h.until.is_none_or(|u| at < u) => line.push(match h.until {
            Some(u) => format!("Wake held until {} ({})", when(u, now), h.why),
            None => format!("Wake held ({})", h.why),
        }),
        (Some(at), _) if at > now => line.push(format!("Next wake {}", when(at, now))),
        (Some(_), _) => line.push("Wake due now".into()),
        (None, _) => line.push("No wakes queued".into()),
    }
    if b.queued > 1 {
        line.push(format!("{} queued", b.queued));
    }
    line.push(match b.last_run_end.as_deref().and_then(bot::epoch_of) {
        Some(at) => format!("last run {}", when(at, now)),
        None => "no runs yet".into(),
    });
    s.push('\n');
    s.push_str(&line.join(" · "));

    let services = crate::service::list(conn, Some(&b.name))?;
    if !services.is_empty() {
        s.push_str("\n\n<b>Services</b>");
        for svc in &services {
            s.push('\n');
            s.push_str(&service_line(svc, now, false));
        }
    }
    let mut schedules: Vec<(Option<i64>, crate::schedule::Schedule)> =
        crate::schedule::list(conn, &b.name)?
            .into_iter()
            .map(|sc| (sc.enabled.then(|| bot::epoch_of(&sc.next_at)).flatten(), sc))
            .collect();
    // Soonest first; paused (and unreadable) last, by name.
    schedules.sort_by(|(a, x), (b, y)| (a.is_none(), a, &x.name).cmp(&(b.is_none(), b, &y.name)));
    if !schedules.is_empty() {
        s.push_str("\n\n<b>Schedules</b>");
        for (at, sc) in &schedules {
            let next = match at {
                Some(at) => next_in(*at, now),
                None if sc.enabled => "next unknown".into(),
                None => "<i>paused</i>".into(),
            };
            s.push_str(&format!(
                "\n• {} · {} · {next}",
                escape(&sc.name),
                schedule_words(&sc.cron, &sc.timezone)
            ));
        }
    }
    Ok(s)
}

/// A sample older than this reads as stale in `/node`.
const NODE_STALE_SECONDS: i64 = 120;

fn gib(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / (1u64 << 30) as f64)
}

/// `/node` versions on one line: this server, the node binary and the CLI on
/// the node host, each `version (short commit)`; one version when all three
/// agree.
fn node_versions(s: Option<&crate::node_metrics::Sample>) -> String {
    let v = |x: Option<&str>| format!("<code>{}</code>", escape(x.unwrap_or("?")));
    let server = crate::version::version().version;
    let node = s.and_then(|s| s.node_version.as_deref());
    let cli = s.and_then(|s| s.cli_version.as_deref());
    if node == Some(server.as_str()) && cli == Some(server.as_str()) {
        return format!("Version {}", v(Some(&server)));
    }
    format!(
        "Server {} · node {} · CLI {}",
        v(Some(&server)),
        v(node),
        v(cli)
    )
}

/// `/node`'s CPU, memory and disk lines, budget-bar style
/// ([`goal_board::gauge`]), labels padded so the bars align: busy CPU with
/// the 1-minute load, memory used and disk used of their totals in GiB.
fn node_gauges(s: &crate::node_metrics::Sample) -> String {
    let cpu = goal_board::gauge(
        "CPU ",
        s.cpu_percent.map(|c| c / 100.0),
        &s.load1.map(|l| format!("load {l:.2}")).unwrap_or_default(),
    );
    let of = |used: u64, total: u64| {
        (
            Some(used as f64 / total.max(1) as f64),
            format!("{}/{} GiB", gib(used), gib(total)),
        )
    };
    let (mr, mt) = match (s.mem_used_bytes, s.mem_total_bytes) {
        (Some(used), Some(total)) => of(used, total),
        _ => (None, String::new()),
    };
    let (dr, dt) = match (s.disk_free_bytes, s.disk_total_bytes) {
        (Some(free), Some(total)) => of(total.saturating_sub(free), total),
        _ => (None, String::new()),
    };
    format!(
        "{cpu}\n{}\n{}",
        goal_board::gauge("Mem ", mr, &mt),
        goal_board::gauge("Disk", dr, &dt)
    )
}

/// Most node buttons under a `/node` reply: Telegram takes 100 in all.
const NODE_BUTTONS: usize = 60;
/// Longest node button label: longer ones are cut on a phone.
const NODE_LABEL: usize = 16;
/// Longest [`node_key`], so that a prefix and the key fit callback data.
const NODE_KEY: usize = 56;

/// A `/node` reply: its text and the nodes its buttons open.
pub struct NodeView {
    pub text: String,
    /// (label, [`node_key`]) per node by name, the one shown marked; empty
    /// with fewer than two nodes.
    pub buttons: Vec<(String, String)>,
    /// The node asked for is not registered (any more): this is the
    /// opening view instead.
    pub gone: bool,
}

/// What a button calls node `id`: the id, or `~` (in no node id) and a hash
/// of an id too long for callback data.
fn node_key(id: &str) -> String {
    if id.len() <= NODE_KEY {
        return id.to_string();
    }
    let hash = Sha256::digest(id.as_bytes());
    let hex: String = hash[..12].iter().map(|b| format!("{b:02x}")).collect();
    format!("~{hex}")
}

/// Node `id` on a button, `• ` before the one shown. A long id keeps its
/// start and its end, where names of one fleet differ.
fn node_label(id: &str, shown: bool) -> String {
    let mark = if shown { "• " } else { "" };
    let room = NODE_LABEL - mark.chars().count();
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= room {
        return format!("{mark}{id}");
    }
    let tail = (room - 1) / 2;
    let head: String = chars[..room - 1 - tail].iter().collect();
    let tail: String = chars[chars.len() - tail..].iter().collect();
    format!("{mark}{head}…{tail}")
}

/// The node `/node` opens on: the one bot `bot` lives on, as `/runtimes`
/// does, while its samples are fresh; else the one with the newest sample,
/// else the first. With several nodes online the newest sample alone would
/// open on a different one each time.
fn opening_node<'a>(
    conn: &Connection,
    bot: &str,
    nodes: &'a [String],
    now: i64,
) -> Result<Option<&'a String>> {
    let home = crate::node_bind::bot_node(conn, bot)?;
    let home = crate::node_bind::dispatcher_of(&home);
    let mut newest: Option<(&String, i64)> = None;
    for n in nodes {
        let Some(s) = crate::node_metrics::latest(conn, n)? else {
            continue;
        };
        if home == Some(n.as_str()) && now - s.at <= NODE_STALE_SECONDS {
            return Ok(Some(n));
        }
        if newest.is_none_or(|(_, at)| s.at > at) {
            newest = Some((n, s.at));
        }
    }
    Ok(newest.map(|(n, _)| n).or(nodes.first()))
}

/// `/node` in bot `bot`'s chat: node `arg` (its id or [`node_key`]; empty:
/// [`opening_node`]) and a button per node, every one not removed.
pub fn node(
    conn: &Connection,
    bot: &str,
    arg: &str,
    web: Option<&str>,
    now: i64,
) -> Result<NodeView> {
    let nodes = crate::node_bind::placed(conn)?;
    let asked = nodes.iter().find(|n| *n == arg || node_key(n) == arg);
    let shown = match asked {
        Some(n) => Some(n),
        None => opening_node(conn, bot, &nodes, now)?,
    };
    let buttons = if nodes.len() < 2 {
        Vec::new()
    } else {
        nodes
            .iter()
            .take(NODE_BUTTONS)
            .map(|n| (node_label(n, Some(n) == shown), node_key(n)))
            .collect()
    };
    Ok(NodeView {
        text: node_text(conn, shown.map(String::as_str), web, now)?,
        buttons,
        gone: asked.is_none() && !arg.is_empty(),
    })
}

/// Node `id`'s view, HTML for a phone, about the machine only (the bot's own runs,
/// services and schedules are `/status`): a bold headline with its name, how
/// many runs it has and the sample's age, CPU, memory and disk as bars
/// ([`node_gauges`]), the running runs by kind (task runs by owner; bot,
/// service and scheduled runs as counts), then the versions
/// ([`node_versions`]). From the node's newest sample (`node_metrics.rs`);
/// without one, when it was last seen if it is offline.
fn node_text(conn: &Connection, id: Option<&str>, web: Option<&str>, now: i64) -> Result<String> {
    let path = match id {
        Some(id) => format!("stats/node?node={}", encode(id)),
        None => "stats/node".to_string(),
    };
    let link = view_link(web, &path, "Open node");
    let name = id.map_or("Node".to_string(), |id| format!("Node {}", escape(id)));
    let sample = match id {
        Some(id) => crate::node_metrics::latest(conn, id)?,
        None => None,
    };
    let Some(s) = sample else {
        // Raw samples go after a while, so an offline node may have had some.
        let seen = match id {
            Some(id) => Some(crate::node_bind::get(conn, id)?)
                .filter(|n| !n.leased)
                .and_then(|n| bot::epoch_of(&n.last_seen_at?)),
            None => None,
        };
        let (state, why) = match seen {
            Some(at) => (
                format!("offline, last seen {}", relative(at.min(now - 1), now)),
                "No samples: the server keeps them for <code>[node_metrics] raw_retention_hours</code>.",
            ),
            None => (
                "no samples yet".to_string(),
                "The node reports every <code>[node_metrics] sample_seconds</code>.",
            ),
        };
        return Ok(format!(
            "<b>{name} · {state}</b>\n{why}\n{}{link}",
            node_versions(None)
        ));
    };
    let age = now - s.at;
    let [task, bots, services, scheduled] = s.runs.totals();
    let running = task + bots + services + scheduled;
    let mut out = if age > NODE_STALE_SECONDS {
        format!(
            "<b>{name} · stale, last sample {} ago</b>",
            crate::board::age(age)
        )
    } else {
        let head = if running == 0 {
            format!("<b>{name} · idle</b>")
        } else {
            format!("<b>{name} · {running} running</b>")
        };
        format!("{head} · {} ago", crate::board::age(age))
    };
    out.push('\n');
    out.push_str(&node_gauges(&s));

    // Runs by kind, kinds with none left out. Only task runs name their
    // owners: which bot runs, and its services, are that bot's `/status`.
    if task > 0 {
        let mut owners: Vec<(&String, &u32)> = s.runs.task.iter().collect();
        owners.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
        let names: Vec<String> = owners
            .into_iter()
            .map(|(p, c)| match c {
                1 => escape(p),
                c => format!("{} <code>{c}</code>", escape(p)),
            })
            .collect();
        out.push_str(&format!(
            "\nTasks <code>{task}</code>: {}",
            names.join(", ")
        ));
    }
    let others: Vec<String> = [
        ("bots", bots),
        ("services", services),
        ("scheduled", scheduled),
    ]
    .into_iter()
    .filter(|(_, n)| *n > 0)
    .map(|(kind, n)| format!("{kind} <code>{n}</code>"))
    .collect();
    if !others.is_empty() {
        let mut line = others.join(" · ");
        line[..1].make_ascii_uppercase();
        out.push('\n');
        out.push_str(&line);
    }
    out.push('\n');
    out.push_str(&node_versions(Some(&s)));
    out.push_str(&link);
    Ok(out)
}

/// `/stt`, read only: each node's speech-to-text model, the one set for
/// it (`nodes.stt_model`) or the default. Setting one is the server API
/// (`PATCH /api/nodes/<id>/stt`), from the CLI, Axe Desktop or the portal.
pub fn stt(conn: &Connection, web: Option<&str>) -> Result<String> {
    let nodes = crate::node_bind::list(conn, false)?;
    let link = view_link(web, "nodes", "Open nodes");
    let lines = nodes
        .iter()
        .map(|n| match &n.stt_model {
            Some(m) => format!("{} · <code>{}</code>", escape(&n.name), escape(m)),
            None => format!(
                "{} · <code>{}</code> (default)",
                escape(&n.name),
                crate::transcribe::DEFAULT_MODEL
            ),
        })
        .collect::<Vec<_>>();
    let head = match lines.len() {
        0 => "<b>Speech-to-text · no nodes</b>".to_string(),
        1 => "<b>Speech-to-text · 1 node</b>".to_string(),
        n => format!("<b>Speech-to-text · {n} nodes</b>"),
    };
    Ok(fit(
        head,
        lines,
        (!link.is_empty()).then(|| link.trim_start().to_string()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cost_escapes_runtime_labels_inside_html() {
        let rows =
            serde_json::json!([{"key":"claude-1","display_name":"Claude <a> & b@example.com"}]);
        let text = breakdown(&rows, "Runtime", true);
        assert!(
            text.contains("Claude &lt;a&gt; &amp; b@example.com"),
            "{text}"
        );
    }

    #[test]
    fn fit_truncates_with_a_more_line() {
        let lines: Vec<String> = (0..500)
            .map(|i| format!("line {i} {}", "y".repeat(40)))
            .collect();
        let out = fit("head".into(), lines, Some("tail".into()));
        assert!(utf16(&out) <= TEXT_LIMIT, "{}", utf16(&out));
        let more = out.lines().rev().nth(1).unwrap();
        assert!(more.starts_with('+') && more.ends_with(" more"), "{more}");
        let shown = out.lines().filter(|l| l.starts_with("line ")).count();
        assert_eq!(more, format!("+{} more", 500 - shown));
        assert!(out.ends_with("\ntail"));
        assert_eq!(fit("h".into(), vec!["a".into()], None), "h\na");
    }
}
