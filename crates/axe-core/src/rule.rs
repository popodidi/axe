//! Selection rules: server rows that pick the harness, model and effort of a
//! run. A rule matches a task or bot on any of workload, repo, goal, label, bot
//! and owner (none set: the default) and holds an ordered `use` list. At claim
//! the most specific matching rule wins, then the higher priority, then the
//! newer rule; the node walks its `use` list for the first harness it can
//! run (`dispatch.rs`). Every edit is a row in `rule_events`.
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

/// v60: `rules.on_nodes`, the ordered Stage 1 node targets of a rule
/// (`--on`, store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
/// §2.2; `NULL`: a Stage 2 rule only). Additive, but a v59 binary cannot
/// read a rule with `node=` / `node-label=` keys or one with only `--on`
/// (no `use` entries): going back to v59 means removing those first.
pub(crate) fn migrate_on_nodes(tx: &Transaction) -> Result<()> {
    if !db::has_column(tx, "rules", "on_nodes")? {
        tx.execute_batch("ALTER TABLE rules ADD COLUMN on_nodes TEXT")?;
    }
    Ok(())
}

/// The match keys a bot's own rule may set besides `owner=bot:<itself>`
/// (`node` only for one of its allowed nodes, checked by the caller).
pub const BOT_RULE_KEYS: [&str; 4] = ["label", "workload", "repo", "node"];

/// One Stage 1 node target of an `--on` rule: a node id, `label:KEY` or
/// `label:KEY=VALUE` (every node carrying that label, by name), or `any`
/// (every node). Stored as written, normalized ([`parse_on`]).
pub fn parse_on(target: &str) -> Result<String> {
    let t = target.trim();
    if t == "any" {
        return Ok("any".into());
    }
    if let Some(label) = t.strip_prefix("label:") {
        crate::node_bind::check_label(label)?;
        return Ok(format!("label:{label}"));
    }
    crate::node_bind::parse_placement(t)
        .with_context(|| format!("--on {t:?}: want a node id, label:KEY[=VALUE] or any"))
}

/// Whether node label `want` (`KEY` or `KEY=VALUE`) holds on a node with
/// `labels`.
pub fn label_matches(want: &str, labels: &[String]) -> bool {
    match want.split_once('=') {
        Some(_) => labels.iter().any(|l| l == want),
        None => labels
            .iter()
            .any(|l| l == want || l.split_once('=').is_some_and(|(k, _)| k == want)),
    }
}

/// A node as Stage 1 sees it: its principal (`node:<id>`) and labels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeInfo {
    pub node: String,
    pub labels: Vec<String>,
}

/// Expands `on` targets over `nodes` (every enrolled node, by name) in
/// target order, each node once, kept only when in `allowed` (G3).
pub fn expand_on(on: &[String], nodes: &[NodeInfo], allowed: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |n: &str| {
        if allowed.iter().any(|a| a == n) && !out.iter().any(|o| o == n) {
            out.push(n.to_string());
        }
    };
    for t in on {
        if t == "any" {
            // Allowed order for `any`: the owner's preference.
            for a in allowed {
                push(a);
            }
        } else if let Some(label) = t.strip_prefix("label:") {
            for n in nodes.iter().filter(|n| label_matches(label, &n.labels)) {
                push(&n.node);
            }
        } else {
            push(t);
        }
    }
    out
}

/// Whether match `m` is confined strictly to bot `owner` (`bot:<name>`)'s own
/// area: either its own bot runs (`bot=<name>`, no `owner=`) or its own task
/// work (`owner=bot:<name>`, no `bot=`). Setting both together is vacuous and
/// rejected; `--default`, bare `label=`/`repo=`/`workload=`/`goal=`, and rules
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
/// either bare `bot=<name>` (its own model/effort rule) or `owner=<owner>` plus
/// only [`BOT_RULE_KEYS`] (so a bot rule never reaches another principal's
/// work, another bot, or every task as the default rule does). `None`: it may.
pub fn check_bot_rule(owner: &str, r: &NewRule) -> Option<String> {
    let m = &r.matcher;
    if !r.on.is_empty() {
        // OD-1: node selection is the owner's (G3).
        return Some(format!(
            "--on node rules are the owner's alone, not {owner}'s; a bot may add a node=<N> --use rule for one of its allowed nodes"
        ));
    }
    if m.node_label.is_some() {
        return Some("a bot's rule may match node=<N> but not node-label=".into());
    }
    let bot_name = owner.strip_prefix("bot:").filter(|n| !n.is_empty());
    if let Some(name) = bot_name {
        if m.bot.as_deref() == Some(name) && m.owner.is_none() {
            let other: Vec<&str> = m
                .keys()
                .iter()
                .filter(|(k, v)| v.is_some() && *k != "bot" && *k != "node")
                .map(|(k, _)| *k)
                .collect();
            if !other.is_empty() {
                return Some(format!(
                    "a bot's own model/effort rule matches only bot={name}: not {}",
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
    /// A bot's runs. Only rules with `bot` set apply to bots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Stage 2 only: the node the run is placed on (`node:<id>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// Stage 2 only: a label of that node (`KEY` or `KEY=VALUE`).
    #[serde(
        default,
        rename = "node-label",
        skip_serializing_if = "Option::is_none"
    )]
    pub node_label: Option<String>,
}

impl Match {
    fn keys(&self) -> [(&'static str, Option<&String>); 8] {
        [
            ("workload", self.workload.as_ref()),
            ("repo", self.repo.as_ref()),
            ("goal", self.goal.as_ref()),
            ("label", self.label.as_ref()),
            ("bot", self.bot.as_ref()),
            ("owner", self.owner.as_ref()),
            ("node", self.node.as_ref()),
            ("node-label", self.node_label.as_ref()),
        ]
    }

    /// Whether it names a node key (`node=`, `node-label=`).
    pub fn names_node(&self) -> bool {
        self.node.is_some() || self.node_label.is_some()
    }

    /// Without its node keys: what an older node parses (its `Match`
    /// refuses unknown keys).
    pub fn without_node(&self) -> Match {
        Match {
            node: None,
            node_label: None,
            ..self.clone()
        }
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
            "node" => &mut self.node,
            "node-label" | "node_label" => &mut self.node_label,
            _ => bail!(
                "match key {key:?}: expected workload, repo, goal, label, bot, owner, node or node-label"
            ),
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
        if let Some(n) = &self.node {
            crate::node_bind::parse_placement(n)?;
        }
        if let Some(l) = &self.node_label {
            crate::node_bind::check_label(l)?;
        }
        Ok(())
    }

    /// The match with its node in stored form (`node:<id>`).
    pub fn normalized(&self) -> Result<Match> {
        let mut m = self.clone();
        if let Some(n) = &self.node {
            m.node = Some(crate::node_bind::parse_placement(n)?);
        }
        Ok(m)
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
            && eq(&self.node, &s.node)
            && self
                .node_label
                .as_ref()
                .is_none_or(|l| label_matches(l, &s.node_labels))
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

/// One `use` entry: `target[:model[:effort]]`; an empty part is the
/// harness's own default. A model may name its provider,
/// `provider/model` (`deepseek/deepseek-flash`, a [`crate::provider`] row):
/// the entry then runs only on a runtime holding a working login for that
/// provider ([`Use::fits`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Use {
    /// A harness or, on a stored rule, an exact runtime name. Keep the
    /// wire key: older nodes skip a name they do not serve.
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
        let harness = parts.next().unwrap_or_default().to_string();
        let part = |p: Option<&str>| p.filter(|p| !p.is_empty()).map(String::from);
        Self {
            harness,
            model: part(parts.next()),
            effort: part(parts.next()),
        }
    }

    /// Harness names always retain their original meaning, even if a
    /// runtime has the same name.
    pub fn targets(&self, name: &str, harness: &str) -> bool {
        self.harness == harness || (self.harness == name && !crate::harness::known(name))
    }

    /// Once selected, CLI arguments and model handling use the actual harness.
    pub fn on_harness(&self, harness: &str) -> Self {
        Self {
            harness: harness.into(),
            model: self.model.clone(),
            effort: self.effort.clone(),
        }
    }

    fn checked_on(&self, runtimes: &[Value]) -> Result<Self> {
        if crate::harness::known(&self.harness) {
            return self.checked();
        }
        let mut harnesses = runtimes
            .iter()
            .filter(|r| r["name"] == self.harness && r["pending"] != true)
            .filter_map(|r| r["harness"].as_str());
        let harness = harnesses.next().with_context(|| {
            format!(
                "unknown harness or runtime {:?} (see axe runtimes list)",
                self.harness
            )
        })?;
        if harnesses.any(|h| h != harness) {
            bail!("runtime {:?} has different harnesses across nodes; scope the rule to an owner or bot", self.harness);
        }
        let mut checked = self.on_harness(harness).checked()?;
        checked.harness.clone_from(&self.harness);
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

    pub fn fits_runtime(&self, name: &str, harness: &str, providers: &[&str]) -> bool {
        if !self.targets(name, harness) {
            return false;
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
        // Best effort here, as stored lists are read back through this too;
        // writes go through [`Use::checked`], which rejects.
        if let Ok(checked) = u.checked() {
            u = checked;
        }
        u.validate().with_context(|| format!("use {s:?}"))?;
        Ok(u)
    }
}

impl fmt::Display for Use {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.harness)?;
        match (&self.model, &self.effort) {
            (None, None) => Ok(()),
            (m, None) => write!(f, ":{}", m.as_deref().unwrap_or_default()),
            (m, Some(e)) => write!(f, ":{}:{e}", m.as_deref().unwrap_or_default()),
        }
    }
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
    /// Stage 1: the ordered node targets (`--on`, [`parse_on`]); the
    /// owner's alone (OD-1).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub on: Vec<String>,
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
        if self.uses.is_empty() && self.on.is_empty() {
            bail!("a rule needs at least one use entry (--use) or node target (--on)");
        }
        // No circularity (§2.2): Stage 1 picks the node Stage 2 matches on.
        if !self.on.is_empty() && self.matcher.names_node() {
            bail!("a rule with --on cannot match node= or node-label= (Stage 1 picks the node)");
        }
        let mut on: Vec<String> = Vec::new();
        for t in &self.on {
            let t = parse_on(t)?;
            if on.contains(&t) {
                bail!("--on {t} given twice");
            }
            on.push(t);
        }
        Ok(NewRule {
            matcher: self.matcher.normalized()?,
            uses: self
                .uses
                .iter()
                .map(|u| u.checked_on(runtimes))
                .collect::<Result<_>>()?,
            on,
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
    /// Stage 1 node targets (`--on`); empty: a Stage 2 rule only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub on: Vec<String>,
}

impl Rule {
    /// Whether it takes part in Stage 2 (runtime selection): it has `use`
    /// entries.
    pub fn stage2(&self) -> bool {
        !self.uses.is_empty()
    }

    /// What an older node parses: no node keys in its match.
    pub fn for_wire(&self) -> Rule {
        Rule {
            matcher: self.matcher.without_node(),
            ..self.clone()
        }
    }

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
    /// Stage 2: the node the run is placed on (`node:<id>`), if known.
    pub node: Option<String>,
    /// That node's labels.
    pub node_labels: Vec<String>,
}

/// The Stage 2 rule that applies (one with `use` entries): most specific,
/// then highest priority, then newest. A bot is matched only by rules that
/// name a bot.
pub fn select<'a>(rules: &'a [Rule], s: &Subject) -> Option<&'a Rule> {
    rules
        .iter()
        .filter(|r| {
            r.stage2() && r.matcher.matches(s) && (s.bot.is_none() || r.matcher.bot.is_some())
        })
        .max_by_key(|r| (r.matcher.specificity(), r.priority, r.id))
}

/// The Stage 1 rule that applies (one with `--on` targets): most specific,
/// then highest priority, then newest. Unlike [`select`], a rule naming no
/// bot (`--default --on ...`) applies to bots too: node order is fleet
/// policy (Walkthrough A). Node keys never take part (refused on such
/// rules).
pub fn select_on<'a>(rules: &'a [Rule], s: &Subject) -> Option<&'a Rule> {
    let s = Subject {
        node: None,
        node_labels: Vec::new(),
        ..s.clone()
    };
    rules
        .iter()
        .filter(|r| !r.on.is_empty() && r.matcher.matches(&s))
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
        on: match r.get::<_, Option<String>>(6)? {
            Some(raw) => parse(6, raw)?,
            None => Vec::new(),
        },
    })
}

/// Rules in the order they win: most specific first, then priority, then newest.
pub fn list(conn: &Connection) -> Result<Vec<Rule>> {
    let mut rules: Vec<Rule> = conn
        .prepare("SELECT id, matcher, uses, priority, created_at, owner, on_nodes FROM rules")?
        .query_map([], row)?
        .collect::<rusqlite::Result<_>>()?;
    rules.sort_by_key(|r| std::cmp::Reverse((r.matcher.specificity(), r.priority, r.id)));
    Ok(rules)
}

pub fn get(conn: &Connection, id: i64) -> Result<Rule> {
    conn.query_row(
        "SELECT id, matcher, uses, priority, created_at, owner, on_nodes FROM rules WHERE id=?1",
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
    let on = match r.on.is_empty() {
        true => None,
        false => Some(serde_json::to_string(&r.on)?),
    };
    conn.execute(
        "INSERT INTO rules(matcher,uses,priority,created_at,owner,on_nodes)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            serde_json::to_string(&r.matcher)?,
            serde_json::to_string(&r.uses)?,
            r.priority,
            db::now(),
            owner,
            on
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

/// The one-time import of a node's config rules. The first call writes
/// the `import` event and, when no rule is stored yet, the rules (each with an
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
    let present: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM rules)", [], |r| r.get(0))?;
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
        node: None,
        node_labels: Vec::new(),
    })
}

/// The subject of bot `name`: its name and repos.
///
/// Reads the bot's row only: the scheduler places a ready bot several
/// times a second, and [`crate::bot::get`] also counts its runs and events
/// (task 4276). A missing name still errors as `bot::get` does.
pub fn bot_subject(conn: &Connection, name: &str) -> Result<Subject> {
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
            on: Vec::new(),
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
            on: Vec::new(),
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
    }

    fn conn() -> Connection {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.keep().join("axe.db");
        db::open(&path).unwrap()
    }

    fn new(m: &[&str], uses: &[&str], priority: i64) -> NewRule {
        let r = rule(0, m, uses, priority);
        NewRule {
            on: Vec::new(),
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
