//! The one place a run's walk list, model and effort are resolved: the
//! layers built-in default -> rule (the node config's limits and the
//! stored rule that matches the subject) -> use (the `use` list stored on
//! the task, its routine, the bot's next wake or that wake's schedule,
//! [`UseLayer`]) -> task (its agent pin) merge into one [`RuntimeConfig`].
//! The server resolves it to (node, runtime) tuples and places the work
//! (`crate::placement`); a node gets the list projected onto itself
//! ([`Layers::of_task_on`]) and only applies runtime health to it
//! (`Dispatcher::pick`); `axe rule explain` shows it.
//!
//! The rule layer keeps today's selectors (owner decision (a), task
//! 1990): a rule matches on workload, repo, goal, label, owner, bot or a bot
//! run's channel, and the most specific rule wins its whole `use`
//! list ([`crate::rule::select`]); a bot sees only rules that name a bot or a
//! channel.

use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::config::{Agent, Config};
use crate::rule::{Rule, Use};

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
    /// A bot's last session runtime on the asking node: a run there tries
    /// it first ([`crate::placement`], session first).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// A task's agent pin (`axe task add --agent`).
    #[serde(default)]
    pub task_agent: Option<String>,
    /// The `use` list stored on the subject, if any.
    #[serde(default)]
    pub uses: Option<UseLayer>,
    /// For a task no rule matches: what its owner bot itself runs on (the
    /// entries of the bot's rule). They go last, so a task never lacks a
    /// runtime while its bot has one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owner_uses: Vec<Use>,
}

impl Layers {
    /// `Some([])` when all the task's entries name other nodes.
    fn own_task_uses(&self) -> Option<&[Use]> {
        self.uses
            .as_ref()
            .filter(|u| u.source == "task")
            .map(|u| u.uses.as_slice())
    }

    /// A task's own `--use` can rule out its stored session. A legacy
    /// `--agent` pin takes precedence, and inherited choices never force
    /// a restart. Check the projected layer before rule fallbacks are added.
    pub fn task_allows_resume(&self, serves: impl Fn(&Use) -> bool) -> bool {
        self.task_agent.is_some()
            || self
                .own_task_uses()
                .is_none_or(|uses| uses.iter().any(serves))
    }

    /// Task `id`'s stored layers: the rule matching it, its agent pin.
    pub fn of_task(conn: &Connection, id: i64) -> Result<Layers> {
        Self::of_task_on(conn, id, None)
    }

    /// [`Layers::of_task`] as node `node` (`node:<id>`) gets it: the
    /// lists projected onto that node ([`Layers::on`]).
    pub fn of_task_on(conn: &Connection, id: i64, node: Option<&str>) -> Result<Layers> {
        let subject = crate::rule::task_subject(conn, id)?;
        let rules = crate::rule::list(conn)?;
        let rule = crate::rule::select(&rules, &subject).cloned();
        let owner_uses = match (&rule, &subject.owner) {
            (None, Some(owner)) => bot_uses(conn, owner)?,
            _ => Vec::new(),
        };
        Ok(Layers {
            rule,
            session: None,
            task_agent: crate::db::get_task(conn, id)?.agent,
            uses: task_uses(conn, id)?,
            owner_uses,
        }
        .on(node))
    }

    /// Bot `name`'s stored layers for a run on `channel` (`None`: apart from
    /// any run, so no `channel=` rule): the rule naming it and its next
    /// wake's use list.
    pub fn of_bot(conn: &Connection, name: &str, channel: Option<&str>) -> Result<Layers> {
        Self::of_bot_on(conn, name, channel, None)
    }

    /// [`Layers::of_bot`] as node `node` gets it ([`Layers::on`]), with the
    /// runtime of the bot's last session there.
    pub fn of_bot_on(
        conn: &Connection,
        name: &str,
        channel: Option<&str>,
        node: Option<&str>,
    ) -> Result<Layers> {
        let subject = crate::rule::bot_subject(conn, name, channel)?;
        let rules = crate::rule::list(conn)?;
        // Its id only: the scheduler asks for every ready bot each tick, and
        // `bot::get` counts its runs.
        let id: i64 = conn.query_row("SELECT id FROM bots WHERE name=?1", [name], |r| r.get(0))?;
        let session = match node {
            Some(n) => crate::bot_context::last_session_on(conn, id, n)?,
            None => None,
        };
        Ok(Layers {
            rule: crate::rule::select(&rules, &subject).cloned(),
            session,
            task_agent: None,
            uses: crate::bot::next_wake_uses(conn, id, crate::remote::epoch())?,
            owner_uses: Vec::new(),
        }
        .on(node))
    }

    /// The layers as node `node` (`node:<id>`) gets them: its lists keep
    /// the entries for every node and the tuples on `node` (without their
    /// node part, which an older node cannot parse); tuples on other nodes
    /// go. `None`: unprojected (the server's own view).
    pub fn on(mut self, node: Option<&str>) -> Layers {
        let Some(node) = node else {
            return self;
        };
        let id = crate::node_bind::dispatcher_of(node);
        let project = |uses: &[Use]| -> Vec<Use> {
            uses.iter()
                .filter(|u| u.node.is_none() || u.node.as_deref() == id)
                .map(|u| u.on_node(None))
                .collect()
        };
        if let Some(r) = self.rule.as_mut() {
            r.uses = project(&r.uses);
        }
        if let Some(u) = self.uses.as_mut() {
            u.uses = project(&u.uses);
        }
        self.owner_uses = project(&self.owner_uses);
        self
    }
}

/// What task owner `owner` runs on itself, when it is a bot: the entries of
/// its own rule.
fn bot_uses(conn: &Connection, owner: &str) -> Result<Vec<Use>> {
    let rule = match owner.strip_prefix("bot:") {
        Some(name) => crate::rule::bot_rule(conn, name)?,
        None => None,
    };
    Ok(rule.map_or_else(Vec::new, |r| r.uses))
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
    /// Limits that change nothing in placement (the walk list only).
    pub const ANY: Limits = Limits {
        max_runs: 1,
        max_resumes: None,
    };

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
    /// The pinned runtime or agent template: the task's pin. `None`: walk
    /// [`RuntimeConfig::uses`].
    pub runtime: Option<String>,
    /// A bot's last session runtime on this node: tried first when an
    /// entry of the list runs on it.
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
    /// What picked the runtime, as runs record it: `task agent`, or
    /// [`RuntimeConfig::rule_key`].
    pub why: String,
    pub max_runs: i64,
    pub max_resumes: Option<u64>,
}

/// The arguments a bot run on a runtime of `harness` driven by agent
/// template `agent` splices in before its prompt: the harness default
/// (`harness::Harness::bot_args`), overridden whole by the agent's
/// `bot_args`. `None`: neither, so the runtime cannot run bots. The node
/// adds the selected entry's model and effort.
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
        node: None,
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
            session_agent: l.session.clone(),
            uses: rule.map_or_else(default_uses, |r| r.uses.clone()),
            rule_uses: rule.map(|r| r.uses.clone()),
            task_uses: l.own_task_uses().unwrap_or_default().to_vec(),
            why: rule_key.clone(),
            rule_key,
            max_runs: limits.max_runs,
            max_resumes: limits.max_resumes,
        };
        // Use: its entries first, then the rule's (or the default) not
        // already listed.
        if let Some(u) = &l.uses {
            let mut uses = u.uses.clone();
            for e in &c.uses {
                if !uses.contains(e) {
                    uses.push(e.clone());
                }
            }
            c.uses = uses.clone();
            c.rule_uses = Some(uses);
            c.rule_key = format!("{} > {}", u.key(), c.rule_key);
            c.why = c.rule_key.clone();
        }
        // Task.
        if let Some(a) = &l.task_agent {
            c.runtime = Some(a.clone());
            c.why = "task agent".into();
        } else {
            // Its owner bot's own entries, after everything else.
            for e in &l.owner_uses {
                if !c.uses.contains(e) {
                    c.uses.push(e.clone());
                }
            }
        }
        c
    }

    /// The model and effort a run on a runtime of `harness` holding key
    /// logins for `providers` (`Runtime::providers`) gets from the matched
    /// rule: its first entry the runtime serves ([`Use::fits`]) that sets a
    /// model or effort or names a harness (an entry naming the runtime with
    /// neither takes them from the harness's entry). `None`: the runtime's
    /// own default model, never a model it has no login for.
    pub fn with(&self, name: &str, harness: &str, providers: &[&str]) -> Option<Use> {
        self.rule_uses
            .as_ref()?
            .iter()
            .filter(|u| !u.names_runtime() || u.model.is_some() || u.effort.is_some())
            .find(|u| u.fits_runtime(name, harness, providers))
            .map(|u| u.on_harness(harness))
    }

    /// The model and effort entry `u` runs with on runtime `name` of
    /// `harness`: its own, or for an entry naming the runtime with neither,
    /// [`RuntimeConfig::with`].
    pub fn entry_on(&self, u: &Use, name: &str, harness: &str, providers: &[&str]) -> Use {
        if u.names_runtime() && u.model.is_none() && u.effort.is_none() {
            if let Some(w) = self.with(name, harness, providers) {
                return w;
            }
        }
        u.on_harness(harness)
    }

    /// Whether `u` came from the task's own `--use` override (more specific
    /// than a routine template's `model`/`effort` profile).
    pub fn is_task_use(&self, u: Option<&Use>) -> bool {
        u.is_some_and(|e| self.task_uses.contains(e))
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
            owner: None,
        }
    }

    const LIMITS: Limits = Limits {
        max_runs: 6,
        max_resumes: None,
    };

    fn u(h: &str, m: Option<&str>, e: Option<&str>) -> Use {
        Use {
            node: None,
            harness: h.into(),
            model: m.map(Into::into),
            effort: e.map(Into::into),
        }
    }

    #[test]
    fn only_the_tasks_own_applicable_entries_restrict_resume() {
        let allows = |source: &str, entry: &str, pin: Option<&str>| {
            Layers {
                uses: Some(UseLayer {
                    source: source.into(),
                    uses: vec![Use::rule_entry(entry)],
                }),
                task_agent: pin.map(String::from),
                ..Default::default()
            }
            .on(Some("node:here"))
            .task_allows_resume(|u| u.fits_runtime("codex-1", "codex", &[]))
        };
        assert!(allows("task", "codex-1", None));
        assert!(!allows("task", "codex-2", None));
        assert!(!allows("task", "other/codex", None));
        assert!(allows("routine 1", "claude-code", None));
        assert!(allows("task", "claude-code", Some("codex-1")));
    }

    /// default -> rule -> use -> task, one row each.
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
    }

    #[test]
    fn limits_merge_defaults_then_label_and_owner_rules() {
        let cfg = Config::parse(
            "[defaults]\nmax_runs = 9\n[[rule]]\nmatch = { label = \"a\" }\nmax_runs = 3\nmax_resumes = 2\n\
             [[rule]]\nmax_resumes = 5\n\
             [[rule]]\nmatch = { label = \"x\", owner = \"bot:o\" }\nmax_runs = 1\n\
             [[rule]]\nmatch = { owner = \"bot:o\" }\nmax_runs = 4\n",
        )
        .unwrap();
        let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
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

    /// A node gets the list projected onto itself: tuples elsewhere go,
    /// its own lose their node part; an entry naming a runtime with no
    /// model takes its harness entry's.
    #[test]
    fn layers_project_onto_the_asking_node() {
        let l = Layers {
            rule: Some(rule(7, "a/claude-1 b/codex-1:gpt-5 claude-code:opus:high")),
            ..Default::default()
        };
        let on_a = l.clone().on(Some("node:a"));
        let uses: Vec<String> = on_a
            .rule
            .as_ref()
            .unwrap()
            .uses
            .iter()
            .map(Use::to_string)
            .collect();
        assert_eq!(uses, ["claude-1", "claude-code:opus:high"]);
        let on_b = l.clone().on(Some("node:b"));
        let uses: Vec<String> = on_b
            .rule
            .as_ref()
            .unwrap()
            .uses
            .iter()
            .map(Use::to_string)
            .collect();
        assert_eq!(uses, ["codex-1:gpt-5", "claude-code:opus:high"]);
        assert_eq!(
            l.clone().on(None),
            l,
            "the server's own view keeps every tuple"
        );
        let c = RuntimeConfig::resolve(&on_a, LIMITS);
        assert_eq!(
            c.entry_on(&c.uses[0], "claude-1", "claude-code", &[]),
            u("claude-code", Some("opus"), Some("high")),
            "a runtime pick takes its harness entry's model and effort"
        );
        let c = RuntimeConfig::resolve(&on_b, LIMITS);
        assert_eq!(
            c.entry_on(&c.uses[0], "codex-1", "codex", &[]),
            u("codex", Some("gpt-5"), None),
            "its own model stays"
        );
    }
}
