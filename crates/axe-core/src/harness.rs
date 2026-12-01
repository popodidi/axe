//! The coding CLIs axe drives (harnesses), one row each: everything axe
//! knows about a harness is here, so adding one is adding a row. Callers
//! look a harness up by name ([`get`]) or by its binary ([`by_bin`]).

/// The harness of a task with no rule, and of runtime use labels then.
pub const DEFAULT_HARNESS: &str = "claude-code";

/// The agent template a bot runs on when none is set: the default
/// harness's built-in agent (`claude`).
pub const DEFAULT_AGENT: &str = "claude";

use crate::log_format::LogFormat;

/// Who serves a harness's models ([`crate::provider`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Providers {
    /// One provider (`anthropic`), logged in by [`Harness::logins`]; with an
    /// endpoint shape, also by the key of one provider-table row that
    /// serves it. One login at a time: a login replaces the last.
    Fixed(&'static str, Option<Endpoint>),
    /// The provider-table rows that list the harness, one key each: logins
    /// accumulate, one per provider.
    Table,
}

/// An API shape a provider-table row serves ([`crate::provider::Provider`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Endpoint {
    /// Anthropic Messages ([`crate::provider::Provider::anthropic_url`]).
    Anthropic,
}

#[derive(Debug)]
pub struct Harness {
    /// The name rules, runtimes and agents use (`claude-code`).
    pub name: &'static str,
    /// For people (`Claude`).
    pub display: &'static str,
    /// The CLI's binary: an agent whose `cmd` runs it drives this harness.
    pub bin: &'static str,
    /// The name stem of runtimes `/runtimes` Add creates (`claude-2`).
    pub name_prefix: &'static str,
    /// The name of its built-in agent template (`config::Config::parse`):
    /// [`Harness::launch`], [`Harness::resume`] and [`Harness::session`] as
    /// an `[agents.<agent>]` entry, which a node config entry of that name
    /// replaces whole.
    pub agent: &'static str,
    /// The command a fresh run starts, with `config::TEMPLATE_VARS`.
    pub launch: &'static [&'static str],
    /// The command that resumes a stored session.
    pub resume: &'static [&'static str],
    /// How a run gets its session id: `preset` (axe passes a UUID as
    /// `{session_id}`) or `jsonl:<key>` (read from the CLI's JSON lines).
    pub session: &'static str,
    /// The CLI's login directory variables, each with the subdirectory of
    /// a runtime's own login directory it points at (`""`: that directory).
    /// A runtime on the CLI's default login sets none of them.
    pub login_env: &'static [(&'static str, &'static str)],
    /// The CLI's own default login directory, which a runtime with no
    /// `login_dir` adopts in place.
    pub default_login: &'static str,
    /// Who serves its models, and so how its logins add up.
    pub providers: Providers,
    /// Exits 0 while logged in.
    pub probe: &'static [&'static str],
    /// How a runtime can be logged in from a sealed form or a relayed
    /// device code: (method, the environment variable it stores, or `None`
    /// for the CLI's own login; label).
    pub logins: &'static [(&'static str, Option<&'static str>, &'static str)],
    /// The format of a login method's credential: (method, prefix, min, max).
    pub login_checks: &'static [(&'static str, &'static str, usize, usize)],
    /// The CLI's own login reading a credential on stdin (`None` method var).
    pub stdin_login: &'static [&'static str],
    /// The CLI's web login, and whether it reads the page's code on stdin.
    pub device_login: (&'static [&'static str], bool),
    /// What a runtime's own login directory shares with the default one, as
    /// links: instructions, settings and skills, never a credential.
    pub shared: &'static [&'static str],
    /// Arguments a bot run splices in when the agent sets no `bot_args`.
    pub bot_args: &'static [&'static str],
    /// The model and effort arguments, with `{model}` / `{effort}`.
    pub model_args: &'static [&'static str],
    pub effort_args: &'static [&'static str],
    /// Model and effort as one template, with `{model}` and `{effort}`,
    /// used when a rule sets both (OpenCode takes `-m provider/model#effort`
    /// only); empty: [`Harness::model_args`] then [`Harness::effort_args`].
    pub model_effort_args: &'static [&'static str],
    /// How its CLI logs a run and keeps session transcripts: the parser of
    /// a run's usage, failure, activity and retention.
    pub log: LogFormat,
    /// Runs read mid-run task notes through a settings-file hook
    /// (`task_inbox`).
    pub inbox_hook: bool,
}

pub const HARNESSES: &[Harness] = &[
    Harness {
        name: "claude-code",
        display: "Claude",
        bin: "claude",
        name_prefix: "claude",
        agent: "claude",
        launch: &[
            "claude",
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--session-id",
            "{session_id}",
            "--permission-mode",
            "bypassPermissions",
            "{prompt}",
        ],
        resume: &[
            "claude",
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--resume",
            "{session_id}",
            "--permission-mode",
            "bypassPermissions",
            "{prompt}",
        ],
        session: "preset",
        login_env: &[("CLAUDE_CONFIG_DIR", "")],
        default_login: "~/.claude",
        // Anthropic by its own logins, or one provider-table row through
        // the provider's Anthropic-Messages endpoint (`Runtime::env`).
        providers: Providers::Fixed("anthropic", Some(Endpoint::Anthropic)),
        probe: &["claude", "auth", "status"],
        // `claude auth login` prints a claude.ai URL and reads the code the
        // page shows from stdin (relayed from a sealed form); Claude Code
        // reads an API key, or a `claude setup-token` token, from the
        // environment ahead of its login directory.
        logins: &[
            ("device", None, "web sign-in"),
            (
                "token",
                Some("CLAUDE_CODE_OAUTH_TOKEN"),
                "setup-token token",
            ),
            ("api_key", Some("ANTHROPIC_API_KEY"), "API key"),
        ],
        // `claude setup-token` prints `sk-ant-oat01-` and about 95 more
        // characters, wrapped on a narrow terminal.
        login_checks: &[
            ("token", "sk-ant-oat01-", 90, 256),
            ("api_key", "sk-ant-", 40, 256),
        ],
        stdin_login: &[],
        device_login: (&["auth", "login", "--claudeai"], true),
        shared: &[
            "CLAUDE.md",
            "settings.json",
            "skills",
            "agents",
            "commands",
            "plugins",
        ],
        // The system prompt appended from a file and the inbox hooks
        // (`bot::settings_json`) from a settings file.
        bot_args: &[
            "--system-prompt-snapshot",
            "off",
            "--append-system-prompt-file",
            "{system_prompt_file}",
            "--settings",
            "{settings_file}",
        ],
        model_args: &["--model", "{model}"],
        effort_args: &["--effort", "{effort}"],
        model_effort_args: &[],
        log: LogFormat::Claude,
        inbox_hook: true,
    },
    Harness {
        name: "codex",
        display: "Codex",
        bin: "codex",
        name_prefix: "codex",
        agent: "codex",
        // `--skip-git-repo-check`: task run folders are not git repos (axe
        // task 1002). `codex exec resume` takes no `--sandbox` or `-C`, so
        // the sandbox is a config override and the run keeps its cwd.
        launch: &[
            "codex",
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            "danger-full-access",
            "-C",
            "{cwd}",
            "{prompt}",
        ],
        resume: &[
            "codex",
            "exec",
            "resume",
            "--json",
            "--skip-git-repo-check",
            "-c",
            "sandbox_mode=\"danger-full-access\"",
            "{session_id}",
            "{prompt}",
        ],
        session: "jsonl:thread_id",
        login_env: &[("CODEX_HOME", "")],
        default_login: "~/.codex",
        providers: Providers::Fixed("openai", None),
        probe: &["codex", "login", "status"],
        // `codex login --with-api-key` reads the key on stdin;
        // `codex login --device-auth` prints a URL and a code.
        logins: &[
            ("device", None, "device code"),
            ("api_key", None, "API key"),
        ],
        login_checks: &[("api_key", "sk-", 20, 512)],
        stdin_login: &["login", "--with-api-key"],
        device_login: (&["login", "--device-auth"], false),
        shared: &["AGENTS.md", "config.toml", "skills"],
        // `codex exec` and `codex exec resume` (verified on codex-cli
        // 0.172): the system prompt as `developer_instructions` (added to
        // Codex's own instructions, not replacing them) and the same inbox
        // hooks as an inline `hooks` table. Codex runs only hooks it has
        // trusted; these are axe's own, written per run, so trust is
        // bypassed for the run.
        bot_args: &[
            "--dangerously-bypass-hook-trust",
            "-c",
            "developer_instructions={system_prompt_toml}",
            "-c",
            "hooks={hooks_toml}",
        ],
        model_args: &["-m", "{model}"],
        effort_args: &["-c", "model_reasoning_effort=\"{effort}\""],
        model_effort_args: &[],
        log: LogFormat::Codex,
        inbox_hook: false,
    },
];

impl Harness {
    /// Whether a runtime of this harness can hold a key login for `p`.
    pub fn takes_provider(&self, p: &crate::provider::Provider) -> bool {
        p.tools.contains(&self.name)
            && match self.providers {
                Providers::Table => true,
                Providers::Fixed(_, Some(Endpoint::Anthropic)) => p.anthropic_url.is_some(),
                Providers::Fixed(_, None) => false,
            }
    }

    /// Whether logins accumulate, one per provider ([`Providers::Table`]).
    pub fn accumulates(&self) -> bool {
        self.providers == Providers::Table
    }
}

/// The harness named `name`.
pub fn get(name: &str) -> Option<&'static Harness> {
    HARNESSES
        .iter()
        .chain(TEST_HARNESSES)
        .find(|h| h.name == name)
}

/// Rows only this crate's tests know: a harness that takes the provider
/// table (logins accumulate), before a real one ships.
#[cfg(not(test))]
const TEST_HARNESSES: &[Harness] = &[];
#[cfg(test)]
const TEST_HARNESSES: &[Harness] = &[Harness {
    name: "keys-test",
    display: "Keys",
    bin: "keys-test",
    name_prefix: "keys",
    agent: "keys-test",
    launch: &["keys-test", "{prompt}"],
    resume: &["keys-test", "{session_id}", "{prompt}"],
    session: "preset",
    login_env: &[("XDG_CONFIG_HOME", "config"), ("XDG_DATA_HOME", "data")],
    default_login: "~/.keys-test",
    providers: Providers::Table,
    probe: &[],
    logins: &[("api_key", None, "API key")],
    login_checks: &[],
    stdin_login: &[],
    device_login: (&[], false),
    shared: &[],
    bot_args: &[],
    model_args: &["-m", "{model}"],
    effort_args: &[],
    model_effort_args: &["-m", "{model}#{effort}"],
    log: LogFormat::Codex,
    inbox_hook: false,
}];

/// The harness whose CLI binary is `bin` (a file name).
pub fn by_bin(bin: &str) -> Option<&'static Harness> {
    HARNESSES.iter().find(|h| h.bin == bin)
}

/// Whether axe knows harness `name`.
pub fn known(name: &str) -> bool {
    get(name).is_some()
}

/// The known harness names, for messages: `claude-code, codex`.
pub fn names() -> String {
    HARNESSES
        .iter()
        .map(|h| h.name)
        .collect::<Vec<_>>()
        .join(", ")
}

/// `args` with `{key}` replaced by `value`.
pub fn fill(args: &[&str], key: &str, value: &str) -> Vec<String> {
    let k = format!("{{{key}}}");
    args.iter().map(|a| a.replace(&k, value)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every harness has a complete row: a missing probe, login or argument
    /// template would only fail on a live run.
    #[test]
    fn every_harness_row_is_complete() {
        for h in HARNESSES {
            let n = h.name;
            assert!(!h.display.is_empty() && !h.bin.is_empty(), "{n}");
            assert!(!h.name_prefix.is_empty(), "{n}: name_prefix");
            assert!(!h.agent.is_empty(), "{n}: agent");
            for t in [h.launch, h.resume] {
                assert_eq!(t.first(), Some(&h.bin), "{n}: launch/resume run the CLI");
                assert!(t.iter().any(|a| a.contains("{prompt}")), "{n}: {{prompt}}");
            }
            assert!(
                h.resume.iter().any(|a| a.contains("{session_id}")),
                "{n}: resume takes {{session_id}}"
            );
            assert!(
                !h.login_env.is_empty() && !h.default_login.is_empty(),
                "{n}"
            );
            for (var, sub) in h.login_env {
                assert!(
                    crate::sealed::check_env_name(var).is_err(),
                    "{n}: {var} is reserved"
                );
                assert!(
                    var.chars().all(|c| c.is_ascii_uppercase() || c == '_'),
                    "{n}: {var}"
                );
                assert!(!sub.starts_with('/') && !sub.contains(".."), "{n}: {sub}");
            }
            if let Providers::Fixed(_, None) = h.providers {
                assert_eq!(crate::provider::of_harness(n).count(), 0, "{n}");
            }
            assert_eq!(h.probe.first(), Some(&h.bin), "{n}: probe runs the CLI");
            assert!(h.probe.len() > 1, "{n}: probe");
            assert!(!h.logins.is_empty(), "{n}: logins");
            for (m, var, label) in h.logins {
                assert!(!m.is_empty() && !label.is_empty(), "{n}");
                if *m != "device" && var.is_none() {
                    assert!(!h.stdin_login.is_empty(), "{n}: {m} needs stdin_login");
                }
            }
            for (m, prefix, min, max) in h.login_checks {
                assert!(h.logins.iter().any(|(x, _, _)| x == m), "{n}: check {m}");
                assert!(!prefix.is_empty() && min < max, "{n}: check {m}");
            }
            if h.logins.iter().any(|(m, _, _)| *m == "device") {
                assert!(!h.device_login.0.is_empty(), "{n}: device_login");
            }
            assert!(!h.shared.is_empty(), "{n}: shared");
            assert!(!h.bot_args.is_empty(), "{n}: bot_args");
            assert!(h.model_args.iter().any(|a| a.contains("{model}")), "{n}");
            assert!(h.effort_args.iter().any(|a| a.contains("{effort}")), "{n}");
            if !h.model_effort_args.is_empty() {
                let t = h.model_effort_args.join(" ");
                assert!(t.contains("{model}") && t.contains("{effort}"), "{n}");
            }
            assert_eq!(by_bin(h.bin).map(|x| x.name), Some(n));
        }
        assert!(known(DEFAULT_HARNESS));
        assert_eq!(get(DEFAULT_HARNESS).map(|h| h.agent), Some(DEFAULT_AGENT));
        let mut agents: Vec<_> = HARNESSES.iter().map(|h| h.agent).collect();
        agents.sort();
        agents.dedup();
        assert_eq!(
            agents.len(),
            HARNESSES.len(),
            "built-in agent names are unique"
        );
    }
}
