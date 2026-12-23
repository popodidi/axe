//! Selection rules: server rows that pick where a run goes, on which
//! runtime, with which model and effort. A rule matches a task or bot on any
//! of workload, repo, goal, label, bot, owner and channel (a bot run's:
//! `axe_chat`, `telegram` or `background`; none set: the default) and
//! holds an ordered `use` list; the most specific matching rule wins, then
//! the higher priority, then the newer rule. Its list resolves to ordered
//! (node, runtime) tuples ([`crate::placement`]): an entry `node/runtime` is
//! one tuple, a bare `harness` (or runtime name) every such runtime on the
//! subject's allowed nodes. The first usable tuple runs it. Every edit is a
//! row in `rule_events`.
//!
//! A rule has an owner (`rules.owner`): none is the human owner's (every
//! rule from before v49, and any the owner adds); `bot:<name>` is a rule a
//! bot added for its own area ([`check_bot_rule`]). A bot adds rules for its
//! own area (`bot=<name>` or `owner=bot:<name>`) and removes any rule confined
//! to its own area ([`in_bot_area`], including owner-created ones); the owner
//! adds and removes any. Ownership changes nothing in selection: a bot rule
//! competes with the owner's by specificity, then priority, then age, like any
//! other.
use crate::db::{self, Actor};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fmt;
use std::str::FromStr;

/// `rule_events.rule_id` is not a foreign key: a removed rule keeps its history.
/// The one `import` event (no rule id) marks the one-time config import.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS rules (
 id INTEGER PRIMARY KEY, matcher TEXT NOT NULL, uses TEXT NOT NULL,
 priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, owner TEXT
);
CREATE TABLE IF NOT EXISTS rule_events (
 id INTEGER PRIMARY KEY, rule_id INTEGER, at TEXT NOT NULL, actor TEXT NOT NULL,
 session TEXT, kind TEXT NOT NULL, body TEXT NOT NULL
);";

/// v49: `rules.owner` (nullable: every existing rule stays the human
/// owner's), so a v49 database lowered to 48 still opens with that binary
/// (which inserts no owner: its rules are the owner's).
pub(crate) fn migrate_owner(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('rules') WHERE name='owner')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE rules ADD COLUMN owner TEXT")?;
    }
    Ok(())
}

/// The values of match key `channel`: where a bot run's context lives
/// (`bot_contexts.channel`, [`crate::bot_context::parse_key`]).
pub const CHANNELS: [&str; 3] = [
    crate::messaging::CHANNEL,
    crate::channels::TELEGRAM,
    crate::bot_context::BACKGROUND,
];

/// Errors unless `c` is one of [`CHANNELS`].
pub fn check_channel(c: &str) -> Result<()> {
    if !CHANNELS.contains(&c) {
        bail!("channel {c:?}: expected {}", CHANNELS.join(", "));
    }
    Ok(())
}

/// The match keys a bot's own rule may set besides `owner=bot:<itself>`.
pub const BOT_RULE_KEYS: [&str; 3] = ["label", "workload", "repo"];

/// Whether match `m` is confined strictly to bot `owner` (`bot:<name>`)'s own
/// area: either its own bot runs (`bot=<name>`, on any or one `channel=`, no
/// `owner=`) or its own task
/// work (`owner=bot:<name>`, no `bot=`). Setting both together is vacuous and
/// rejected; `--default`, bare `label=`/`repo=`/`workload=`/`goal=`/`channel=`, and rules
/// naming another bot are outside its area.
pub fn in_bot_area(owner: &str, m: &Match) -> bool {
    let Some(bot_name) = owner.strip_prefix("bot:").filter(|n| !n.is_empty()) else {
        return false;
    };
    let own_bot = m.bot.as_deref() == Some(bot_name) && m.owner.is_none();
    let own_work = m.owner.as_deref() == Some(owner) && m.bot.is_none();
    own_bot || own_work
}

/// Why bot `owner` (`bot:<name>`) may not add rule `r`: its match must name
/// either `bot=<name>`, alone or with `channel=` (its own runs), or
/// `owner=<owner>` plus
/// only [`BOT_RULE_KEYS`] (so a bot rule never reaches another principal's
/// work, another bot, or every task as the default rule does). `None`: it may.
pub fn check_bot_rule(owner: &str, r: &NewRule) -> Option<String> {
    let m = &r.matcher;
    let bot_name = owner.strip_prefix("bot:").filter(|n| !n.is_empty());
    if let Some(name) = bot_name {
        if m.bot.as_deref() == Some(name) && m.owner.is_none() {
            let other: Vec<&str> = m
                .keys()
                .iter()
                .filter(|(k, v)| v.is_some() && *k != "bot" && *k != "channel")
                .map(|(k, _)| *k)
                .collect();
            if !other.is_empty() {
                return Some(format!(
                    "a bot's own model/effort rule matches only bot={name}, alone or with channel=: not {}",
                    other.join(", ")
                ));
            }
            return None;
        }
    }
    if m.owner.as_deref() == Some(owner) && m.bot.is_none() {
        let other: Vec<&str> = m
            .keys()
            .iter()
            .filter(|(k, v)| v.is_some() && *k != "owner" && !BOT_RULE_KEYS.contains(k))
            .map(|(k, _)| *k)
            .collect();
        if !other.is_empty() {
            return Some(format!(
                "a bot's rule matches owner={owner} plus only {}: not {}",
                BOT_RULE_KEYS.join(", "),
                other.join(", ")
            ));
        }
        return None;
    }
    let self_bot = bot_name
        .map(|n| format!(" or --match bot={n}"))
        .unwrap_or_default();
    Some(format!(
        "a bot's rule must match its own area: add --match owner={owner}{self_bot} (got match {m})"
    ))
}

/// What a rule matches. Every set key must hold; none set is the default rule.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Match {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workload: Option<String>,
    /// One of the task's (or bot's) repos.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    /// One of the task's (or bot's) labels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// A bot's runs. Only rules with `bot` or `channel` set apply to bots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// The channel of a bot run's context, one of [`CHANNELS`]. With no
    /// `bot`, every bot's runs there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
}

impl Match {
    fn keys(&self) -> [(&'static str, Option<&String>); 7] {
        [
            ("workload", self.workload.as_ref()),
            ("repo", self.repo.as_ref()),
            ("goal", self.goal.as_ref()),
            ("label", self.label.as_ref()),
            ("bot", self.bot.as_ref()),
            ("owner", self.owner.as_ref()),
            ("channel", self.channel.as_ref()),
        ]
    }

    /// The bot of a rule for one bot's runs and nothing else: `bot=<name>`,
    /// alone or with `channel=`.
    pub fn bot_only(&self) -> Option<&str> {
        let keys = 1 + usize::from(self.channel.is_some());
        self.bot.as_deref().filter(|_| self.specificity() == keys)
    }

    /// Number of keys set: more is more specific.
    pub fn specificity(&self) -> usize {
        self.keys().iter().filter(|(_, v)| v.is_some()).count()
    }

    /// Sets one `key=value` pair; a key may be given once.
    pub fn set(&mut self, pair: &str) -> Result<()> {
        let (key, value) = pair
            .split_once('=')
            .with_context(|| format!("match {pair:?}: expected key=value"))?;
        let slot = match key {
            "workload" => &mut self.workload,
            "repo" => &mut self.repo,
            "goal" => &mut self.goal,
            "label" => &mut self.label,
            "bot" => &mut self.bot,
            "owner" => &mut self.owner,
            "channel" => &mut self.channel,
            "node" | "node-label" | "node_label" => bail!(
                "match key {key:?} was removed: name the node in the use entry instead (--use <node>/<runtime>)"
            ),
            _ => bail!("match key {key:?}: expected workload, repo, goal, label, bot, owner or channel"),
        };
        if slot.is_some() {
            bail!("match key {key:?} given twice");
        }
        *slot = Some(value.to_string());
        Ok(())
    }

    pub fn validate(&self) -> Result<()> {
        if let Some(w) = &self.workload {
            db::validate_workload(w)?;
        }
        for (kind, v) in [
            ("repo", &self.repo),
            ("goal", &self.goal),
            ("label", &self.label),
            ("bot", &self.bot),
        ] {
            if let Some(v) = v {
                db::validate_name(kind, v)?;
            }
        }
        if let Some(o) = &self.owner {
            db::validate_owner(o)?;
            if o == "none" {
                bail!("match owner: \"none\" is not an owner");
            }
        }
        if let Some(c) = &self.channel {
            check_channel(c).context("match")?;
            // A task has no channel, a bot run none of these: it would
            // never match.
            for (k, v) in [
                ("workload", &self.workload),
                ("goal", &self.goal),
                ("label", &self.label),
                ("owner", &self.owner),
            ] {
                if v.is_some() {
                    bail!("match channel={c} is for bot runs, which have no {k}: use it alone or with bot= or repo=");
                }
            }
        }
        Ok(())
    }

    pub fn matches(&self, s: &Subject) -> bool {
        let eq = |want: &Option<String>, have: &Option<String>| {
            want.as_ref().is_none_or(|w| have.as_ref() == Some(w))
        };
        let within =
            |want: &Option<String>, have: &[String]| want.as_ref().is_none_or(|w| have.contains(w));
        eq(&self.workload, &s.workload)
            && within(&self.repo, &s.repos)
            && eq(&self.goal, &s.goal)
            && within(&self.label, &s.labels)
            && eq(&self.bot, &s.bot)
            && eq(&self.owner, &s.owner)
            && eq(&self.channel, &s.channel)
    }
}

impl fmt::Display for Match {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let set: Vec<String> = self
            .keys()
            .iter()
            .filter_map(|(k, v)| v.map(|v| format!("{k}={v}")))
            .collect();
        if set.is_empty() {
            f.write_str("default")
        } else {
            f.write_str(&set.join(","))
        }
    }
}

/// One `use` entry: `[node/]target[:model[:effort]]`; an empty part is the
/// harness's own default. `node/runtime` is one (node, runtime) tuple; a
/// bare target stands for every runtime it names on the subject's allowed
/// nodes, in allowed-node order ([`crate::placement`]). A model may name
/// its provider, `provider/model` (`deepseek/deepseek-flash`, a
/// [`crate::provider`] row): the entry then runs only on a runtime holding
/// a working login for that provider ([`Use::fits`]).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Use {
    /// The node of a tuple entry (its id, as `axe node list` shows it);
    /// `None`: every allowed node. Never sent to a node: the server
    /// projects a list onto the asking node first
    /// ([`crate::runtime_config::Layers::of_task_on`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// A harness or, on a stored rule, an exact runtime name (or the agent
    /// template a runtime runs, `claude`). Keep the wire key: older nodes
    /// skip a name they do not serve.
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// A model or effort value: passed as one argument, never through a shell.
pub(crate) fn check_param(kind: &str, v: &str) -> Result<()> {
    let ok = !v.is_empty()
        && v.len() <= 64
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-[]/~".contains(c));
    if !ok {
        bail!("invalid {kind} {v:?}: use letters, digits and . _ - [ ] / ~, at most 64 characters");
    }
    Ok(())
}

impl Use {
    /// Split a rule entry before the server knows the runtime's harness.
    /// Other use layers still require a harness in FromStr.
    pub fn rule_entry(s: &str) -> Self {
        let mut parts = s.splitn(3, ':');
        let head = parts.next().unwrap_or_default();
        let (node, harness) = match head.split_once('/') {
            Some((n, h)) => (Some(n.to_string()), h.to_string()),
            None => (None, head.to_string()),
        };
        let part = |p: Option<&str>| p.filter(|p| !p.is_empty()).map(String::from);
        Self {
            node,
            harness,
            model: part(parts.next()),
            effort: part(parts.next()),
        }
    }

    /// Whether it names a node (`node/runtime`, an explicit tuple).
    pub fn is_tuple(&self) -> bool {
        self.node.is_some()
    }

    /// The same entry on node `node` (`None`: on every allowed node).
    pub fn on_node(&self, node: Option<&str>) -> Self {
        Self {
            node: node.map(String::from),
            ..self.clone()
        }
    }

    /// Whether it names a runtime (or an agent template) rather than a
    /// harness: a pick of one runtime, whose model and effort, when it
    /// sets neither, come from the list's first entry for its harness
    /// ([`crate::runtime_config::RuntimeConfig::with`]).
    pub fn names_runtime(&self) -> bool {
        !crate::harness::known(&self.harness)
    }

    /// Harness names always retain their original meaning, even if a
    /// runtime has the same name.
    pub fn targets(&self, name: &str, harness: &str) -> bool {
        self.harness == harness || (self.harness == name && !crate::harness::known(name))
    }

    /// Once selected, CLI arguments and model handling use the actual harness.
    pub fn on_harness(&self, harness: &str) -> Self {
        Self {
            node: None,
            harness: harness.into(),
            model: self.model.clone(),
            effort: self.effort.clone(),
        }
    }

    fn checked_on(&self, runtimes: &[Value]) -> Result<Self> {
        if let Some(n) = &self.node {
            check_node_part(n)?;
        }
        if crate::harness::known(&self.harness) {
            return Ok(self.checked()?.on_node(self.node.as_deref()));
        }
        // A tuple's runtime is checked on its node when that node reported
        // runtimes (`node` on each listed runtime), else on every node.
        let on_node = |r: &&Value| {
            self.node.as_deref().is_none_or(|n| {
                r["node"]
                    .as_str()
                    .is_none_or(|rn| crate::node_bind::dispatcher_of(rn).unwrap_or(rn) == n)
            })
        };
        let mut harnesses = runtimes
            .iter()
            .filter(on_node)
            .filter(|r| {
                (r["name"] == self.harness || r["agent"] == self.harness) && r["pending"] != true
            })
            .filter_map(|r| r["harness"].as_str());
        let harness = harnesses.next().with_context(|| match &self.node {
            Some(n) => format!(
                "node {n} has no runtime {:?} (see axe runtimes list)",
                self.harness
            ),
            None => format!(
                "unknown harness or runtime {:?} (see axe runtimes list)",
                self.harness
            ),
        })?;
        if harnesses.any(|h| h != harness) {
            bail!("runtime {:?} has different harnesses across nodes; scope the rule to an owner or bot", self.harness);
        }
        let mut checked = self.on_harness(harness).checked()?;
        checked.harness.clone_from(&self.harness);
        checked.node.clone_from(&self.node);
        Ok(checked)
    }

    /// This entry as it is saved: an Antigravity model as the slug `agy`
    /// takes ([`crate::antigravity::normalize`]), then [`Use::validate`].
    /// Errors when the harness's CLI would reject the selection.
    pub fn checked(&self) -> Result<Use> {
        let mut u = self.clone();
        if u.harness == "antigravity" {
            (u.model, u.effort) =
                crate::antigravity::normalize(u.model.as_deref(), u.effort.as_deref())
                    .with_context(|| format!("use {self}"))?;
        }
        u.validate()?;
        Ok(u)
    }

    pub fn validate(&self) -> Result<()> {
        if !crate::harness::known(&self.harness) {
            bail!(
                "unknown harness {:?} (expected one of {})",
                self.harness,
                crate::harness::names()
            );
        }
        if let Some(m) = &self.model {
            check_param("model", m)?;
        }
        if let Some(e) = &self.effort {
            check_param("effort", e)?;
        }
        let h = crate::harness::get(&self.harness).expect("a known harness");
        match (self.provider(), &self.model) {
            (Some(p), _) if !h.takes_provider(p) => {
                let of: Vec<&str> = crate::provider::of_harness(h.name)
                    .filter(|p| h.takes_provider(p))
                    .map(|p| p.id)
                    .collect();
                match of.as_slice() {
                    [] => bail!("{} takes no provider/model", self.harness),
                    of => bail!(
                        "{} takes no provider {:?} (expected one of {})",
                        self.harness,
                        p.id,
                        of.join(", ")
                    ),
                }
            }
            (None, Some(m)) if h.accumulates() => bail!(
                "model {m:?}: {} runs provider/model (provider one of {})",
                self.harness,
                crate::provider::of_harness(h.name)
                    .map(|p| p.id)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            _ => Ok(()),
        }
    }

    /// The provider the model names: a provider-table id before its first
    /// `/` (`deepseek/deepseek-flash`). `None`: the harness's own provider.
    pub fn provider(&self) -> Option<&'static crate::provider::Provider> {
        let (id, _) = self.model.as_deref()?.split_once('/')?;
        crate::provider::get(id)
    }

    /// Whether a runtime of this entry's harness holding key logins for
    /// `providers` (`Runtime::providers`) runs this entry, health aside:
    /// - a `provider/model` entry needs that provider's login;
    /// - on a harness that takes Anthropic by its own logins or one
    ///   provider's key (Claude), an entry naming no provider needs an
    ///   Anthropic login: a runtime on a provider key would otherwise take
    ///   `opus` work on another provider's model;
    /// - otherwise any runtime of the harness.
    pub fn fits(&self, harness: &str, providers: &[&str]) -> bool {
        self.fits_runtime("", harness, providers)
    }

    /// [`Use::fits`] for runtime `name`; an entry naming that runtime with
    /// no model fits it whatever its logins (it runs the runtime's own
    /// default model, [`crate::runtime_config::RuntimeConfig::entry_on`]).
    pub fn fits_runtime(&self, name: &str, harness: &str, providers: &[&str]) -> bool {
        if !self.targets(name, harness) {
            return false;
        }
        if self.harness == name && self.names_runtime() && self.model.is_none() {
            return true;
        }
        match self.provider() {
            Some(p) => providers.contains(&p.id),
            None => {
                !matches!(
                    crate::harness::get(harness).map(|h| h.providers),
                    Some(crate::harness::Providers::Fixed(_, Some(_)))
                ) || providers.is_empty()
            }
        }
    }

    /// The model as the harness's CLI takes it: a harness that takes the
    /// provider table runs `provider/model` as written; any other drops the
    /// provider (Claude Code on DeepSeek's endpoint runs `deepseek-flash`).
    pub fn cli_model(&self) -> Option<String> {
        let m = self.model.as_deref()?;
        let table = crate::harness::get(&self.harness).is_some_and(|h| h.accumulates());
        match (self.provider(), m.split_once('/')) {
            (Some(_), Some((_, model))) if !table => Some(model.to_string()),
            _ => Some(m.to_string()),
        }
    }

    /// Arguments that pass this entry's model and effort to its harness's
    /// CLI: both together through the row's `model_effort_args` when it has
    /// one (OpenCode `-m provider/model#effort`), else each on its own.
    pub fn args(&self) -> Vec<String> {
        let mut out = Vec::new();
        let Some(h) = crate::harness::get(&self.harness) else {
            return out;
        };
        let model = self.cli_model();
        if let (Some(m), Some(e), false) = (&model, &self.effort, h.model_effort_args.is_empty()) {
            let args = crate::harness::fill(h.model_effort_args, "model", m);
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            return crate::harness::fill(&args, "effort", e);
        }
        if let Some(m) = &model {
            out.extend(crate::harness::fill(h.model_args, "model", m));
        }
        if let Some(e) = &self.effort {
            out.extend(crate::harness::fill(h.effort_args, "effort", e));
        }
        out
    }
}

impl FromStr for Use {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        let mut u = Self::rule_entry(s);
        if let Some(n) = &u.node {
            check_node_part(n).with_context(|| format!("use {s:?}"))?;
            // A tuple names a runtime (checked against its node when saved)
            // or a harness.
            if u.names_runtime() {
                check_runtime_part(&u).with_context(|| format!("use {s:?}"))?;
                return Ok(u);
            }
        }
        // Best effort here, as stored lists are read back through this too;
        // writes go through [`Use::checked`], which rejects.
        if let Ok(checked) = u.checked() {
            u = checked.on_node(u.node.as_deref());
        }
        u.validate().with_context(|| format!("use {s:?}"))?;
        Ok(u)
    }
}

impl fmt::Display for Use {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(n) = &self.node {
            write!(f, "{n}/")?;
        }
        f.write_str(&self.harness)?;
        match (&self.model, &self.effort) {
            (None, None) => Ok(()),
            (m, None) => write!(f, ":{}", m.as_deref().unwrap_or_default()),
            (m, Some(e)) => write!(f, ":{}:{e}", m.as_deref().unwrap_or_default()),
        }
    }
}

/// The node part of a tuple entry: a node id as `axe node list` shows it.
fn check_node_part(n: &str) -> Result<()> {
    let ok = !n.is_empty()
        && n.len() <= 128
        && n.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if !ok {
        bail!("invalid node {n:?} in use entry: want <node>/<runtime>, the node id as axe node list shows it");
    }
    Ok(())
}

/// The runtime, model and effort parts of a tuple naming a runtime.
fn check_runtime_part(u: &Use) -> Result<()> {
    if u.harness.is_empty() {
        bail!("a use entry <node>/<runtime> needs a runtime");
    }
    check_param("runtime", &u.harness)?;
    if let Some(m) = &u.model {
        check_param("model", m)?;
    }
    if let Some(e) = &u.effort {
        check_param("effort", e)?;
    }
    Ok(())
}

/// A `use` list as one string, `codex:gpt-5:high,claude-code` (entries hold
/// no comma): how a task's `use` event stores it.
pub fn join_uses(uses: &[Use]) -> String {
    uses.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

/// Parses `use` entries as `--use` takes them; at least one.
pub fn parse_uses<S: AsRef<str>>(entries: &[S]) -> Result<Vec<Use>> {
    if entries.is_empty() {
        bail!("a use list needs at least one entry");
    }
    entries.iter().map(|e| e.as_ref().parse()).collect()
}

/// [`parse_uses`] for a list about to be saved: each entry [`Use::checked`].
pub fn checked_uses<S: AsRef<str>>(entries: &[S]) -> Result<Vec<Use>> {
    parse_uses(entries)?.iter().map(Use::checked).collect()
}

/// A rule as written: what it matches, its `use` list and its priority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewRule {
    #[serde(rename = "match", default)]
    pub matcher: Match,
    #[serde(rename = "use", default)]
    pub uses: Vec<Use>,
    #[serde(default)]
    pub priority: i64,
}

impl NewRule {
    pub fn validate(&self) -> Result<()> {
        self.checked().map(drop)
    }

    /// The rule as it is saved: its entries [`Use::checked`].
    pub fn checked(&self) -> Result<NewRule> {
        self.checked_on(&[])
    }

    /// Resolve exact names only against the node's reported runtimes.
    pub fn checked_on(&self, runtimes: &[Value]) -> Result<NewRule> {
        self.matcher.validate()?;
        if self.uses.is_empty() {
            bail!("a rule needs at least one use entry (--use)");
        }
        Ok(NewRule {
            uses: self
                .uses
                .iter()
                .map(|u| u.checked_on(runtimes))
                .collect::<Result<_>>()?,
            ..self.clone()
        })
    }
}

/// A stored rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    pub id: i64,
    #[serde(rename = "match")]
    pub matcher: Match,
    #[serde(rename = "use")]
    pub uses: Vec<Use>,
    pub priority: i64,
    pub created_at: String,
    /// The bot whose rule it is (`bot:<name>`); none: the human owner's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

impl Rule {
    /// Names the rule on runs and in notes: `rule:<id> (<match>)`.
    pub fn key(&self) -> String {
        format!("rule:{} ({})", self.id, self.matcher)
    }

    /// Whose rule it is, as `axe rule list` shows it: `bot:<name>`, or
    /// `owner`.
    pub fn owner_name(&self) -> &str {
        self.owner.as_deref().unwrap_or("owner")
    }
}

/// What a rule is matched against: one task, or one bot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Subject {
    pub workload: Option<String>,
    pub repos: Vec<String>,
    pub goal: Option<String>,
    /// The task's (or bot's) labels.
    pub labels: Vec<String>,
    pub bot: Option<String>,
    pub owner: Option<String>,
    /// A bot run's channel ([`CHANNELS`]); none for a task, or for a bot
    /// seen apart from any run (no `channel=` rule then matches).
    pub channel: Option<String>,
}

impl Subject {
    /// Whether `m` holds here. A bot is matched only by rules that name a
    /// bot or a channel.
    fn takes(&self, m: &Match) -> bool {
        m.matches(self) && (self.bot.is_none() || m.bot.is_some() || m.channel.is_some())
    }
}

/// The rule that applies: most specific, then highest priority, then
/// newest. A bot is matched only by rules that name a bot or a channel.
pub fn select<'a>(rules: &'a [Rule], s: &Subject) -> Option<&'a Rule> {
    rules
        .iter()
        .filter(|r| s.takes(&r.matcher))
        .max_by_key(|r| (r.matcher.specificity(), r.priority, r.id))
}

fn parse<T: serde::de::DeserializeOwned>(i: usize, raw: String) -> rusqlite::Result<T> {
    serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
    })
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Rule> {
    Ok(Rule {
        id: r.get(0)?,
        matcher: parse(1, r.get(1)?)?,
        uses: parse(2, r.get(2)?)?,
        priority: r.get(3)?,
        created_at: r.get(4)?,
        owner: r.get(5)?,
    })
}

/// Rules in the order they win: most specific first, then priority, then newest.
pub fn list(conn: &Connection) -> Result<Vec<Rule>> {
    let mut rules: Vec<Rule> = conn
        .prepare("SELECT id, matcher, uses, priority, created_at, owner FROM rules")?
        .query_map([], row)?
        .collect::<rusqlite::Result<_>>()?;
    rules.sort_by_key(|r| std::cmp::Reverse((r.matcher.specificity(), r.priority, r.id)));
    Ok(rules)
}

pub fn get(conn: &Connection, id: i64) -> Result<Rule> {
    conn.query_row(
        "SELECT id, matcher, uses, priority, created_at, owner FROM rules WHERE id=?1",
        [id],
        row,
    )
    .optional()?
    .with_context(|| format!("rule {id} not found"))
}

pub(crate) fn audit(
    conn: &Connection,
    id: Option<i64>,
    actor: &Actor,
    kind: &str,
    body: &Value,
) -> Result<()> {
    conn.execute(
        "INSERT INTO rule_events(rule_id,at,actor,session,kind,body) VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            id,
            db::now(),
            actor.name,
            actor.session,
            kind,
            body.to_string()
        ],
    )?;
    Ok(())
}

fn insert(
    conn: &Connection,
    actor: &Actor,
    r: &NewRule,
    owner: Option<&str>,
    kind: &str,
) -> Result<i64> {
    if let Some(o) = owner {
        if !o.starts_with("bot:") {
            return Err(db::Forbidden(format!(
                "rule owner {o:?}: a rule is the owner's or a bot's (bot:<name>)"
            ))
            .into());
        }
        if let Some(why) = check_bot_rule(o, r) {
            return Err(db::Forbidden(why).into());
        }
    }
    conn.execute(
        "INSERT INTO rules(matcher,uses,priority,created_at,owner)
         VALUES (?1,?2,?3,?4,?5)",
        params![
            serde_json::to_string(&r.matcher)?,
            serde_json::to_string(&r.uses)?,
            r.priority,
            db::now(),
            owner,
        ],
    )?;
    let id = conn.last_insert_rowid();
    let mut body = serde_json::to_value(r)?;
    if let Some(o) = owner {
        body["owner"] = json!(o);
    }
    audit(conn, Some(id), actor, kind, &body)?;
    Ok(id)
}

/// Moves every rule that names bot `old` (`bot=old` or `owner=bot:old`) to
/// `new`, inside the caller's transaction, each with a `bot-renamed` event.
/// Returns how many rules changed.
pub(crate) fn rename_bot(tx: &Transaction, actor: &Actor, old: &str, new: &str) -> Result<usize> {
    let rows: Vec<(i64, String)> = tx
        .prepare("SELECT id, matcher FROM rules ORDER BY id")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let (old_owner, new_owner) = (format!("bot:{old}"), format!("bot:{new}"));
    // Whose rule it is moves with the bot (its match, below, too).
    tx.execute(
        "UPDATE rules SET owner=?2 WHERE owner=?1",
        params![old_owner, new_owner],
    )?;
    let mut n = 0;
    for (id, matcher) in rows {
        let Ok(mut m) = serde_json::from_str::<Match>(&matcher) else {
            continue;
        };
        let mut changed = false;
        if m.bot.as_deref() == Some(old) {
            m.bot = Some(new.to_string());
            changed = true;
        }
        if m.owner.as_deref() == Some(old_owner.as_str()) {
            m.owner = Some(new_owner.clone());
            changed = true;
        }
        if !changed {
            continue;
        }
        tx.execute(
            "UPDATE rules SET matcher=?2 WHERE id=?1",
            params![id, serde_json::to_string(&m)?],
        )?;
        audit(
            tx,
            Some(id),
            actor,
            "bot-renamed",
            &json!({"from": old, "to": new, "matcher": m}),
        )?;
        n += 1;
    }
    Ok(n)
}

/// Adds the owner's rule and logs an `added` event.
pub fn add(conn: &mut Connection, actor: &Actor, r: &NewRule) -> Result<Rule> {
    add_owned(conn, actor, r, None, &[])
}

/// Adds a rule owned by `owner` (`bot:<name>`, which must pass
/// [`check_bot_rule`]; `None`: the owner's) and logs an `added` event.
pub fn add_owned(
    conn: &mut Connection,
    actor: &Actor,
    r: &NewRule,
    owner: Option<&str>,
    runtimes: &[Value],
) -> Result<Rule> {
    let r = &r.checked_on(runtimes)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let id = insert(&tx, actor, r, owner, "added")?;
    let rule = get(&tx, id)?;
    tx.commit()?;
    Ok(rule)
}

/// The rule that is bot `name`'s own list: match exactly `bot=<name>`
/// (highest priority, then newest), if any.
pub fn bot_rule(conn: &Connection, name: &str) -> Result<Option<Rule>> {
    Ok(list(conn)?
        .into_iter()
        .filter(|r| r.matcher.bot.as_deref() == Some(name) && r.matcher.specificity() == 1)
        .max_by_key(|r| (r.priority, r.id)))
}

/// A list's first choice and the next runtime it names after it, as
/// screens name them (primary, backup): the targets of its entries.
pub fn first_targets(uses: &[Use]) -> (Option<String>, Option<String>) {
    let first = uses.first().map(|u| u.harness.clone());
    let next = uses
        .iter()
        .filter(|u| u.names_runtime())
        .map(|u| &u.harness)
        .find(|h| Some(*h) != first.as_ref())
        .cloned();
    (first, next)
}

/// Replaces rule `id`'s `use` list (`uses`, already checked) in the
/// caller's transaction, logging an `edited` event with `why`.
pub fn set_uses(conn: &Connection, actor: &Actor, id: i64, uses: &[Use], why: &str) -> Result<()> {
    if uses.is_empty() {
        bail!("a rule needs at least one use entry");
    }
    let old = get(conn, id)?;
    if old.uses == uses {
        return Ok(());
    }
    conn.execute(
        "UPDATE rules SET uses=?2 WHERE id=?1",
        params![id, serde_json::to_string(uses)?],
    )?;
    audit(
        conn,
        Some(id),
        actor,
        "edited",
        &json!({"why": why, "from": join_uses(&old.uses), "to": join_uses(uses)}),
    )?;
    Ok(())
}

/// Where [`put_bot_target`] puts a bot's runtime in its own rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Put {
    /// Before every entry (`axe bot add --agent`: the primary goes before
    /// the rule's entries, as it did beside them).
    Prepend,
    /// In place of the first choice's leading entries when they pin a
    /// runtime, else before them (`bot set --agent`).
    Primary,
    /// Right after them (`bot set --backup`): the runtime after the primary
    /// is the backup; entries already listed stay as later fallbacks.
    Backup,
}

/// Puts `target` (a runtime or agent template) as a bare entry (so it
/// stands for that runtime on each of the bot's allowed nodes) into bot
/// `bot`'s own rule ([`bot_rule`], created with match `bot=<bot>` when it
/// has none), at `at`. Its other entries for `target` go. Returns whether
/// the list changed.
pub fn put_bot_target(
    conn: &Connection,
    actor: &Actor,
    bot: &str,
    target: &str,
    at: Put,
    why: &str,
) -> Result<bool> {
    let entry = Use {
        node: None,
        harness: target.to_string(),
        model: None,
        effort: None,
    };
    let Some(rule) = bot_rule(conn, bot)? else {
        let m = Match {
            bot: Some(bot.to_string()),
            ..Match::default()
        };
        insert(
            conn,
            actor,
            &NewRule {
                matcher: m,
                uses: vec![entry],
                priority: 0,
            },
            None,
            "added",
        )?;
        return Ok(true);
    };
    let (first, _) = first_targets(&rule.uses);
    let rest: Vec<Use> = rule
        .uses
        .iter()
        .filter(|u| u.harness != target)
        .cloned()
        .collect();
    // The first choice's leading entries (one per node for a tuple list).
    let lead = rest
        .iter()
        .take_while(|u| Some(&u.harness) == first.as_ref())
        .count();
    // A primary replaces a runtime pin; a harness entry (the rule's own
    // model choice) stays, after it.
    let pinned = rest[..lead].iter().all(Use::names_runtime);
    let mut out: Vec<Use> = Vec::new();
    match at {
        Put::Prepend => {
            out.push(entry);
            out.extend(rest);
        }
        Put::Primary => {
            out.push(entry);
            out.extend(rest[if pinned { lead } else { 0 }..].iter().cloned());
        }
        Put::Backup => {
            out.extend(rest[..lead].iter().cloned());
            out.push(entry);
            out.extend(rest[lead..].iter().cloned());
        }
    }
    let changed = out != rule.uses;
    if changed {
        set_uses(conn, actor, rule.id, &out, why)?;
    }
    Ok(changed)
}

/// Drops `target`'s entries from bot `bot`'s own rule ([`bot_rule`]), the
/// rule's other entries kept; a rule left empty goes. Returns whether it
/// changed.
pub fn drop_bot_target(
    conn: &Connection,
    actor: &Actor,
    bot: &str,
    target: &str,
    why: &str,
) -> Result<bool> {
    let Some(rule) = bot_rule(conn, bot)? else {
        return Ok(false);
    };
    let out: Vec<Use> = rule
        .uses
        .iter()
        .filter(|u| u.harness != target)
        .cloned()
        .collect();
    if out.len() == rule.uses.len() {
        return Ok(false);
    }
    if out.is_empty() {
        conn.execute("DELETE FROM rules WHERE id=?1", [rule.id])?;
        audit(
            conn,
            Some(rule.id),
            actor,
            "removed",
            &serde_json::to_value(&rule)?,
        )?;
        return Ok(true);
    }
    set_uses(conn, actor, rule.id, &out, why)?;
    Ok(true)
}

/// The `channel=` rules that apply to bot `name` on some channel, in the
/// order they win.
pub fn channel_rules(conn: &Connection, name: &str) -> Result<Vec<Rule>> {
    let mut s = bot_subject(conn, name, None)?;
    Ok(list(conn)?
        .into_iter()
        .filter(|r| {
            s.channel.clone_from(&r.matcher.channel);
            s.channel.is_some() && s.takes(&r.matcher)
        })
        .collect())
}

/// Moves bot `bot`'s own rules' (`bot=<bot>`, alone or with `channel=`) tuples on `from` (`node:<id>`) to `to`
/// (a one-node move, `axe bot set --node`).
pub fn move_bot_tuples(
    conn: &Connection,
    actor: &Actor,
    bot: &str,
    from: &str,
    to: &str,
) -> Result<()> {
    let (Some(from), Some(to)) = (
        crate::node_bind::dispatcher_of(from),
        crate::node_bind::dispatcher_of(to),
    ) else {
        return Ok(());
    };
    let own = bot_rule(conn, bot)?;
    let channel = channel_rules(conn, bot)?;
    let channel = channel
        .into_iter()
        .filter(|r| r.matcher.bot_only() == Some(bot));
    for rule in own.into_iter().chain(channel) {
        let mut out: Vec<Use> = Vec::new();
        for u in &rule.uses {
            let u = match u.node.as_deref() {
                Some(n) if n == from => u.on_node(Some(to)),
                _ => u.clone(),
            };
            if !out.contains(&u) {
                out.push(u);
            }
        }
        set_uses(
            conn,
            actor,
            rule.id,
            &out,
            &format!("bot {bot} moved to node {to}"),
        )?;
    }
    Ok(())
}

/// Removes a rule and logs a `removed` event holding what it was.
pub fn remove(conn: &mut Connection, actor: &Actor, id: i64) -> Result<Rule> {
    remove_owned(conn, actor, id, None)
}

/// [`remove`] by bot `by` (`bot:<name>`): any rule confined to its own area
/// ([`in_bot_area`], including owner-created ones). `None`: the owner, who
/// removes any rule.
pub fn remove_owned(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    by: Option<&str>,
) -> Result<Rule> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old = get(&tx, id)?;
    if let Some(by) = by {
        if !in_bot_area(by, &old.matcher) {
            return Err(db::Forbidden(format!(
                "{by} may not remove rule {id}: match {} is outside {by}'s own area (a bot removes only rules confined to bot={} or owner={by})",
                old.matcher,
                by.strip_prefix("bot:").unwrap_or(by)
            ))
            .into());
        }
    }
    tx.execute("DELETE FROM rules WHERE id=?1", [id])?;
    audit(
        &tx,
        Some(id),
        actor,
        "removed",
        &serde_json::to_value(&old)?,
    )?;
    tx.commit()?;
    Ok(old)
}

/// Rule edits, newest first, 100 per page before event id `before`.
pub fn events(conn: &Connection, before: i64) -> Result<Vec<Value>> {
    Ok(conn
        .prepare(
            "SELECT id,rule_id,at,actor,session,kind,body FROM rule_events WHERE id<?1
             ORDER BY id DESC LIMIT 100",
        )?
        .query_map([before], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "rule_id": r.get::<_, Option<i64>>(1)?,
                "at": r.get::<_, String>(2)?,
                "actor": r.get::<_, String>(3)?,
                "session": r.get::<_, Option<String>>(4)?,
                "kind": r.get::<_, String>(5)?,
                "body": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(Value::Null),
            }))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

/// The one-time import of a v0.16 node's config rules (`rule_import`; a
/// newer node has none). The first call writes
/// the `import` event and, when no rule but bots' own is stored yet, the rules (each with an
/// `imported` event); every later call changes nothing. Returns the import
/// event's body.
pub fn import(conn: &Connection, actor: &Actor, rules: &[NewRule], source: &str) -> Result<Value> {
    if let Some(body) = conn
        .query_row(
            "SELECT body FROM rule_events WHERE kind='import' ORDER BY id LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let mut v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        v["already"] = json!(true);
        return Ok(v);
    }
    let rules = rules
        .iter()
        .map(NewRule::checked)
        .collect::<Result<Vec<_>>>()?;
    // A bot's own rule (its runtimes, from `bot add`) is not a selection
    // rule the config's would clash with.
    let present = list(conn)?.iter().any(|r| r.matcher.bot.is_none());
    let mut ids = Vec::new();
    if !present {
        for r in &rules {
            ids.push(insert(conn, actor, r, None, "imported")?);
        }
    }
    let body = json!({
        "source": source,
        "rules": ids,
        "skipped": if present { Some("rules already stored") } else { None },
    });
    audit(conn, None, actor, "import", &body)?;
    Ok(body)
}

/// The subject of task `id`: its latest workload and goal, repos, labels
/// and owner.
pub fn task_subject(conn: &Connection, id: i64) -> Result<Subject> {
    let t = db::get_task(conn, id)?;
    let workload = conn
        .query_row(
            "SELECT to_value FROM events WHERE task_id=?1 AND kind='workload' ORDER BY id DESC LIMIT 1",
            [id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    Ok(Subject {
        workload,
        repos: t.repos.unwrap_or_default(),
        goal: db::current_goal(conn, id)?,
        labels: t.labels,
        bot: None,
        owner: t.owner,
        channel: None,
    })
}

/// The subject of bot `name`: its name and repos, on `channel` for a run
/// there.
///
/// Reads the bot's row only: the scheduler places a ready bot several
/// times a second, and [`crate::bot::get`] also counts its runs and events
/// (task 4276). A missing name still errors as `bot::get` does.
pub fn bot_subject(conn: &Connection, name: &str, channel: Option<&str>) -> Result<Subject> {
    let row: Option<Option<String>> = conn
        .query_row("SELECT repos FROM bots WHERE name=?1", [name], |r| r.get(0))
        .optional()?;
    let Some(repos) = row else {
        crate::bot::get(conn, name)?;
        bail!("bot {name} not found");
    };
    Ok(Subject {
        repos: repos
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
        bot: Some(name.to_string()),
        channel: channel.map(String::from),
        ..Subject::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: i64, m: &[&str], uses: &[&str], priority: i64) -> Rule {
        let mut matcher = Match::default();
        for p in m {
            matcher.set(p).unwrap();
        }
        Rule {
            id,
            matcher,
            uses: uses.iter().map(|u| u.parse().unwrap()).collect(),
            priority,
            created_at: String::new(),
            owner: None,
        }
    }

    fn task(labels: &[&str], workload: Option<&str>) -> Subject {
        Subject {
            workload: workload.map(String::from),
            labels: labels.iter().map(|s| s.to_string()).collect(),
            ..Subject::default()
        }
    }

    #[test]
    fn specificity_beats_priority_and_priority_beats_age() {
        let rules = vec![
            rule(1, &[], &["claude-code"], 100),
            rule(2, &["label=web"], &["codex"], 0),
            rule(
                3,
                &["label=web", "workload=prod-bug"],
                &["claude-code:opus:high"],
                -5,
            ),
            rule(4, &["label=web"], &["claude-code:sonnet"], 1),
            rule(5, &["workload=prod-bug"], &["codex::high"], 1),
        ];
        let pick = |s: &Subject| select(&rules, s).map(|r| r.id);
        // The most specific rule wins even with the lowest priority.
        assert_eq!(pick(&task(&["web"], Some("prod-bug"))), Some(3));
        // Equally specific: the higher priority wins (4 over 2).
        assert_eq!(pick(&task(&["web"], None)), Some(4));
        // Equally specific and equal priority: the newer rule wins.
        let tied = vec![
            rule(1, &["label=a"], &["codex"], 0),
            rule(2, &["label=b"], &["claude-code"], 0),
        ];
        assert_eq!(
            select(&tied, &task(&["a", "b"], None)).map(|r| r.id),
            Some(2)
        );
        assert_eq!(pick(&task(&["other"], Some("prod-bug"))), Some(5));
        assert_eq!(pick(&task(&["other"], None)), Some(1));
        assert_eq!(select(&[], &task(&[], None)), None);
    }

    /// An Antigravity entry is saved as the slug `agy` takes, or refused
    /// (`crate::antigravity`); a stored list reads back either way.
    #[test]
    fn antigravity_models_are_saved_as_slugs_or_refused() {
        let u: Use = "antigravity:neon:medium".parse().unwrap();
        assert_eq!(u.to_string(), "antigravity:gemini-4-neon-medium:medium");
        assert_eq!(
            u.args(),
            ["--model", "gemini-4-neon-medium", "--effort", "medium"]
        );
        assert_eq!(
            "antigravity:Gemini 4 Neon (Medium)"
                .parse::<Use>()
                .unwrap()
                .to_string(),
            "antigravity:gemini-4-neon-medium"
        );
        let bad = Use {
            node: None,
            harness: "antigravity".into(),
            model: Some("gemini-4-carbon".into()),
            effort: Some("xhigh".into()),
        };
        let e = format!("{:#}", bad.checked().unwrap_err());
        assert!(e.contains("gemini-4-carbon has no effort xhigh"), "{e}");
        // Read back as stored (best effort), refused when saved.
        assert_eq!(
            "antigravity:gemini-4-carbon:xhigh".parse::<Use>().unwrap(),
            bad
        );
        assert!(checked_uses(&["antigravity:gemini-4-carbon:xhigh"]).is_err());
        let rule = NewRule {
            matcher: Match::default(),
            uses: vec![Use {
                model: Some("neon".into()),
                effort: Some("medium".into()),
                ..bad.clone()
            }],
            priority: 0,
        };
        assert_eq!(
            rule.checked().unwrap().uses[0].model.as_deref(),
            Some("gemini-4-neon-medium")
        );
        assert!(NewRule {
            uses: vec![bad],
            ..rule
        }
        .validate()
        .is_err());
    }

    #[test]
    fn bots_match_only_rules_that_name_a_bot() {
        let rules = vec![
            rule(1, &[], &["claude-code"], 0),
            rule(2, &["bot=ops"], &["claude-code:sonnet:medium"], 0),
            rule(3, &["owner=bot:ops"], &["codex"], 0),
        ];
        let bot = |n: &str| Subject {
            bot: Some(n.into()),
            ..Subject::default()
        };
        assert_eq!(select(&rules, &bot("ops")).map(|r| r.id), Some(2));
        assert_eq!(select(&rules, &bot("other")), None);
        // A task owned by the bot matches the owner rule, not the bot rule.
        let owned = Subject {
            owner: Some("bot:ops".into()),
            ..Subject::default()
        };
        assert_eq!(select(&rules, &owned).map(|r| r.id), Some(3));
    }

    /// `channel=` narrows a bot's rule or, alone, holds for every bot;
    /// specificity, then priority, then age, as for any key.
    #[test]
    fn channel_rules_match_bot_runs_on_that_channel() {
        let rules = vec![
            rule(1, &[], &["claude-code"], 0),
            rule(2, &["bot=ops"], &["claude-code:sonnet"], 0),
            rule(3, &["bot=ops", "channel=axe_chat"], &["mac/claude-1"], 0),
            rule(4, &["bot=ops", "channel=telegram"], &["vm/claude-1"], 0),
            rule(5, &["channel=background"], &["codex"], -1),
            rule(6, &["channel=axe_chat"], &["codex"], 0),
        ];
        let pick = |bot: &str, channel: Option<&str>| {
            let s = Subject {
                bot: Some(bot.into()),
                channel: channel.map(String::from),
                ..Subject::default()
            };
            select(&rules, &s).map(|r| r.id)
        };
        // With bot=: more specific than either key alone.
        assert_eq!(pick("ops", Some("axe_chat")), Some(3));
        assert_eq!(pick("ops", Some("telegram")), Some(4));
        // bot= and channel= alone tie: the higher priority wins.
        assert_eq!(pick("ops", Some("background")), Some(2));
        // Alone: every bot's runs there, and only there.
        assert_eq!(pick("other", Some("axe_chat")), Some(6));
        assert_eq!(pick("other", Some("background")), Some(5));
        assert_eq!(pick("other", Some("telegram")), None);
        // Apart from any run, no channel rule matches; nor does it a task.
        assert_eq!(pick("ops", None), Some(2));
        assert_eq!(pick("other", None), None);
        assert_eq!(select(&rules, &task(&[], None)).map(|r| r.id), Some(1));
        // Equal keys: priority, then the newer.
        let tied = |a: i64, b: i64| {
            let two = ["bot=ops", "channel=telegram"];
            let rules = [rule(1, &two, &["codex"], a), rule(2, &two, &["codex"], b)];
            let s = Subject {
                bot: Some("ops".into()),
                channel: Some("telegram".into()),
                ..Subject::default()
            };
            select(&rules, &s).map(|r| r.id)
        };
        assert_eq!((tied(1, 0), tied(0, 0)), (Some(1), Some(2)));
    }

    /// A channel is one of [`CHANNELS`], and goes with no task-only key.
    #[test]
    fn channel_values_validate() {
        let check = |pairs: &[&str]| {
            let mut m = Match::default();
            for p in pairs {
                m.set(p).unwrap();
            }
            m.validate().map(|()| m.to_string())
        };
        for c in CHANNELS {
            let one = format!("channel={c}");
            assert_eq!(check(&[&one]).unwrap(), one);
            assert_eq!(check(&[&one, "bot=x"]).unwrap(), format!("bot=x,{one}"));
        }
        for bad in ["channel=slack", "channel=", "channel=telegram:42"] {
            let e = format!("{:#}", check(&[bad]).unwrap_err());
            assert!(e.contains("expected axe_chat, telegram, background"), "{e}");
        }
        for k in ["workload=feature", "goal=g", "label=l", "owner=bot:x"] {
            let e = check(&["channel=telegram", k]).unwrap_err().to_string();
            assert!(e.contains("is for bot runs"), "{k}: {e}");
        }
        assert!(Match::default().set("chanel=telegram").is_err());
    }

    #[test]
    fn use_entries_parse_validate_and_render() {
        let u: Use = "claude-code:opus:high".parse().unwrap();
        assert_eq!(u.args(), ["--model", "opus", "--effort", "high"]);
        assert_eq!(u.to_string(), "claude-code:opus:high");
        let u: Use = "codex::high".parse().unwrap();
        assert_eq!(u.model, None);
        assert_eq!(u.args(), ["-c", "model_reasoning_effort=\"high\""]);
        assert_eq!(u.to_string(), "codex::high");
        let u: Use = "codex:gpt-5".parse().unwrap();
        assert_eq!(u.args(), ["-m", "gpt-5"]);
        let u: Use = "claude-code".parse().unwrap();
        assert!(u.args().is_empty());
        assert_eq!(u.to_string(), "claude-code");
        assert!(
            "claude".parse::<Use>().is_err(),
            "harness names are claude-code and codex"
        );
        assert!("codex:a b".parse::<Use>().is_err());
        assert!("codex:m:$(x)".parse::<Use>().is_err());
        // `node/runtime` is one tuple; `node/harness` a harness on one node.
        let u: Use = "mac/claude-1:opus:high".parse().unwrap();
        assert_eq!(u.node.as_deref(), Some("mac"));
        assert_eq!(u.harness, "claude-1");
        assert!(u.is_tuple() && u.names_runtime());
        assert_eq!(u.to_string(), "mac/claude-1:opus:high");
        let u: Use = "vm-2/codex::high".parse().unwrap();
        assert_eq!(
            (u.node.as_deref(), u.harness.as_str()),
            (Some("vm-2"), "codex")
        );
        assert!(!u.names_runtime());
        assert_eq!(u.to_string(), "vm-2/codex::high");
        assert_eq!(u.on_node(None).to_string(), "codex::high");
        // A provider model keeps its slash.
        let u: Use = "mac/claude-code:deepseek/deepseek-flash".parse().unwrap();
        assert_eq!(u.model.as_deref(), Some("deepseek/deepseek-flash"));
        assert!("/claude-1".parse::<Use>().is_err(), "a tuple needs a node");
        assert!("mac/".parse::<Use>().is_err(), "and a runtime");
        assert!("m a c/claude-1".parse::<Use>().is_err());
        // Its wire form names the node only when set.
        assert_eq!(
            serde_json::to_value("codex".parse::<Use>().unwrap()).unwrap(),
            serde_json::json!({"harness": "codex"})
        );
    }

    /// A model may name its provider: the entry then needs that provider's
    /// login, the Claude CLI gets the model without the prefix, a harness
    /// that takes the provider table gets `provider/model` (with effort
    /// through its `model_effort_args`), and a bare Claude entry needs an
    /// Anthropic login.
    #[test]
    fn provider_models_fit_runtimes_with_that_login() {
        let u: Use = "claude-code:deepseek/deepseek-flash:high".parse().unwrap();
        assert_eq!(u.provider().map(|p| p.id), Some("deepseek"));
        assert_eq!(u.to_string(), "claude-code:deepseek/deepseek-flash:high");
        assert_eq!(u.args(), ["--model", "deepseek-flash", "--effort", "high"]);
        assert!(u.fits("claude-code", &["deepseek"]));
        assert!(!u.fits("claude-code", &["openrouter"]));
        assert!(!u.fits("claude-code", &[]), "an Anthropic login");
        assert!(!u.fits("codex", &["deepseek"]));
        // OpenRouter's model ids carry their own slash and a `~`.
        let u: Use = "claude-code:openrouter/~anthropic/claude-sonnet-latest"
            .parse()
            .unwrap();
        assert_eq!(u.provider().map(|p| p.id), Some("openrouter"));
        assert_eq!(u.args(), ["--model", "~anthropic/claude-sonnet-latest"]);
        assert!(u.fits("claude-code", &["openrouter"]));
        // A bare Claude entry, or a model naming no provider: Anthropic only.
        for bare in ["claude-code", "claude-code:opus:high", "claude-code:x/y"] {
            let u: Use = bare.parse().unwrap();
            assert!(u.provider().is_none(), "{bare}");
            assert!(u.fits("claude-code", &[]), "{bare}");
            assert!(!u.fits("claude-code", &["deepseek"]), "{bare}");
        }
        assert_eq!(
            "claude-code:x/y".parse::<Use>().unwrap().args(),
            ["--model", "x/y"]
        );
        // Codex takes no provider; its entries fit every codex runtime.
        let e = "codex:deepseek/deepseek-flash".parse::<Use>().unwrap_err();
        assert!(
            format!("{e:#}").contains("codex takes no provider/model"),
            "{e:#}"
        );
        assert!("codex:gpt-5".parse::<Use>().unwrap().fits("codex", &[]));
        // A harness that takes the provider table (the test row `keys-test`,
        // providers `acme`, `acme2`): provider/model whole, one template for
        // model and effort, and a model must name its provider.
        let u: Use = "keys-test:acme2/big:high".parse().unwrap();
        assert_eq!(u.args(), ["-m", "acme2/big#high"]);
        assert_eq!(
            "keys-test:acme2/big".parse::<Use>().unwrap().args(),
            ["-m", "acme2/big"]
        );
        assert!(u.fits("keys-test", &["acme", "acme2"]));
        assert!(!u.fits("keys-test", &["acme"]));
        let any: Use = "keys-test".parse().unwrap();
        assert!(any.fits("keys-test", &["acme"]));
        let e = "keys-test:big".parse::<Use>().unwrap_err();
        assert!(
            format!("{e:#}")
                .contains("keys-test runs provider/model (provider one of acme, acme2)"),
            "{e:#}"
        );
        let e = "keys-test:deepseek/deepseek-flash"
            .parse::<Use>()
            .unwrap_err();
        assert!(
            format!("{e:#}")
                .contains("takes no provider \"deepseek\" (expected one of acme, acme2)"),
            "{e:#}"
        );
    }

    #[test]
    fn match_keys_validate() {
        let mut m = Match::default();
        assert!(m.set("project=x").is_err());
        m.set("workload=feature").unwrap();
        assert!(m.set("workload=ops").is_err(), "a key once");
        m.validate().unwrap();
        assert_eq!(m.to_string(), "workload=feature");
        let mut bad = Match::default();
        bad.set("workload=nope").unwrap();
        assert!(bad.validate().is_err());
        assert_eq!(Match::default().to_string(), "default");
        // The two-stage node keys are gone: name the node in the entry.
        for k in ["node=mac", "node-label=local"] {
            let e = Match::default().set(k).unwrap_err().to_string();
            assert!(e.contains("--use <node>/<runtime>"), "{k}: {e}");
        }
        assert!(
            serde_json::from_value::<Match>(serde_json::json!({"node": "node:mac"})).is_err(),
            "a stored match never has one"
        );
    }

    fn conn() -> Connection {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.keep().join("axe.db");
        db::open(&path).unwrap()
    }

    fn new(m: &[&str], uses: &[&str], priority: i64) -> NewRule {
        let r = rule(0, m, uses, priority);
        NewRule {
            matcher: r.matcher,
            uses: r.uses,
            priority,
        }
    }

    #[test]
    fn edits_emit_events() {
        let mut c = conn();
        let a = Actor::new("tester");
        let r = add(
            &mut c,
            &a,
            &new(&["label=web"], &["codex", "claude-code"], 2),
        )
        .unwrap();
        assert_eq!(list(&c).unwrap(), vec![r.clone()]);
        remove(&mut c, &a, r.id).unwrap();
        assert!(list(&c).unwrap().is_empty());
        assert!(remove(&mut c, &a, r.id).is_err());
        let ev = events(&c, i64::MAX).unwrap();
        let kinds: Vec<_> = ev.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["removed", "added"]);
        assert!(ev
            .iter()
            .all(|e| e["rule_id"] == r.id && e["actor"] == "tester"));
        assert_eq!(ev[1]["body"]["use"][0]["harness"], "codex");
        assert_eq!(ev[0]["body"]["match"]["label"], "web");
        // Invalid rules are refused and log nothing.
        assert!(add(&mut c, &a, &new(&[], &[], 0)).is_err());
        assert_eq!(events(&c, i64::MAX).unwrap().len(), 2);
    }

    #[test]
    fn import_runs_once() {
        let c = conn();
        let a = Actor::new("dispatcher");
        let rules = vec![
            new(&[], &["claude-code"], 0),
            new(&["label=p"], &["codex"], 1),
        ];
        let first = import(&c, &a, &rules, "config").unwrap();
        assert_eq!(first["rules"].as_array().unwrap().len(), 2);
        let again = import(&c, &a, &[new(&[], &["codex"], 0)], "config").unwrap();
        assert_eq!(again["already"], true);
        assert_eq!(list(&c).unwrap().len(), 2);
        let kinds: Vec<_> = events(&c, i64::MAX)
            .unwrap()
            .into_iter()
            .map(|e| e["kind"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(kinds, ["import", "imported", "imported"]);
    }

    #[test]
    fn import_keeps_rules_added_first() {
        let mut c = conn();
        let a = Actor::new("human");
        add(&mut c, &a, &new(&[], &["codex"], 0)).unwrap();
        let out = import(&c, &a, &[new(&[], &["claude-code"], 0)], "config").unwrap();
        assert_eq!(out["skipped"], "rules already stored");
        let rules = list(&c).unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].uses[0].harness, "codex");
    }

    #[test]
    fn bot_area_and_check_bot_rule_matrix() {
        let m = |pairs: &[&str]| new(pairs, &["claude-code"], 0);
        // Allowed on add and in_bot_area.
        for ok in [
            m(&["bot=x"]),
            m(&["bot=x", "channel=axe_chat"]),
            m(&["owner=bot:x"]),
            m(&["owner=bot:x", "label=web"]),
            m(&["owner=bot:x", "workload=feature", "repo=axe"]),
        ] {
            assert!(
                in_bot_area("bot:x", &ok.matcher),
                "in_bot_area: {}",
                ok.matcher
            );
            assert!(
                check_bot_rule("bot:x", &ok).is_none(),
                "check_bot_rule: {} -> {:?}",
                ok.matcher,
                check_bot_rule("bot:x", &ok)
            );
        }
        // Confined to own area (removable by bot) but not allowed on add.
        for rm_only in [m(&["bot=x", "repo=axe"]), m(&["owner=bot:x", "goal=g1"])] {
            assert!(
                in_bot_area("bot:x", &rm_only.matcher),
                "in_bot_area: {}",
                rm_only.matcher
            );
            assert!(
                check_bot_rule("bot:x", &rm_only).is_some(),
                "check_bot_rule should refuse: {}",
                rm_only.matcher
            );
        }
        // Outside own area (refused on both add and rm).
        for bad in [
            m(&[]),
            m(&["label=web"]),
            m(&["repo=axe"]),
            m(&["workload=feature"]),
            m(&["goal=g1"]),
            m(&["bot=y"]),
            m(&["bot=y", "channel=axe_chat"]),
            m(&["channel=axe_chat"]),
            m(&["owner=bot:y"]),
            m(&["owner=bot:y", "label=web"]),
            m(&["bot=x", "owner=bot:x"]),
            m(&["bot=x", "owner=bot:y"]),
            m(&["bot=y", "owner=bot:x"]),
        ] {
            assert!(
                !in_bot_area("bot:x", &bad.matcher),
                "should be outside bot:x area: {}",
                bad.matcher
            );
            assert!(
                check_bot_rule("bot:x", &bad).is_some(),
                "check_bot_rule should refuse: {}",
                bad.matcher
            );
        }
        // Non-bot owner string always fails closed.
        assert!(!in_bot_area("human", &m(&["bot=x"]).matcher));
        assert!(!in_bot_area("bot:", &m(&["bot=x"]).matcher));
    }

    #[test]
    fn remove_owned_allows_own_area_including_owner_created() {
        let mut c = conn();
        let owner = Actor::new("human");
        let bot_x = Actor::new("bot:x");
        // Owner-created rules in bot:x's area.
        let r_bot = add(&mut c, &owner, &new(&["bot=x"], &["claude-code:sonnet"], 0)).unwrap();
        let r_work = add(
            &mut c,
            &owner,
            &new(&["owner=bot:x", "goal=g1"], &["codex"], 0),
        )
        .unwrap();
        // Owner-created rules outside bot:x's area.
        let r_label = add(&mut c, &owner, &new(&["label=web"], &["codex"], 0)).unwrap();
        let r_def = add(&mut c, &owner, &new(&[], &["codex"], 0)).unwrap();
        let r_other = add(&mut c, &owner, &new(&["bot=y"], &["codex"], 0)).unwrap();
        // Bot-created rule in bot:x's area.
        let r_self = add_owned(
            &mut c,
            &bot_x,
            &new(&["bot=x"], &["claude-code:opus:high"], 0),
            Some("bot:x"),
            &[],
        )
        .unwrap();

        // bot:x removes owner-created rules in its own area.
        remove_owned(&mut c, &bot_x, r_bot.id, Some("bot:x")).unwrap();
        remove_owned(&mut c, &bot_x, r_work.id, Some("bot:x")).unwrap();
        // bot:x is refused on shared, default, and other-bot rules.
        for id in [r_label.id, r_def.id, r_other.id] {
            let err = remove_owned(&mut c, &bot_x, id, Some("bot:x")).unwrap_err();
            assert!(
                err.downcast_ref::<db::Forbidden>().is_some(),
                "expected Forbidden for rule {id}: {err:#}"
            );
        }
        // bot:y cannot remove bot:x's rule.
        let err = remove_owned(&mut c, &Actor::new("bot:y"), r_self.id, Some("bot:y")).unwrap_err();
        assert!(err.downcast_ref::<db::Forbidden>().is_some());
        // Owner can remove bot:x's rule.
        remove_owned(&mut c, &owner, r_self.id, None).unwrap();
    }
}
