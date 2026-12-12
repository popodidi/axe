//! The coding CLIs axe drives (harnesses), one row each: everything axe
//! knows about a harness is here, so adding one is adding a row. Callers
//! look a harness up by name ([`get`]) or by its binary ([`by_bin`]).

/// The harness of a task with no rule, and of runtime use labels then.
pub const DEFAULT_HARNESS: &str = "claude-code";

/// The agent template a bot runs on when none is set: the default
/// harness's built-in agent (`claude`).
pub const DEFAULT_AGENT: &str = "claude";

use crate::harness_cli::{Archive, Cli, Source};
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

/// Where a harness's quota window comes from, if it reports one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaSource {
    /// Claude Code's `rate_limit_event` lines in a run's log
    /// ([`crate::runtime::quota_from_log`]).
    RateLimitEvent,
    /// Codex's `rate_limits` in the session rollout under its login
    /// directory, found by the run log's `thread_id`
    /// ([`crate::runtime::quota_from_codex`]): `codex exec --json` itself
    /// reports none (task 3153).
    CodexRollout,
    /// `agy usage --json`, which the node runs in the runtime's environment
    /// after each run ([`crate::runtime::Registry::start_usage`]) and reads
    /// with [`crate::runtime::quota_from_agy_usage`] (task 3153).
    AgyUsage,
    /// The CLI reports no quota window.
    None,
}

impl QuotaSource {
    /// The latest quota report of a finished run: from its log at `log`, or
    /// from what the CLI keeps under the runtime's login directory `login`.
    /// [`QuotaSource::AgyUsage`] is read later, when its command finishes.
    pub fn read(
        &self,
        log: &std::path::Path,
        login: Option<&std::path::Path>,
    ) -> Option<serde_json::Value> {
        match self {
            QuotaSource::RateLimitEvent => crate::runtime::quota_from_log(log),
            QuotaSource::CodexRollout => crate::runtime::quota_from_codex(log, login?),
            QuotaSource::AgyUsage | QuotaSource::None => None,
        }
    }
}

/// The one number a runtime's line shows (store doc
/// harvis/research/20261201-open-harness-runtimes.md, section 4.2): the
/// share of a subscription's week, the week's spend of a runtime billed
/// per use, or nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Meter {
    /// `20% of week`, from the quota window ([`QuotaSource`]).
    Window,
    /// `$1.84 this week`, from axe's own cost records.
    Spend,
    None,
}

impl Meter {
    pub fn as_str(&self) -> &'static str {
        match self {
            Meter::Window => "window",
            Meter::Spend => "spend",
            Meter::None => "none",
        }
    }

    /// A reported meter (`window`, `spend`, `none`).
    pub fn parse(s: &str) -> Option<Meter> {
        [Meter::Window, Meter::Spend, Meter::None]
            .into_iter()
            .find(|m| m.as_str() == s)
    }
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
    /// Where its quota window comes from.
    pub quota: QuotaSource,
    /// The meter of a runtime on the harness's own subscription login (web
    /// sign-in, setup token, device code). A runtime on an API key or a
    /// provider key is billed per use: [`Meter::Spend`]
    /// ([`Harness::meter_of`]).
    pub meter: Meter,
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
    /// Variables a bot run sets when the agent sets no `bot_args`, with the
    /// same placeholders (OpenCode reads its bot's system prompt from
    /// inline config, not an argument).
    pub bot_env: &'static [(&'static str, &'static str)],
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
    /// The config file axe writes into a runtime's login directory, from
    /// the provider logins it holds; [`ConfigFile::None`]: the CLI's own.
    pub config: ConfigFile,
    /// Its CLI's source and the version axe is verified with, whose
    /// `MAJOR.MINOR` line runs: the node installs it itself
    /// ([`crate::harness_cli`]; docs/user/concepts/runtimes.md).
    pub cli: Cli,
    /// Variables every launch of the CLI gets (runs, logins, probes), on
    /// any login: Antigravity's self-update off, as axe pins the version.
    pub cli_env: &'static [(&'static str, &'static str)],
    /// For a CLI that keeps its login under `$HOME` (its [`Harness::login_env`]
    /// is `HOME`): the paths under a home that are the CLI's own. A
    /// runtime's own home links every other entry of the node user's home
    /// ([`crate::runtime::link_home`]), so the tools a run uses (git, gh,
    /// axe, caches) find their usual files; these stay the runtime's.
    pub home_own: &'static [&'static str],
    /// Where a bot run's system prompt goes for a CLI that reads it from an
    /// agent file instead of an argument: that file under the runtime's
    /// login directory, with `{bot_agent}` (`axe-<bot>`, which
    /// [`Harness::bot_args`] names). Written before each bot run.
    pub bot_agent_file: Option<&'static str>,
    /// The inbox hook adapter a bot run writes for a CLI whose hooks run
    /// inside its own process, named by `{hook_plugin}`
    /// ([`crate::bot::hook_plugin`]).
    pub hook_plugin: HookPlugin,
    /// The built-in voice correction run (`voice.rs`) of a bot on this
    /// harness; `None`: no verified small model yet, the raw transcript.
    pub voice_fix: Option<VoiceFix>,
}

/// A harness's voice correction run: model, effort and the command, with
/// `{model}`, `{effort}`, `{system}` (the rules and glossary), `{input}`
/// (context and transcript) and `{prompt}` (both, for a CLI with no
/// system-prompt flag). The first word stands for the runtime's CLI
/// program. No tools, no session, no hooks.
#[derive(Debug)]
pub struct VoiceFix {
    pub model: &'static str,
    pub effort: &'static str,
    pub args: &'static [&'static str],
    pub output: FixOutput,
}

/// How a correction run prints its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FixOutput {
    /// `--output-format json`: one result object.
    ClaudeJson,
    /// `exec --json`: JSON lines, the answer an `agent_message` item.
    CodexJsonl,
}

/// An in-process inbox hook adapter ([`Harness::hook_plugin`]): it calls
/// `axe bot inbox --take --hook ... --format text` and turns the text into
/// its runtime's own action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookPlugin {
    None,
    /// An OpenCode 2.x plugin directory (`server.js`), loaded from inline
    /// config `plugins`.
    OpenCode,
    /// A Pi extension file, loaded with `-e`.
    Pi,
    /// Antigravity workspace hooks, `.agents/hooks.json` in the run folder
    /// (they call the CLI with `--format agy`).
    Antigravity,
}

/// A config file axe writes for a runtime ([`Harness::config`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigFile {
    None,
    /// `<XDG_CONFIG_HOME>/opencode/opencode.json`: the default model (the
    /// first held provider's) and no self-update; keys stay in the
    /// environment, where OpenCode's built-in providers read them.
    OpenCode,
    /// `<PI_CODING_AGENT_DIR>/settings.json`: the default provider and
    /// model (the first held provider's); keys stay in the environment,
    /// where Pi reads each provider's key.
    Pi,
}

/// A provider login a runtime holds, for its config file
/// ([`ConfigFile::render`]): the provider, the models to declare on it
/// (its row's default first, then a run's rule model;
/// [`crate::runtime::Runtime::held`]) and, for `Other…`, its base URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    pub id: &'static str,
    pub models: Vec<String>,
    pub base_url: Option<String>,
}

impl Held {
    /// A login of row `id` on its default model (tests).
    pub fn default_of(id: &'static str) -> Held {
        Held {
            id,
            models: crate::provider::get(id)
                .map(|p| p.default_model)
                .filter(|m| !m.is_empty())
                .map(String::from)
                .into_iter()
                .collect(),
            base_url: None,
        }
    }

    fn custom(&self) -> bool {
        crate::provider::get(self.id).is_some_and(|p| p.custom)
    }
}

impl ConfigFile {
    /// The files (path under a runtime's login directory, content) for a
    /// runtime holding the logins `held` (provider-table order); none for
    /// [`ConfigFile::None`]. No secret goes in a file: keys stay in the
    /// environment.
    pub fn render(&self, held: &[Held]) -> Vec<(&'static str, String)> {
        let first = held.iter().find(|h| !h.models.is_empty());
        let pretty = |v: &serde_json::Value| serde_json::to_string_pretty(v).expect("json") + "\n";
        match self {
            ConfigFile::None => vec![],
            ConfigFile::OpenCode => {
                // https://opencode.ai/config.json (v2 `config.mdx`: "Models",
                // "Updates", "Providers"). Each held model is declared under
                // its provider, so a model the provider lists but OpenCode's
                // catalog does not know yet still runs (2.4.3 refuses an
                // undeclared one: "Model unavailable"); `Other…` is an
                // `@ai-sdk/openai-compatible` provider reading its key from
                // `env` (verified on 2.4.3 against a local mock).
                let mut v = serde_json::json!({
                    "$schema": "https://opencode.ai/config.json",
                    "update": "disable",
                });
                if let Some(h) = first {
                    v["model"] = format!("{}/{}", h.id, h.models[0]).into();
                }
                let mut providers = serde_json::Map::new();
                for h in held.iter().filter(|h| !h.models.is_empty()) {
                    let mut models = serde_json::Map::new();
                    for m in &h.models {
                        models.insert(m.clone(), serde_json::json!({}));
                    }
                    let mut p = serde_json::json!({"models": models});
                    if h.custom() {
                        let Some(url) = &h.base_url else { continue };
                        let row = crate::provider::get(h.id).expect("row");
                        p["npm"] = "@ai-sdk/openai-compatible".into();
                        p["name"] = row.label.into();
                        p["env"] = serde_json::json!([row.env]);
                        p["options"] = serde_json::json!({"baseURL": url});
                    }
                    providers.insert(h.id.to_string(), p);
                }
                if !providers.is_empty() {
                    v["provider"] = providers.into();
                }
                vec![("config/opencode/opencode.json", pretty(&v))]
            }
            ConfigFile::Pi => {
                // Pi 1.7.0 `docs/settings.md` "Model and thinking" and
                // `docs/models.md` "Configure a compatible endpoint": Pi
                // sends any model id to a built-in provider, and `Other…` is
                // a `models.json` provider (`openai-completions`, `apiKey`
                // from `$OTHER_API_KEY`; verified against a local mock).
                let mut v = serde_json::json!({
                    "$schema": "https://pi.dev/schemas/settings.schema.json",
                });
                if let Some(h) = first {
                    v["defaultProvider"] = h.id.into();
                    v["defaultModel"] = h.models[0].clone().into();
                }
                let mut providers = serde_json::Map::new();
                for h in held.iter().filter(|h| h.custom() && !h.models.is_empty()) {
                    let (Some(url), Some(row)) = (&h.base_url, crate::provider::get(h.id)) else {
                        continue;
                    };
                    providers.insert(
                        h.id.to_string(),
                        serde_json::json!({
                            "name": row.label,
                            "baseUrl": url,
                            "api": "openai-completions",
                            "apiKey": format!("${}", row.env),
                            "models": h.models.iter().map(|m| serde_json::json!({"id": m})).collect::<Vec<_>>(),
                        }),
                    );
                }
                let models = serde_json::json!({
                    "$schema": "https://pi.dev/schemas/models.schema.json",
                    "providers": providers,
                });
                vec![
                    ("agent/settings.json", pretty(&v)),
                    ("agent/models.json", pretty(&models)),
                ]
            }
        }
    }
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
        quota: QuotaSource::RateLimitEvent,
        meter: Meter::Window,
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
        bot_env: &[],
        log: LogFormat::Claude,
        inbox_hook: true,
        config: ConfigFile::None,
        cli: Cli {
            source: Source::Npm("@anthropic-ai/claude-code"),
            min: "2.1.332",
        },
        // `DISABLE_AUTOUPDATER`: Claude Code's own updates off, as axe pins
        // the version (a variable 2.1.332 reads).
        cli_env: &[("DISABLE_AUTOUPDATER", "1")],
        home_own: &[],
        bot_agent_file: None,
        hook_plugin: HookPlugin::None,
        // Model ID from the Claude model table; flags from `claude --help`
        // (2.1.332). `--safe-mode`: no CLAUDE.md, hooks, plugins or MCP
        // servers from the login's shared settings.
        voice_fix: Some(VoiceFix {
            model: "claude-haiku-5-5",
            effort: "low",
            args: &[
                "claude",
                "-p",
                "--model",
                "{model}",
                "--effort",
                "{effort}",
                "--tools",
                "",
                "--safe-mode",
                "--no-session-persistence",
                "--output-format",
                "json",
                "--system-prompt",
                "{system}",
                "{input}",
            ],
            output: FixOutput::ClaudeJson,
        }),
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
        // A ChatGPT login's 5-hour and weekly windows, from the session
        // rollout (task 3153). Its API key login goes through the CLI's own
        // login, so axe cannot tell it from a device code login: such a
        // runtime reports no window and shows none.
        quota: QuotaSource::CodexRollout,
        meter: Meter::Window,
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
        bot_env: &[],
        log: LogFormat::Codex,
        inbox_hook: false,
        config: ConfigFile::None,
        cli: Cli {
            source: Source::Npm("@openai/codex"),
            min: "0.173.0",
        },
        cli_env: &[],
        home_own: &[],
        bot_agent_file: None,
        hook_plugin: HookPlugin::None,
        // `gpt-6-luna` ("Fast and affordable model for easier tasks", takes
        // `low`) from Codex 0.173.0's model list; `codex exec` has no
        // system-prompt flag, so the rules lead the prompt.
        voice_fix: Some(VoiceFix {
            model: "gpt-6-luna",
            effort: "low",
            args: &[
                "codex",
                "exec",
                "--json",
                "--ephemeral",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
                "-m",
                "{model}",
                "-c",
                "model_reasoning_effort=\"{effort}\"",
                "{prompt}",
            ],
            output: FixOutput::CodexJsonl,
        }),
    },
    // Antigravity CLI (`agy`), verified on 1.5.22 (installed from Google's
    // manifest, https://antigravity.google/docs/getting-started?tab=cli; not
    // on npm) in a scratch home against a local Gemini API mock (store doc
    // harvis/research/20261202-antigravity-harness.md, section 8). Flags:
    // https://antigravity.google/docs/cli/reference/ and
    // https://antigravity.google/docs/cli/headless/ (`-p`/`--print` takes the
    // prompt as its value; `--conversation` resumes; without
    // `--dangerously-skip-permissions` a blocked tool is soft-denied and the
    // run still exits 0). The CLI picks the conversation id (`init`), and
    // keeps everything under `$HOME/.gemini` and `$HOME/.config/antigravity`:
    // no variable moves it, so a runtime's login directory is its HOME.
    Harness {
        name: "antigravity",
        display: "Antigravity",
        bin: "agy",
        name_prefix: "antigravity",
        agent: "antigravity",
        launch: &[
            "agy",
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--print={prompt}",
        ],
        resume: &[
            "agy",
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--conversation",
            "{session_id}",
            "--print={prompt}",
        ],
        session: "jsonl:conversation_id",
        login_env: &[("HOME", "")],
        default_login: "~",
        // Google by the owner's own Google account (AI Pro / Ultra quota);
        // no API key login (owner msg #6704).
        providers: Providers::Fixed("google", None),
        // `agy usage --json`: each model group's weekly and 5-hour
        // remaining fraction and reset (task 3153).
        quota: QuotaSource::AgyUsage,
        meter: Meter::Window,
        // `agy usage` ("Show account quota usage", `agy help usage` on
        // 1.5.22) exits 1 at once when signed out ("Please sign in to view
        // account usage").
        probe: &["agy", "usage", "--json"],
        // `agy acp --login`: "Log in with Google interactively, then exit
        // (ACP terminal auth)" (`agy help acp`; https://antigravity.google/docs/cli/acp/).
        // It prints an accounts.google.com URL and reads the code, or the
        // URL the page lands on, from stdin.
        logins: &[("device", None, "Google sign-in")],
        login_checks: &[],
        stdin_login: &[],
        device_login: (&["acp", "--login"], true),
        shared: &[],
        // The bot's system prompt as a custom agent
        // (https://antigravity.google/docs/cli/commands/agents/: "Global:
        // ~/.gemini/config/agents/{agent_name}/agent.md", YAML `name` and
        // `description`, then the prompt), selected with `--agent`.
        bot_args: &["--agent", "{bot_agent}"],
        bot_env: &[],
        model_args: &["--model", "{model}"],
        effort_args: &["--effort", "{effort}"],
        model_effort_args: &[],
        log: LogFormat::Antigravity,
        inbox_hook: false,
        config: ConfigFile::None,
        // Google's installer (https://antigravity.google/cli/install.sh)
        // reads `manifests/<platform>.json` (`version`, `url`, `sha512`),
        // which names only the latest release: the pinned version's archives
        // (sha512 checked on download, task 2735) are here.
        cli: Cli {
            source: Source::Manifest {
                manifest: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{platform}.json",
                member: "antigravity",
                archives: &[
                    Archive {
                        platform: "linux_amd64",
                        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.22-5241614164164608/linux-x64/cli_linux_x64.tar.gz",
                        sha512: "eeaee801572073a8fa8c1b9faaac62fd2d7e9b76e8b9bd27d5f14707cfa5c64ee8661e08e57ebba8a25efe0714c5fe9d029a29e0412c352eb6714c9699d1fb35",
                    },
                    Archive {
                        platform: "linux_arm64",
                        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.22-5241614164164608/linux-arm/cli_linux_arm64.tar.gz",
                        sha512: "c42f8dbf045f4041634155bcc42ad8297cbe34bf6c3e08da87cb31d9b857556496dc6bb06c57ada81e6010457c750008bacd7a4d6d599b3c951870681a857f2b",
                    },
                    Archive {
                        platform: "darwin_arm64",
                        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.22-5241614164164608/darwin-arm/cli_mac_arm64.tar.gz",
                        sha512: "0c48778d90b3e30b90d037e5049b359f4b74c90b63bf080d68f3362808a948aaf09e5476ad114b962c0135a5a6c91a1490228266bf406d5b5d3d0aee423e2f80",
                    },
                    Archive {
                        platform: "darwin_amd64",
                        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.22-5241614164164608/darwin-x64/cli_mac_x64.tar.gz",
                        sha512: "abc9a0c92e8df23b5635fb61bd08e947d0fa333f1cc5719e24e195b54f0fae769984c4ba41607dd6c9db5c92dda2c43725daaabdf2b0b7d6fd410c42cdd18e11",
                    },
                ],
            },
            min: "1.5.22",
        },
        // `AGY_CLI_DISABLE_AUTO_UPDATE`: https://antigravity.google/docs/cli/troubleshooting/.
        // `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is undocumented (seen in 1.5.21
        // and 1.5.22 logs: "Using file-based token storage because
        // AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set"): the login stays a file
        // in the runtime's home, never the user's shared desktop keyring.
        cli_env: &[
            ("AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "true"),
        ],
        home_own: &[".gemini", ".config/antigravity"],
        bot_agent_file: Some(".gemini/config/agents/{bot_agent}/agent.md"),
        hook_plugin: HookPlugin::Antigravity,
        voice_fix: None,
    },
    // OpenCode 2.x (`@opencode/cli`), verified on 2.4.3 in a scratch home
    // against a local provider mock (store doc
    // harvis/research/20261201-open-harness-runtimes.md, sections 3 and 6):
    // `--standalone` runs a private server instead of the shared background
    // service; `-s` takes a `ses_` id and creates the session when it does
    // not exist, then resumes it; `--title` saves a title-generation call.
    Harness {
        name: "opencode",
        display: "OpenCode",
        bin: "opencode",
        name_prefix: "opencode",
        agent: "opencode",
        launch: &[
            "opencode",
            "run",
            "--standalone",
            "--format",
            "json",
            "--auto",
            "--title",
            "axe",
            "-s",
            "ses_{session_id}",
            "{prompt}",
        ],
        resume: &[
            "opencode",
            "run",
            "--standalone",
            "--format",
            "json",
            "--auto",
            "--title",
            "axe",
            "-s",
            "ses_{session_id}",
            "{prompt}",
        ],
        session: "preset",
        // Everything OpenCode keeps (config, sessions database, logs, the
        // model catalog) is under its four XDG directories.
        login_env: &[
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_CACHE_HOME", "cache"),
        ],
        default_login: "~/.config/opencode",
        providers: Providers::Table,
        quota: QuotaSource::None,
        meter: Meter::Spend,
        // A key login is checked by its provider's free key check
        // (`provider::Provider::key_check`): `opencode auth list` exits 0
        // with or without a key.
        probe: &[],
        logins: &[("api_key", None, "API key")],
        login_checks: &[],
        stdin_login: &[],
        device_login: (&[], false),
        shared: &[],
        bot_args: &[],
        // The bot's system prompt as an `instructions` file and the inbox
        // hook plugin ([`HookPlugin::OpenCode`]) as a local `plugins` entry
        // in inline config (both verified on 2.4.3: the file's text reaches
        // the model's system prompt, the plugin's hooks run under `run`).
        bot_env: &[(
            "OPENCODE_CONFIG_CONTENT",
            r#"{"instructions":["{system_prompt_file}"],"plugins":["{hook_plugin}"]}"#,
        )],
        model_args: &["-m", "{model}"],
        // Effort only as a model variant (`run --help`: provider/model#variant).
        effort_args: &[],
        model_effort_args: &["-m", "{model}#{effort}"],
        log: LogFormat::OpenCode,
        inbox_hook: false,
        config: ConfigFile::OpenCode,
        cli: Cli {
            source: Source::Npm("@opencode/cli"),
            min: "2.4.3",
        },
        cli_env: &[],
        home_own: &[],
        bot_agent_file: None,
        hook_plugin: HookPlugin::OpenCode,
        voice_fix: None,
    },
    // Pi (`@earendil-works/pi-coding-agent`), verified on 1.7.0 in a scratch
    // home against a local provider mock (store doc
    // harvis/research/20261201-open-harness-runtimes.md, sections 3 and 6):
    // `--session-id` opens the current directory's session with that id,
    // creating it when there is none, so launch and resume are one command;
    // `--no-approve` ignores project-local Pi files of the run folder;
    // `--offline` skips the startup version check and model catalog refresh
    // at pi.dev (axe pins the version). Pi exits 0 when the provider fails a
    // call ([`LogFormat::Pi`] reads the failure anyway).
    Harness {
        name: "pi",
        display: "Pi",
        bin: "pi",
        name_prefix: "pi",
        agent: "pi",
        launch: &[
            "pi",
            "--mode",
            "json",
            "-p",
            "--no-approve",
            "--offline",
            "--session-id",
            "{session_id}",
            "{prompt}",
        ],
        resume: &[
            "pi",
            "--mode",
            "json",
            "-p",
            "--no-approve",
            "--offline",
            "--session-id",
            "{session_id}",
            "{prompt}",
        ],
        session: "preset",
        // Settings, model catalog and session transcripts are all under
        // its agent directory (`docs/environment-variables.md`).
        login_env: &[("PI_CODING_AGENT_DIR", "agent")],
        default_login: "~/.pi",
        providers: Providers::Table,
        quota: QuotaSource::None,
        meter: Meter::Spend,
        // A key login is checked by its provider's free key check:
        // `pi auth check` only checks that a key is present.
        probe: &[],
        logins: &[("api_key", None, "API key")],
        login_checks: &[],
        stdin_login: &[],
        device_login: (&[], false),
        shared: &[],
        // The bot's system prompt appended from its file, on every run
        // (Pi keeps no system prompt in the session), and the inbox hook
        // extension ([`HookPlugin::Pi`]; verified on 1.7.0 under `-p`).
        bot_args: &[
            "--append-system-prompt",
            "{system_prompt_file}",
            "-e",
            "{hook_plugin}",
        ],
        bot_env: &[],
        model_args: &["--model", "{model}"],
        effort_args: &["--thinking", "{effort}"],
        model_effort_args: &[],
        log: LogFormat::Pi,
        inbox_hook: false,
        config: ConfigFile::Pi,
        cli: Cli {
            source: Source::Npm("@earendil-works/pi-coding-agent"),
            min: "1.7.0",
        },
        cli_env: &[],
        home_own: &[],
        bot_agent_file: None,
        hook_plugin: HookPlugin::Pi,
        voice_fix: None,
    },
];

impl Harness {
    /// Whether a runtime of this harness can hold a key login for `p`.
    pub fn takes_provider(&self, p: &crate::provider::Provider) -> bool {
        p.tools.contains(&self.name)
            && match self.providers {
                Providers::Table => true,
                // A row with an Anthropic-Messages endpoint, or `Other…` on
                // an Anthropic-compatible URL the owner gives.
                Providers::Fixed(_, Some(Endpoint::Anthropic)) => {
                    p.anthropic_url.is_some() || p.custom
                }
                Providers::Fixed(_, None) => false,
            }
    }

    /// How its CLI gets installed, for people: the node installs it.
    pub fn install(&self) -> String {
        format!(
            "tap Install in /runtimes or run `axe runtimes install {}` (the node installs {} {})",
            self.name, self.bin, self.cli.min
        )
    }

    /// Whether logins accumulate, one per provider ([`Providers::Table`]).
    pub fn accumulates(&self) -> bool {
        self.providers == Providers::Table
    }

    /// The meter of a runtime of this harness: a key login (an API key or
    /// a provider key, `key`) or a provider-table harness is billed per use
    /// ([`Meter::Spend`]); a subscription login has the row's meter.
    pub fn meter_of(&self, key: bool) -> Meter {
        match key || self.accumulates() {
            true => Meter::Spend,
            false => self.meter,
        }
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
    quota: QuotaSource::None,
    meter: Meter::Spend,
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
    bot_env: &[],
    log: LogFormat::Codex,
    inbox_hook: false,
    config: ConfigFile::None,
    cli: Cli {
        source: Source::Npm("keys-test"),
        min: "1.0.0",
    },
    cli_env: &[],
    home_own: &[],
    bot_agent_file: None,
    hook_plugin: HookPlugin::None,
    voice_fix: None,
}];

/// The harness whose CLI binary is `bin` (a file name).
pub fn by_bin(bin: &str) -> Option<&'static Harness> {
    HARNESSES.iter().find(|h| h.bin == bin)
}

/// Whether `program` (an agent command's first word: a harness's
/// [`Harness::bin`] for the built-in agents) can start: a path names an
/// executable file, a bare name one in a directory of `path` (a `PATH`
/// value; `None`: the process's). A runtime whose CLI is not installed shows
/// as such and offers no login ([`crate::runtime::NOT_INSTALLED`]).
pub fn on_path(program: &str, path: Option<&std::ffi::OsStr>) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    let exec = |p: &std::path::Path| {
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    if program.contains('/') {
        return exec(std::path::Path::new(program));
    }
    let env = std::env::var_os("PATH");
    path.or(env.as_deref())
        .is_some_and(|path| std::env::split_paths(path).any(|d| exec(&d.join(program))))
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
            // A provider-table harness is checked and logged in by its
            // providers' keys, and shares nothing: axe writes its config.
            let table = h.accumulates();
            if !table {
                assert_eq!(h.probe.first(), Some(&h.bin), "{n}: probe runs the CLI");
                assert!(h.probe.len() > 1, "{n}: probe");
                // A CLI whose login is a home links the node user's home
                // whole ([`Harness::home_own`]) instead of a few entries.
                assert!(
                    !h.shared.is_empty() || !h.home_own.is_empty(),
                    "{n}: shared"
                );
            } else {
                assert!(
                    crate::provider::of_harness(n).count() >= 2,
                    "{n}: providers"
                );
                assert_ne!(h.config, ConfigFile::None, "{n}: config");
                assert_eq!(h.logins, &[("api_key", None, "API key")], "{n}");
            }
            assert!(!h.logins.is_empty(), "{n}: logins");
            for (m, var, label) in h.logins {
                assert!(!m.is_empty() && !label.is_empty(), "{n}");
                if *m != "device" && var.is_none() && !table {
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
            // A bot's system prompt reaches the CLI one way or the other.
            let bot = h.bot_args.join(" ") + &h.bot_env.iter().map(|(_, v)| *v).collect::<String>();
            match h.bot_agent_file {
                Some(f) => {
                    assert!(bot.contains("{bot_agent}"), "{n}: bot_args name the agent");
                    assert!(f.contains("{bot_agent}") && !f.starts_with('/'), "{n}: {f}");
                }
                None => assert!(bot.contains("{system_prompt"), "{n}: bot_args or bot_env"),
            }
            for (var, value) in h.cli_env {
                crate::sealed::check_env_name(var).unwrap();
                assert!(!value.is_empty(), "{n}: {var}");
            }
            if !h.home_own.is_empty() {
                assert_eq!(h.login_env, &[("HOME", "")], "{n}: home_own needs HOME");
                for p in h.home_own {
                    assert!(!p.starts_with('/') && !p.contains(".."), "{n}: {p}");
                }
            }
            for (var, _) in h.bot_env {
                crate::sealed::check_env_name(var).unwrap();
            }
            assert!(h.model_args.iter().any(|a| a.contains("{model}")), "{n}");
            assert!(
                h.effort_args.iter().any(|a| a.contains("{effort}"))
                    || !h.model_effort_args.is_empty(),
                "{n}: effort"
            );
            if !h.model_effort_args.is_empty() {
                let t = h.model_effort_args.join(" ");
                assert!(t.contains("{model}") && t.contains("{effort}"), "{n}");
            }
            // A pinned version is `x.y.z`; a manifest source pins an archive
            // for each platform a node runs on.
            assert!(
                crate::harness_cli::Version::parse(h.cli.min).is_some(),
                "{n}"
            );
            if let Source::Manifest {
                manifest, archives, ..
            } = h.cli.source
            {
                assert!(manifest.contains("{platform}"), "{n}");
                for p in ["linux_amd64", "linux_arm64"] {
                    let a = archives.iter().find(|a| a.platform == p).expect(p);
                    assert!(a.url.contains(h.cli.min) && a.sha512.len() == 128, "{n}");
                }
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

    /// OpenCode's config: the first provider's model, each held model
    /// declared under its provider, `Other…` as an OpenAI-compatible
    /// provider, no self update (axe pins the version), never a key.
    #[test]
    fn opencode_config_names_the_first_provider_model() {
        let h = get("opencode").unwrap();
        let d = Held::default_of;
        let files = h.config.render(&[d("deepseek"), d("openrouter")]);
        let [(path, text)] = &files[..] else {
            panic!("{files:?}")
        };
        assert_eq!(*path, "config/opencode/opencode.json");
        let v: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"$schema": "https://opencode.ai/config.json",
                "update": "disable", "model": "deepseek/deepseek-flash",
                "provider": {
                    "deepseek": {"models": {"deepseek-flash": {}}},
                    "openrouter": {"models": {"~anthropic/claude-sonnet-latest": {}}}}})
        );
        // A rule's model declared beside the row's default, and `Other…`
        // with its base URL and the model a rule names.
        let held = [
            Held {
                id: "openai",
                models: vec!["gpt-6.2-sol".into(), "gpt-6.2-astra".into()],
                base_url: None,
            },
            Held {
                id: "other",
                models: vec!["qwen2.5-coder:7b".into()],
                base_url: Some("http://localhost:11434/v1".into()),
            },
        ];
        let v: serde_json::Value = serde_json::from_str(&h.config.render(&held)[0].1).unwrap();
        assert_eq!(v["model"], "openai/gpt-6.2-sol");
        assert_eq!(
            v["provider"]["openai"],
            serde_json::json!({"models": {"gpt-6.2-sol": {}, "gpt-6.2-astra": {}}})
        );
        assert_eq!(
            v["provider"]["other"],
            serde_json::json!({"npm": "@ai-sdk/openai-compatible", "name": "Other",
                "env": ["OTHER_API_KEY"], "options": {"baseURL": "http://localhost:11434/v1"},
                "models": {"qwen2.5-coder:7b": {}}})
        );
        let text = &h.config.render(&[])[0].1;
        assert!(!text.contains("model"), "{text}");
        assert!(get("codex")
            .unwrap()
            .config
            .render(&[d("deepseek")])
            .is_empty());
        assert_eq!(h.cli.source, Source::Npm("@opencode/cli"));
        assert_eq!(h.cli.min, "2.4.3");
    }

    /// Pi's settings: the first provider and its model, never a key, in
    /// its agent directory (`PI_CODING_AGENT_DIR`); `Other…` in its
    /// `models.json`.
    #[test]
    fn pi_settings_name_the_first_provider_and_its_model() {
        let h = get("pi").unwrap();
        assert_eq!(h.login_env, &[("PI_CODING_AGENT_DIR", "agent")]);
        let d = Held::default_of;
        let files = h.config.render(&[d("openrouter"), d("deepseek")]);
        assert_eq!(files[0].0, "agent/settings.json");
        let v: serde_json::Value = serde_json::from_str(&files[0].1).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"$schema": "https://pi.dev/schemas/settings.schema.json",
                "defaultProvider": "openrouter",
                "defaultModel": "~anthropic/claude-sonnet-latest"})
        );
        assert_eq!(files[1].0, "agent/models.json");
        let m: serde_json::Value = serde_json::from_str(&files[1].1).unwrap();
        assert_eq!(m["providers"], serde_json::json!({}));
        let other = Held {
            id: "other",
            models: vec!["mock-b".into()],
            base_url: Some("https://llm.example.com/v1".into()),
        };
        let files = h.config.render(&[other]);
        let v: serde_json::Value = serde_json::from_str(&files[0].1).unwrap();
        assert_eq!(v["defaultProvider"], "other");
        assert_eq!(v["defaultModel"], "mock-b");
        let m: serde_json::Value = serde_json::from_str(&files[1].1).unwrap();
        assert_eq!(
            m["providers"]["other"],
            serde_json::json!({"name": "Other", "baseUrl": "https://llm.example.com/v1",
                "api": "openai-completions", "apiKey": "$OTHER_API_KEY",
                "models": [{"id": "mock-b"}]})
        );
        let text = &h.config.render(&[])[0].1;
        assert!(!text.contains("default"), "{text}");
        assert_eq!(h.cli.source, Source::Npm("@earendil-works/pi-coding-agent"));
        assert_eq!(h.cli.min, "1.7.0");
        assert_eq!(
            crate::rule::Use {
                harness: "pi".into(),
                model: Some("deepseek/deepseek-flash".into()),
                effort: Some("high".into()),
            }
            .args(),
            ["--model", "deepseek/deepseek-flash", "--thinking", "high"]
        );
    }
    /// Antigravity (`agy` 1.5.22): the prompt as `--print`'s value, so model,
    /// effort and bot arguments go in ahead of it; resume by the
    /// conversation id the CLI printed; tools never ask (a soft-denied tool
    /// still exits 0); its home is its login; Google sign-in only.
    #[test]
    fn antigravity_runs_agy_headless_with_its_own_home() {
        let h = get("antigravity").unwrap();
        assert_eq!(by_bin("agy").map(|h| h.name), Some("antigravity"));
        assert_eq!(
            h.launch,
            [
                "agy",
                "--output-format",
                "stream-json",
                "--dangerously-skip-permissions",
                "--print={prompt}"
            ]
        );
        assert_eq!(
            &h.resume[4..],
            ["--conversation", "{session_id}", "--print={prompt}"]
        );
        assert_eq!(h.session, "jsonl:conversation_id");
        assert_eq!(h.login_env, &[("HOME", "")]);
        assert_eq!(h.home_own, &[".gemini", ".config/antigravity"]);
        assert_eq!(h.logins, &[("device", None, "Google sign-in")]);
        assert_eq!(h.device_login, (&["acp", "--login"][..], true));
        assert_eq!(crate::provider::of_harness("antigravity").count(), 0);
        assert_eq!(
            crate::rule::Use {
                harness: "antigravity".into(),
                model: Some("gemini-4-neon-high".into()),
                effort: Some("high".into()),
            }
            .args(),
            ["--model", "gemini-4-neon-high", "--effort", "high"]
        );
        assert_eq!(h.bot_args, ["--agent", "{bot_agent}"]);
        assert_eq!(
            fill(&[h.bot_agent_file.unwrap()], "bot_agent", "axe-os-bot"),
            [".gemini/config/agents/axe-os-bot/agent.md"]
        );
        assert!(crate::sealed::check_env_name("HOME").is_err(), "reserved");
    }
}
