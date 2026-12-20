//! The one place a run's runtime, model and effort are resolved: the
//! layers built-in default -> rule (the node config's limits and the
//! stored rule that matches the subject) -> bot (its primary and backup) ->
//! use (the `use` list stored on the task, its routine, the bot's next wake
//! or that wake's schedule, [`UseLayer`]) -> task (its agent pin) merge into
//! one [`RuntimeConfig`]. The node then only
//! applies runtime health to it (`Dispatcher::pick`); the server labels each
//! runtime's uses with it (`server::runtimes_view`); `axe rule explain`
//! shows it.
//!
//! The rule layer keeps today's selectors (owner decision (a), task
//! 1990): a rule matches on workload, repo, goal, label, owner or bot, and the most specific rule wins its whole `use`
//! list ([`crate::rule::select`]); a bot sees only rules that name a bot.

use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::config::{Agent, Config};
use crate::rule::{Rule, Use};

/// The bot layer: a bot's primary runtime (or agent template), optional backup,
/// and last session agent (for sibling stickiness on rule-driven failover).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotLayer {
    pub name: String,
    pub primary: String,
    #[serde(default)]
    pub backup: Option<String>,
    #[serde(default)]
    pub session_agent: Option<String>,
}

/// The use layer: a `use` list stored on the subject itself, the most
/// specific match. Its entries go first and the matched rule's (or the
/// default harness) stay after them as fallbacks, so the node walks one
/// list ([`RuntimeConfig::uses`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UseLayer {
    /// Where the list is stored: `task`, `routine 12`, `wake 55`,
    /// `schedule nightly (wake 55)`.
    pub source: String,
    pub uses: Vec<Use>,
}

impl UseLayer {
    /// `<source> use (<entries>)`, as runs and `axe rule explain` name it.
    pub fn key(&self) -> String {
        let uses: Vec<String> = self.uses.iter().map(Use::to_string).collect();
        format!("{} use ({})", self.source, uses.join(", "))
    }
}

/// What the server stores for one subject (a task or a bot): the matched
/// rule, the bot row, the task pin. The node fetches it in one operation
/// (`runtime_layers`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Layers {
    /// The stored rule [`crate::rule::select`] picked for the subject.
    #[serde(default)]
    pub rule: Option<Rule>,
    /// Set for a bot.
    #[serde(default)]
    pub bot: Option<BotLayer>,
    /// A task's agent pin (`axe task add --agent`).
    #[serde(default)]
    pub task_agent: Option<String>,
    /// The `use` list stored on the subject, if any.
    #[serde(default)]
    pub uses: Option<UseLayer>,
}

impl Layers {
    /// Task `id`'s stored layers: the rule matching it, its agent pin.
    pub fn of_task(conn: &Connection, id: i64) -> Result<Layers> {
        Self::of_task_on(conn, id, None)
    }

    /// [`Layers::of_task`] for a run on node `node` (`node:<id>`): Stage 2
    /// rules may match it (`node=`, `node-label=`, [`on_node`]).
    pub fn of_task_on(conn: &Connection, id: i64, node: Option<&str>) -> Result<Layers> {
        let subject = on_node(conn, crate::rule::task_subject(conn, id)?, node)?;
        let rules = crate::rule::list(conn)?;
        Ok(Layers {
            rule: crate::rule::select(&rules, &subject).cloned(),
            bot: None,
            task_agent: crate::db::get_task(conn, id)?.agent,
            uses: task_uses(conn, id)?,
        }
        .node_rule())
    }

    /// Bot `name`'s stored layers: the rule naming it, its primary and
    /// backup.
    pub fn of_bot(conn: &Connection, name: &str) -> Result<Layers> {
        Self::of_bot_on(conn, name, None)
    }

    /// [`Layers::of_bot`] for a run on node `node`.
    pub fn of_bot_on(conn: &Connection, name: &str, node: Option<&str>) -> Result<Layers> {
        let subject = on_node(conn, crate::rule::bot_subject(conn, name)?, node)?;
        let rules = crate::rule::list(conn)?;
        let b = crate::bot::get(conn, name)?;
        Ok(Layers {
            rule: crate::rule::select(&rules, &subject).cloned(),
            bot: Some(BotLayer {
                name: b.name,
                primary: b.agent,
                backup: b.backup,
                session_agent: b.session_agent,
            }),
            task_agent: None,
            uses: crate::bot::next_wake_uses(conn, b.id, crate::remote::epoch())?,
        }
        .node_rule())
    }

    /// A winning rule that names the node (`node=`, `node-label=`) is that
    /// node's own runtime list (store doc
    /// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.2,
    /// Walkthrough A): it goes out as a use layer, so it lifts a bot's
    /// primary and backup there, and an older node, whose rule match
    /// refuses node keys, never parses it.
    fn node_rule(mut self) -> Layers {
        let Some(r) = self.rule.as_ref().filter(|r| r.matcher.names_node()) else {
            return self;
        };
        let mut uses = self
            .uses
            .as_ref()
            .map(|u| u.uses.clone())
            .unwrap_or_default();
        for u in &r.uses {
            if !uses.contains(u) {
                uses.push(u.clone());
            }
        }
        let source = match &self.uses {
            Some(u) => format!("{} > {}", u.source, r.key()),
            None => r.key(),
        };
        self.uses = Some(UseLayer { source, uses });
        self.rule = None;
        self
    }
}

/// `s` as matched on node `node` (its id and labels; `None`: unplaced, so
/// no `node=` rule matches).
fn on_node(
    conn: &Connection,
    mut s: crate::rule::Subject,
    node: Option<&str>,
) -> Result<crate::rule::Subject> {
    if let Some(n) = node.filter(|n| crate::node_bind::dispatcher_of(n).is_some()) {
        s.node_labels = crate::node_bind::dispatcher_of(n)
            .map(|id| crate::node_bind::meta(conn, id).map(|m| m.labels))
            .transpose()
            .ok()
            .flatten()
            .unwrap_or_default();
        s.node = Some(n.to_string());
    }
    Ok(s)
}

/// Task `id`'s use layer: its own `use` event, else the `use` of the
/// routine occurrence that created it.
fn task_uses(conn: &Connection, id: i64) -> Result<Option<UseLayer>> {
    if let Some(uses) = crate::db::current_uses(conn, id)? {
        return Ok(Some(UseLayer {
            source: "task".into(),
            uses,
        }));
    }
    Ok(
        crate::routine::occurrence_uses(conn, id)?.map(|(routine, uses)| UseLayer {
            source: format!("routine {routine}"),
            uses,
        }),
    )
}

/// The node config's run limits for a task: `[defaults]`, then each
/// `[[rule]]` matching its labels or owner in file order, catch-all rules
/// first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub max_runs: i64,
    pub max_resumes: Option<u64>,
}

impl Limits {
    /// `labels`: the task's.
    pub fn of(cfg: &Config, labels: &[String], owner: Option<&str>) -> Limits {
        let r = cfg.resolve(labels, owner);
        Limits {
            max_runs: r.max_runs,
            max_resumes: r.max_resumes,
        }
    }
}

/// A subject's resolved runtime config (before health).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuntimeConfig {
    /// The pinned runtime or agent template: the task's pin, or the bot's
    /// primary. `None`: walk [`RuntimeConfig::uses`].
    pub runtime: Option<String>,
    /// A bot's backup runtime.
    pub backup: Option<String>,
    /// A bot's last session runtime, kept sticky across sibling runtimes on
    /// rule-driven failover.
    #[serde(default)]
    pub session_agent: Option<String>,
    /// The harness entries to walk, in order, with their model and effort:
    /// the use layer's entries, then the matched rule's `use` list, else the
    /// built-in default harness.
    pub uses: Vec<Use>,
    /// The use layer's and matched rule's entries, which set the model and
    /// effort of a pinned or resumed runtime's harness; `None` with neither.
    pub rule_uses: Option<Vec<Use>>,
    /// Entries from the task's own `--use` override (`source == "task"`),
    /// which take precedence over a routine template's legacy `model`/`effort`
    /// profile.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_uses: Vec<Use>,
    /// The matched rule (`rule:N (match)`), or `no rule`; with a use layer,
    /// `<source> use (<entries>) > <rule>`.
    pub rule_key: String,
    /// What picked the runtime, as runs record it: `task agent`, `bot
    /// primary`, or [`RuntimeConfig::rule_key`].
    pub why: String,
    pub max_runs: i64,
    pub max_resumes: Option<u64>,
}

/// The arguments a bot run on a runtime of `harness` driven by agent
/// template `agent` splices in before its prompt: the harness default
/// (`harness::Harness::bot_args`), overridden whole by the agent's
/// `bot_args`. `None`: neither, so the runtime cannot run bots. The one
/// source of bot arguments; [`RuntimeConfig::bot_args`] adds the rule's
/// model and effort.
pub fn bot_args(harness: Option<&str>, agent: &Agent) -> Option<Vec<String>> {
    if let Some(a) = &agent.bot_args {
        return Some(a.clone());
    }
    let h = crate::harness::get(harness?)?;
    Some(h.bot_args.iter().map(|a| a.to_string()).collect())
}

/// The built-in default layer: the default harness, no model or effort.
fn default_uses() -> Vec<Use> {
    vec![Use {
        harness: crate::harness::DEFAULT_HARNESS.into(),
        model: None,
        effort: None,
    }]
}

impl RuntimeConfig {
    /// Merges the layers, most specific last: default -> rule (`limits`,
    /// `l.rule`) -> bot -> use -> task.
    pub fn resolve(l: &Layers, limits: Limits) -> RuntimeConfig {
        // Default and rule.
        let rule = l.rule.as_ref();
        let rule_key = rule.map_or("no rule".to_string(), Rule::key);
        let mut c = RuntimeConfig {
            runtime: None,
            backup: None,
            session_agent: None,
            uses: rule.map_or_else(default_uses, |r| r.uses.clone()),
            rule_uses: rule.map(|r| r.uses.clone()),
            task_uses: Vec::new(),
            why: rule_key.clone(),
            rule_key,
            max_runs: limits.max_runs,
            max_resumes: limits.max_resumes,
        };
        // Bot.
        if let Some(b) = &l.bot {
            let primary = match b.primary.trim() {
                "" => crate::harness::DEFAULT_AGENT.to_string(),
                p => p.to_string(),
            };
            c.runtime = Some(primary);
            c.backup = b.backup.clone();
            c.session_agent = b.session_agent.clone();
            c.why = "bot primary".into();
        }
        // Use: its entries first, then the rule's (or the default) not
        // already listed. It picks the harness, so it lifts a bot's pin.
        if let Some(u) = &l.uses {
            let mut uses = u.uses.clone();
            for e in &c.uses {
                if !uses.contains(e) {
                    uses.push(e.clone());
                }
            }
            c.uses = uses.clone();
            c.rule_uses = Some(uses);
            if u.source == "task" {
                c.task_uses = u.uses.clone();
            }
            c.rule_key = format!("{} > {}", u.key(), c.rule_key);
            c.why = c.rule_key.clone();
            c.runtime = None;
            c.backup = None;
            c.session_agent = None;
        }
        // Task.
        if let Some(a) = &l.task_agent {
            c.runtime = Some(a.clone());
            c.why = "task agent".into();
        }
        c
    }

    /// The model and effort a run on a runtime of `harness` holding key
    /// logins for `providers` (`Runtime::providers`) gets from the matched
    /// rule: its first entry the runtime serves ([`Use::fits`]). `None`: the
    /// runtime's own default model, never a model it has no login for.
    pub fn with(&self, name: &str, harness: &str, providers: &[&str]) -> Option<Use> {
        self.rule_uses
            .as_ref()?
            .iter()
            .find(|u| u.fits_runtime(name, harness, providers))
            .map(|u| u.on_harness(harness))
    }

    /// Whether `u` came from the task's own `--use` override (more specific
    /// than a routine template's `model`/`effort` profile).
    pub fn is_task_use(&self, u: Option<&Use>) -> bool {
        u.is_some_and(|e| self.task_uses.contains(e))
    }

    /// What a bot run on a runtime of `harness` holding `providers` driven
    /// by `agent` splices in: its [`bot_args`], then the matched rule's model
    /// and effort for that runtime ([`RuntimeConfig::with`]). `None`: the
    /// runtime cannot run bots.
    pub fn bot_args(
        &self,
        name: &str,
        harness: &str,
        providers: &[&str],
        agent: &Agent,
    ) -> Option<Vec<String>> {
        let mut args = bot_args(Some(harness), agent)?;
        if let Some(u) = self.with(name, harness, providers) {
            args.extend(u.args());
        }
        Some(args)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rule::Match;

    fn rule(id: i64, uses: &str) -> Rule {
        Rule {
            on: Vec::new(),
            id,
            matcher: Match {
                label: Some("p".into()),
                ..Default::default()
            },
            uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
            priority: 0,
            created_at: String::new(),
            owner: None,
        }
    }

    const LIMITS: Limits = Limits {
        max_runs: 6,
        max_resumes: None,
    };

    fn u(h: &str, m: Option<&str>, e: Option<&str>) -> Use {
        Use {
            harness: h.into(),
            model: m.map(Into::into),
            effort: e.map(Into::into),
        }
    }

    /// default -> rule -> bot -> task, one row each.
    #[test]
    fn layers_resolve_most_specific_last() {
        struct Row {
            name: &'static str,
            layers: Layers,
            runtime: Option<&'static str>,
            why: &'static str,
            uses: Vec<Use>,
            with_claude: Option<Use>,
            with_codex: Option<Use>,
        }
        let bot = |primary: &str, backup: Option<&str>| BotLayer {
            name: "b".into(),
            primary: primary.into(),
            backup: backup.map(Into::into),
            session_agent: None,
        };
        let rows = [
            Row {
                name: "no rule -> the default harness",
                layers: Layers::default(),
                runtime: None,
                why: "no rule",
                uses: vec![u("claude-code", None, None)],
                with_claude: None,
                with_codex: None,
            },
            Row {
                name: "a label rule replaces the default whole",
                layers: Layers {
                    rule: Some(rule(2, "codex:gpt-5:low claude-code:opus")),
                    ..Default::default()
                },
                runtime: None,
                why: "rule:2 (label=p)",
                uses: vec![
                    u("codex", Some("gpt-5"), Some("low")),
                    u("claude-code", Some("opus"), None),
                ],
                with_claude: Some(u("claude-code", Some("opus"), None)),
                with_codex: Some(u("codex", Some("gpt-5"), Some("low"))),
            },
            Row {
                name: "a bot runs on its primary (#190); a bot rule sets only model and effort",
                layers: Layers {
                    rule: Some(rule(3, "claude-code:sonnet:low")),
                    bot: Some(bot("codex-1", Some("claude-1"))),
                    ..Default::default()
                },
                runtime: Some("codex-1"),
                why: "bot primary",
                uses: vec![u("claude-code", Some("sonnet"), Some("low"))],
                with_claude: Some(u("claude-code", Some("sonnet"), Some("low"))),
                with_codex: None,
            },
            Row {
                name: "a bot with no agent runs on the default agent",
                layers: Layers {
                    bot: Some(bot("", None)),
                    ..Default::default()
                },
                runtime: Some("claude"),
                why: "bot primary",
                uses: vec![u("claude-code", None, None)],
                with_claude: None,
                with_codex: None,
            },
            Row {
                name: "a task pin keeps the rule's model and effort",
                layers: Layers {
                    rule: Some(rule(4, "codex:gpt-5:high")),
                    task_agent: Some("codex".into()),
                    ..Default::default()
                },
                runtime: Some("codex"),
                why: "task agent",
                uses: vec![u("codex", Some("gpt-5"), Some("high"))],
                with_claude: None,
                with_codex: Some(u("codex", Some("gpt-5"), Some("high"))),
            },
        ];
        let layer = |source: &str, uses: &str| UseLayer {
            source: source.into(),
            uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
        };
        let rows = rows.into_iter().chain([
            Row {
                name: "a use layer goes first; the rule's entries stay as fallbacks",
                layers: Layers {
                    rule: Some(rule(5, "claude-code:opus codex")),
                    uses: Some(layer("task", "codex:gpt-5:high")),
                    ..Default::default()
                },
                runtime: None,
                why: "task use (codex:gpt-5:high) > rule:5 (label=p)",
                uses: vec![
                    u("codex", Some("gpt-5"), Some("high")),
                    u("claude-code", Some("opus"), None),
                    u("codex", None, None),
                ],
                with_claude: Some(u("claude-code", Some("opus"), None)),
                with_codex: Some(u("codex", Some("gpt-5"), Some("high"))),
            },
            Row {
                name: "with no rule, the default harness is the fallback",
                layers: Layers {
                    uses: Some(layer("routine 3", "codex::low")),
                    ..Default::default()
                },
                runtime: None,
                why: "routine 3 use (codex::low) > no rule",
                uses: vec![u("codex", None, Some("low")), u("claude-code", None, None)],
                with_claude: Some(u("claude-code", None, None)),
                with_codex: Some(u("codex", None, Some("low"))),
            },
            Row {
                name: "a wake's use lifts the bot's primary: the walk picks the harness",
                layers: Layers {
                    bot: Some(bot("claude-1", Some("claude-2"))),
                    uses: Some(layer("wake 9", "codex:gpt-5")),
                    ..Default::default()
                },
                runtime: None,
                why: "wake 9 use (codex:gpt-5) > no rule",
                uses: vec![
                    u("codex", Some("gpt-5"), None),
                    u("claude-code", None, None),
                ],
                with_claude: Some(u("claude-code", None, None)),
                with_codex: Some(u("codex", Some("gpt-5"), None)),
            },
            Row {
                name: "a task pin still picks the runtime; the use sets its model and effort",
                layers: Layers {
                    task_agent: Some("claude-1".into()),
                    uses: Some(layer("task", "claude-code:sonnet:low")),
                    ..Default::default()
                },
                runtime: Some("claude-1"),
                why: "task agent",
                uses: vec![
                    u("claude-code", Some("sonnet"), Some("low")),
                    u("claude-code", None, None),
                ],
                with_claude: Some(u("claude-code", Some("sonnet"), Some("low"))),
                with_codex: None,
            },
        ]);
        for r in rows {
            let c = RuntimeConfig::resolve(&r.layers, LIMITS);
            assert_eq!(c.runtime.as_deref(), r.runtime, "{}", r.name);
            assert_eq!(c.why, r.why, "{}", r.name);
            assert_eq!(c.uses, r.uses, "{}", r.name);
            assert_eq!(
                c.with("claude-1", "claude-code", &[]),
                r.with_claude,
                "{}",
                r.name
            );
            assert_eq!(c.with("codex-1", "codex", &[]), r.with_codex, "{}", r.name);
            assert_eq!(c.max_runs, 6, "{}", r.name);
        }
        let b = RuntimeConfig::resolve(
            &Layers {
                bot: Some(bot("codex-1", Some("claude-1"))),
                ..Default::default()
            },
            LIMITS,
        );
        assert_eq!(b.backup.as_deref(), Some("claude-1"));
        assert_eq!(b.rule_key, "no rule");
        let w = RuntimeConfig::resolve(
            &Layers {
                bot: Some(bot("codex-1", Some("claude-1"))),
                uses: Some(layer("wake 9", "codex")),
                ..Default::default()
            },
            LIMITS,
        );
        assert_eq!(
            w.backup, None,
            "a use layer lifts the backup with the primary"
        );
    }

    #[test]
    fn limits_merge_defaults_then_label_and_owner_rules() {
        let cfg = Config::parse(
            "[defaults]\nmax_runs = 9\n[[rule]]\nmatch = { project = \"a\" }\nmax_runs = 3\nmax_resumes = 2\n\
             [[rule]]\nmax_resumes = 5\n\
             [[rule]]\nmatch = { label = \"x\", owner = \"bot:o\" }\nmax_runs = 1\n\
             [[rule]]\nmatch = { owner = \"bot:o\" }\nmax_runs = 4\n",
        )
        .unwrap();
        let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // `match.project` is the deprecated name of `match.label`.
        assert_eq!(
            Limits::of(&cfg, &l(&["b", "a"]), None),
            Limits {
                max_runs: 3,
                max_resumes: Some(2),
            }
        );
        assert_eq!(
            Limits::of(&cfg, &l(&["b"]), None),
            Limits {
                max_runs: 9,
                max_resumes: Some(5),
            }
        );
        assert_eq!(Limits::of(&cfg, &l(&["b"]), Some("bot:o")).max_runs, 4);
        // The rule matching two keys applies after the one matching one,
        // whatever their file order.
        assert_eq!(Limits::of(&cfg, &l(&["x"]), Some("bot:o")).max_runs, 1);
        assert_eq!(Limits::of(&cfg, &l(&["x"]), None).max_runs, 9);
    }

    #[test]
    fn bot_layer_preserves_session_agent_and_rule_uses() {
        let mut conn = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        let actor = crate::db::Actor::new("owner");
        let new_bot: crate::bot::NewBot =
            serde_json::from_value(serde_json::json!({"name": "cos", "agent": "claude-1"}))
                .unwrap();
        crate::bot::create(&mut conn, &actor, &new_bot, 1_800_000_000).unwrap();
        // Record a context session on codex-1 so `Layers::of_bot` sees it.
        let b = crate::bot::get(&conn, "cos").unwrap();
        let ctx_id = crate::bot_context::ensure(&conn, b.id, "background").unwrap();
        conn.execute(
            "UPDATE bot_contexts SET session_agent='codex-1', session_id='sid-1', last_run_at='2026-12-20T00:00:00Z' WHERE id=?1",
            [ctx_id],
        )
        .unwrap();
        let mut m = Match::default();
        m.set("bot=cos").unwrap();
        crate::rule::add(
            &mut conn,
            &actor,
            &crate::rule::NewRule {
                on: Vec::new(),
                matcher: m,
                uses: vec![
                    "claude-code:opus:medium".parse().unwrap(),
                    "codex:gpt-5.4:medium".parse().unwrap(),
                ],
                priority: 0,
            },
        )
        .unwrap();
        let layers = Layers::of_bot(&conn, "cos").unwrap();
        assert_eq!(
            layers.bot.as_ref().and_then(|b| b.session_agent.as_deref()),
            Some("codex-1")
        );
        let cfg = RuntimeConfig::resolve(&layers, LIMITS);
        assert_eq!(cfg.session_agent.as_deref(), Some("codex-1"));
        assert_eq!(cfg.rule_uses.as_ref().map(Vec::len), Some(2));
    }
}
