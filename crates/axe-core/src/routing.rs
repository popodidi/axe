//! What runs where, for the owner's Telegram screens (store doc
//! harvis/research/20261130-runtime-tg-ux-proposal-v2.md): the runtimes
//! (one tool and its logins each), each bot's primary and backup, and the task
//! routes the selection rules give. It reads what exists (the node's
//! runtime report, bots, rules) and changes nothing: routing is changed by
//! `axe bot set` and `axe rule add|rm` (`docs/user/guides/runtimes-from-telegram.md`).
//! The words live in `runtime_views.rs`.
use serde::Serialize;
use serde_json::Value;

use crate::rule::{Rule, Use};

/// Quota at or above this share of the week is "nearly out".
pub const NEARLY_OUT: f64 = 0.8;

/// A runtime as the screens show it, from the node's report.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Account {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub harness: String,
    /// The `[agents.*]` template it runs (`claude`), for bots whose
    /// primary is a template.
    pub agent: String,
    /// `ok`, `limited`, `needs_login`, `degraded`, `disabled`,
    /// `not_installed`.
    pub state: String,
    pub healthy: bool,
    pub never_logged_in: bool,
    /// When `limited` or `degraded` ends.
    pub until: Option<i64>,
    /// When the latest failure happened (a login that expired: since when).
    pub failed_at: Option<i64>,
    /// Share of the week used, when its meter is the quota window and the
    /// harness reported one.
    pub week: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub model_limits: Vec<crate::runtime::ModelLimit>,
    pub resets_at: Option<i64>,
    pub running: u64,
    /// The one meter its line shows ([`crate::harness::Meter`]), from its
    /// login; a node too old to say: the harness's own.
    pub meter: crate::harness::Meter,
    /// Its spend over the last 7 days (USD), from axe's cost records, when
    /// its meter is [`crate::harness::Meter::Spend`].
    pub spend: Option<f64>,
    /// Limited with no end: its provider refused for lack of credit (402).
    pub out_of_credit: bool,
    /// Its provider key logins (id, state: `ok`, `unchecked`,
    /// `needs_login`, `degraded`, `out_of_credit`).
    pub providers: Vec<(String, String)>,
    /// How to install its CLI, when it is not installed
    /// ([`crate::runtime::NOT_INSTALLED`]).
    pub install: Option<String>,
}

impl Account {
    pub fn display(&self) -> String {
        self.display_name
            .clone()
            .unwrap_or_else(|| display(&self.name))
    }

    fn of(r: &Value) -> Account {
        use crate::harness::Meter;
        let harness = r["harness"].as_str().unwrap_or("?");
        let meter = r["meter"]
            .as_str()
            .and_then(Meter::parse)
            .or_else(|| crate::harness::get(harness).map(|h| h.meter))
            .unwrap_or(Meter::None);
        let q = &r["quota"];
        let week = q["window"]
            .as_str()
            .is_some_and(|w| w == "seven_day" && meter == Meter::Window)
            .then(|| q["utilization"].as_f64())
            .flatten();
        let providers = r["providers"]
            .as_array()
            .map(|l| {
                l.iter()
                    .filter_map(|p| {
                        let id = p["id"].as_str()?;
                        Some((id.into(), p["state"].as_str().unwrap_or("unchecked").into()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Account {
            name: r["name"].as_str().unwrap_or("?").into(),
            display_name: crate::runtime::reported_display_name(r).map(String::from),
            harness: harness.into(),
            agent: r["agent"].as_str().unwrap_or_default().into(),
            state: r["state"].as_str().unwrap_or("?").into(),
            healthy: r["healthy"] == true
                || (r["healthy"].is_null() && r["state"] == crate::runtime::OK),
            never_logged_in: r["never_logged_in"] == true,
            until: r["until"].as_i64(),
            failed_at: r["last_failure"]["at"].as_i64(),
            week,
            model_limits: crate::runtime::listed_limits(r),
            resets_at: week.and(q["resets_at"].as_i64()),
            running: r["in_use"].as_u64().unwrap_or(0),
            meter,
            spend: r["spend_7d"].as_f64().filter(|_| meter == Meter::Spend),
            out_of_credit: r["out_of_credit"] == true,
            providers,
            install: r["install"].as_str().map(String::from),
        }
    }

    fn available(&self, model: Option<&str>) -> bool {
        !self
            .model_limits
            .iter()
            .any(|l| l.holds(model, crate::remote::epoch()))
    }

    /// Whether its provider `id`'s login is out of credit.
    pub fn provider_out(&self, id: &str) -> bool {
        self.providers
            .iter()
            .any(|(p, s)| p == id && s == crate::failure::OUT_OF_CREDIT)
    }

    /// Holds provider logins and every one is out of credit: it runs
    /// nothing until a check passes.
    pub fn all_providers_out(&self) -> bool {
        !self.providers.is_empty()
            && self
                .providers
                .iter()
                .all(|(_, s)| s == crate::failure::OUT_OF_CREDIT)
    }

    /// Working, with this week's quota at or above [`NEARLY_OUT`].
    pub fn nearly_out(&self) -> bool {
        self.healthy && self.week.is_some_and(|u| u >= NEARLY_OUT)
    }

    /// Not working: out of quota or credit, needs a login, failing or
    /// disabled.
    pub fn down(&self) -> bool {
        !self.healthy || self.all_providers_out()
    }

    /// Needs the owner: down, nearly out, or a provider login out of credit.
    pub fn attention(&self) -> bool {
        self.down()
            || self.nearly_out()
            || self
                .providers
                .iter()
                .any(|(_, s)| s == crate::failure::OUT_OF_CREDIT)
    }
}

/// `claude-1` as people read it: `Claude 1`. A name that is not
/// `<agent>-<n>` stays as it is.
pub fn display(name: &str) -> String {
    match name.rsplit_once('-') {
        Some((agent, n))
            if !agent.is_empty()
                && !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit())
                && agent.chars().all(|c| c.is_ascii_lowercase()) =>
        {
            // A runtime Add named after its harness: the harness's own name.
            if let Some(h) = crate::harness::HARNESSES
                .iter()
                .find(|h| h.name_prefix == agent)
            {
                return format!("{} {n}", h.display);
            }
            let mut c = agent.chars();
            let head: String = c
                .next()
                .map(|f| f.to_ascii_uppercase())
                .into_iter()
                .collect();
            format!("{head}{} {n}", c.as_str())
        }
        _ => name.to_string(),
    }
}

/// A harness (the tool) as people read it: `Claude`, `Codex`. Not the
/// model provider ([`crate::provider`]).
pub fn tool_name(harness: &str) -> String {
    crate::harness::get(harness).map_or(harness.to_string(), |h| h.display.to_string())
}

/// One bot's routing.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotRoute {
    pub name: String,
    /// The primary as stored: a runtime, or an agent template (`claude`).
    pub primary: String,
    pub backup: Option<String>,
    pub paused: bool,
    /// Whether the bot currently has an active run (`live_run.is_some()`).
    pub busy: bool,
    /// Model and effort of the bot's `bot=<name>` rule for its live (or
    /// primary) runtime, if one is set.
    pub with: Option<Use>,
    /// Full ordered `use` list of the winning `bot=<name>` rule, if any.
    pub uses: Vec<Use>,
}

impl BotRoute {
    /// The rule's model/effort entry that applies to `account`, if any.
    pub fn with_for(&self, account: &Account) -> Option<&Use> {
        let held: Vec<&str> = account
            .providers
            .iter()
            .map(|(id, _)| id.as_str())
            .collect();
        self.uses
            .iter()
            .find(|u| {
                u.fits_runtime(&account.name, &account.harness, &held)
                    && account.available(u.model.as_deref())
            })
            .filter(|u| u.model.is_some() || u.effort.is_some())
    }
}

/// One task route: the default rule (`label` none) or a `label=<l>`
/// rule, and its ordered `use` list.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TaskRoute {
    pub label: Option<String>,
    pub uses: Vec<Use>,
}

/// A rule a bot owns (`rules.owner`), for its own work: shown with its
/// owner, read only.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotRule {
    pub id: i64,
    /// `bot:<name>`.
    pub owner: String,
    /// Its match as `axe rule list` writes it (`owner=bot:x,label=writing`).
    pub matcher: String,
    pub uses: Vec<Use>,
}

/// What [`Routing::build`] reads, ready for the screens.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct Routing {
    /// Logged-in runtimes (pending ones are not runtimes yet).
    pub accounts: Vec<Account>,
    pub bots: Vec<BotRoute>,
    /// The default route first, then one per label.
    pub tasks: Vec<TaskRoute>,
    /// Rules bots added for their own work, most specific first.
    pub bot_rules: Vec<BotRule>,
    /// The owner's rules of any other shape (repo, workload, goal, owner,
    /// several keys): counted, not shown.
    pub other_rules: usize,
    /// What rules for only some bot runs (a channel, a repo) name.
    #[serde(skip)]
    pub run_uses: Vec<Use>,
    /// The node manages its runtimes (runtimes can be added and removed).
    pub managed: bool,
    /// Harnesses whose CLI the node lacks: Add offers them no login.
    pub not_installed: Vec<String>,
    /// The node report is old: live state is unknown.
    pub stale: bool,
    pub report_age: Option<u64>,
}

/// How a runtime being out changes what bots and tasks run on.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Effect {
    /// Bots that move to their backup, by the runtime they move to.
    pub moved: Vec<(String, Vec<String>)>,
    /// Bots that wait (no working backup).
    pub waiting: Vec<String>,
    pub tasks: TaskEffect,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub enum TaskEffect {
    /// No task route depends on the runtime alone.
    #[default]
    None,
    /// Tasks go on to the next provider in their route.
    Move(String),
    /// Every route that used it waits.
    Wait,
    /// Some routes wait, some move.
    Some,
}

impl Effect {
    pub fn is_empty(&self) -> bool {
        self.moved.is_empty() && self.waiting.is_empty() && self.tasks == TaskEffect::None
    }

    /// Something stops: a bot or tasks wait.
    pub fn waits(&self) -> bool {
        !self.waiting.is_empty() || matches!(self.tasks, TaskEffect::Wait | TaskEffect::Some)
    }
}

/// Live routing of a bot: where it runs now.
#[derive(Debug, Clone, PartialEq)]
pub enum Live<'a> {
    /// On its primary.
    Primary(&'a Account),
    /// On its explicit `--backup` while the primary is down.
    Backup(&'a Account, &'a Account),
    /// On a `bot=<name>` rule fallback while the primary (and any `--backup`)
    /// are down: `(primary, active, 1-based hop)`.
    Fallback(&'a Account, &'a Account, usize),
    /// Waiting: the primary (if any) is down and no backup or rule fallback works.
    Waiting(Option<&'a Account>),
}

impl Routing {
    /// Use the label only for the exact id on this node.
    pub fn display(&self, name: &str) -> String {
        self.account(name)
            .map_or_else(|| display(name), Account::display)
    }

    /// Reads `view` (`runtime::view` with `uses`), every bot and every rule.
    pub fn build(view: &Value, bots: &[crate::bot::Bot], rules: &[Rule]) -> Routing {
        let accounts = view["runtimes"]
            .as_array()
            .map(|l| {
                l.iter()
                    .filter(|r| r["pending"] != true)
                    .map(Account::of)
                    .collect()
            })
            .unwrap_or_default();
        // Rules by shape, each shape's winner as `rule::select` picks it.
        let winner = |keep: &dyn Fn(&Rule) -> bool| -> Option<&Rule> {
            rules
                .iter()
                .filter(|r| keep(r))
                .max_by_key(|r| (r.priority, r.id))
        };
        // Default and label-only rules are the owner's; a bare `bot=<name>`
        // rule may be owner- or bot-created and populates `BotRoute.with`
        // directly (not duplicated under `bot_rules`).
        let ours = |r: &Rule| r.owner.is_none();
        let only_label =
            |r: &Rule| ours(r) && r.matcher.specificity() == 1 && r.matcher.label.is_some();
        let only_bot = |r: &Rule| r.matcher.specificity() == 1 && r.matcher.bot.is_some();
        let default = |r: &Rule| ours(r) && r.matcher.specificity() == 0;
        let mut tasks = vec![TaskRoute {
            label: None,
            uses: winner(&default).map_or_else(
                || {
                    vec![Use {
                        node: None,
                        harness: crate::harness::DEFAULT_HARNESS.into(),
                        model: None,
                        effort: None,
                    }]
                },
                |r| r.uses.clone(),
            ),
        }];
        let mut labels: Vec<&String> = rules
            .iter()
            .filter(|r| only_label(r))
            .filter_map(|r| r.matcher.label.as_ref())
            .collect();
        labels.sort();
        labels.dedup();
        for l in labels {
            if let Some(r) =
                winner(&|r: &Rule| only_label(r) && r.matcher.label.as_ref() == Some(l))
            {
                tasks.push(TaskRoute {
                    label: Some(l.clone()),
                    uses: r.uses.clone(),
                });
            }
        }
        let other_rules = rules
            .iter()
            .filter(|r| ours(r) && !default(r) && !only_label(r) && !only_bot(r))
            .count();
        let bot_rules = rules
            .iter()
            .filter(|r| !only_bot(r))
            .filter_map(|r| {
                Some(BotRule {
                    id: r.id,
                    owner: r.owner.clone()?,
                    matcher: r.matcher.to_string(),
                    uses: r.uses.clone(),
                })
            })
            .collect();
        let bots = bots
            .iter()
            .map(|b| {
                let uses = winner(&|r: &Rule| {
                    only_bot(r) && r.matcher.bot.as_deref() == Some(b.name.as_str())
                })
                .map_or_else(Vec::new, |r| r.uses.clone());
                BotRoute {
                    name: b.name.clone(),
                    primary: match b.agent.trim() {
                        "" => crate::harness::DEFAULT_AGENT.to_string(),
                        p => p.to_string(),
                    },
                    backup: b.backup.clone().filter(|b| !b.is_empty() && b != "none"),
                    paused: b.state == "paused",
                    busy: b.live_run.is_some(),
                    with: None,
                    uses,
                }
            })
            .collect();
        let mut routing = Routing {
            accounts,
            bots,
            tasks,
            bot_rules,
            other_rules,
            run_uses: rules
                .iter()
                .filter(|r| !only_bot(r))
                .filter(|r| r.matcher.bot.is_some() || r.matcher.channel.is_some())
                .flat_map(|r| r.uses.clone())
                .collect(),
            managed: view["managed"] == true,
            not_installed: view["not_installed"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|h| h.as_str().map(String::from))
                .collect(),
            stale: view["stale"] == true,
            report_age: view["report_age_seconds"].as_u64(),
        };
        let withs: Vec<Option<Use>> = routing
            .bots
            .iter()
            .map(|b| {
                let active = match routing.live(b) {
                    Live::Primary(a) | Live::Backup(_, a) | Live::Fallback(_, a, _) => Some(a),
                    Live::Waiting(p) => p,
                };
                active.and_then(|a| b.with_for(a).cloned()).or_else(|| {
                    if routing.resolve(&b.primary).is_none() {
                        b.uses
                            .first()
                            .filter(|u| u.model.is_some() || u.effort.is_some())
                            .cloned()
                    } else {
                        None
                    }
                })
            })
            .collect();
        for (b, w) in routing.bots.iter_mut().zip(withs) {
            b.with = w;
        }
        routing
    }

    pub fn account(&self, name: &str) -> Option<&Account> {
        self.accounts.iter().find(|a| a.name == name)
    }

    pub fn bot(&self, name: &str) -> Option<&BotRoute> {
        self.bots.iter().find(|b| b.name == name)
    }

    /// Ready (healthy) runtimes that can be picked as `me`'s primary (`!backup`)
    /// or backup (`backup`) in Telegram recovery. Returns empty when the node
    /// report is stale.
    pub fn recovery_candidates(&self, me: &str, backup: bool) -> Vec<&Account> {
        if self.stale {
            return vec![];
        }
        let Some(b) = self.bot(me) else {
            return vec![];
        };
        let resolved_primary = self.resolve(&b.primary).map(|a| a.name.as_str());
        self.accounts
            .iter()
            .filter(|a| a.healthy)
            .filter(|a| {
                let is_primary = a.name == b.primary || resolved_primary == Some(a.name.as_str());
                if backup {
                    !is_primary && b.backup.as_deref() != Some(a.name.as_str())
                } else {
                    !is_primary
                }
            })
            .collect()
    }

    /// The runtime a bot's primary or backup `name` runs on, as
    /// `runtime::resolve_listed` picks it: that runtime, else one of
    /// template `name`, a working one first.
    pub fn resolve(&self, name: &str) -> Option<&Account> {
        self.resolve_without(name, None)
    }

    /// [`Routing::resolve`], with runtime `out` counted as down.
    fn resolve_without(&self, name: &str, out: Option<&str>) -> Option<&Account> {
        if let Some(a) = self.account(name) {
            return Some(a);
        }
        let ok = |a: &&Account| a.healthy && Some(a.name.as_str()) != out;
        let of = || self.accounts.iter().filter(|a| a.agent == name);
        of().find(ok).or_else(|| of().next())
    }

    /// Whether `a` works, with runtime `out` counted as down.
    fn works(a: &Account, out: Option<&str>) -> bool {
        a.healthy && Some(a.name.as_str()) != out
    }

    /// Where bot `b` runs now, with runtime `out` counted as down.
    fn live_without<'a>(&'a self, b: &BotRoute, out: Option<&str>) -> Live<'a> {
        let works = |a: &Account| {
            Self::works(a, out) && a.available(b.with_for(a).and_then(|u| u.model.as_deref()))
        };
        let primary = self.resolve_without(&b.primary, out);
        if let Some(p) = primary.filter(|p| works(p)) {
            return Live::Primary(p);
        }
        let backup_rt = b
            .backup
            .as_deref()
            .and_then(|n| self.resolve_without(n, out));
        if let Some(k) = backup_rt.filter(|a| works(a)) {
            return match primary {
                Some(p) => Live::Backup(p, k),
                None => Live::Primary(k),
            };
        }
        let primary_name = primary.map(|p| p.name.as_str());
        let backup_name = backup_rt.map(|k| k.name.as_str());
        let mut hop = 0usize;
        for u in &b.uses {
            let provider = u.provider();
            let fit: Vec<&Account> = self
                .accounts
                .iter()
                .filter(|a| {
                    Some(a.name.as_str()) != primary_name
                        && Some(a.name.as_str()) != backup_name
                        && u.targets(&a.name, &a.harness)
                        && provider.is_none_or(|p| a.providers.iter().any(|(id, _)| id == p.id))
                })
                .collect();
            if fit.is_empty() {
                continue;
            }
            hop += 1;
            if let Some(a) = fit.into_iter().find(|a| {
                Self::works(a, out)
                    && a.available(u.model.as_deref())
                    && provider.is_none_or(|p| !a.provider_out(p.id))
            }) {
                return match primary {
                    Some(p) => Live::Fallback(p, a, hop),
                    None => Live::Primary(a),
                };
            }
        }
        Live::Waiting(primary)
    }

    /// Where bot `b` runs now.
    pub fn live(&self, b: &BotRoute) -> Live<'_> {
        self.live_without(b, None)
    }

    /// Whether any working runtime (other than `out`) is of `harness`.
    fn tool_works(&self, entry: &Use, out: Option<&str>) -> bool {
        self.accounts.iter().any(|a| {
            entry.targets(&a.name, &a.harness)
                && Self::works(a, out)
                && a.available(entry.model.as_deref())
        })
    }

    /// The index of the `use` entry a task route runs on now (the first
    /// whose provider has a working runtime), with runtime `out` down.
    pub fn task_live(&self, t: &TaskRoute, out: Option<&str>) -> Option<usize> {
        t.uses.iter().position(|u| self.tool_works(u, out))
    }

    /// Bots whose primary is runtime `name` (resolved), for Remove.
    pub fn primary_of(&self, name: &str) -> Vec<String> {
        self.bots
            .iter()
            .filter(|b| self.resolve(&b.primary).is_some_and(|a| a.name == name))
            .map(|b| b.name.clone())
            .collect()
    }

    /// Whether anything runs on runtime `name` of `harness`: a bot
    /// (primary or backup, by name or resolved, or some of its runs) or a
    /// task route of its provider. It holds for a runtime the report does not list yet (a
    /// login that just passed).
    pub fn used(&self, name: &str, harness: &str) -> bool {
        self.bots.iter().any(|b| {
            [Some(b.primary.as_str()), b.backup.as_deref()]
                .into_iter()
                .flatten()
                .any(|n| n == name || self.resolve(n).is_some_and(|r| r.name == name))
                || b.uses.iter().any(|u| u.targets(name, harness))
        }) || self.run_uses.iter().any(|u| u.targets(name, harness))
            || self
                .tasks
                .iter()
                .any(|t| t.uses.iter().any(|u| u.targets(name, harness)))
    }

    /// What changes when runtime `name` is down, against the same state
    /// with it working (a card goes out once it is down already); paused
    /// bots run nothing and are left out. `me` comes first in each list.
    pub fn effect(&self, name: &str, me: Option<&str>) -> Effect {
        let mut up = self.clone();
        if let Some(a) = up.accounts.iter_mut().find(|a| a.name == name) {
            a.healthy = true;
            a.state = crate::runtime::OK.into();
        }
        up.effect_from(name, me)
    }

    fn effect_from(&self, name: &str, me: Option<&str>) -> Effect {
        let mut e = Effect::default();
        let mut bots: Vec<&BotRoute> = self.bots.iter().filter(|b| !b.paused).collect();
        bots.sort_by_key(|b| Some(b.name.as_str()) != me);
        for b in bots {
            let now = self.live_without(b, None);
            let after = self.live_without(b, Some(name));
            if now == after {
                continue;
            }
            let on_it = match now {
                Live::Primary(a) | Live::Backup(_, a) | Live::Fallback(_, a, _) => a.name == name,
                Live::Waiting(_) => false,
            };
            if !on_it {
                continue;
            }
            match after {
                Live::Primary(a) | Live::Backup(_, a) | Live::Fallback(_, a, _) => {
                    let to = a.name.clone();
                    match e.moved.iter_mut().find(|(t, _)| *t == to) {
                        Some((_, l)) => l.push(b.name.clone()),
                        None => e.moved.push((to, vec![b.name.clone()])),
                    }
                }
                Live::Waiting(_) => e.waiting.push(b.name.clone()),
            }
        }
        let (mut moved, mut waited) = (None, 0);
        let mut affected = 0;
        for t in &self.tasks {
            let now = self.task_live(t, None);
            let after = self.task_live(t, Some(name));
            if now == after {
                continue;
            }
            affected += 1;
            match after {
                Some(i) => moved = Some(t.uses[i].harness.clone()),
                None => waited += 1,
            }
        }
        e.tasks = match (affected, moved, waited) {
            (0, _, _) => TaskEffect::None,
            (n, _, w) if w == n => TaskEffect::Wait,
            (_, Some(h), 0) => TaskEffect::Move(h),
            _ => TaskEffect::Some,
        };
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rule::Match;
    use serde_json::json;

    pub(crate) fn bot(name: &str, primary: &str, backup: Option<&str>) -> crate::bot::Bot {
        let mut b: crate::bot::Bot = serde_json::from_value(json!({
            "id": 1, "name": name, "agent": primary, "identity": "",
            "conduct": "", "notes": "", "nudge_after_seconds": 0,
            "state": "active", "session_agent": null, "session_id": null, "resume_count": 0,
            "failures": 0, "created_at": "", "updated_at": ""}))
        .unwrap();
        b.backup = backup.map(String::from);
        b
    }

    fn rule(id: i64, m: &[&str], uses: &str) -> Rule {
        let mut matcher = Match::default();
        for p in m {
            matcher.set(p).unwrap();
        }
        Rule {
            id,
            matcher,
            uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
            priority: 0,
            created_at: String::new(),
            owner: None,
        }
    }

    fn view(states: &[(&str, &str, &str)]) -> Value {
        let list: Vec<Value> = states
            .iter()
            .map(|(n, agent, s)| {
                let harness = if *agent == "codex" {
                    "codex"
                } else {
                    "claude-code"
                };
                json!({"name": n, "harness": harness, "agent": agent, "state": s,
                       "healthy": *s == "ok", "in_use": 0})
            })
            .collect();
        json!({"managed": true, "runtimes": list, "report_age_seconds": 3, "stale": false})
    }

    #[test]
    fn display_names_read_as_people_say_them() {
        assert_eq!(display("claude-1"), "Claude 1");
        assert_eq!(display("codex-12"), "Codex 12");
        assert_eq!(display("work"), "work");
        assert_eq!(display("my-box"), "my-box");
        assert_eq!(tool_name("claude-code"), "Claude");
    }

    #[test]
    fn routes_read_rules_by_shape() {
        let rules = [
            rule(1, &[], "claude-code"),
            rule(2, &["label=tiktape"], "claude-code:opus:high codex"),
            rule(3, &["bot=rake"], "codex:gpt-5:high"),
            rule(4, &["repo=axe"], "codex"),
            rule(5, &["label=a", "workload=feature"], "codex"),
        ];
        let r = Routing::build(
            &view(&[("claude-1", "claude", "ok")]),
            &[
                bot("tn-cos", "claude", None),
                bot("rake", "codex-1", Some("claude-1")),
            ],
            &rules,
        );
        assert_eq!(r.tasks.len(), 2);
        assert_eq!(r.tasks[1].label.as_deref(), Some("tiktape"));
        assert_eq!(r.other_rules, 2);
        assert_eq!(
            r.bots[1].with.as_ref().unwrap().model.as_deref(),
            Some("gpt-5")
        );
        assert!(r.bots[0].with.is_none());
        // No rule at all: tasks run on the default harness.
        let r = Routing::build(&view(&[]), &[], &[]);
        assert_eq!(r.tasks[0].uses[0].harness, "claude-code");
    }

    /// A bot's own rule (task 3422) is listed with its owner, apart from
    /// the owner's routes and the count of other shapes.
    #[test]
    fn bot_rules_are_listed_with_their_owner() {
        let mut mine = rule(
            7,
            &["owner=bot:axe-os", "label=writing"],
            "antigravity:gemini-4-neon-medium claude-code",
        );
        mine.owner = Some("bot:axe-os".into());
        let rules = [rule(1, &[], "claude-code"), mine];
        let r = Routing::build(&view(&[("claude-1", "claude", "ok")]), &[], &rules);
        assert_eq!(r.other_rules, 0);
        assert_eq!(r.tasks.len(), 1);
        assert_eq!(r.bot_rules.len(), 1);
        assert_eq!(r.bot_rules[0].owner, "bot:axe-os");
        assert_eq!(r.bot_rules[0].matcher, "label=writing,owner=bot:axe-os");
        let text = crate::runtime_views::routing_text(
            &r,
            None,
            &crate::runtime_views::Clock::new("UTC", 0),
        );
        assert!(
            text.contains("#7 bot:axe-os   label=writing,owner=bot:axe-os · Antigravity"),
            "{text}"
        );
    }

    #[test]
    fn effects_say_who_moves_and_who_waits() {
        let v = view(&[("claude-1", "claude", "ok"), ("codex-1", "codex", "ok")]);
        let bots = [
            bot("tn-cos", "claude", Some("codex-1")),
            bot("axe-os", "claude", None),
            bot("tt", "claude", None),
            bot("rake", "codex-1", None),
        ];
        let r = Routing::build(&v, &bots, &[rule(1, &[], "claude-code")]);
        let e = r.effect("claude-1", Some("tn-cos"));
        assert_eq!(
            e.moved,
            vec![("codex-1".to_string(), vec!["tn-cos".to_string()])]
        );
        assert_eq!(e.waiting, ["axe-os", "tt"]);
        assert_eq!(e.tasks, TaskEffect::Wait);
        // The same once Claude 1 is out (what its card says).
        let out = view(&[
            ("claude-1", "claude", "limited"),
            ("codex-1", "codex", "ok"),
        ]);
        let down = Routing::build(&out, &bots, &[rule(1, &[], "claude-code")]);
        assert_eq!(down.effect("claude-1", Some("tn-cos")), e);
        // Codex out: only rake waits; tasks never used it.
        let e = r.effect("codex-1", None);
        assert_eq!(
            (e.waiting.as_slice(), &e.tasks),
            (&["rake".to_string()][..], &TaskEffect::None)
        );
        // A fallback in the task route: tasks move on.
        let r = Routing::build(&v, &bots, &[rule(1, &[], "claude-code codex")]);
        assert_eq!(
            r.effect("claude-1", None).tasks,
            TaskEffect::Move("codex".into())
        );
        // A second Claude runtime takes the template's bots, and the tasks
        // never stop.
        let v = view(&[("claude-1", "claude", "ok"), ("claude-2", "claude", "ok")]);
        let r = Routing::build(&v, &bots[1..2], &[]);
        let e = r.effect("claude-1", None);
        assert_eq!(
            e.moved,
            vec![("claude-2".to_string(), vec!["axe-os".to_string()])]
        );
        assert!(!e.waits(), "{e:?}");
    }

    #[test]
    fn live_routing_follows_health() {
        let v = view(&[
            ("claude-1", "claude", "limited"),
            ("codex-1", "codex", "ok"),
        ]);
        let r = Routing::build(
            &v,
            &[
                bot("a", "claude", Some("codex-1")),
                bot("b", "claude", None),
            ],
            &[rule(1, &[], "claude-code codex")],
        );
        assert!(
            matches!(r.live(&r.bots[0]), Live::Backup(p, k) if p.name == "claude-1" && k.name == "codex-1")
        );
        assert!(matches!(r.live(&r.bots[1]), Live::Waiting(Some(p)) if p.name == "claude-1"));
        assert_eq!(r.task_live(&r.tasks[0], None), Some(1));
        assert_eq!(r.primary_of("claude-1"), ["a", "b"]);
        assert!(r.used("codex-1", "codex"));
        assert!(r.used("claude-9", "claude-code"), "tasks run on Claude");
    }

    #[test]
    fn a_runtime_only_a_channel_rule_names_is_used() {
        let v = view(&[("claude-1", "claude", "ok"), ("codex-1", "codex", "ok")]);
        let bots = [bot("a", "claude-1", None)];
        let mut own = rule(1, &["bot=a"], "claude-code");
        own.uses = vec![crate::rule::Use::rule_entry("claude-1")];
        let mut channel = rule(2, &["bot=a", "channel=telegram"], "codex");
        channel.uses = vec![crate::rule::Use::rule_entry("codex-1")];
        assert!(!Routing::build(&v, &bots, std::slice::from_ref(&own)).used("codex-1", "codex"));
        assert!(Routing::build(&v, &bots, &[own, channel]).used("codex-1", "codex"));
    }

    #[test]
    fn bot_busy_and_recovery_candidates_filter_by_health_and_staleness() {
        let mut busy_bot = bot("cos", "claude-1", Some("codex-1"));
        busy_bot.live_run = Some(42);
        let idle_bot = bot("other", "claude-1", None);
        let v = view(&[
            ("claude-1", "claude", "limited"),
            ("codex-1", "codex", "ok"),
            ("codex-2", "codex", "ok"),
            ("agy-1", "antigravity", "needs_login"),
        ]);
        let r = Routing::build(&v, &[busy_bot, idle_bot], &[]);
        assert!(r.bot("cos").unwrap().busy);
        assert!(!r.bot("other").unwrap().busy);
        // Primary candidates: all healthy runtimes != primary (codex-1 and codex-2).
        let pri: Vec<&str> = r
            .recovery_candidates("cos", false)
            .into_iter()
            .map(|a| a.name.as_str())
            .collect();
        assert_eq!(pri, ["codex-1", "codex-2"]);
        // Backup candidates: excludes primary AND current backup (codex-1) AND unhealthy (agy-1).
        let bak: Vec<&str> = r
            .recovery_candidates("cos", true)
            .into_iter()
            .map(|a| a.name.as_str())
            .collect();
        assert_eq!(bak, ["codex-2"]);
        // Stale report blocks all recovery candidates.
        let mut stale = r.clone();
        stale.stale = true;
        assert!(stale.recovery_candidates("cos", false).is_empty());
        assert!(stale.recovery_candidates("cos", true).is_empty());
    }

    #[test]
    fn bot_owned_self_rule_populates_bot_route_without_duplicating_bot_rules() {
        let v = view(&[("claude-1", "claude", "ok"), ("codex-1", "codex", "ok")]);
        let mut self_rule = rule(1, &["bot=cos"], "claude-code:sonnet:low");
        self_rule.owner = Some("bot:cos".into());
        let mut task_rule = rule(2, &["owner=bot:cos", "label=ops"], "codex");
        task_rule.owner = Some("bot:cos".into());
        let r = Routing::build(&v, &[bot("cos", "claude-1", None)], &[self_rule, task_rule]);
        let cos = r.bot("cos").unwrap();
        let with = cos
            .with
            .as_ref()
            .expect("bot-owned bot=cos sets BotRoute.with");
        assert_eq!(with.model.as_deref(), Some("sonnet"));
        assert_eq!(with.effort.as_deref(), Some("low"));
        // Only the task-work rule appears under bot_rules; bare bot=cos is not duplicated.
        assert_eq!(r.bot_rules.len(), 1, "{:?}", r.bot_rules);
        assert_eq!(r.bot_rules[0].id, 2);
        assert_eq!(r.other_rules, 0);
    }

    #[test]
    fn multi_hop_rule_fallback_live_effect_used_and_with() {
        let mut matcher = crate::rule::Match::default();
        matcher.set("bot=cos").unwrap();
        let multi = Rule {
            id: 1,
            matcher,
            uses: vec![
                Use::rule_entry("claude-1:opus:medium"),
                Use::rule_entry("codex-1:gpt-5.4:medium"),
                Use::rule_entry("antigravity-1:neon:medium"),
            ],
            priority: 0,
            owner: None,
            created_at: String::new(),
        };
        let b = bot("cos", "claude-1", None);

        // All healthy: Primary(claude-1), with = opus/medium, all 3 marked used, effect steps to codex-1.
        let v_all = view(&[
            ("claude-1", "claude", "ok"),
            ("codex-1", "codex", "ok"),
            ("antigravity-1", "antigravity", "ok"),
        ]);
        let r = Routing::build(
            &v_all,
            std::slice::from_ref(&b),
            std::slice::from_ref(&multi),
        );
        let cos = r.bot("cos").unwrap();
        assert!(matches!(r.live(cos), Live::Primary(a) if a.name == "claude-1"));
        assert_eq!(
            cos.with.as_ref().and_then(|u| u.model.as_deref()),
            Some("opus")
        );
        assert!(r.used("codex-1", "codex"));
        assert!(r.used("antigravity-1", "antigravity"));
        assert_eq!(
            r.effect("claude-1", None).moved,
            vec![("codex-1".into(), vec!["cos".into()])]
        );

        // Primary down: Fallback(claude-1, codex-1, 1), with = gpt-5.4, effect on codex-1 moves to antigravity-1.
        let v_hop1 = view(&[
            ("claude-1", "claude", "limited"),
            ("codex-1", "codex", "ok"),
            ("antigravity-1", "antigravity", "ok"),
        ]);
        let r1 = Routing::build(
            &v_hop1,
            std::slice::from_ref(&b),
            std::slice::from_ref(&multi),
        );
        let cos1 = r1.bot("cos").unwrap();
        assert!(matches!(
            r1.live(cos1),
            Live::Fallback(p, a, 1) if p.name == "claude-1" && a.name == "codex-1"
        ));
        assert_eq!(
            cos1.with.as_ref().and_then(|u| u.model.as_deref()),
            Some("gpt-5.4")
        );
        assert_eq!(
            r1.effect("codex-1", None).moved,
            vec![("antigravity-1".into(), vec!["cos".into()])]
        );

        // Primary + hop 1 down: Fallback(claude-1, antigravity-1, 2), with = neon, effect on antigravity-1 waits.
        let v_hop2 = view(&[
            ("claude-1", "claude", "limited"),
            ("codex-1", "codex", "limited"),
            ("antigravity-1", "antigravity", "ok"),
        ]);
        let r2 = Routing::build(&v_hop2, &[b], &[multi]);
        let cos2 = r2.bot("cos").unwrap();
        assert!(matches!(
            r2.live(cos2),
            Live::Fallback(p, a, 2) if p.name == "claude-1" && a.name == "antigravity-1"
        ));
        assert_eq!(
            cos2.with.as_ref().and_then(|u| u.model.as_deref()),
            Some("neon")
        );
        assert_eq!(r2.effect("antigravity-1", None).waiting, vec!["cos"]);
    }
}
