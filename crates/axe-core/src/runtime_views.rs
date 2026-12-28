//! Owner-facing runtime text: the technical list for `axe runtimes list`,
//! and for Telegram the runtimes screens (`/runtimes`), the read-only
//! routing view and the cards for an [`Alert`](crate::runtime::Alert)
//! (store doc harvis/research/20261130-runtime-tg-ux-proposal-v2.md,
//! sections 3, 4 and A7). `runtime.rs` keeps the registry, health and the
//! JSON; `routing.rs` what runs where; the words live here. Copy never shows
//! file paths, rule ids or harness ids.
use serde_json::Value;

use crate::failure::OUT_OF_CREDIT;
use crate::routing::{tool_name, Account, Effect, Live, Routing, TaskEffect};
use crate::runtime::{
    ADD_REMOVED, CREDIT_FAILED, CREDIT_OK, DEGRADED, DISABLED, INSTALLED, INSTALLING,
    INSTALL_FAILED, LIMITED, LOGIN_FAILED, LOGIN_OK, NEARLY_OUT, NEEDS_LOGIN, NOT_INSTALLED, OK,
    PROBE_EVERY, REMOVED,
};

fn when(t: &Value) -> String {
    t.as_i64().map_or("-".into(), crate::bot::ts)
}

/// A runtime state for people: `needs login`, `failing`.
fn state_label(state: &str) -> &str {
    match state {
        NEEDS_LOGIN => "needs login",
        DEGRADED => "failing",
        NOT_INSTALLED => "not installed",
        s => s,
    }
}

/// One short line per runtime of a [`view`](crate::runtime::view), for `axe runtimes list` and
/// `/runtimes`: name, harness, state (with its last failure when not ok),
/// plan, live runs and quota when known.
pub fn render(v: &Value) -> String {
    let list = v["runtimes"].as_array().cloned().unwrap_or_default();
    let mut out = Vec::new();
    if list.is_empty() {
        out.push(match v["report_age_seconds"].as_u64() {
            None => "runtimes: unknown (no node has reported since the server started)".into(),
            // Its tasks and bot wakes wait for one.
            Some(_) => "runtimes: none; add one with `axe runtimes add <harness>` or the portal's Runtimes view".to_string(),
        });
    }
    for r in &list {
        let state = r["state"].as_str().unwrap_or("?");
        let label = match (r["never_logged_in"] == true, r["out_of_credit"] == true) {
            _ if state == NOT_INSTALLED || state == INSTALLING => state_label(state),
            (true, _) => "not logged in",
            (_, true) => "out of credit",
            _ => state_label(state),
        };
        let id = r["name"].as_str().unwrap_or("?");
        let name = crate::runtime::reported_display_name(r)
            .map_or_else(|| id.to_string(), |s| format!("{s} [{id}]"));
        let mut line = format!(
            "{} ({}): {}",
            name,
            r["harness"].as_str().unwrap_or("?"),
            label
        );
        if let Some(i) = r["install"].as_str().filter(|i| !i.is_empty()) {
            line.push_str(&format!(" ({i})"));
        }
        if let Some(v) = r["cli"]["version"].as_str() {
            line.push_str(&format!(", cli {v}"));
        }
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
        let meter = r["meter"].as_str();
        if let (Some("spend"), Some(s)) = (meter, r["spend_7d"].as_f64()) {
            line.push_str(&format!(", {} in 7 days", money(s)));
        } else if let (false, Some(u)) = (meter == Some("spend"), q["utilization"].as_f64()) {
            line.push_str(&format!(
                ", quota {}% of {} (resets {})",
                (u * 100.0).round(),
                q["window"].as_str().unwrap_or("window"),
                when(&q["resets_at"])
            ));
        }
        for l in crate::runtime::listed_limits(r) {
            line.push_str(&format!(", {}", l.describe(crate::bot::ts)));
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

/// Dollars for people: `$1.84`, `$0`.
pub fn money(usd: f64) -> String {
    match usd < 0.005 {
        true => "$0".into(),
        false => format!("${usd:.2}"),
    }
}

/// A provider for people: `DeepSeek`.
fn provider_label(id: &str) -> String {
    crate::provider::get(id).map_or(id.to_string(), |p| p.label.to_string())
}

/// The one meter of runtime `a`'s line, when it shows one: `20% of week`
/// (its quota window), `$1.84 this week` (billed per use), else none.
fn meter_text(a: &Account) -> Option<String> {
    use crate::harness::Meter;
    match a.meter {
        Meter::Window => a.week.map(|u| format!("{}% of week", pct(u))),
        Meter::Spend => Some(format!("{} this week", money(a.spend.unwrap_or(0.0)))),
        Meter::None => None,
    }
}

/// A provider login's state for people: `working`, `out of credit`.
fn provider_state(state: &str) -> &str {
    match state {
        OK => "working",
        "unchecked" => "not checked yet",
        NEEDS_LOGIN => "key refused",
        DEGRADED => "check failed",
        crate::failure::OUT_OF_CREDIT => "out of credit",
        s => s,
    }
}
/// Runtime `a`'s state in a few words: `working`, `needs login since
/// 10:12`, `nearly out`, `out until Sat 05:00`, `failing until 14:20`.
fn status(a: &Account, c: &Clock) -> String {
    let until = |w: &str| match a.until {
        Some(t) => format!("{w} until {}", c.at(t)),
        None => w.to_string(),
    };
    match a.state.as_str() {
        NOT_INSTALLED => "not installed".into(),
        INSTALLING => "installing".into(),
        NEEDS_LOGIN if a.never_logged_in => "not logged in".into(),
        NEEDS_LOGIN => match a.failed_at {
            Some(t) => format!("needs login since {}", c.at(t)),
            None => "needs login".into(),
        },
        LIMITED if a.out_of_credit => "out of credit".into(),
        LIMITED => until("out"),
        DEGRADED => until("failing"),
        DISABLED => "turned off".into(),
        _ if a.all_providers_out() => "out of credit".into(),
        _ if a.nearly_out() => "nearly out".into(),
        _ => "working".into(),
    }
}

/// The `!` line for a runtime that needs the owner, or `None`.
fn banner(a: &Account, c: &Clock) -> Option<String> {
    let n = a.display();
    let until = |w: &str| match a.until {
        Some(t) => format!("! {n} is {w} until {}.", c.at(t)),
        None => format!("! {n} is {w}."),
    };
    Some(match a.state.as_str() {
        NOT_INSTALLED => format!("! {n} is not installed on the node: tap it to install."),
        INSTALLING => format!("{n}: installing its CLI on the node…"),
        NEEDS_LOGIN => format!("! {n} needs a login."),
        LIMITED if a.out_of_credit => format!("! {n} is out of credit."),
        LIMITED => until("out"),
        DEGRADED => until("failing"),
        DISABLED => format!("! {n} is turned off."),
        _ if a.all_providers_out() => format!("! {n} is out of credit."),
        _ if a
            .providers
            .iter()
            .any(|(_, s)| s == crate::failure::OUT_OF_CREDIT) =>
        {
            let out: Vec<String> = a
                .providers
                .iter()
                .filter(|(_, s)| s == crate::failure::OUT_OF_CREDIT)
                .map(|(p, _)| provider_label(p))
                .collect();
            format!("! {n}: {} out of credit.", out.join(" and "))
        }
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

/// The `/runtimes` runtimes list (A1): an `!` line for the first runtime
/// that needs the owner, then one line per runtime: state, share of the
/// week, live runs.
pub fn runtimes_text(r: &Routing, c: &Clock) -> String {
    if r.accounts.is_empty() && r.managed && r.report_age.is_some() {
        let mut out = vec![format!(
            "Runtimes\nNo runtime yet. Set up {} to start your bots.",
            tools()
        )];
        out.extend(install_lines(&r.not_installed));
        return out.join("\n");
    }
    let mut out = vec!["Runtimes".to_string()];
    if let Some(b) = r.accounts.iter().find_map(|a| banner(a, c)) {
        out.push(b);
    }
    let width = r
        .accounts
        .iter()
        .filter(|a| a.display_name.is_none())
        .map(|a| a.display().chars().count())
        .max()
        .unwrap_or(0);
    for a in &r.accounts {
        let mut parts = vec![status(a, c)];
        if a.healthy {
            parts.extend(meter_text(a));
            parts.push(match a.running {
                0 => "idle".into(),
                n => format!("{n} running"),
            });
        }
        parts.extend(a.model_limits.iter().map(|l| l.describe(|t| c.at(t))));
        out.push(format!("{:width$}   {}", a.display(), parts.join(" · ")));
    }
    if r.accounts.len() == 1 {
        out.push("Only one runtime: if it runs out, work waits.".into());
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

/// One runtime (A2): state, the week's quota and live runs. It never says
/// which bots use it: that is routing.
pub fn runtime_text(a: &Account, c: &Clock) -> String {
    let mut out = vec![format!("{} · {}", a.display(), tool_name(&a.harness))];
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
    if a.meter == crate::harness::Meter::Spend {
        line.push_str(&format!(
            " {} spent this week.",
            money(a.spend.unwrap_or(0.0))
        ));
    }
    if a.out_of_credit {
        line.push_str(" Top up, then tap Check.");
    }
    out.push(line);
    out.extend(a.model_limits.iter().map(|l| l.describe(|t| c.at(t))));
    if a.state == NOT_INSTALLED {
        if let Some(i) = a.install.as_deref().filter(|i| !i.is_empty()) {
            out.push(format!("Why: {i}."));
        }
        if let Some(h) = crate::harness::get(&a.harness) {
            out.push(format!(
                "Install puts {} {} on the node (axe's tested version), then you can log in.",
                h.display, h.cli.min
            ));
        }
    }
    // One line per provider login of a runtime that holds several.
    if crate::harness::get(&a.harness).is_some_and(|h| h.accumulates()) {
        let labels: Vec<String> = a.providers.iter().map(|(p, _)| provider_label(p)).collect();
        let width = labels.iter().map(|l| l.chars().count()).max().unwrap_or(0);
        for (l, (_, s)) in labels.iter().zip(&a.providers) {
            out.push(format!("{l:width$}   {}", provider_state(s)));
        }
    }
    out.push(format!("Running now: {}", a.running));
    out.join("\n")
}

/// Add a runtime (A3): pick the tool, with [`install_lines`].
pub fn add_text(not_installed: &[String]) -> String {
    let mut out = vec!["Add a runtime\nWhich one?".to_string()];
    out.extend(install_lines(not_installed));
    out.join("\n")
}

/// One line per tool the node has not installed (`not_installed`, harness
/// names): its Install button installs it, then offers the login.
pub fn install_lines(not_installed: &[String]) -> Vec<String> {
    not_installed
        .iter()
        .filter_map(|n| crate::harness::get(n))
        .map(|h| {
            format!(
                "{} is not installed on the node: Install {} puts {} {} there.",
                h.display, h.display, h.bin, h.cli.min
            )
        })
        .collect()
}

/// The screen after an Install press: the install runs on the node, and a
/// card follows.
pub fn installing_text(harness: &str, version: &str) -> String {
    let tool = crate::harness::get(harness).map_or(harness, |h| h.display);
    format!(
        "Installing {tool} {version} on the node…\nA card follows when it is done (a minute \
         or two), with the login."
    )
}

/// The tools a runtime can be set up with, for people, from the harness
/// rows: `Claude or Codex`, `Claude, Codex or Pi`.
pub fn tools() -> String {
    let names: Vec<&str> = crate::harness::HARNESSES
        .iter()
        .map(|h| h.display)
        .collect();
    match names.split_last() {
        Some((last, [])) => last.to_string(),
        Some((last, rest)) => format!("{} or {last}", rest.join(", ")),
        None => String::new(),
    }
}

/// The label of the login step that keys harness `harness` to a provider
/// other than its own (`Other provider…`), from the provider rows it
/// takes; `None` when it takes none, or holds one key per provider
/// anyway (its providers are picked directly).
pub fn other_provider(harness: &str) -> Option<&'static str> {
    let h = crate::harness::get(harness).filter(|h| !h.accumulates())?;
    crate::provider::of_harness(harness)
        .any(|p| h.takes_provider(p))
        .then_some("Other provider…")
}

/// Log in runtime `name` (A4): pick how.
pub fn login_text(name: &str, harness: &str) -> String {
    match crate::runtime::login_methods(harness).is_empty() {
        true => format!("{} cannot be logged in from here.", name),
        false => format!(
            "Log in {}\nPick how. A token or key goes through a sealed form that only your \
             node can read.",
            name
        ),
    }
}

/// Pick a provider for runtime `name` of `harness` (O-a), whose logins
/// accumulate: its first (`first`), or one more from its screen.
pub fn provider_text(name: &str, harness: &str, first: bool) -> String {
    let tool = tool_name(harness);
    if crate::harness::get(harness).is_some_and(|h| !h.accumulates()) {
        return format!(
            "Log in {} with another provider\n{tool} runs on that provider's models instead of \
             its own. Pick one; its key replaces this runtime's login. You pay the provider per \
             use.",
            name
        );
    }
    match first {
        true => format!(
            "Set up {}\n{tool} runs models from many providers. Pick the first; you can add \
             more later. You pay the provider per use.",
            name
        ),
        false => format!(
            "Add a provider to {}\nPick one. You pay the provider per use.",
            name
        ),
    }
}

/// Paste provider `id`'s API key for runtime `name` (O-b); `Other…` takes
/// a base URL with it (`anthropic`: Claude Code's Anthropic-compatible one).
pub fn key_text(name: &str, id: &str, anthropic: bool) -> String {
    if crate::provider::get(id).is_some_and(|p| p.custom) {
        let api = match anthropic {
            true => "an Anthropic-compatible API (Messages)",
            false => "an OpenAI-compatible API",
        };
        return format!(
            "{} · Other provider\nAny server with {api} that lists its models. Give its base \
             URL (https://…, or http://localhost for one on your node) and an API key in a sealed \
             form that only your node can read.",
            name
        );
    }
    let (label, console) = crate::provider::get(id).map_or((id, ""), |p| (p.label, p.console));
    let mut out = format!(
        "{} · {label}\nPaste a {label} API key. It goes through a sealed form that only your \
         node can read.",
        name
    );
    if !console.is_empty() {
        out.push_str(&format!(" Get one at {console}."));
    }
    out
}

/// Confirm removing runtime `a` (A6); `primaries`: bots whose primary it is.
pub fn remove_text(a: &Account, primaries: usize) -> String {
    let mut out = vec![format!("Remove {}?", a.display())];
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

/// The result line of a removal, on top of the runtimes list.
pub fn removed_text(name: &str, primaries: usize) -> String {
    match primaries {
        0 => format!("Removed {}.", name),
        1 => format!(
            "Removed {}. 1 bot has no primary: tell me which runtime it should use.",
            name
        ),
        n => format!(
            "Removed {}. {n} bots have no primary: tell me which runtime they should use.",
            name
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
/// effect line of a card for a runtime that is down.
pub fn meanwhile(r: &Routing, e: &Effect) -> String {
    let mut parts: Vec<String> = e
        .moved
        .iter()
        .map(|(to, b)| format!("{} moved to {}", bots(b), r.display(to)))
        .collect();
    match e.waiting.len() {
        0 => {}
        1 => parts.push(format!("{} waits (no backup)", e.waiting[0])),
        _ if e.moved.is_empty() => parts.push("bots wait (no backup)".into()),
        _ => parts.push(format!("{} wait (no backup)", bots(&e.waiting))),
    }
    match &e.tasks {
        TaskEffect::None => {}
        TaskEffect::Move(h) => parts.push(format!("tasks go to {}", tool_name(h))),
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
pub fn if_out(r: &Routing, name: &str, e: &Effect, active_bots: usize) -> Option<String> {
    if !e.waits() {
        return None;
    }
    let n = r.display(name);
    if e.moved.is_empty() && e.waiting.len() == active_bots && e.tasks == TaskEffect::Wait {
        return Some(format!("If {n} runs out, everything waits."));
    }
    let mut parts: Vec<String> = e
        .moved
        .iter()
        .map(|(to, b)| {
            let verb = if b.len() == 1 { "moves" } else { "move" };
            format!("{} {verb} to {}", bots(b), r.display(to))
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
        parts.push(format!("tasks go to {}", tool_name(h)));
    }
    Some(format!("If {n} runs out: {}.", parts.join("; ")))
}

fn target_name(r: &Routing, id: &str) -> String {
    r.account(id)
        .and_then(|a| a.display_name.clone())
        .unwrap_or_else(|| tool_name(id))
}

/// A task route's `use` list: `Claude · opus high → Codex`, or `Claude ·
/// then waits` with one entry.
fn uses_text(r: &Routing, uses: &[crate::rule::Use]) -> String {
    let one = |u: &crate::rule::Use| {
        let mut s = target_name(r, &u.harness);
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

/// Ordered display names of a bot's effective failover chain:
/// `[primary, backup?, ...distinct rule fallback runtimes]`.
fn bot_chain(r: &Routing, b: &crate::routing::BotRoute) -> Vec<String> {
    let mut chain = Vec::new();
    let mut seen_names: Vec<String> = Vec::new();
    let mut push_raw = |raw: &str| {
        if let Some(a) = r.resolve(raw) {
            if !seen_names.iter().any(|s| s == &a.name) {
                seen_names.push(a.name.clone());
                chain.push(a.display());
            }
        } else if !seen_names.iter().any(|s| s == raw) {
            seen_names.push(raw.to_string());
            chain.push(raw.to_string());
        }
    };
    push_raw(&b.primary);
    if let Some(k) = &b.backup {
        push_raw(k);
    }
    for u in &b.uses {
        let provider = u.provider();
        for a in &r.accounts {
            if u.targets(&a.name, &a.harness)
                && provider.is_none_or(|p| a.providers.iter().any(|(id, _)| id == p.id))
                && !seen_names.iter().any(|s| s == &a.name)
            {
                seen_names.push(a.name.clone());
                chain.push(a.display());
            }
        }
    }
    chain
}

/// Display names of down candidates ahead of `stop_at` (or all down candidates
/// when `stop_at` is `None`), in failover order.
fn bot_down_before(
    r: &Routing,
    b: &crate::routing::BotRoute,
    stop_at: Option<&str>,
) -> Vec<String> {
    let mut names = Vec::new();
    let mut seen = Vec::new();
    let mut maybe_push = |a: &Account| {
        if Some(a.name.as_str()) == stop_at {
            return;
        }
        if a.down() && !seen.iter().any(|s| s == &a.name) {
            seen.push(a.name.clone());
            names.push(a.display());
        }
    };
    if let Some(p) = r.resolve(&b.primary) {
        maybe_push(p);
    }
    if let Some(k) = b.backup.as_deref().and_then(|k| r.resolve(k)) {
        if Some(k.name.as_str()) == stop_at {
            return names;
        }
        maybe_push(k);
    }
    for u in &b.uses {
        let provider = u.provider();
        for a in &r.accounts {
            if u.targets(&a.name, &a.harness)
                && provider.is_none_or(|p| a.providers.iter().any(|(id, _)| id == p.id))
            {
                if Some(a.name.as_str()) == stop_at {
                    return names;
                }
                maybe_push(a);
            }
        }
    }
    names
}

/// Whether bot `b` has at least one `bot=<name>` rule fallback runtime on the
/// node distinct from its primary and backup.
fn has_rule_fallback(r: &Routing, b: &crate::routing::BotRoute) -> bool {
    let primary = r.resolve(&b.primary).map(|a| a.name.as_str());
    let backup = b
        .backup
        .as_deref()
        .and_then(|k| r.resolve(k))
        .map(|a| a.name.as_str());
    b.uses.iter().any(|u| {
        let provider = u.provider();
        r.accounts.iter().any(|a| {
            Some(a.name.as_str()) != primary
                && Some(a.name.as_str()) != backup
                && u.targets(&a.name, &a.harness)
                && provider.is_none_or(|p| a.providers.iter().any(|(id, _)| id == p.id))
        })
    })
}

/// The routing view (R1), read only: per bot the runtime it runs on and its
/// backup (live: on its backup, or waiting), per label the task route,
/// what happens if a runtime runs out, and how to change it (tell the bot).
/// `me`: the chat's bot, listed first.
pub fn routing_text(r: &Routing, me: Option<&str>, c: &Clock) -> String {
    let mut out = vec!["Routing".to_string()];
    let live = !r.stale;
    let active = r.bots.iter().filter(|b| !b.paused).count();
    if live {
        for a in &r.accounts {
            for l in &a.model_limits {
                out.push(format!("{} · {}", a.display(), l.describe(|t| c.at(t))));
            }
        }
        for a in r.accounts.iter().filter(|a| a.down()) {
            if let Some(b) = banner(a, c) {
                out.push(b);
            }
        }
        for a in r.accounts.iter().filter(|a| a.nearly_out()) {
            out.push(format!(
                "! {} is nearly out ({}% of week).",
                a.display(),
                pct(a.week.unwrap_or_default())
            ));
            if let Some(l) = if_out(r, &a.name, &r.effect(&a.name, me), active) {
                out.push(format!(
                    "  {}",
                    l.replacen(&format!("If {} runs out", a.display()), "If it runs out", 1)
                ));
            }
        }
    }
    // One runtime and no bot rules: the short form.
    if let ([a], true) = (r.accounts.as_slice(), r.bot_rules.is_empty()) {
        if r.tasks
            .iter()
            .all(|t| t.uses.iter().all(|u| u.targets(&a.name, &a.harness)))
            && r.bots
                .iter()
                .all(|b| r.resolve(&b.primary).is_some_and(|x| x.name == a.name))
        {
            let names: Vec<&str> = r.bots.iter().map(|b| b.name.as_str()).collect();
            out.push(format!("Everything runs on {}.", a.display()));
            out.push(format!("Bots: {}", names.join(", ")));
            let labels: Vec<&str> = r.tasks.iter().filter_map(|t| t.label.as_deref()).collect();
            out.push(match labels.is_empty() {
                true => "Tasks: all".into(),
                false => format!("Tasks: all ({} with their own model)", labels.join(", ")),
            });
            out.push("No backup possible: add a second runtime.".into());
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
        let chain = bot_chain(r, b);
        let primary = chain.first().cloned().unwrap_or_else(|| {
            r.resolve(&b.primary)
                .map_or(b.primary.clone(), |a| a.display())
        });
        let mut line = match (live, r.live(b)) {
            (true, Live::Backup(p, k)) => format!(
                "on {} (backup) · {} {}",
                k.display(),
                p.display(),
                short_down(p)
            ),
            (true, Live::Fallback(p, k, hop)) => {
                let down = bot_down_before(r, b, Some(&k.name));
                if down.len() > 1 {
                    format!(
                        "on {} (fallback {hop}) · {} out",
                        k.display(),
                        down.join(", ")
                    )
                } else {
                    format!(
                        "on {} (fallback {hop}) · {} {}",
                        k.display(),
                        p.display(),
                        short_down(p)
                    )
                }
            }
            (true, Live::Waiting(Some(p))) if p.down() => {
                let down = bot_down_before(r, b, None);
                if chain.len() <= 1 {
                    format!("waiting · {} {}, no backup", p.display(), short_down(p))
                } else if down.len() > 1 {
                    format!("waiting · {} out", down.join(", "))
                } else {
                    format!("waiting · {} {}", p.display(), short_down(p))
                }
            }
            (true, Live::Waiting(None)) => "waiting · no runtime".to_string(),
            _ => {
                if chain.len() > 1 {
                    chain.join(" → ")
                } else {
                    format!("{primary} · no backup")
                }
            }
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
        .map(|t| t.label.as_deref().unwrap_or("All tasks").chars().count())
        .max()
        .unwrap_or(0);
    for t in &r.tasks {
        let label = t.label.as_deref().unwrap_or("All tasks");
        let first = target_name(r, &t.uses[0].harness);
        let text = match (live, r.task_live(t, None)) {
            (true, None) => {
                let only = if t.uses.len() == 1 { " only" } else { "" };
                format!("waiting · {first}{only}")
            }
            (true, Some(i)) if i > 0 => format!(
                "on {} ({}) · {first} out",
                target_name(r, &t.uses[i].harness),
                ordinal(i + 1)
            ),
            _ => uses_text(r, &t.uses),
        };
        out.push(format!("{label:width$}   {text}"));
    }
    if !r.bot_rules.is_empty() {
        out.push(String::new());
        out.push("Bot rules (each bot's own work)".into());
        for b in &r.bot_rules {
            out.push(format!(
                "#{} {}   {} · {}",
                b.id,
                b.owner,
                b.matcher,
                uses_text(r, &b.uses)
            ));
        }
    }
    match r.other_rules {
        0 => {}
        1 => out.push("+ 1 more rule (by repo or workload): axe rule list".into()),
        n => out.push(format!(
            "+ {n} more rules (by repo or workload): axe rule list"
        )),
    }
    // What a working runtime running out would stop.
    if live {
        let mut lines = vec![];
        for a in r.accounts.iter().filter(|a| a.healthy && !a.nearly_out()) {
            if let Some(l) = if_out(r, &a.name, &r.effect(&a.name, me), active) {
                lines.push(format!("! {l}"));
            }
        }
        let idle: Vec<String> = r
            .accounts
            .iter()
            .filter(|a| a.healthy && !r.used(&a.name, &a.harness))
            .map(|a| format!("{} is idle.", a.display()))
            .collect();
        if !lines.is_empty() {
            out.push(String::new());
            out.extend(lines);
            out.extend(idle.into_iter().map(|l| format!("  {l}")));
        }
    }
    out.push(String::new());
    if let Some(me) = me.filter(|m| r.bot(m).is_some()) {
        out.push(format!(
            "Tap Change {me}… to switch this bot's runtime here (works even when blocked). \
             Task routing and other bots are unchanged."
        ));
    } else {
        out.push("To change any of this, just tell me.".into());
    }
    if r.stale {
        out.push(stale_line(r, "live state unknown"));
    }
    out.join("\n")
}

/// Format a runtime name with its short status when live data is available.
fn runtime_status_label(r: &Routing, raw: &str, c: &Clock) -> String {
    let Some(a) = r.resolve(raw) else {
        return format!("{raw} (missing)");
    };
    let label = a.display();
    if r.stale {
        return label;
    }
    if a.healthy {
        format!("{label} (working)")
    } else if a.state == LIMITED && !a.out_of_credit {
        match a.until {
            Some(t) => format!("{label} (out until {})", c.at(t)),
            None => format!("{label} (out)"),
        }
    } else {
        format!("{label} ({})", short_down(a))
    }
}

/// Format a `bot=<me>` rule entry (e.g. `Claude · opus high` or `Claude 1 · opus medium`).
fn rule_use_label(r: &Routing, u: &crate::rule::Use) -> String {
    let mut s = if crate::harness::known(&u.harness) {
        tool_name(&u.harness)
    } else {
        r.display(&u.harness)
    };
    let with: Vec<&str> = [u.model.as_deref(), u.effort.as_deref()]
        .into_iter()
        .flatten()
        .collect();
    if !with.is_empty() {
        s.push_str(&format!(" · {}", with.join(" ")));
    }
    s
}

/// Scope boundary line shown on every Telegram bot-recovery screen (R2–R4).
fn recovery_scope_line(me: &str) -> String {
    format!("Scope: changes {me} only. Does not change task routing or other bots.")
}

/// Current bot's runtime recovery screen (R2): shows primary, backup, live
/// state, any `bot=` model rule, active-run/paused notices, and scope.
pub fn bot_routing_text(r: &Routing, me: &str, c: &Clock) -> String {
    let Some(b) = r.bot(me) else {
        return format!("{me} runtime\nBot not found on this node.");
    };
    let mut out = vec![format!("{me} runtime")];
    out.push(format!(
        "Primary: {}",
        runtime_status_label(r, &b.primary, c)
    ));
    out.push(match &b.backup {
        Some(k) => format!("Backup: {}", runtime_status_label(r, k, c)),
        None if has_rule_fallback(r, b) => format!("Backup: none (using bot={me} rule)"),
        None => "Backup: none".into(),
    });
    if !r.stale {
        let now_line = match r.live(b) {
            Live::Primary(p) => format!("Now: on {} (primary)", p.display()),
            Live::Backup(p, k) => format!(
                "Now: on {} (backup; {} {})",
                k.display(),
                p.display(),
                short_down(p)
            ),
            Live::Fallback(p, k, hop) => format!(
                "Now: on {} (fallback {hop}; {} {})",
                k.display(),
                p.display(),
                short_down(p)
            ),
            Live::Waiting(Some(p)) => {
                format!("Now: waiting ({} {})", p.display(), short_down(p))
            }
            Live::Waiting(None) => "Now: waiting (no runtime)".into(),
        };
        out.push(now_line);
    }
    if !b.uses.is_empty() {
        let labels: Vec<String> = b.uses.iter().map(|u| rule_use_label(r, u)).collect();
        out.push(format!("Rule (bot={me}): {}", labels.join(" → ")));
        for u in &b.uses {
            if !r.accounts.iter().any(|a| u.targets(&a.name, &a.harness)) {
                out.push(format!(
                    "Note: bot={me} rule entry {} matches no runtime on this node.",
                    u.harness
                ));
            }
        }
    }
    if b.paused {
        out.push(format!(
            "Status: paused (switching runtime does not unpause {me})."
        ));
    }
    if b.busy {
        out.push(
            "Active run in progress: wait or send /cancel before changing primary; \
             backup can still be changed."
                .into(),
        );
    }
    if r.stale {
        out.push(stale_line(
            r,
            "live state unknown; tap Refresh before switching",
        ));
    }
    out.push(String::new());
    out.push(recovery_scope_line(me));
    out.join("\n")
}

/// Primary or backup runtime picker screen (R3p / R3b).
pub fn bot_pick_text(r: &Routing, me: &str, backup: bool, c: &Clock) -> String {
    let Some(b) = r.bot(me) else {
        return format!("{me} runtime\nBot not found on this node.");
    };
    let mut out = vec![if backup {
        format!("Change backup for {me}")
    } else {
        format!("Change primary for {me}")
    }];
    out.push(format!(
        "Current primary: {}",
        runtime_status_label(r, &b.primary, c)
    ));
    if backup {
        out.push(match &b.backup {
            Some(k) => format!("Current backup: {}", runtime_status_label(r, k, c)),
            None => "Current backup: none".into(),
        });
    }
    if r.stale {
        out.push(String::new());
        out.push(stale_line(r, "live runtime health is unknown"));
        out.push(
            "Switching is blocked until a fresh node report arrives. Tap Refresh to check again."
                .into(),
        );
        out.push(String::new());
        out.push(recovery_scope_line(me));
        return out.join("\n");
    }
    if !backup && b.busy {
        out.push("Active run in progress: wait or send /cancel before changing primary.".into());
    }
    let candidates = r.recovery_candidates(me, backup);
    let unavailable: Vec<String> = r
        .accounts
        .iter()
        .filter(|a| !a.healthy)
        .map(|a| {
            let reason = if a.state == LIMITED && !a.out_of_credit {
                match a.until {
                    Some(t) => format!("out until {}", c.at(t)),
                    None => "out".into(),
                }
            } else {
                short_down(a).into()
            };
            format!("{} ({reason})", a.display())
        })
        .collect();
    out.push(String::new());
    if candidates.is_empty() {
        out.push("No ready runtime available on this node.".into());
        if !unavailable.is_empty() {
            out.push(format!("Unavailable: {}.", unavailable.join(", ")));
        }
        out.push("Use ← Runtimes to add, log in, or retry a runtime.".into());
    } else {
        out.push(if backup && b.backup.is_some() {
            "Pick a ready runtime, or clear backup:".into()
        } else {
            "Pick a ready runtime:".into()
        });
        for a in candidates.iter().filter(|a| a.display_name.is_some()) {
            out.push(format!("{} · {}", a.display(), a.name));
        }
        if !unavailable.is_empty() {
            out.push(format!("Unavailable: {}.", unavailable.join(", ")));
        }
    }
    out.push(String::new());
    out.push(recovery_scope_line(me));
    out.join("\n")
}

/// Confirmation screen for switching `me`'s primary or backup (R4p / R4b).
/// `target == None` clears backup (`backup == true`).
pub fn bot_confirm_text(r: &Routing, me: &str, backup: bool, target: Option<&str>) -> String {
    let Some(b) = r.bot(me) else {
        return format!("{me} runtime\nBot not found on this node.");
    };
    let name_of = |n: &str| r.resolve(n).map_or(n.to_string(), |a| a.display());
    let mut out = vec![match (backup, target) {
        (false, _) => format!("Confirm primary switch for {me}"),
        (true, Some(_)) => format!("Confirm backup switch for {me}"),
        (true, None) => format!("Confirm clearing backup for {me}"),
    }];
    match (backup, target) {
        (false, Some(rt)) => {
            out.push(format!(
                "Primary: {} → {}",
                name_of(&b.primary),
                r.display(rt)
            ));
            if b.backup.as_deref() == Some(rt) {
                out.push(format!(
                    "Backup ({}) will be cleared because it becomes primary.",
                    r.display(rt)
                ));
            }
            out.push(format!(
                "Starts a fresh session for {me} (existing sessions are cleared; \
                 bot notes carry over). Queued messages resume automatically."
            ));
        }
        (true, Some(rt)) => {
            let old = b.backup.as_deref().map_or("none".into(), name_of);
            out.push(format!("Backup: {old} → {}", r.display(rt)));
            out.push(format!(
                "Primary sessions stay intact. If {me} fails over to backup (or returns \
                 to primary later), that run starts a fresh session (bot notes carry over). \
                 Queued messages resume automatically if primary is unavailable."
            ));
        }
        (true, None) => {
            let old = b.backup.as_deref().map_or("none".into(), name_of);
            out.push(format!("Backup: {old} → none"));
            if has_rule_fallback(r, b) {
                out.push(format!(
                    "Primary sessions stay intact. If primary becomes unavailable, \
                     {me} will fall back via its bot={me} rule."
                ));
            } else {
                out.push(format!(
                    "Primary sessions stay intact. If primary becomes unavailable, {me} will wait."
                ));
            }
        }
        (false, None) => {}
    }
    if let (Some(u), Some(rt)) = (&b.with, target) {
        if let Some(a) = r.account(rt) {
            if !u.targets(&a.name, &a.harness) {
                let on = if crate::harness::known(&u.harness) {
                    tool_name(&a.harness)
                } else {
                    a.display()
                };
                out.push(format!(
                    "Note: bot={me} model rule targets {} and stays intact \
                     (ignored on {on}; default model will be used).",
                    tool_name(&u.harness)
                ));
            }
        }
    }
    if !backup && b.busy {
        out.push(
            "Active run in progress: wait or send /cancel before confirming primary switch.".into(),
        );
    }
    if b.paused {
        out.push(format!(
            "Note: {me} is paused; switching runtime does not unpause it."
        ));
    }
    out.push(String::new());
    out.push(recovery_scope_line(me));
    out.join("\n")
}

/// Short header shown above R1 after a Telegram bot-recovery switch succeeds.
pub fn bot_switched_text(
    r: &Routing,
    me: &str,
    backup: bool,
    target: Option<&str>,
    paused: bool,
) -> String {
    let mut msg = match (backup, target) {
        (false, Some(rt)) => format!(
            "Updated {me}: primary is now {}. Fresh session on next run; queued messages will resume.",
            r.display(rt)
        ),
        (true, Some(rt)) => format!("Updated {me}: backup is now {}.", r.display(rt)),
        (true, None) => format!("Updated {me}: backup cleared."),
        (false, None) => format!("Updated {me}."),
    };
    if paused {
        msg.push_str(&format!(" ({me} is paused.)"));
    }
    msg
}

fn ordinal(n: usize) -> String {
    match n {
        2 => "2nd".into(),
        3 => "3rd".into(),
        n => format!("{n}th"),
    }
}

/// Why a down runtime is down, short: `out`, `needs login`, `failing`.
fn short_down(a: &Account) -> &'static str {
    match a.state.as_str() {
        NEEDS_LOGIN => "needs login",
        DEGRADED => "failing",
        DISABLED => "off",
        LIMITED if a.out_of_credit => "out of credit",
        _ => "out",
    }
}

/// The owner card for an [`Alert`](crate::runtime::Alert) (its JSON form),
/// pushed by the ops bot when a runtime changes state (A7) or a login
/// check finishes (A5). `r`: routing now, for the effect line; `me`: the
/// card's bot. A runtime that is down or nearly out is named with its node
/// when the alert carries one (`node`: the instance has several).
pub fn alert_text(a: &Value, r: &Routing, me: Option<&str>, c: &Clock) -> String {
    let name = a["runtime"].as_str().unwrap_or("?");
    let n = r.display(name);
    let harness = a["harness"].as_str().unwrap_or("?");
    let message = a["message"].as_str().unwrap_or("").trim();
    let said = match message.is_empty() {
        true => String::new(),
        false => format!("\nThe check said: {message}"),
    };
    let effect = || meanwhile(r, &r.effect(name, me));
    let on = a["node"]
        .as_str()
        .map_or(String::new(), |id| format!(" on {id}"));
    if let Some(model) = a["quota"]["model"].as_str() {
        let q = &a["quota"];
        let share = q["utilization"]
            .as_f64()
            .map(|u| format!(" ({}% used)", pct(u)))
            .unwrap_or_default();
        let when = q["resets_at"].as_i64().map(|t| c.at(t)).unwrap_or_default();
        return if a["class"] == NEARLY_OUT {
            format!("{n}{on} · {model} nearly out{share}, resets {when}.")
        } else {
            format!(
                "{n}{on} · {model} out until {when}{share}.\nOther models keep their own limits."
            )
        };
    }
    match (a["class"].as_str(), a["state"].as_str()) {
        (Some(NEARLY_OUT), _) => {
            let q = &a["quota"];
            let mut head = format!(
                "{n}{on} is nearly out: {}% of week",
                pct(q["utilization"]
                    .as_f64()
                    .unwrap_or(crate::routing::NEARLY_OUT))
            );
            if let Some(t) = q["resets_at"].as_i64().or(a["until"].as_i64()) {
                head.push_str(&format!(", resets {}", c.at(t)));
            }
            format!("{head}.\nNothing moves yet.")
        }
        // Desktop opens Runtimes. It has neither a bot to address nor
        // the Telegram card's Routing button.
        (Some(LOGIN_OK), _) if me.is_none() => match a["provider"].as_str() {
            Some(p) => format!("{n}{on} is ready with {}.", provider_label(p)),
            None => format!("{n}{on} is ready."),
        },
        (Some(LOGIN_OK), _) if a["provider"].is_string() => {
            let id = a["provider"].as_str().unwrap_or_default();
            let model = crate::provider::get(id).map_or("", |p| p.default_model);
            // Models come from routing rules, which the owner sets by
            // asking the bot; a row's default runs when a rule names none.
            let head = match model {
                "" => format!(
                    "{n} is ready with {}. It has no default model: tell me which model to \
                     run on it (e.g. \"run research tasks on {n} with model X\").",
                    provider_label(id)
                ),
                m => format!(
                    "{n} is ready with {} ({m}). For another model, tell me which (e.g. \"run \
                     research tasks on {n} with model X\").",
                    provider_label(id)
                ),
            };
            match r.used(name, harness) {
                true => head,
                false => format!(
                    "{head}\nNot used yet. To use it, tell me (e.g. \"run research tasks on \
                     {n}\"); Routing shows the result."
                ),
            }
        }
        (Some(LOGIN_FAILED), _) if a["provider"].is_string() => format!(
            "{n}: the {} key didn't work.{said}\nNothing was added.",
            provider_label(a["provider"].as_str().unwrap_or_default())
        ),
        (Some(LOGIN_OK), _) => match r.used(name, harness) {
            true => format!(
                "{n} is ready for all bots and tasks. It shares the {} work.",
                tool_name(harness)
            ),
            false => {
                let target = r
                    .bots
                    .iter()
                    .find(|b| Some(b.name.as_str()) == me)
                    .or(r.bots.first())
                    .map(|b| b.name.as_str())
                    .unwrap_or("your bot");
                format!(
                    "{n} is ready for all bots and tasks.\nNot used yet. Tap Routing → to assign it to {target}, or ask your bot for task routing."
                )
            }
        },
        (Some(LOGIN_FAILED), Some(REMOVED)) => {
            format!("{n}: the login didn't work.{said}\nNothing was added.")
        }
        (Some(ADD_REMOVED), _) => format!(
            "{n} was not added: no login was finished in time.\nNothing was added; add it \
             again from Runtimes."
        ),
        (Some(LOGIN_FAILED), Some(NEEDS_LOGIN)) => format!(
            "{n}: the login didn't work.{said}\nIt still needs a login (rechecked every {} \
             minutes).",
            PROBE_EVERY.as_secs() / 60
        ),
        (Some(LOGIN_FAILED), _) => {
            format!("{n}: the new login didn't work; it keeps working on its old one.{said}")
        }
        (Some(INSTALLED), _) => {
            let tool = tool_name(harness);
            match a["state"].as_str() {
                Some(NEEDS_LOGIN) => {
                    format!("{n}: {tool} {message} is installed on the node.\nLog in to use it.")
                }
                _ => format!("{n}: {tool} {message} is installed on the node."),
            }
        }
        (Some(INSTALL_FAILED), _) => format!(
            "{n}: {} could not be installed on the node.\nWhy: {message}\nIt stays not \
             installed; tap Install to try again.",
            tool_name(harness)
        ),
        (Some(CREDIT_OK), _) => format!("{n} works again."),
        (Some(CREDIT_FAILED), _) => {
            format!("{n} is still out of credit: the check didn't pass.{said}")
        }
        (Some(OUT_OF_CREDIT), _) => match a["provider"].as_str() {
            Some(p) => format!(
                "{n}{on}: {} is out of credit. Top up, then tap Check.",
                provider_label(p)
            ),
            None => format!(
                "{n}{on} is out of credit. Top up, then tap Check.\n{}",
                effect()
            ),
        },
        (_, Some(NEEDS_LOGIN)) => format!("{n}{on} needs a new login.\n{}", effect()),
        (_, Some(LIMITED)) => {
            let until = a["until"]
                .as_i64()
                .map_or(String::new(), |t| format!(" until {}", c.at(t)));
            format!("{n}{on} is out{until}.\n{}", effect())
        }
        (_, Some(DEGRADED)) => format!("{n}{on} is failing.\n{}", effect()),
        (_, s) => format!("{n} is {}.", s.unwrap_or("?")),
    }
}

/// The edited text of a closed card: the runtime works again, was
/// removed, or (a nearly-out card) its week reset. `node`: the one the card
/// named.
pub fn closed_text(name: &str, node: Option<&str>, why: &str) -> String {
    let on = node.map_or(String::new(), |id| format!(" on {id}"));
    let n = format!("{name}{on}");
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
    fn model_quota_follows_the_account_meter_while_the_runtime_is_working() {
        let v = json!({"managed":true,"stale":false,"report_age_seconds":1,"runtimes":[
            {"name":"claude-1","harness":"claude-code","state":"ok","healthy":true,"meter":"window",
            "quota":{"window":"seven_day","utilization":0.35},
            "model_limits":[{"model":"Fable","utilization":1,"held":true,"resets_at":4000000000i64}]}]});
        let r = Routing::build(&v, &[], &[]);
        let clock = Clock::new("UTC", 3999999000);
        for text in [
            render(&v),
            runtimes_text(&r, &clock),
            runtime_text(r.account("claude-1").unwrap(), &clock),
        ] {
            assert!(
                text.find("35%").unwrap() < text.find("Fable out until").unwrap(),
                "{text}"
            );
            assert!(text.contains("100% used"), "{text}");
        }
    }

    /// `axe runtimes list`: a runtime whose CLI the node lacks says so,
    /// with why (task 2734); one installing says that; a ready one shows
    /// its CLI's version (task 2735).
    #[test]
    fn the_list_says_not_installed_with_the_reason() {
        let v = json!({"runtimes": [
            {"name":"antigravity-1","harness":"antigravity","state":"not_installed",
             "never_logged_in":true,"in_use":0,"last_failure":null,
             "install":"agy is not installed on the node"},
            {"name":"codex-1","harness":"codex","state":"installing",
             "never_logged_in":true,"in_use":0,"last_failure":null},
            {"name":"claude-1","harness":"claude-code","state":"ok",
             "in_use":0,"last_failure":null,"cli":{"version":"2.1.332"}}],
            "report_age_seconds": 1, "stale": false});
        assert_eq!(
            render(&v),
            "antigravity-1 (antigravity): not installed \
             (agy is not installed on the node), 0 live\n\
             codex-1 (codex): installing, 0 live\n\
             claude-1 (claude-code): ok, cli 2.1.332, 0 live"
        );
    }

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

    /// The meter in `axe runtimes list` and on a runtime whose logins
    /// accumulate, one line per provider login with its state.
    #[test]
    fn spend_and_out_of_credit_read_in_words() {
        let v = json!({"runtimes": [
            {"name":"claude-2","harness":"claude-code","state":"ok","in_use":0,"meter":"spend",
             "spend_7d":3.5,"quota":{"utilization":0.9,"window":"seven_day","resets_at":1800000000}},
            {"name":"claude-3","harness":"claude-code","state":"limited","in_use":0,"meter":"spend",
             "out_of_credit":true,"spend_7d":0.001,
             "last_failure":{"class":"out_of_credit","at":1800000000}}],
            "report_age_seconds": 1, "stale": false});
        assert_eq!(
            render(&v),
            "claude-2 (claude-code): ok, 0 live, $3.50 in 7 days\n\
             claude-3 (claude-code): out of credit (last failure out_of_credit at \
             2027-01-15T08:00:00Z), 0 live, $0 in 7 days"
        );
        let r = crate::routing::Routing::build(
            &json!({"managed": true, "report_age_seconds": 1, "stale": false, "runtimes": [
                {"name":"keys-1","harness":"keys-test","state":"ok","healthy":true,"in_use":1,
                 "meter":"spend","spend_7d":1.84,"providers":[
                    {"id":"acme","state":"ok"},{"id":"acme2","state":"out_of_credit"}]}]}),
            &[],
            &[],
        );
        let c = Clock::new("UTC", 1_800_000_000);
        let a = r.account("keys-1").unwrap();
        assert!(a.attention() && !a.down());
        assert_eq!(
            runtime_text(a, &c),
            "Keys 1 · Keys\nWorking. $1.84 spent this week.\n\
             Acme       working\nAcme Two   out of credit\nRunning now: 1"
        );
        assert!(
            runtimes_text(&r, &c).starts_with("Runtimes\n! Keys 1: Acme Two out of credit.\n"),
            "{}",
            runtimes_text(&r, &c)
        );
    }

    /// The effect lines of cards and the routing view, in words. The
    /// screens themselves are tested where their buttons are made
    /// (`axe-telegram`, `runtime_screens`).
    #[test]
    fn effects_read_as_one_sentence() {
        let r = Routing::default();
        let e = Effect {
            moved: vec![("codex-1".into(), vec!["tn-cos".into()])],
            waiting: vec!["axe-os".into(), "tt".into(), "rake".into()],
            tasks: TaskEffect::Wait,
        };
        assert_eq!(
            meanwhile(&r, &e),
            "Meanwhile: tn-cos moved to Codex 1; 3 bots wait (no backup); tasks wait."
        );
        assert_eq!(
            if_out(&r, "claude-1", &e, 4).unwrap(),
            "If Claude 1 runs out: tn-cos moves to Codex 1; 3 bots and all tasks wait."
        );
        let all = Effect {
            waiting: vec!["a".into(), "b".into()],
            tasks: TaskEffect::Wait,
            ..Effect::default()
        };
        assert_eq!(
            meanwhile(&r, &all),
            "Meanwhile: bots wait (no backup); tasks wait."
        );
        assert_eq!(
            if_out(&r, "claude-1", &all, 2).unwrap(),
            "If Claude 1 runs out, everything waits."
        );
        assert_eq!(
            if_out(&r, "claude-1", &all, 3).unwrap(),
            "If Claude 1 runs out: a, b and all tasks wait."
        );
        assert_eq!(if_out(&r, "claude-1", &Effect::default(), 2), None);
        assert_eq!(
            meanwhile(&r, &Effect::default()),
            "Meanwhile: nothing waits."
        );
        assert_eq!(closed_text("Claude 1", None, "ok"), "Claude 1 works again.");
        assert_eq!(
            closed_text("Claude 2", Some("mac"), "removed"),
            "Claude 2 on mac was removed."
        );
    }

    #[test]
    fn nouns_come_from_the_rows() {
        // The empty state and A3 name tools from the harness rows; runtime
        // is the noun, never "account".
        assert_eq!(tools(), "Claude, Codex, Antigravity, OpenCode or Pi");
        assert_eq!(add_text(&[]), "Add a runtime\nWhich one?");
        // Claude takes the Anthropic-shaped provider rows: one step for them.
        assert_eq!(other_provider("claude-code"), Some("Other provider…"));
        // Codex takes no row; a table harness picks its providers directly.
        assert_eq!(other_provider("codex"), None);
        assert_eq!(other_provider("keys-test"), None);
        assert_eq!(other_provider("opencode"), None);
        assert_eq!(other_provider("pi"), None);
        assert_eq!(other_provider("antigravity"), None);
        assert_eq!(other_provider("nope"), None);
    }

    #[test]
    fn bot_recovery_views_cover_busy_paused_stale_unavailable_and_rules() {
        let c = Clock::new("UTC", 0);
        let mut b: crate::bot::Bot = serde_json::from_value(json!({
            "id": 1, "name": "cos", "agent": "claude-1", "identity": "",
            "conduct": "", "notes": "", "nudge_after_seconds": 0,
            "state": "paused", "session_agent": null, "session_id": null, "resume_count": 0,
            "failures": 0, "created_at": "", "updated_at": ""
        }))
        .unwrap();
        b.live_run = Some(7);
        let v = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false,"until":3600},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"ok","healthy":true}
        ]});
        let mut matcher = crate::rule::Match::default();
        matcher.set("bot=cos").unwrap();
        let rule = crate::rule::Rule {
            id: 1,
            matcher,
            uses: vec!["claude-code:opus:high".parse().unwrap()],
            priority: 0,
            owner: None,
            created_at: String::new(),
        };
        let r = Routing::build(&v, std::slice::from_ref(&b), &[rule]);
        let r2 = bot_routing_text(&r, "cos", &c);
        assert!(r2.contains("cos runtime"), "{r2}");
        assert!(r2.contains("Primary: Claude 1 (out until"), "{r2}");
        assert!(r2.contains("Backup: none"), "{r2}");
        assert!(r2.contains("Now: waiting (Claude 1 out)"), "{r2}");
        assert!(r2.contains("Rule (bot=cos): Claude · opus high"), "{r2}");
        assert!(r2.contains("Status: paused"), "{r2}");
        assert!(
            r2.contains("Active run in progress: wait or send /cancel"),
            "{r2}"
        );
        assert!(
            r2.contains("Scope: changes cos only. Does not change task routing or other bots."),
            "{r2}"
        );

        let r3p = bot_pick_text(&r, "cos", false, &c);
        assert!(r3p.contains("Change primary for cos"), "{r3p}");
        assert!(r3p.contains("Pick a ready runtime:"), "{r3p}");
        assert!(r3p.contains("Unavailable: Claude 1"), "{r3p}");

        let r4p = bot_confirm_text(&r, "cos", false, Some("codex-1"));
        assert!(r4p.contains("Primary: Claude 1 → Codex 1"), "{r4p}");
        assert!(r4p.contains("Starts a fresh session for cos"), "{r4p}");
        assert!(
            r4p.contains("bot=cos model rule targets Claude and stays intact"),
            "{r4p}"
        );
        assert!(r4p.contains("paused"), "{r4p}");

        let r4b = bot_confirm_text(&r, "cos", true, Some("codex-1"));
        assert!(r4b.contains("Primary sessions stay intact"), "{r4b}");

        // Stale report blocks switching.
        let mut stale = r.clone();
        stale.stale = true;
        stale.report_age = Some(180);
        let stale_pick = bot_pick_text(&stale, "cos", false, &c);
        assert!(stale_pick.contains("Switching is blocked"), "{stale_pick}");
        assert!(stale_pick.contains("Refresh"), "{stale_pick}");

        // All runtimes unavailable.
        b.state = "active".into();
        b.live_run = None;
        let down = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"needs_login","healthy":false}
        ]});
        let r_down = Routing::build(&down, &[b], &[]);
        let none_pick = bot_pick_text(&r_down, "cos", false, &c);
        assert!(
            none_pick.contains("No ready runtime available on this node."),
            "{none_pick}"
        );
        assert!(
            none_pick.contains("Unavailable: Claude 1 (out), Codex 1 (needs login)."),
            "{none_pick}"
        );

        assert!(
            bot_switched_text(&r, "cos", false, Some("codex-1"), true).contains("(cos is paused.)")
        );
        assert_eq!(
            bot_switched_text(&r, "cos", true, None, false),
            "Updated cos: backup cleared."
        );
    }

    #[test]
    fn exact_runtime_rule_mismatch_names_runtime() {
        let c = Clock::new("UTC", 0);
        let b: crate::bot::Bot = serde_json::from_value(json!({
            "id": 1, "name": "cos", "agent": "codex-1", "identity": "",
            "conduct": "", "notes": "", "nudge_after_seconds": 0,
            "state": "active", "session_agent": null, "session_id": null, "resume_count": 0,
            "failures": 0, "created_at": "", "updated_at": ""
        }))
        .unwrap();
        let v = json!({"runtimes": [
            {"name":"codex-1","agent":"codex","harness":"codex","state":"ok","healthy":true},
            {"name":"codex-2","agent":"codex","harness":"codex","state":"ok","healthy":true}
        ]});
        let mut matcher = crate::rule::Match::default();
        matcher.set("bot=cos").unwrap();
        let rule = crate::rule::Rule {
            id: 1,
            matcher,
            uses: vec![crate::rule::Use {
                node: None,
                harness: "codex-2".into(),
                model: Some("gpt-5".into()),
                effort: Some("high".into()),
            }],
            priority: 0,
            owner: None,
            created_at: String::new(),
        };
        let r = Routing::build(&v, &[b], &[rule]);
        let view = bot_routing_text(&r, "cos", &c);
        // codex-2 is on the node, so the bot=cos rule acts as fallback (not ignored).
        assert!(view.contains("Backup: none (using bot=cos rule)"), "{view}");
        assert!(
            view.contains("Rule (bot=cos): Codex 2 · gpt-5 high"),
            "{view}"
        );
        assert!(!view.contains("matches no runtime"), "{view}");

        // A rule entry targeting a runtime missing from the node warns.
        let v_missing = json!({"runtimes": [
            {"name":"codex-1","agent":"codex","harness":"codex","state":"ok","healthy":true}
        ]});
        let mut matcher2 = crate::rule::Match::default();
        matcher2.set("bot=cos").unwrap();
        let rule2 = crate::rule::Rule {
            id: 2,
            matcher: matcher2,
            uses: vec![crate::rule::Use {
                node: None,
                harness: "codex-2".into(),
                model: Some("gpt-5".into()),
                effort: Some("high".into()),
            }],
            priority: 0,
            owner: None,
            created_at: String::new(),
        };
        let b2: crate::bot::Bot = serde_json::from_value(json!({
            "id": 1, "name": "cos", "agent": "codex-1", "identity": "",
            "conduct": "", "notes": "", "nudge_after_seconds": 0,
            "state": "active", "session_agent": null, "session_id": null, "resume_count": 0,
            "failures": 0, "created_at": "", "updated_at": ""
        }))
        .unwrap();
        let r2 = Routing::build(&v_missing, &[b2], &[rule2]);
        let view2 = bot_routing_text(&r2, "cos", &c);
        assert!(
            view2.contains("Note: bot=cos rule entry codex-2 matches no runtime on this node."),
            "{view2}"
        );
    }

    #[test]
    fn multi_hop_bot_routing_and_fallback_views() {
        let c = Clock::new("UTC", 0);
        let b: crate::bot::Bot = serde_json::from_value(json!({
            "id": 1, "name": "cos", "agent": "claude-1", "identity": "",
            "conduct": "", "notes": "", "nudge_after_seconds": 0,
            "state": "active", "session_agent": null, "session_id": null, "resume_count": 0,
            "failures": 0, "created_at": "", "updated_at": ""
        }))
        .unwrap();
        let mut matcher = crate::rule::Match::default();
        matcher.set("bot=cos").unwrap();
        let rule = crate::rule::Rule {
            id: 1,
            matcher,
            uses: vec![
                crate::rule::Use::rule_entry("claude-1:opus:medium"),
                crate::rule::Use::rule_entry("codex-1:gpt-5.4:medium"),
                crate::rule::Use::rule_entry("antigravity-1:neon:medium"),
            ],
            priority: 0,
            owner: None,
            created_at: String::new(),
        };

        // All 3 healthy -> full chain + primary model/effort.
        let v_ok = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"ok","healthy":true},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"ok","healthy":true},
            {"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"ok","healthy":true}
        ]});
        let r_ok = Routing::build(&v_ok, std::slice::from_ref(&b), std::slice::from_ref(&rule));
        let t_ok = routing_text(&r_ok, Some("cos"), &c);
        assert!(
            t_ok.contains("Claude 1 → Codex 1 → Antigravity 1 · opus medium"),
            "{t_ok}"
        );

        // Primary down -> fallback 1 (Codex 1 + gpt-5.4 medium).
        let v_hop1 = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"ok","healthy":true},
            {"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"ok","healthy":true}
        ]});
        let r_hop1 = Routing::build(
            &v_hop1,
            std::slice::from_ref(&b),
            std::slice::from_ref(&rule),
        );
        let t_hop1 = routing_text(&r_hop1, Some("cos"), &c);
        assert!(
            t_hop1.contains("on Codex 1 (fallback 1) · Claude 1 out · gpt-5.4 medium"),
            "{t_hop1}"
        );
        let br_hop1 = bot_routing_text(&r_hop1, "cos", &c);
        assert!(
            br_hop1.contains("Now: on Codex 1 (fallback 1; Claude 1 out)"),
            "{br_hop1}"
        );

        // Primary + hop 1 down -> fallback 2 (Antigravity 1 + neon medium).
        let v_hop2 = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"limited","healthy":false},
            {"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"ok","healthy":true}
        ]});
        let r_hop2 = Routing::build(
            &v_hop2,
            std::slice::from_ref(&b),
            std::slice::from_ref(&rule),
        );
        let t_hop2 = routing_text(&r_hop2, Some("cos"), &c);
        assert!(
            t_hop2.contains("on Antigravity 1 (fallback 2) · Claude 1, Codex 1 out · neon medium"),
            "{t_hop2}"
        );

        // All 3 down -> waiting listing all 3.
        let v_wait = json!({"runtimes": [
            {"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false},
            {"name":"codex-1","agent":"codex","harness":"codex","state":"limited","healthy":false},
            {"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"limited","healthy":false}
        ]});
        let r_wait = Routing::build(&v_wait, &[b], &[rule]);
        let t_wait = routing_text(&r_wait, Some("cos"), &c);
        assert!(
            t_wait.contains("waiting · Claude 1, Codex 1, Antigravity 1 out"),
            "{t_wait}"
        );
    }
}
