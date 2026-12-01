//! The one place a run's runtime, model and effort are resolved: the
//! layers built-in default -> project (the node config's limits and the
//! stored rule that matches the subject) -> bot (its primary and backup) ->
//! task (its agent pin) merge into one [`RuntimeConfig`]. The node then only
//! applies runtime health to it (`Dispatcher::pick`); the server labels each
//! runtime's uses with it (`server::runtimes_view`); `axe rule explain`
//! shows it.
//!
//! The project layer keeps today's selectors (owner decision (a), task
//! 1990): a rule matches on workload, repo, goal, label (the project is a
//! label), owner or bot, and the most specific rule wins its whole `use`
//! list ([`crate::rule::select`]); a bot sees only rules that name a bot.

use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::config::{Agent, Config};
use crate::rule::{Rule, Use};

/// The bot layer: a bot's primary runtime (or agent template) and backup.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotLayer {
    pub name: String,
    pub primary: String,
    #[serde(default)]
    pub backup: Option<String>,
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
}

impl Layers {
    /// Task `id`'s stored layers: the rule matching it, its agent pin.
    pub fn of_task(conn: &Connection, id: i64) -> Result<Layers> {
        let subject = crate::rule::task_subject(conn, id)?;
        let rules = crate::rule::list(conn)?;
        Ok(Layers {
            rule: crate::rule::select(&rules, &subject).cloned(),
            bot: None,
            task_agent: crate::db::get_task(conn, id)?.agent,
        })
    }

    /// Bot `name`'s stored layers: the rule naming it, its primary and
    /// backup.
    pub fn of_bot(conn: &Connection, name: &str) -> Result<Layers> {
        let subject = crate::rule::bot_subject(conn, name)?;
        let rules = crate::rule::list(conn)?;
        let b = crate::bot::get(conn, name)?;
        Ok(Layers {
            rule: crate::rule::select(&rules, &subject).cloned(),
            bot: Some(BotLayer {
                name: b.name,
                primary: b.agent,
                backup: b.backup,
            }),
            task_agent: None,
        })
    }
}

/// The node config's run limits for a project: `[defaults]`, then each
/// matching `[[rule]]` in file order, catch-all rules first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub max_runs: i64,
    pub max_resumes: Option<u64>,
    /// `[defaults] transcribe_voice`; `None`: the built-in default (on).
    #[serde(default)]
    pub transcribe_voice: Option<bool>,
}

impl Limits {
    pub fn of(cfg: &Config, project: &str) -> Limits {
        let r = cfg.resolve(project);
        Limits {
            max_runs: r.max_runs,
            max_resumes: r.max_resumes,
            transcribe_voice: r.transcribe_voice,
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
    /// The harness entries to walk, in order, with their model and effort:
    /// the matched rule's `use` list, else the built-in default harness.
    pub uses: Vec<Use>,
    /// The matched rule's `use` list, which sets the model and effort of a
    /// pinned or resumed runtime's harness; `None` with no rule.
    pub rule_uses: Option<Vec<Use>>,
    /// The matched rule (`rule:N (match)`), or `no rule`.
    pub rule_key: String,
    /// What picked the runtime, as runs record it: `task agent`, `bot
    /// primary`, or [`RuntimeConfig::rule_key`].
    pub why: String,
    pub max_runs: i64,
    pub max_resumes: Option<u64>,
    /// Whether a bot's voice messages are transcribed before its run
    /// (`transcribe.rs`): on by default, off with `[defaults]
    /// transcribe_voice = false` in the node config.
    #[serde(default = "on")]
    pub transcribe_voice: bool,
}

fn on() -> bool {
    true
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
    /// Merges the layers, most specific last: default -> project (`limits`,
    /// `l.rule`) -> bot -> task.
    pub fn resolve(l: &Layers, limits: Limits) -> RuntimeConfig {
        // Default and project.
        let rule = l.rule.as_ref();
        let rule_key = rule.map_or("no rule".to_string(), Rule::key);
        let mut c = RuntimeConfig {
            runtime: None,
            backup: None,
            uses: rule.map_or_else(default_uses, |r| r.uses.clone()),
            rule_uses: rule.map(|r| r.uses.clone()),
            why: rule_key.clone(),
            rule_key,
            max_runs: limits.max_runs,
            max_resumes: limits.max_resumes,
            transcribe_voice: limits.transcribe_voice.unwrap_or(true),
        };
        // Bot.
        if let Some(b) = &l.bot {
            let primary = match b.primary.trim() {
                "" => crate::harness::DEFAULT_AGENT.to_string(),
                p => p.to_string(),
            };
            c.runtime = Some(primary);
            c.backup = b.backup.clone();
            c.why = "bot primary".into();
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
    pub fn with(&self, harness: &str, providers: &[&str]) -> Option<Use> {
        self.rule_uses
            .as_ref()?
            .iter()
            .find(|u| u.fits(harness, providers))
            .cloned()
    }

    /// What a bot run on a runtime of `harness` holding `providers` driven
    /// by `agent` splices in: its [`bot_args`], then the matched rule's model
    /// and effort for that runtime ([`RuntimeConfig::with`]). `None`: the
    /// runtime cannot run bots.
    pub fn bot_args(
        &self,
        harness: &str,
        providers: &[&str],
        agent: &Agent,
    ) -> Option<Vec<String>> {
        let mut args = bot_args(Some(harness), agent)?;
        if let Some(u) = self.with(harness, providers) {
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
            id,
            matcher: Match {
                label: Some("p".into()),
                ..Default::default()
            },
            uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
            priority: 0,
            created_at: String::new(),
        }
    }

    const LIMITS: Limits = Limits {
        max_runs: 6,
        max_resumes: None,
        transcribe_voice: None,
    };

    fn u(h: &str, m: Option<&str>, e: Option<&str>) -> Use {
        Use {
            harness: h.into(),
            model: m.map(Into::into),
            effort: e.map(Into::into),
        }
    }

    /// default -> project -> bot -> task, one row each.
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
                name: "a project rule replaces the default whole",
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
        for r in rows {
            let c = RuntimeConfig::resolve(&r.layers, LIMITS);
            assert_eq!(c.runtime.as_deref(), r.runtime, "{}", r.name);
            assert_eq!(c.why, r.why, "{}", r.name);
            assert_eq!(c.uses, r.uses, "{}", r.name);
            assert_eq!(c.with("claude-code", &[]), r.with_claude, "{}", r.name);
            assert_eq!(c.with("codex", &[]), r.with_codex, "{}", r.name);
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
    }

    #[test]
    fn limits_merge_defaults_then_project_rules() {
        let cfg = Config::parse(
            "[defaults]\nmax_runs = 9\n[[rule]]\nmatch = { project = \"a\" }\nmax_runs = 3\nmax_resumes = 2\n\
             [[rule]]\nmax_resumes = 5\n",
        )
        .unwrap();
        assert_eq!(
            Limits::of(&cfg, "a"),
            Limits {
                max_runs: 3,
                max_resumes: Some(2),
                transcribe_voice: None,
            }
        );
        assert_eq!(
            Limits::of(&cfg, "b"),
            Limits {
                max_runs: 9,
                max_resumes: Some(5),
                transcribe_voice: None,
            }
        );
    }

    /// Voice transcription: on by default, one switch in `[defaults]` turns it off.
    #[test]
    fn transcribe_voice_is_on_unless_defaults_turn_it_off() {
        let bot_layers = Layers {
            bot: Some(BotLayer {
                name: "b".into(),
                primary: "claude-1".into(),
                backup: None,
            }),
            ..Default::default()
        };
        let on = Config::parse("").unwrap();
        assert!(RuntimeConfig::resolve(&bot_layers, Limits::of(&on, "")).transcribe_voice);
        let off = Config::parse("[defaults]\ntranscribe_voice = false\n").unwrap();
        assert!(!RuntimeConfig::resolve(&bot_layers, Limits::of(&off, "")).transcribe_voice);
        assert!(
            !RuntimeConfig::resolve(&Layers::default(), Limits::of(&off, "p")).transcribe_voice
        );
    }
}
