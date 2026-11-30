//! Owner-facing runtime text: the technical list for `axe runtimes list`,
//! and for Telegram the accounts screens (`/runtimes`), the read-only
//! routing view and the cards for an [`Alert`](crate::runtime::Alert)
//! (store doc harvis/research/20261130-runtime-tg-ux-proposal-v2.md,
//! sections 3, 4 and A7). `runtime.rs` keeps the registry, health and the
//! JSON; `routing.rs` what runs where; the words live here. Copy never shows
//! file paths, rule ids or harness ids.
use serde_json::Value;

use crate::routing::{display, provider, Account, Effect, Live, Routing, TaskEffect};
use crate::runtime::{
    ADD_LOGIN_WAIT, ADD_REMOVED, DEGRADED, DISABLED, LIMITED, LOGIN_FAILED, LOGIN_OK, NEARLY_OUT,
    NEEDS_LOGIN, OK, PROBE_EVERY, REMOVED,
};

fn when(t: &Value) -> String {
    t.as_i64().map_or("-".into(), crate::bot::ts)
}

/// A runtime state for people: `needs login`, `failing`.
fn state_label(state: &str) -> &str {
    match state {
        NEEDS_LOGIN => "needs login",
        DEGRADED => "failing",
        s => s,
    }
}

/// One short line per runtime of a [`view`](crate::runtime::view), for `axe runtimes list` and
/// `/runtimes`: name, harness, state (with its last failure when not ok),
/// plan, live runs and quota when known.
pub fn render(v: &Value) -> String {
    let list = v["runtimes"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        return match v["report_age_seconds"].as_u64() {
            None => "runtimes: unknown (no node has reported since the server started)".into(),
            Some(_) => "runtimes: none reported".into(),
        };
    }
    let mut out = Vec::new();
    for r in &list {
        let state = r["state"].as_str().unwrap_or("?");
        let label = match r["never_logged_in"] == true {
            true => "not logged in",
            false => state_label(state),
        };
        let mut line = format!(
            "{} ({}): {}",
            r["name"].as_str().unwrap_or("?"),
            r["harness"].as_str().unwrap_or("?"),
            label
        );
        if !r["until"].is_null() {
            line.push_str(&format!(" until {}", when(&r["until"])));
        }
        let f = &r["last_failure"];
        if let (false, Some(c)) = (state == OK, f["class"].as_str()) {
            line.push_str(&format!(" (last failure {} at {})", c, when(&f["at"])));
        }
        if let Some(p) = r["plan"].as_str() {
            line.push_str(&format!(", plan {p}"));
        }
        line.push_str(&format!(", {} live", r["in_use"].as_u64().unwrap_or(0)));
        let q = &r["quota"];
        if let Some(u) = q["utilization"].as_f64() {
            line.push_str(&format!(
                ", quota {}% of {} (resets {})",
                (u * 100.0).round(),
                q["window"].as_str().unwrap_or("window"),
                when(&q["resets_at"])
            ));
        }
        let uses: Vec<&str> = r["uses"]
            .as_array()
            .map(|u| u.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if !uses.is_empty() {
            line.push_str(&format!("; {}", uses.join("; ")));
        }
        out.push(line);
    }
    if v["stale"] == true {
        out.push(format!(
            "(stale: the node last reported {}s ago)",
            v["report_age_seconds"].as_u64().unwrap_or(0)
        ));
    }
    if let Some(fp) = v["key"]["fingerprint"].as_str() {
        out.push(format!(
            "dispatcher key {fp} (sealed forms show it; compare once)"
        ));
    }
    out.join("\n")
}

/// Times on the owner's screens: a short wall clock in the bot's zone.
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    pub tz: chrono_tz::Tz,
    pub now: i64,
}

impl Clock {
    /// `tz` by name (a bot's time zone), else the owner's.
    pub fn new(tz: &str, now: i64) -> Clock {
        Clock {
            tz: tz.parse().unwrap_or(crate::owner_views::OWNER_TZ),
            now,
        }
    }

    /// `05:00` today, `Sat 05:00` this week, else `Dec 6 05:00`.
    pub fn at(&self, t: i64) -> String {
        crate::owner_views::clock(t, self.tz, self.now)
    }
}

fn pct(u: f64) -> u32 {
    (u * 100.0).round() as u32
}

/// Account `a`'s state in a few words: `working`, `needs login since
/// 10:12`, `nearly out`, `out until Sat 05:00`, `failing until 14:20`.
fn status(a: &Account, c: &Clock) -> String {
    let until = |w: &str| match a.until {
        Some(t) => format!("{w} until {}", c.at(t)),
        None => w.to_string(),
    };
    match a.state.as_str() {
        NEEDS_LOGIN if a.never_logged_in => "not logged in".into(),
        NEEDS_LOGIN => match a.failed_at {
            Some(t) => format!("needs login since {}", c.at(t)),
            None => "needs login".into(),
        },
        LIMITED => until("out"),
        DEGRADED => until("failing"),
        DISABLED => "turned off".into(),
        _ if a.nearly_out() => "nearly out".into(),
        _ => "working".into(),
    }
}

/// The `!` line for an account that needs the owner, or `None`.
fn banner(a: &Account, c: &Clock) -> Option<String> {
    let n = display(&a.name);
    let until = |w: &str| match a.until {
        Some(t) => format!("! {n} is {w} until {}.", c.at(t)),
        None => format!("! {n} is {w}."),
    };
    Some(match a.state.as_str() {
        NEEDS_LOGIN => format!("! {n} needs a login."),
        LIMITED => until("out"),
        DEGRADED => until("failing"),
        DISABLED => format!("! {n} is turned off."),
        _ if a.nearly_out() => {
            let mut l = format!("! {n} is nearly out: {}% of week", pct(a.week?));
            if let Some(r) = a.resets_at {
                l.push_str(&format!(", resets {}", c.at(r)));
            }
            l.push('.');
            l
        }
        _ => return None,
    })
}

/// The `/runtimes` accounts list (A1): an `!` line for the first account
/// that needs the owner, then one line per account: state, share of the
/// week, live runs.
pub fn accounts_text(r: &Routing, c: &Clock) -> String {
    if r.accounts.is_empty() && r.managed && r.report_age.is_some() {
        return "Runtimes\nNo account yet. Log in Claude or Codex to start your bots.".into();
    }
    let mut out = vec!["Runtimes".to_string()];
    if let Some(b) = r.accounts.iter().find_map(|a| banner(a, c)) {
        out.push(b);
    }
    let width = r
        .accounts
        .iter()
        .map(|a| display(&a.name).chars().count())
        .max()
        .unwrap_or(0);
    for a in &r.accounts {
        let mut parts = vec![status(a, c)];
        if a.healthy {
            if let Some(u) = a.week {
                parts.push(format!("{}% of week", pct(u)));
            }
            parts.push(match a.running {
                0 => "idle".into(),
                n => format!("{n} running"),
            });
        }
        out.push(format!(
            "{:width$}   {}",
            display(&a.name),
            parts.join(" · ")
        ));
    }
    if r.accounts.len() == 1 {
        out.push("Only one account: if it runs out, work waits.".into());
    }
    if r.stale {
        out.push(stale_line(r, "the node is not reporting"));
    }
    out.join("\n")
}

fn stale_line(r: &Routing, what: &str) -> String {
    match r.report_age {
        Some(s) => format!("Data from {} ago: {what}.", crate::board::age(s as i64)),
        None => format!("No data yet: {what}."),
    }
}

/// One account (A2): state, the week's quota and live runs. It never says
/// which bots use it: that is routing.
pub fn account_text(a: &Account, c: &Clock) -> String {
    let mut out = vec![format!("{} · {}", display(&a.name), provider(&a.harness))];
    let mut state = status(a, c);
    if let Some(f) = state.get_mut(0..1) {
        f.make_ascii_uppercase();
    }
    let mut line = format!("{state}.");
    if let (true, Some(u)) = (a.healthy, a.week) {
        line.push_str(&format!(" {}% of week used", pct(u)));
        if let Some(r) = a.resets_at {
            line.push_str(&format!(", resets {}", c.at(r)));
        }
        line.push('.');
    }
    out.push(line);
    out.push(format!("Running now: {}", a.running));
    out.join("\n")
}

/// Add an account (A3): pick the provider.
pub fn add_text() -> String {
    "Add an account\nWhich provider?".into()
}

/// Log in account `name` (A4): pick how.
pub fn login_text(name: &str, harness: &str) -> String {
    match crate::runtime::login_methods(harness).is_empty() {
        true => format!("{} cannot be logged in from here.", display(name)),
        false => format!(
            "Log in {}\nPick how. A token or key goes through a sealed form that only your \
             node can read.",
            display(name)
        ),
    }
}

/// Confirm removing account `a` (A6); `primaries`: bots whose primary it is.
pub fn remove_text(a: &Account, primaries: usize) -> String {
    let mut out = vec![format!("Remove {}?", display(&a.name))];
    match a.running {
        0 => {}
        1 => out.push("· 1 run is going: it can go once it finishes.".into()),
        n => out.push(format!("· {n} runs are going: it can go once they finish.")),
    }
    out.push("· Its login is deleted from your node.".into());
    match primaries {
        0 => {}
        1 => out.push("· 1 bot uses it. It will need a new primary.".into()),
        n => out.push(format!("· {n} bots use it. They will need a new primary.")),
    }
    out.join("\n")
}

/// The result line of a removal, on top of the accounts list.
pub fn removed_text(name: &str, primaries: usize) -> String {
    match primaries {
        0 => format!("Removed {}.", display(name)),
        1 => format!(
            "Removed {}. 1 bot has no primary: tell me which account it should use.",
            display(name)
        ),
        n => format!(
            "Removed {}. {n} bots have no primary: tell me which account they should use.",
            display(name)
        ),
    }
}

/// Bots for people: `tn-cos`, `tn-cos and axe-os`, `5 bots`.
fn bots(names: &[String]) -> String {
    match names {
        [a] => a.clone(),
        [a, b] => format!("{a} and {b}"),
        l => format!("{} bots", l.len()),
    }
}

/// "Meanwhile: tn-cos moved to Codex 1; axe-os waits; tasks wait.", the
/// effect line of a card for an account that is down.
pub fn meanwhile(e: &Effect) -> String {
    let mut parts: Vec<String> = e
        .moved
        .iter()
        .map(|(to, b)| format!("{} moved to {}", bots(b), display(to)))
        .collect();
    match e.waiting.len() {
        0 => {}
        1 => parts.push(format!("{} waits (no backup)", e.waiting[0])),
        _ if e.moved.is_empty() => parts.push("bots wait (no backup)".into()),
        _ => parts.push(format!("{} wait (no backup)", bots(&e.waiting))),
    }
    match &e.tasks {
        TaskEffect::None => {}
        TaskEffect::Move(h) => parts.push(format!("tasks go to {}", provider(h))),
        TaskEffect::Wait => parts.push("tasks wait".into()),
        TaskEffect::Some => parts.push("some tasks wait".into()),
    }
    match parts.is_empty() {
        true => "Meanwhile: nothing waits.".into(),
        false => format!("Meanwhile: {}.", parts.join("; ")),
    }
}

/// "If Claude 1 runs out: tn-cos moves to Codex 1; 5 bots and all tasks
/// wait.", or "If Claude 1 runs out, everything waits."; `None` when
/// nothing would wait.
pub fn if_out(name: &str, e: &Effect, active_bots: usize) -> Option<String> {
    if !e.waits() {
        return None;
    }
    let n = display(name);
    if e.moved.is_empty() && e.waiting.len() == active_bots && e.tasks == TaskEffect::Wait {
        return Some(format!("If {n} runs out, everything waits."));
    }
    let mut parts: Vec<String> = e
        .moved
        .iter()
        .map(|(to, b)| {
            let verb = if b.len() == 1 { "moves" } else { "move" };
            format!("{} {verb} to {}", bots(b), display(to))
        })
        .collect();
    let tasks = match &e.tasks {
        TaskEffect::Wait => Some("all tasks"),
        TaskEffect::Some => Some("some tasks"),
        _ => None,
    };
    let mut who: Vec<String> = match e.waiting.len() {
        0 => vec![],
        1 | 2 => e.waiting.clone(),
        _ => vec![bots(&e.waiting)],
    };
    who.extend(tasks.map(String::from));
    match who.as_slice() {
        [] => {}
        [one] if e.waiting.len() == 1 => parts.push(format!("{one} waits")),
        [one] => parts.push(format!("{one} wait")),
        [init @ .., last] => parts.push(format!("{} and {last} wait", init.join(", "))),
    }
    if let TaskEffect::Move(h) = &e.tasks {
        parts.push(format!("tasks go to {}", provider(h)));
    }
    Some(format!("If {n} runs out: {}.", parts.join("; ")))
}

/// A task route's `use` list: `Claude · opus high → Codex`, or `Claude ·
/// then waits` with one entry.
fn uses_text(uses: &[crate::rule::Use]) -> String {
    let one = |u: &crate::rule::Use| {
        let mut s = provider(&u.harness);
        let with: Vec<&str> = [u.model.as_deref(), u.effort.as_deref()]
            .into_iter()
            .flatten()
            .collect();
        if !with.is_empty() {
            s.push_str(&format!(" · {}", with.join(" ")));
        }
        s
    };
    let list: Vec<String> = uses.iter().map(one).collect();
    match list.len() {
        1 => format!("{} · then waits", list[0]),
        _ => list.join(" → "),
    }
}

/// The routing view (R1), read only: per bot the account it runs on and its
/// backup (live: on its backup, or waiting), per project the task route,
/// what happens if an account runs out, and how to change it (tell the bot).
/// `me`: the chat's bot, listed first.
pub fn routing_text(r: &Routing, me: Option<&str>, c: &Clock) -> String {
    let mut out = vec!["Routing".to_string()];
    let live = !r.stale;
    let active = r.bots.iter().filter(|b| !b.paused).count();
    if live {
        for a in r.accounts.iter().filter(|a| a.down()) {
            if let Some(b) = banner(a, c) {
                out.push(b);
            }
        }
        for a in r.accounts.iter().filter(|a| a.nearly_out()) {
            out.push(format!(
                "! {} is nearly out ({}% of week).",
                display(&a.name),
                pct(a.week.unwrap_or_default())
            ));
            if let Some(l) = if_out(&a.name, &r.effect(&a.name, me), active) {
                out.push(format!(
                    "  {}",
                    l.replacen(
                        &format!("If {} runs out", display(&a.name)),
                        "If it runs out",
                        1
                    )
                ));
            }
        }
    }
    // One account: the short form.
    if let [a] = r.accounts.as_slice() {
        if r.tasks
            .iter()
            .all(|t| t.uses.iter().all(|u| u.harness == a.harness))
            && r.bots
                .iter()
                .all(|b| r.resolve(&b.primary).is_some_and(|x| x.name == a.name))
        {
            let names: Vec<&str> = r.bots.iter().map(|b| b.name.as_str()).collect();
            out.push(format!("Everything runs on {}.", display(&a.name)));
            out.push(format!("Bots: {}", names.join(", ")));
            let projects: Vec<&str> = r.tasks.iter().filter_map(|t| t.label.as_deref()).collect();
            out.push(match projects.is_empty() {
                true => "Tasks: all projects".into(),
                false => format!(
                    "Tasks: all projects ({} with their own model)",
                    projects.join(", ")
                ),
            });
            out.push("No backup possible: add a second account.".into());
            if r.stale {
                out.push(stale_line(r, "live state unknown"));
            }
            return out.join("\n");
        }
    }
    out.push("Bots".into());
    let mut bots_sorted: Vec<&crate::routing::BotRoute> = r.bots.iter().collect();
    bots_sorted.sort_by_key(|b| Some(b.name.as_str()) != me);
    let width = bots_sorted
        .iter()
        .map(|b| b.name.chars().count())
        .max()
        .unwrap_or(0);
    for b in bots_sorted {
        let name_of = |n: &str| r.resolve(n).map_or(n.to_string(), |a| display(&a.name));
        let primary = name_of(&b.primary);
        let backup = b.backup.as_deref().map(name_of);
        let mut line = match (live, r.live(b)) {
            (true, Live::Backup(p, k)) => format!(
                "on {} (backup) · {} {}",
                display(&k.name),
                display(&p.name),
                short_down(p)
            ),
            (true, Live::Waiting(Some(p))) if p.down() => format!(
                "waiting · {} {}{}",
                display(&p.name),
                short_down(p),
                if backup.is_none() { ", no backup" } else { "" }
            ),
            (true, Live::Waiting(None)) => "waiting · no account".to_string(),
            _ => match &backup {
                Some(k) => format!("{primary} → {k}"),
                None => format!("{primary} · no backup"),
            },
        };
        if let Some(u) = &b.with {
            let with: Vec<&str> = [u.model.as_deref(), u.effort.as_deref()]
                .into_iter()
                .flatten()
                .collect();
            line.push_str(&format!(" · {}", with.join(" ")));
        }
        if Some(b.name.as_str()) == me {
            line.push_str("  (this chat)");
        }
        if b.paused {
            line.push_str(" (paused)");
        }
        out.push(format!("{:width$}   {line}", b.name));
    }
    out.push(String::new());
    out.push("Tasks".into());
    let width = r
        .tasks
        .iter()
        .map(|t| t.label.as_deref().unwrap_or("All projects").chars().count())
        .max()
        .unwrap_or(0);
    for t in &r.tasks {
        let label = t.label.as_deref().unwrap_or("All projects");
        let first = provider(&t.uses[0].harness);
        let text = match (live, r.task_live(t, None)) {
            (true, None) => {
                let only = if t.uses.len() == 1 { " only" } else { "" };
                format!("waiting · {first}{only}")
            }
            (true, Some(i)) if i > 0 => format!(
                "on {} ({}) · {first} out",
                provider(&t.uses[i].harness),
                ordinal(i + 1)
            ),
            _ => uses_text(&t.uses),
        };
        out.push(format!("{label:width$}   {text}"));
    }
    match r.other_rules {
        0 => {}
        1 => out.push("+ 1 more rule (by repo or workload): axe rule list".into()),
        n => out.push(format!(
            "+ {n} more rules (by repo or workload): axe rule list"
        )),
    }
    // What a working account running out would stop.
    if live {
        let mut lines = vec![];
        for a in r.accounts.iter().filter(|a| a.healthy && !a.nearly_out()) {
            if let Some(l) = if_out(&a.name, &r.effect(&a.name, me), active) {
                lines.push(format!("! {l}"));
            }
        }
        let idle: Vec<String> = r
            .accounts
            .iter()
            .filter(|a| a.healthy && !r.used(&a.name, &a.harness))
            .map(|a| format!("{} is idle.", display(&a.name)))
            .collect();
        if !lines.is_empty() {
            out.push(String::new());
            out.extend(lines);
            out.extend(idle.into_iter().map(|l| format!("  {l}")));
        }
    }
    out.push(String::new());
    let example = me.and_then(|me| {
        let b = r.bots.iter().find(|b| b.name == me)?;
        let p = r.resolve(&b.primary).map(|a| a.name.clone());
        let other = r
            .accounts
            .iter()
            .find(|a| Some(&a.name) != p.as_ref() && a.healthy)?;
        Some(format!("\"give {me} {} as backup\"", display(&other.name)))
    });
    out.push(match example {
        Some(e) => format!("To change any of this, just tell me, e.g.\n{e}."),
        None => "To change any of this, just tell me.".into(),
    });
    if r.stale {
        out.push(stale_line(r, "live state unknown"));
    }
    out.join("\n")
}

fn ordinal(n: usize) -> String {
    match n {
        2 => "2nd".into(),
        3 => "3rd".into(),
        n => format!("{n}th"),
    }
}

/// Why a down account is down, short: `out`, `needs login`, `failing`.
fn short_down(a: &Account) -> &'static str {
    match a.state.as_str() {
        NEEDS_LOGIN => "needs login",
        DEGRADED => "failing",
        DISABLED => "off",
        _ => "out",
    }
}

/// The owner card for an [`Alert`](crate::runtime::Alert) (its JSON form),
/// pushed by the ops bot when an account changes state (A7) or a login
/// check finishes (A5). `r`: routing now, for the effect line; `me`: the
/// card's bot.
pub fn alert_text(a: &Value, r: &Routing, me: Option<&str>, c: &Clock) -> String {
    let name = a["runtime"].as_str().unwrap_or("?");
    let n = display(name);
    let harness = a["harness"].as_str().unwrap_or("?");
    let message = a["message"].as_str().unwrap_or("").trim();
    let said = match message.is_empty() {
        true => String::new(),
        false => format!("\nThe check said: {message}"),
    };
    let effect = || meanwhile(&r.effect(name, me));
    match (a["class"].as_str(), a["state"].as_str()) {
        (Some(NEARLY_OUT), _) => {
            let q = &a["quota"];
            let mut head = format!(
                "{n} is nearly out: {}% of week",
                pct(q["utilization"]
                    .as_f64()
                    .unwrap_or(crate::routing::NEARLY_OUT))
            );
            if let Some(t) = q["resets_at"].as_i64().or(a["until"].as_i64()) {
                head.push_str(&format!(", resets {}", c.at(t)));
            }
            format!("{head}.\nNothing moves yet.")
        }
        (Some(LOGIN_OK), _) => match r.used(name, harness) {
            true => format!("{n} is ready. It shares the {} work.", provider(harness)),
            false => {
                let example = r
                    .bots
                    .iter()
                    .find(|b| Some(b.name.as_str()) == me)
                    .or(r.bots.first())
                    .map(|b| format!(" (e.g. \"give {} {n} as backup\")", b.name))
                    .unwrap_or_default();
                format!(
                    "{n} is ready.\nNot used yet. To use it, tell me{example}; Routing shows \
                     the result."
                )
            }
        },
        (Some(LOGIN_FAILED), Some(REMOVED)) => {
            format!("{n}: the login didn't work.{said}\nNothing was added.")
        }
        (Some(ADD_REMOVED), _) => format!(
            "{n} was not added: no login came within {} minutes.\nNothing was added; add it \
             again from Runtimes.",
            ADD_LOGIN_WAIT / 60
        ),
        (Some(LOGIN_FAILED), Some(NEEDS_LOGIN)) => format!(
            "{n}: the login didn't work.{said}\nIt still needs a login (rechecked every {} \
             minutes).",
            PROBE_EVERY.as_secs() / 60
        ),
        (Some(LOGIN_FAILED), _) => {
            format!("{n}: the new login didn't work; it keeps working on its old one.{said}")
        }
        (_, Some(NEEDS_LOGIN)) => format!("{n} needs a new login.\n{}", effect()),
        (_, Some(LIMITED)) => {
            let until = a["until"]
                .as_i64()
                .map_or(String::new(), |t| format!(" until {}", c.at(t)));
            format!("{n} is out{until}.\n{}", effect())
        }
        (_, Some(DEGRADED)) => format!("{n} is failing.\n{}", effect()),
        (_, s) => format!("{n} is {}.", s.unwrap_or("?")),
    }
}

/// The edited text of a closed card: the account works again, was
/// removed, or (a nearly-out card) its week reset.
pub fn closed_text(name: &str, why: &str) -> String {
    let n = display(name);
    match why {
        "removed" => format!("{n} was removed."),
        "reset" => format!("{n} works with a fresh week: its quota reset."),
        _ => format!("{n} works again."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_list_is_one_line_per_runtime_with_failures_only_when_not_ok() {
        let v = json!({"runtimes": [
            {"name":"claude-1","harness":"claude-code","state":"ok","in_use":1,
             "last_failure":{"class":"auth_invalid","at":1800000000},
             "quota":{"utilization":0.67,"window":"seven_day","resets_at":1800000000}},
            {"name":"claude-2","harness":"claude-code","state":"needs_login","in_use":0,
             "last_failure":null},
            {"name":"codex-1","harness":"codex","state":"degraded","in_use":0,"until":1800000000,
             "last_failure":{"class":"provider_unavailable","at":1800000000}}],
            "report_age_seconds": 1, "stale": false});
        assert_eq!(
            render(&v),
            "claude-1 (claude-code): ok, 1 live, quota 67% of seven_day (resets 2027-01-15T08:00:00Z)\n\
             claude-2 (claude-code): needs login, 0 live\n\
             codex-1 (codex): failing until 2027-01-15T08:00:00Z (last failure \
             provider_unavailable at 2027-01-15T08:00:00Z), 0 live"
        );
        // Never logged in: said so.
        let v = json!({"runtimes": [{"name":"codex-2","harness":"codex","state":"needs_login",
            "never_logged_in":true,"in_use":0}], "report_age_seconds": 1});
        assert_eq!(render(&v), "codex-2 (codex): not logged in, 0 live");
    }

    /// The effect lines of cards and the routing view, in words. The
    /// screens themselves are tested where their buttons are made
    /// (`axe-telegram`, `runtime_screens`).
    #[test]
    fn effects_read_as_one_sentence() {
        let e = Effect {
            moved: vec![("codex-1".into(), vec!["tn-cos".into()])],
            waiting: vec!["axe-os".into(), "tt".into(), "rake".into()],
            tasks: TaskEffect::Wait,
        };
        assert_eq!(
            meanwhile(&e),
            "Meanwhile: tn-cos moved to Codex 1; 3 bots wait (no backup); tasks wait."
        );
        assert_eq!(
            if_out("claude-1", &e, 4).unwrap(),
            "If Claude 1 runs out: tn-cos moves to Codex 1; 3 bots and all tasks wait."
        );
        let all = Effect {
            waiting: vec!["a".into(), "b".into()],
            tasks: TaskEffect::Wait,
            ..Effect::default()
        };
        assert_eq!(
            meanwhile(&all),
            "Meanwhile: bots wait (no backup); tasks wait."
        );
        assert_eq!(
            if_out("claude-1", &all, 2).unwrap(),
            "If Claude 1 runs out, everything waits."
        );
        assert_eq!(
            if_out("claude-1", &all, 3).unwrap(),
            "If Claude 1 runs out: a, b and all tasks wait."
        );
        assert_eq!(if_out("claude-1", &Effect::default(), 2), None);
        assert_eq!(meanwhile(&Effect::default()), "Meanwhile: nothing waits.");
        assert_eq!(closed_text("claude-1", "ok"), "Claude 1 works again.");
        assert_eq!(closed_text("claude-2", "removed"), "Claude 2 was removed.");
    }
}
