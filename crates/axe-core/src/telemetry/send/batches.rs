//! From lines of the local log to batches: which lines a level takes, and
//! what is made from them. The same lines, range and secret always give the
//! same batch with the same id, so making one again after a crash never
//! counts anything twice.
use std::collections::{BTreeMap, HashSet};

use axe_telemetry::{Batch, Event, Level, Sender};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::super::store::DAY;
use super::allowed::Allowed;
use super::outbox::Lost;
use super::State;

/// Events in one Usage batch; an hour with more is sent as several.
const EVENTS: usize = 5000;
/// Crashes told one by one in a Basic batch; `crashes` counts all.
const CRASHES: usize = 20;

pub type Line = Map<String, Value>;

/// The Monday-based week `day` is in, both since 1970.
pub fn week(day: u64) -> u64 {
    (day + 3) / 7
}

fn month(day: u64) -> (i32, u32) {
    use chrono::Datelike as _;
    let date = chrono::DateTime::from_timestamp((day * DAY) as i64, 0).unwrap_or_default();
    (date.year(), date.month())
}

/// A random-looking value that only this install could make: `secret` never
/// leaves the machine and changes every week.
fn derived(secret: &str, parts: &[&str]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(secret);
    for p in parts {
        h.update([0]);
        h.update(p);
    }
    h.finalize().into()
}

pub fn batch_id(secret: &str, kind: &str, from: u64, to: u64, part: usize) -> [u8; 16] {
    let range = [from.to_string(), to.to_string(), part.to_string()];
    let all = derived(secret, &["batch", kind, &range[0], &range[1], &range[2]]);
    all[..16].try_into().expect("sixteen bytes")
}

fn number(line: &Line, field: &str) -> u64 {
    line.get(field).and_then(Value::as_u64).unwrap_or(0)
}

fn text<'a>(line: &'a Line, field: &str) -> &'a str {
    line.get(field).and_then(Value::as_str).unwrap_or_default()
}

/// One slow or failed call is one line: what the node says of a call the
/// server answered is in the server's own lines too.
fn twice(line: &Line) -> bool {
    text(line, "event") == "call_single" && text(line, "outcome") != "unreachable"
}

/// Usage of the hours `from..to` (since 1970), oldest first. Lines of other
/// hours are left out.
pub fn usage(
    state: &State,
    sender: Sender,
    (from, to): (u64, u64),
    lost: Lost,
    lines: &[Line],
) -> Vec<Batch> {
    let level = Level::Usage {
        install_id: state.install_id(),
        hour: from as u32,
    };
    let events: Vec<Event> = lines
        .iter()
        .filter(|l| (from * 3600..to * 3600).contains(&number(l, "at")) && !twice(l))
        .filter_map(|l| {
            let (at, run) = (number(l, "at"), number(l, "run"));
            let day = (at / DAY).to_string();
            let session = derived(&state.secret, &["session", &day, &run.to_string()]);
            let session = u64::from_le_bytes(session[..8].try_into().expect("eight bytes"));
            Event::from_log(level, text(l, "event"), at, Some(session), l)
        })
        .collect();
    let parts = events.chunks(EVENTS).enumerate();
    parts
        .map(|(part, events)| Batch {
            id: batch_id(&state.secret, "usage", from, to, part),
            level,
            sender,
            lost_batches: if part == 0 { lost.batches } else { 0 },
            lost_events: if part == 0 { lost.events } else { 0 },
            events: events.to_vec(),
            not_known: 0,
        })
        .collect()
}

/// Whether a line is one Basic may need: a crash, a serious problem or a
/// run's own line.
pub fn basic_line(event: &str) -> bool {
    matches!(
        event,
        "panic_single" | "crash_single" | "critical_single" | "process"
    )
}

/// The Basic batch about `to` (Unix seconds), with the day's version check if
/// it is `due`, and what happened since the last one. `None` when there is
/// nothing to say.
pub fn basic(
    state: &State,
    sender: Sender,
    (from, to): (u64, u64),
    due: bool,
    allowed: Allowed,
    lost: Lost,
    lines: &[Line],
) -> Option<Batch> {
    let day = to / DAY;
    let level = Level::Basic { day: day as u32 };
    let event = |name: &str, line: Value| {
        let line = line.as_object().expect("an object");
        Event::from_log(level, name, day * DAY, None, line).expect("an event of Basic")
    };
    let mut events = Vec::new();
    if due {
        let since = state.checked_at.unwrap_or(from).max(state.basic_from);
        let runs = |crashed: bool| {
            let of = lines.iter().filter(|l| {
                text(l, "event") == "process"
                    && number(l, "run") >= since
                    && (!crashed || l.get("after_crash") == Some(&Value::Bool(true)))
            });
            of.map(|l| number(l, "run")).collect::<HashSet<_>>().len()
        };
        let last = state.checked_at.map(|t| t / DAY);
        let age = day.saturating_sub(state.first_check.map_or(day, |t| t / DAY));
        let age = match age {
            0..=6 => "under_1_week",
            7..=27 => "under_4_weeks",
            28..=90 => "under_3_months",
            _ => "over_3_months",
        };
        events.push(event(
            "version_check",
            json!({
                "first_ever": last.is_none(),
                "first_this_week": last.is_none_or(|l| week(l) != week(day)),
                "first_this_month": last.is_none_or(|l| month(l) != month(day)),
                "install_age": age,
                "starts": runs(false),
                "crashes": runs(true),
                "usage_on": allowed.usage_since.is_some(),
                "auto_reports_on": allowed.auto_reports,
            }),
        ));
    }
    let new = |l: &&Line| (from..to).contains(&number(l, "at"));
    let mut problems: BTreeMap<(&str, u64), u64> = BTreeMap::new();
    let mut crashes = Vec::new();
    for l in lines.iter().filter(new) {
        match text(l, "event") {
            "critical_single" => {
                let key = (text(l, "problem"), number(l, "to_version"));
                *problems.entry(key).or_default() += 1;
            }
            "usage_question" => {
                events.push(event("usage_question", Value::Object(l.clone())));
            }
            "panic_single" | "crash_single" => {
                let mut l = l.clone();
                if text(&l, "event") == "panic_single" {
                    l.insert("reason".into(), json!("panic"));
                }
                let up = number(&l, "at").saturating_sub(number(&l, "run"));
                l.insert("uptime_seconds".into(), json!(up));
                crashes.push(event("crash", Value::Object(l)));
            }
            _ => {}
        }
    }
    let skipped = crashes.len().saturating_sub(CRASHES);
    events.extend(crashes.into_iter().skip(skipped));
    for ((problem, to_version), count) in problems {
        let line = json!({"problem": problem, "to_version": to_version, "count": count});
        events.push(event("critical_error", line));
    }
    (!events.is_empty()).then(|| Batch {
        id: batch_id(&state.secret, "basic", from, to, 0),
        level,
        sender,
        lost_batches: lost.batches,
        lost_events: lost.events,
        events,
        not_known: 0,
    })
}
