use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    Fixed,
    RoundRobin,
}

/// `[defaults]`. `agents` and `strategy` are deprecated: stored rules pick
/// agents (`rule.rs`); the node imports these once at start
/// ([`Config::rules_to_import_with`]) and refuses to start when it cannot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Defaults {
    /// Resumes of one task session before the next run starts fresh; omitted means unlimited.
    pub max_resumes: Option<u64>,
    #[serde(default = "default_agents")]
    pub agents: Vec<String>,
    #[serde(default = "default_strategy")]
    pub strategy: Strategy,
    #[serde(default = "default_max_runs")]
    pub max_runs: i64,
}

impl Default for Defaults {
    fn default() -> Self {
        Defaults {
            max_resumes: None,
            agents: default_agents(),
            strategy: default_strategy(),
            max_runs: default_max_runs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Agent {
    pub resume_cmd: Option<Vec<String>>,
    pub cmd: Vec<String>,
    /// `preset` (dispatcher passes a UUID as {session_id}), `jsonl:<key>` (parse
    /// the session id from stdout JSON lines), or `none`.
    #[serde(default = "default_session")]
    pub session: String,
    /// Bot runs only: arguments spliced in before the `{prompt}` argument of
    /// `cmd`/`resume_cmd`. May also use [`BOT_VARS`]. Overrides the
    /// harness default whole (`runtime_config::bot_args`); an agent of no
    /// known harness without it cannot run bots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_args: Option<Vec<String>>,
    /// The harness this agent drives (`harness::HARNESSES`), so selection rules
    /// can pick it. Omitted: `claude-code` when `cmd` runs `claude`, `codex`
    /// when it runs `codex`, else none (only a task or bot pin selects it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// A harness row's built-in template ([`builtin_agent`]), not one the
    /// file sets.
    #[serde(skip)]
    pub builtin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionMode {
    Preset,
    Jsonl(String),
    None,
}

impl Agent {
    /// The configured or inferred harness (see [`Agent::harness`]).
    pub fn harness(&self) -> Option<&str> {
        if let Some(h) = &self.harness {
            return Some(h);
        }
        let bin = self.cmd.first()?;
        crate::harness::by_bin(Path::new(bin).file_name()?.to_str()?).map(|h| h.name)
    }

    pub fn session_mode(&self) -> Result<SessionMode> {
        match self.session.as_str() {
            "preset" => Ok(SessionMode::Preset),
            "none" => Ok(SessionMode::None),
            s => match s.strip_prefix("jsonl:") {
                Some(key) if !key.is_empty() => Ok(SessionMode::Jsonl(key.to_string())),
                _ => bail!("invalid session mode {s:?} (preset | jsonl:<key> | none)"),
            },
        }
    }
}

/// A `[[rule]]`'s `match`: a task label and/or owner; neither matches every
/// task. `project` is the deprecated name of `label`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Match {
    #[serde(default, alias = "project", skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

impl Match {
    fn matches(&self, labels: &[String], owner: Option<&str>) -> bool {
        self.label.as_ref().is_none_or(|l| labels.contains(l))
            && self.owner.as_deref().is_none_or(|o| owner == Some(o))
    }

    /// How many keys it sets: more specific rules apply later.
    fn specificity(&self) -> usize {
        usize::from(self.label.is_some()) + usize::from(self.owner.is_some())
    }

    pub fn key(&self) -> String {
        let mut parts = Vec::new();
        if let Some(l) = &self.label {
            parts.push(format!("label={l}"));
        }
        if let Some(o) = &self.owner {
            parts.push(format!("owner={o}"));
        }
        if parts.is_empty() {
            "*".into()
        } else {
            parts.join(",")
        }
    }
}

/// `[[rule]]`, matched on a task's labels and owner. `agents` and `strategy` are deprecated
/// like those of [`Defaults`]; `max_runs` and `max_resumes` still apply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub max_resumes: Option<u64>,
    #[serde(rename = "match", default)]
    pub matcher: Match,
    pub agents: Option<Vec<String>>,
    pub strategy: Option<Strategy>,
    pub max_runs: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default = "default_workspace_root")]
    pub workspace_root: String,
    #[serde(default = "default_log_dir")]
    pub log_dir: String,
    /// Where the node installs harness CLIs (task 2735); `$AXE_CLI_DIR`
    /// wins ([`Config::cli_dir`]).
    #[serde(default = "default_cli_dir")]
    pub cli_dir: String,
    #[serde(default = "default_poll_seconds")]
    pub poll_seconds: u64,
    /// Seconds a drain (SIGUSR1) waits before aborting unprotected task runs.
    #[serde(default = "default_drain_abort_seconds")]
    pub drain_abort_seconds: u64,
    #[serde(default)]
    pub defaults: Defaults,
    #[serde(default)]
    pub agents: BTreeMap<String, Agent>,
    /// `[runtimes]`: the node's runtime registry (`runtime.rs`), the only
    /// runtimes it runs; omitted means `runtimes` next to the config file.
    #[serde(default)]
    pub runtimes: crate::runtime::Section,
    #[serde(rename = "rule", default)]
    pub rules: Vec<Rule>,
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(default)]
    pub pool: Pool,
    /// Resource admission; omitted means new sessions are not gated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<Resources>,
    /// `[worktrees]`: the branch prefix and folder of run workspaces
    /// (`run_workspace.rs`); omitted means the defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktrees: Option<Worktrees>,
    /// `[repos.<name>]`: where each repo a task can name has its canonical
    /// clone; a repo not listed is `<workspace_root>/<name>`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub repos: BTreeMap<String, Repo>,
    #[serde(default)]
    pub otel: Otel,
    #[serde(default)]
    pub metrics: MetricsConfig,
    /// `[node_metrics]`: node observability samples (`node_metrics.rs`).
    #[serde(default)]
    pub node_metrics: NodeMetrics,
    #[serde(default)]
    pub prompts: Prompts,
    /// Worktree and task-path cleanup rules the node's housekeeping
    /// applies (see `housekeeping.rs`).
    #[serde(default)]
    pub housekeeping: Housekeeping,
    /// `[blobs]`: the server's content-addressed blob store (`blob.rs`).
    #[serde(default)]
    pub blobs: Blobs,
    /// `[docs]`: the server's versioned doc store (`doc.rs`).
    #[serde(default)]
    pub docs: Docs,
    /// `[forms]`: sealed forms (`sealed.rs`, `form.rs`).
    #[serde(default)]
    pub forms: Forms,
    /// `[services]`: how the node runs bot services
    /// (`dispatch/services.rs`).
    #[serde(default)]
    pub services: Services,
    /// `[tunnels]`: the server's tunnels (`tunnel.rs`).
    #[serde(default)]
    pub tunnels: Tunnels,
    /// `[log]`: where the server's and the node's process logs go
    /// (`log.rs`); run logs stay under `log_dir` and `[housekeeping.logs]`.
    #[serde(default)]
    pub log: Log,
    /// `[node]`: whether and how the node upgrades itself to its server's
    /// build (`axe-node` `self_upgrade.rs`).
    #[serde(default)]
    pub node: Node,
    /// `[upgrade]`: which builds `axe upgrade` and the CLI's daily release
    /// check follow (`crates/axe/src/upgrade.rs`).
    #[serde(default, skip_serializing_if = "Upgrade::is_default")]
    pub upgrade: Upgrade,
    /// `[experimental]`: features off by default until they settle.
    #[serde(default, skip_serializing_if = "Experimental::is_off")]
    pub experimental: Experimental,
    /// One line per removed key the file still sets ([`deprecated`]); the
    /// server and the node print them at start.
    #[serde(skip)]
    pub deprecated: Vec<String>,
}

/// `[experimental]`: features a server serves only when asked.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Experimental {}

impl Experimental {
    fn is_off(&self) -> bool {
        true
    }
}

/// `[log]`: the process log of `axe server`, `axe node` and `axe mono`
/// (`log.rs`). Stderr by default, for journald or a container runtime to
/// collect; `file` writes `<dir>/<process>.log` and rotates it by size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Log {
    pub output: LogOutput,
    pub format: LogStyle,
    /// File output only: the folder of `server.log`, `node.log`, `mono.log`.
    pub dir: String,
    /// File output only: rotate the file at this size (`50M`).
    pub max_size: String,
    /// File output only: rotated files older than this go (`14d`).
    pub keep: String,
    /// File output only: at most this many rotated files per process.
    pub max_files: u32,
}

impl Default for Log {
    fn default() -> Self {
        Log {
            output: LogOutput::Stderr,
            format: LogStyle::Text,
            dir: "~/.local/state/axe/log".into(),
            max_size: "50M".into(),
            keep: "14d".into(),
            max_files: 20,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogOutput {
    Stderr,
    Stdout,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogStyle {
    /// The message alone on stderr/stdout (the collector stamps it); file
    /// lines start with the time, level and source.
    Text,
    /// One JSON object per line: `time`, `severity`, `target`, `message`.
    Json,
}

impl Log {
    /// Rotation size in bytes and keep period in seconds.
    pub fn limits(&self) -> Result<(u64, u64)> {
        let size = crate::retention::parse_size(&self.max_size).context("log.max_size")?;
        let keep = crate::bot::parse_duration(&self.keep).context("log.keep")? as u64;
        Ok((size, keep))
    }

    fn validate(&self) -> Result<()> {
        self.limits()?;
        if self.max_files == 0 {
            bail!("log.max_files must be >= 1");
        }
        if self.dir.trim().is_empty() {
            bail!("log.dir is empty");
        }
        Ok(())
    }
}

/// `[node] auto_upgrade`: when the node replaces itself with its server's
/// build (store doc harvis/docs/decisions/axe-node-server-skew.md, 1.4).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoUpgrade {
    /// Never: below the server's `min_protocol` the node pauses claims,
    /// keeps its runs and waits for a person to upgrade it.
    #[default]
    Off,
    /// Only when the server needs a newer protocol level than this node's.
    Breaking,
    /// Whenever the server's build differs from the node's, down as well
    /// as up (a server rollback).
    Match,
}

impl AutoUpgrade {
    pub fn as_str(self) -> &'static str {
        match self {
            AutoUpgrade::Off => "off",
            AutoUpgrade::Breaking => "breaking",
            AutoUpgrade::Match => "match",
        }
    }
}

/// `[node]`: the node's self-upgrade and how it gets work. Every field has
/// a default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Node {
    pub auto_upgrade: AutoUpgrade,
    /// The drain before a self-upgrade aborts unprotected task runs after
    /// `drain_abort_seconds` (they resume on the new build), as a rollout
    /// drain does; `false` waits for every run.
    pub upgrade_abort_unprotected: bool,
    /// Ask the server to push work over the control socket (`true`, the
    /// default) instead of polling for it; a server without push dispatch
    /// is polled as before (store doc
    /// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, OD-6).
    pub push_dispatch: bool,
}

impl Default for Node {
    fn default() -> Node {
        Node {
            auto_upgrade: AutoUpgrade::default(),
            upgrade_abort_unprotected: false,
            push_dispatch: true,
        }
    }
}

/// `[upgrade] channel`: what `axe upgrade` installs and the daily release
/// check compares against.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    /// The latest `v*` release.
    #[default]
    Stable,
    /// The rolling `edge` prerelease: the build of `main`'s head.
    Edge,
}

impl Channel {
    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Stable => "stable",
            Channel::Edge => "edge",
        }
    }
}

impl std::str::FromStr for Channel {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Channel> {
        match s.trim() {
            "stable" => Ok(Channel::Stable),
            "edge" => Ok(Channel::Edge),
            other => bail!("unknown channel {other:?}: stable or edge"),
        }
    }
}

/// `[upgrade]`: the CLI's own upgrade settings. Every field has a default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Upgrade {
    pub channel: Channel,
}

impl Upgrade {
    fn is_default(&self) -> bool {
        *self == Upgrade::default()
    }
}

/// `[tunnels]`: whether the server offers tunnels (`t-<id>{host_sep}D`),
/// how long one lives by default and the server's limits; `allow` is the
/// node's own: the non-loopback targets its tunnels may reach.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Tunnels {
    /// Unset: on when `[server] domain` is set. `false` turns tunnels off;
    /// without `[server] domain` they are always off (a Telegram-only
    /// install has no wildcard host to serve them on), and `true` without
    /// it is a config error.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// A new tunnel's life when `axe tunnel add` names no `--ttl`.
    pub default_ttl_seconds: u64,
    /// Open tunnels one owner (a bot or a task) may have at once.
    pub max_per_owner: u32,
    /// Open tunnels on the server at once.
    pub max_open: u32,
    /// Connections in flight through one tunnel at once.
    pub max_connections_per_tunnel: u32,
    /// Connections in flight through all tunnels at once.
    pub max_connections: u32,
    /// A tunnelled HTTP request or response that moves no byte this long
    /// is closed.
    pub http_idle_seconds: u64,
    /// A tunnelled WebSocket that moves no byte either way this long is
    /// closed.
    pub websocket_idle_seconds: u64,
    /// The largest request body a tunnel forwards (streamed, never held).
    pub max_body_bytes: u64,
    /// Node only: targets besides loopback the node's tunnels may reach,
    /// each `<host>`, `<ip>` or `<ip>/<prefix>`, with an optional `:<port>`
    /// (`[v6]:<port>` for an IPv6 address). Set by whoever runs the node;
    /// no bot or server can change it (`axe-node` `tunnel.rs`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
}

impl Default for Tunnels {
    fn default() -> Self {
        Tunnels {
            enabled: None,
            default_ttl_seconds: crate::tunnel::DEFAULT_TTL as u64,
            max_per_owner: 5,
            max_open: 50,
            max_connections_per_tunnel: 16,
            max_connections: 64,
            http_idle_seconds: 60,
            websocket_idle_seconds: 600,
            max_body_bytes: 64 * 1024 * 1024,
            allow: Vec::new(),
        }
    }
}

impl Tunnels {
    fn validate(&self) -> Result<()> {
        if !(1..=i64::MAX as u64).contains(&self.default_ttl_seconds) {
            bail!("tunnels.default_ttl_seconds must be >= 1");
        }
        for (k, v) in [
            ("max_per_owner", u64::from(self.max_per_owner)),
            ("max_open", u64::from(self.max_open)),
            (
                "max_connections_per_tunnel",
                u64::from(self.max_connections_per_tunnel),
            ),
            ("max_connections", u64::from(self.max_connections)),
            ("http_idle_seconds", self.http_idle_seconds),
            ("websocket_idle_seconds", self.websocket_idle_seconds),
            ("max_body_bytes", self.max_body_bytes),
        ] {
            if v == 0 {
                bail!("tunnels.{k} must be >= 1");
            }
        }
        for a in &self.allow {
            crate::tunnel::AllowEntry::parse(a)
                .with_context(|| format!("tunnels.allow entry {a:?}"))?;
        }
        Ok(())
    }
}

/// `[services]`: how `axe node` supervises the services bots declare
/// (`axe service`). Every field has a default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Services {
    /// After SIGTERM, how long a stopping service has before SIGKILL. Keep
    /// it under the unit's stop timeout (systemd `TimeoutStopSec`).
    pub stop_grace_seconds: u64,
    /// On a drain (SIGUSR1, an upgrade or restart), how long after waking
    /// the owning bots ("services stop in N s") the services keep running.
    pub stop_warn_seconds: u64,
    /// The first restart delay after a crash; it doubles with each quick
    /// crash in a row, up to `restart_max_seconds`.
    pub restart_delay_seconds: u64,
    pub restart_max_seconds: u64,
    /// A process that ran this long was not a quick crash: the delay resets
    /// and a crash loop ends.
    pub stable_seconds: u64,
    /// Quick crashes in a row that make a crash loop, which wakes the bot.
    pub crash_loop_restarts: u32,
    /// A crash loop still going this long after the bot's wake alerts the
    /// owner too.
    pub escalate_after_seconds: u64,
    /// A service's log is rotated past this size; one rotated file is kept.
    pub log_bytes: u64,
}

impl Default for Services {
    fn default() -> Self {
        Services {
            stop_grace_seconds: 10,
            stop_warn_seconds: 30,
            restart_delay_seconds: 1,
            restart_max_seconds: 60,
            stable_seconds: 60,
            crash_loop_restarts: 5,
            escalate_after_seconds: 900,
            log_bytes: 1 << 20,
        }
    }
}

impl Services {
    fn validate(&self) -> Result<()> {
        if self.crash_loop_restarts == 0 {
            bail!("services.crash_loop_restarts must be >= 1");
        }
        if self.restart_max_seconds < self.restart_delay_seconds {
            bail!("services.restart_max_seconds must be >= restart_delay_seconds");
        }
        if self.log_bytes < 4096 {
            bail!("services.log_bytes must be >= 4096");
        }
        Ok(())
    }
}

/// The form page's path on the server's own domain (`[forms] page`
/// `instance`): `axe server` serves the embedded page there (`form.rs`).
pub const FORM_PATH: &str = "/form/";

/// The public copy of the form page, published from the same source
/// (`crates/axe-server/form`) to the axe repository's GitHub Pages.
pub const PUBLIC_FORM_PAGE: &str = "https://popodidi.github.io/axe/form/";

/// `[forms] page`: where form links open the form page.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormPage {
    /// `instance` when the server's domain is served over HTTPS
    /// (`[server] scheme = "https"`), else `public`.
    #[default]
    Auto,
    /// The server's own copy, `<portal>/form/`.
    Instance,
    /// [`PUBLIC_FORM_PAGE`].
    Public,
}

/// `[forms]`: sealed forms. The server resolves the form page from `page`
/// and `page_url`; the node uses its key and git credential files.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Forms {
    /// Which form page links open (default `auto`; [`Forms::page_for`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<FormPage>,
    /// An explicit form page URL; it replaces `page`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
    /// The node's private key (default `dispatcher.key` next to the
    /// config file, `~/.config/axe/dispatcher.key`; made on first start, 0600).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_file: Option<String>,
    /// The `git credential-store` file a git credential form writes and the
    /// node's clones and fetches read (default `git-credentials` next
    /// to the config file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_credentials: Option<String>,
    /// The owner's reply key for sealed messages (`sealed.rs`; default
    /// `reply.key` next to the config file, written by a reply key form, 0600).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_key_file: Option<String>,
}

impl Forms {
    fn validate(&self) -> Result<()> {
        if self.page.is_some() && self.page_url.is_some() {
            bail!("forms.page and forms.page_url: set one (page_url is an explicit page)");
        }
        Ok(())
    }

    /// The form page every form link opens, on a server with the host model
    /// `hosts` (`[server] domain`): `page_url` when set; else `instance` is
    /// `<portal>/form/` and `public` is [`PUBLIC_FORM_PAGE`]; `auto` is
    /// `instance` when the portal is HTTPS, else `public`. The page needs
    /// WebCrypto, which browsers give only to a secure context (HTTPS, or a
    /// loopback host), and Telegram opens only HTTPS Mini Apps: an `http`
    /// domain is not one, so `instance` there is an error.
    pub fn page_for(&self, hosts: Option<&crate::hosts::Hosts>) -> Result<String> {
        if let Some(url) = &self.page_url {
            return Ok(url.clone());
        }
        let instance = |h: &crate::hosts::Hosts| format!("{}{FORM_PATH}", h.portal_url());
        match (self.page.unwrap_or_default(), hosts) {
            (FormPage::Public, _) => Ok(PUBLIC_FORM_PAGE.to_string()),
            (FormPage::Auto, Some(h)) if h.https() => Ok(instance(h)),
            (FormPage::Auto, _) => Ok(PUBLIC_FORM_PAGE.to_string()),
            (FormPage::Instance, None) => {
                bail!("forms.page = \"instance\" needs server.domain (the page is served on it)")
            }
            (FormPage::Instance, Some(h)) if h.https() || h.loopback() => Ok(instance(h)),
            (FormPage::Instance, Some(h)) => bail!(
                "forms.page = \"instance\" needs server.scheme = \"https\": browsers give the \
                 form page its crypto only over HTTPS (or on localhost), so {} cannot seal; \
                 use \"public\" or serve the domain over HTTPS",
                instance(h)
            ),
        }
    }
    /// `key_file`, else `dispatcher.key` next to the config file.
    pub fn key_path(&self) -> PathBuf {
        match &self.key_file {
            Some(p) => expand_tilde(p),
            None => beside_config("dispatcher.key"),
        }
    }
    /// `reply_key_file`, else `reply.key` next to the config file.
    pub fn reply_key_path(&self) -> PathBuf {
        match &self.reply_key_file {
            Some(p) => expand_tilde(p),
            None => beside_config(crate::sealed::REPLY_KEY_FILE),
        }
    }
    /// `git_credentials`, else `git-credentials` next to the config file.
    pub fn git_credentials_path(&self) -> PathBuf {
        match &self.git_credentials {
            Some(p) => expand_tilde(p),
            None => beside_config("git-credentials"),
        }
    }
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[test]
    fn upgrade_channel_defaults_to_stable_and_takes_edge() {
        assert_eq!(Config::parse("").unwrap().upgrade.channel, Channel::Stable);
        let edge = Config::parse("[upgrade]\nchannel = \"edge\"\n").unwrap();
        assert_eq!(edge.upgrade.channel, Channel::Edge);
        // Printed back only when set.
        assert!(toml::to_string(&edge).unwrap().contains("[upgrade]"));
        assert!(!toml::to_string(&Config::default())
            .unwrap()
            .contains("[upgrade]"));
        assert!(Config::parse("[upgrade]\nchannel = \"nightly\"\n").is_err());
        assert!(Config::parse("[upgrade]\nchanel = \"edge\"\n").is_err());
        assert_eq!("edge".parse::<Channel>().unwrap(), Channel::Edge);
        assert!("beta".parse::<Channel>().is_err());
    }
}

#[cfg(test)]
mod form_page_tests {
    use super::*;

    fn page(forms: &str, server: &str) -> Result<String> {
        let cfg = Config::parse(&format!("[forms]\n{forms}\n[server]\n{server}\n"))?;
        cfg.forms.page_for(cfg.server.hosts()?.as_ref())
    }

    #[test]
    fn auto_is_the_instance_only_over_https() {
        let https = "domain = \"axe.example\"\nscheme = \"https\"";
        assert_eq!(page("", https).unwrap(), "https://axe.example/form/");
        assert_eq!(page("", "domain = \"axe.hlab\"").unwrap(), PUBLIC_FORM_PAGE);
        assert_eq!(page("", "").unwrap(), PUBLIC_FORM_PAGE);
        assert_eq!(page("page = \"public\"", https).unwrap(), PUBLIC_FORM_PAGE);
        assert_eq!(
            page("page = \"instance\"", "domain = \"localhost:8790\"").unwrap(),
            "http://localhost:8790/form/"
        );
        let e = page("page = \"instance\"", "domain = \"axe.hlab\"").unwrap_err();
        assert!(format!("{e:#}").contains("https"), "{e:#}");
        assert!(page("page = \"instance\"", "").is_err());
        let url = "page_url = \"https://forms.example/p/\"";
        assert_eq!(page(url, "").unwrap(), "https://forms.example/p/");
        assert!(page(&format!("{url}\npage = \"public\""), "").is_err());
        assert!(page("page = \"lan\"", "").is_err());
    }
}

/// `name` in the config file's directory (`~/.config/axe` by default).
pub(crate) fn beside_config(name: &str) -> PathBuf {
    default_path()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| expand_tilde("~/.config/axe"))
        .join(name)
}

/// `[docs]`: where `axe server` keeps versioned docs (a bare git repository).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Docs {
    /// The repository (default: `docs.git` next to the database).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
}

/// `[blobs]`: where `axe server` keeps blobs and how it signs their links.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Blobs {
    /// Local store, upload spool and link key directory (default: `blobs/`
    /// next to the database).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    /// Largest accepted blob in MiB (default 1024).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_mib: Option<u64>,
    /// File holding the link signing key (default: `link.key` in `dir`,
    /// created on first start). Share it between servers that serve one store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_key_file: Option<String>,
    /// Store blob contents in an S3-compatible bucket instead of `dir`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub s3: Option<BlobsS3>,
    /// Deprecated and ignored: links derive from `[server] domain`
    /// ([`Config::deprecation_warnings`]).
    #[serde(default, skip_serializing)]
    pub public_url: Option<String>,
    /// Deprecated and ignored, as `public_url`.
    #[serde(default, skip_serializing)]
    pub link_url: Option<String>,
}

/// `[blobs.s3]`: an S3-compatible bucket (AWS S3, MinIO, ...). Requests are
/// signed with an access key pair read from files (never stored in the
/// config), or carry a bearer token fetched from `bearer_token_url` (for
/// example a cloud metadata server handing out the workload's identity).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlobsS3 {
    /// Service URL, e.g. `https://s3.us-east-1.amazonaws.com` or `http://minio:9000`.
    pub endpoint: String,
    pub bucket: String,
    #[serde(default = "default_s3_region")]
    pub region: String,
    /// Key prefix inside the bucket.
    #[serde(default)]
    pub prefix: String,
    /// `https://endpoint/bucket/key` (default) instead of `https://bucket.endpoint/key`.
    #[serde(default = "default_true")]
    pub path_style: bool,
    /// SigV4 signing: files holding the access key id and secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_key_id_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_access_key_file: Option<String>,
    /// Bearer auth instead of the key files: a URL that answers a GET with
    /// JSON `{"access_token": "...", "expires_in": <seconds>}`. The token is
    /// cached, fetched again a minute before it expires, and once more when
    /// the bucket answers 401.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_token_url: Option<String>,
    /// Headers sent with the token request, e.g. `{ "Metadata-Flavor" = "Google" }`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bearer_token_headers: BTreeMap<String, String>,
}

impl BlobsS3 {
    fn validate(&self) -> Result<()> {
        let keys = (&self.access_key_id_file, &self.secret_access_key_file);
        match (keys, &self.bearer_token_url) {
            ((Some(_), Some(_)), None) => {}
            ((None, None), Some(url)) => {
                if !(url.starts_with("http://") || url.starts_with("https://")) {
                    bail!("blobs.s3.bearer_token_url {url:?}: want an http(s) URL");
                }
            }
            ((None, None), None) => bail!(
                "blobs.s3: set access_key_id_file and secret_access_key_file, or bearer_token_url"
            ),
            ((Some(_), Some(_)), Some(_)) => {
                bail!("blobs.s3: bearer_token_url replaces the key files; set one or the other")
            }
            _ => bail!("blobs.s3: access_key_id_file and secret_access_key_file go together"),
        }
        if self.bearer_token_url.is_none() && !self.bearer_token_headers.is_empty() {
            bail!("blobs.s3.bearer_token_headers needs bearer_token_url");
        }
        Ok(())
    }
}

fn default_s3_region() -> String {
    "us-east-1".into()
}
fn default_true() -> bool {
    true
}

/// `[housekeeping]`: when a done task's worktrees and task paths go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Housekeeping {
    /// How long a task stays done before its worktrees and task paths go.
    #[serde(default = "default_housekeeping_retention")]
    pub retention: String,
    /// Per-task paths holding only rebuildable output, each with one `{id}`
    /// in its last component, e.g. `~/.cache/axe/task-{id}-target`.
    #[serde(default)]
    pub task_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure: Option<HousekeepingPressure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert: Option<HousekeepingAlert>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_output: Option<HousekeepingBuildOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tmp: Option<HousekeepingTmp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orphan_caches: Option<HousekeepingOrphanCaches>,
    /// Retention of run logs and agent session transcripts; on by default
    /// (`retention.rs`).
    #[serde(default)]
    pub logs: HousekeepingLogs,
}

/// `[housekeeping.logs]`: how long run logs (`log_dir`) and the node's
/// runtimes' session transcripts are kept. The oldest go first until both
/// limits hold (`retention.rs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingLogs {
    /// Older than this goes (`30d`); `off` keeps any age.
    #[serde(default = "default_logs_max_age")]
    pub max_age: String,
    /// Logs and transcripts together stay under this (`20G`, `500M`);
    /// omitted means no size limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_size: Option<String>,
}

impl Default for HousekeepingLogs {
    fn default() -> Self {
        HousekeepingLogs {
            max_age: default_logs_max_age(),
            max_size: None,
        }
    }
}

fn default_logs_max_age() -> String {
    "30d".into()
}

impl Default for Housekeeping {
    fn default() -> Self {
        Housekeeping {
            retention: default_housekeeping_retention(),
            task_paths: Vec::new(),
            pressure: None,
            alert: None,
            build_output: None,
            tmp: None,
            orphan_caches: None,
            logs: HousekeepingLogs::default(),
        }
    }
}

/// `[housekeeping.build_output]`: strip git-ignored build output from the
/// worktrees of done tasks and of idle tasks not in progress.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingBuildOutput {
    /// How long since the last run of a task not in progress (pending,
    /// waiting, blocked or escalated) first; a done task's output goes once no
    /// run is live.
    #[serde(default = "default_idle")]
    pub idle: String,
    /// Directory names removed at any depth when git ignores them.
    #[serde(default = "default_build_output_names")]
    pub names: Vec<String>,
}

/// `[housekeeping.tmp]`: per-task and stale scratch in a shared temp directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingTmp {
    #[serde(default = "default_tmp_dir")]
    pub dir: String,
    /// A held (blocked or escalated) task's scratch goes after this idle time
    /// once it is at least `floor_mib` large.
    #[serde(default = "default_idle")]
    pub idle: String,
    #[serde(default = "default_tmp_floor_mib")]
    pub floor_mib: u64,
    /// Under pressure, other directories unused this long go.
    #[serde(default = "default_tmp_stale")]
    pub stale: String,
    /// Shared caches (name globs with `*`): file reads count as use.
    #[serde(default = "default_tmp_shared")]
    pub shared: Vec<String>,
}

/// `[housekeeping.orphan_caches]`: entries of cache roots that no task path
/// template claims, removed once unused for `unused`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingOrphanCaches {
    pub roots: Vec<String>,
    #[serde(default = "default_orphan_unused")]
    pub unused: String,
}

fn default_idle() -> String {
    "1h".into()
}
fn default_build_output_names() -> Vec<String> {
    ["target", "node_modules", ".next", "out"]
        .map(String::from)
        .to_vec()
}
fn default_tmp_dir() -> String {
    "/tmp".into()
}
fn default_tmp_floor_mib() -> u64 {
    1024
}
fn default_tmp_stale() -> String {
    "48h".into()
}
fn default_tmp_shared() -> Vec<String> {
    [
        "node-compile-cache",
        "tsx-*",
        "playwright-transform-cache-*",
        "pytest-of-*",
        "claude-*",
        "gh-cli-cache",
    ]
    .map(String::from)
    .to_vec()
}
fn default_orphan_unused() -> String {
    "7d".into()
}

/// `[housekeeping.pressure]`: low free space shortens retention and trims caches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingPressure {
    /// A path on the filesystem to watch; omitted means `workspace_root`.
    pub path: Option<String>,
    /// Under pressure while free space is strictly below this.
    pub free_below_gib: u64,
    /// Worktree retention while under pressure; task paths go at once.
    #[serde(default = "default_pressure_retention")]
    pub retention: String,
    /// Commands (absolute argv) that trim rebuildable caches under pressure.
    #[serde(default)]
    pub cache_trim: Vec<Vec<String>>,
}

/// `[housekeeping.alert]`: wake a bot once per long admission pause on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HousekeepingAlert {
    pub bot: String,
    #[serde(default = "default_alert_after")]
    pub after: String,
}

fn default_housekeeping_retention() -> String {
    "6h".into()
}
fn default_pressure_retention() -> String {
    "1h".into()
}
fn default_alert_after() -> String {
    "15m".into()
}

/// `[otel]`: `OTEL_RESOURCE_ATTRIBUTES` the node passes to each agent
/// run. Per-run keys are `<prefix>.task_id`, `<prefix>.labels` (comma
/// separated), `<prefix>.agent`, `<prefix>.mode` and `<prefix>.run` (bots:
/// `<prefix>.bot` and `<prefix>.bot_run` instead of the task keys).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Otel {
    #[serde(default = "default_otel_prefix")]
    pub prefix: String,
    /// Static attributes added first, for example
    /// `"service.namespace" = "agents"`.
    #[serde(default)]
    pub resource: BTreeMap<String, String>,
}

impl Otel {
    /// The static `resource` attributes, then `per_run` keys under `prefix`.
    pub fn attributes(&self, per_run: &[(&str, &str)]) -> Vec<(String, String)> {
        self.resource
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .chain(
                per_run
                    .iter()
                    .map(|(k, v)| (format!("{}.{k}", self.prefix), v.to_string())),
            )
            .collect()
    }
}

impl Default for Otel {
    fn default() -> Self {
        Otel {
            prefix: default_otel_prefix(),
            resource: BTreeMap::new(),
        }
    }
}

fn default_otel_prefix() -> String {
    "axe".into()
}

/// `[metrics]`: Prometheus `/metrics` settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MetricsConfig {
    /// Serve `/metrics` (default `true`). Off: `/metrics` is 404 and, with
    /// `[server] domain`, answers only on the portal's hosts like any other
    /// path. The portal's Stats views read the API and do not need it.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Task owners (`bot:<name>` or a person) reported under their own
    /// `owner` label; every other owner is reported as `other` (no owner:
    /// `unowned`), so labels stay bounded. Owner series partition the tasks.
    #[serde(default)]
    pub owners: Vec<String>,
    /// Task labels reported in the `axe_label_*` series, which count a task
    /// under each listed label it carries, so they do not sum. None: no
    /// label series. `projects` is its deprecated
    /// name.
    #[serde(default, alias = "projects")]
    pub labels: Vec<String>,
}

/// `[node_metrics]`: node observability (`node_metrics.rs`). The node reads
/// `sample_seconds`; the server reads the rest. Every field has a default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct NodeMetrics {
    /// How often the node samples its host and running runs and reports
    /// them (default 15 s, at least 1 s): sampling is always on.
    pub sample_seconds: u64,
    /// How long the server keeps raw samples (default 48 h).
    pub raw_retention_hours: u64,
    /// The width of a rollup bucket, avg and max of its raw samples
    /// (default 300 s). Changing it leaves stored rollups at their old width.
    pub rollup_seconds: u64,
    /// How long the server keeps rollups (default 90 days).
    pub rollup_retention_days: u64,
    /// How often the server prunes expired samples and rollups (default
    /// hourly).
    pub prune_seconds: u64,
}

impl Default for NodeMetrics {
    fn default() -> Self {
        NodeMetrics {
            sample_seconds: 15,
            raw_retention_hours: 48,
            rollup_seconds: 300,
            rollup_retention_days: 90,
            prune_seconds: 3600,
        }
    }
}

impl NodeMetrics {
    fn validate(&self) -> Result<()> {
        if self.sample_seconds == 0 {
            bail!("node_metrics.sample_seconds must be >= 1 (node metrics are always on)");
        }
        if self.rollup_seconds < 60 || 86400 % self.rollup_seconds != 0 {
            bail!("node_metrics.rollup_seconds must be >= 60 and divide a day");
        }
        if self.raw_retention_hours * 3600 < self.rollup_seconds {
            bail!("node_metrics.raw_retention_hours must cover one rollup bucket");
        }
        if self.rollup_retention_days == 0 {
            bail!("node_metrics.rollup_retention_days must be >= 1");
        }
        if self.prune_seconds < 60 {
            bail!("node_metrics.prune_seconds must be >= 60");
        }
        Ok(())
    }
}

/// `[prompts]`: the node's task prompts. `{id}` is replaced, and so is
/// `{project}` (deprecated: the task's first label) for older templates;
/// omitted keys use the built-in text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Prompts {
    /// A task's first run, or a fresh session after a fallback.
    #[serde(default = "default_fresh_prompt")]
    pub fresh: String,
    /// Resuming a task's stored session.
    #[serde(default = "default_resume_prompt")]
    pub resume: String,
    /// Appended to the prompt of the run that follows a drain abort.
    #[serde(default = "default_interrupted_prompt")]
    pub interrupted: String,
}

impl Default for Prompts {
    fn default() -> Self {
        Prompts {
            fresh: default_fresh_prompt(),
            resume: default_resume_prompt(),
            interrupted: default_interrupted_prompt(),
        }
    }
}

fn default_fresh_prompt() -> String {
    "Work axe task {id}: run axe task show {id} and axe task log {id}, then carry it to done. Around a merge or deploy: axe task protect {id}, then --clear.".into()
}
fn default_resume_prompt() -> String {
    "Task {id} resumed; run axe task log {id} for what changed.".into()
}
fn default_interrupted_prompt() -> String {
    "Your previous run was interrupted by an axe rollout, not by a failure. Its last step may or may not have taken effect: re-check real state (PR, deploy ledger, worktree) before repeating any step.".into()
}

impl Prompts {
    /// `template` with `{id}` and `{project}` (deprecated: the task's first
    /// label) replaced.
    pub fn render(template: &str, id: i64, label: &str) -> String {
        template
            .replace("{id}", &id.to_string())
            .replace("{project}", label)
    }
}

/// Every run works in a run workspace, `<run_root>/task-<id>` or
/// `<run_root>/bot-<name>` (`run_workspace.rs`). Unknown keys from older
/// configs are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Worktrees {
    /// Prefix of the branch each repo worktree of a run workspace checks out
    /// (`<prefix>task-<id>--work`, `<prefix>bot-<name>--work`).
    #[serde(default = "default_branch_prefix")]
    pub branch_prefix: String,
    /// Where run workspaces go; omitted means `<workspace_root>/.runs`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_root: Option<String>,
}

impl Default for Worktrees {
    fn default() -> Self {
        Worktrees {
            branch_prefix: default_branch_prefix(),
            run_root: None,
        }
    }
}

/// `[repos.<name>]`: one repo a task can work in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Repo {
    /// Its canonical clone; omitted means `<workspace_root>/<name>`.
    pub path: Option<String>,
    /// Where to clone it from when the canonical clone is missing on first
    /// use (`worktree::ensure_clone`), with the host's own Git credentials;
    /// omitted means the server's repo registry (`axe repo set`, `repo.rs`)
    /// is asked. Never embeds a password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl Repo {
    fn validate(&self) -> Result<()> {
        match self.url.as_deref() {
            Some(url) => validate_repo_url(url),
            None => Ok(()),
        }
    }
}

/// A repo clone URL, from `[repos.<name>] url` or the server's repo registry
/// (`repo.rs`): a Git remote that cannot be read as an option and embeds no
/// credentials.
pub fn validate_repo_url(url: &str) -> Result<()> {
    if url.trim().is_empty() || url.starts_with('-') {
        bail!("url must be a Git remote URL");
    }
    // `scheme://user:secret@host/...`: credentials stay in the host's
    // Git credential store, never in config or on the server.
    if let Some((_, rest)) = url.split_once("://") {
        let authority = rest.split('/').next().unwrap_or_default();
        if let Some((userinfo, _)) = authority.rsplit_once('@') {
            if userinfo.contains(':') {
                bail!("url must not embed credentials; use the host's Git credentials");
            }
        }
    }
    Ok(())
}

fn default_branch_prefix() -> String {
    "axe/".into()
}

/// Pauses new agent sessions while guest disk, memory or CPU is tight. Each
/// signal pauses past its `pause` threshold and recovers only past its
/// `resume` threshold (hysteresis); see `admission.rs`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resources {
    /// Filesystem to watch; omitted means `workspace_root`.
    pub path: Option<String>,
    #[serde(default = "default_sample_seconds")]
    pub sample_seconds: u64,
    /// A CPU window whose newest sample is older than this, or whose span exceeds
    /// `cpu_window_seconds + stale_seconds`, is unknown; so is a published status.
    #[serde(default = "default_stale_seconds")]
    pub stale_seconds: u64,
    #[serde(default = "default_cpu_window_seconds")]
    pub cpu_window_seconds: u64,
    #[serde(default = "default_disk_pause_below_gib")]
    pub disk_pause_below_gib: f64,
    #[serde(default = "default_disk_resume_above_gib")]
    pub disk_resume_above_gib: f64,
    #[serde(default = "default_memory_pause_below_percent")]
    pub memory_pause_below_percent: f64,
    #[serde(default = "default_memory_resume_above_percent")]
    pub memory_resume_above_percent: f64,
    #[serde(default = "default_cpu_pause_above_percent")]
    pub cpu_pause_above_percent: f64,
    #[serde(default = "default_cpu_resume_below_percent")]
    pub cpu_resume_below_percent: f64,
}

impl Default for Resources {
    fn default() -> Self {
        toml::from_str("").expect("empty resources table is valid")
    }
}

impl Resources {
    fn validate(&self) -> Result<()> {
        if self.sample_seconds == 0 {
            bail!("resources.sample_seconds must be >= 1");
        }
        if self.cpu_window_seconds < self.sample_seconds {
            bail!("resources.cpu_window_seconds must be >= sample_seconds");
        }
        if self.stale_seconds < self.sample_seconds {
            bail!("resources.stale_seconds must be >= sample_seconds");
        }
        let values = [
            ("disk_pause_below_gib", self.disk_pause_below_gib),
            ("disk_resume_above_gib", self.disk_resume_above_gib),
            (
                "memory_pause_below_percent",
                self.memory_pause_below_percent,
            ),
            (
                "memory_resume_above_percent",
                self.memory_resume_above_percent,
            ),
            ("cpu_pause_above_percent", self.cpu_pause_above_percent),
            ("cpu_resume_below_percent", self.cpu_resume_below_percent),
        ];
        for (name, v) in values {
            if !v.is_finite() || v < 0.0 {
                bail!("resources.{name} must be a finite number >= 0");
            }
            if name.ends_with("_percent") && v > 100.0 {
                bail!("resources.{name} must be <= 100");
            }
        }
        if self.disk_resume_above_gib <= self.disk_pause_below_gib {
            bail!("resources.disk_resume_above_gib must be greater than disk_pause_below_gib");
        }
        if self.memory_resume_above_percent <= self.memory_pause_below_percent {
            bail!("resources.memory_resume_above_percent must be greater than memory_pause_below_percent");
        }
        if self.cpu_resume_below_percent >= self.cpu_pause_above_percent {
            bail!("resources.cpu_resume_below_percent must be less than cpu_pause_above_percent");
        }
        Ok(())
    }
}

/// Agent admission: at most `total` concurrent task agents, one task each, and
/// a separate cap of `bots` concurrent bot runs. Neither counts against the
/// other.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pool {
    #[serde(default = "default_pool_total")]
    pub total: usize,
    /// Concurrent bot runs on this node; omitted means no node-wide cap (each
    /// bot still runs at most one live run per context, up to its
    /// `max_concurrent_runs` contexts at once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bots: Option<usize>,
}

impl Default for Pool {
    fn default() -> Self {
        Pool {
            total: default_pool_total(),
            bots: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerConfig {
    /// Browser origins allowed to read the GET API.
    #[serde(default = "default_cors_origins")]
    pub cors_origins: Vec<String>,
    /// How long task admission may stay paused or held before the owning
    /// bot of each ready pending task gets one wake naming the cause.
    #[serde(default = "default_pause_wake_seconds")]
    pub pause_wake_seconds: u64,
    /// The domain `D` the portal answers on (`axe.example`, or with a port,
    /// `localhost:8790`, what `axe mono` sets when unset). It turns the
    /// control plane on: every external link (portal, doc pages, login
    /// links, signed blob links on `b{host_sep}D`, tunnels on
    /// `t-<id>{host_sep}D`) derives from it, and any other `Host` gets 404
    /// (but for `/healthz`, `/metrics` and loopback hosts). Unset: no such
    /// links anywhere, no tunnels, and every host is the portal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    /// `"."` (default: `b.axe.example`) or `"-"` (`b-axe.example`, one
    /// label, so one wildcard certificate covers every host).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_sep: Option<String>,
    /// `"http"` (default) or `"https"`: how browsers reach `domain` (TLS may
    /// end before the server). With `"https"` the session cookie is
    /// `__Host-axe_read` and `Secure`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheme: Option<String>,
    /// No bearer or session check on the API and portal, as `--no-auth`.
    /// Only for a server no one else can reach; the server warns loudly when
    /// it listens on a non-loopback address with it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_auth: bool,
    /// Owner alerts about the node, sent by the server's own Telegram
    /// gateway (`node_watch.rs`): silent, below `min_protocol`, a failed
    /// self-upgrade, and back. `false` turns them off; the
    /// `axe_node_state` gauge stays.
    #[serde(default = "default_true")]
    pub node_alerts: bool,
    /// Seconds with no node report before the first silence alert (then
    /// again at 1 h and every 6 h of silence).
    #[serde(default = "default_node_silent_seconds")]
    pub node_silent_seconds: u64,
    /// Worker threads of the server's async runtime; unset: one per CPU
    /// core. Small pilot VMs can pin it low.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workers: Option<usize>,
    /// Connections the server holds at once (event streams, tunnelled
    /// requests and WebSockets among them); more get `503` with
    /// `Retry-After: 1`.
    #[serde(default = "default_max_connections")]
    pub max_connections: usize,
    /// SQLite page cache of the database's writer connection, in MiB; each
    /// of its read-only connections gets half (task 3546: the caches fill
    /// and stay, so they set the server's steady memory).
    #[serde(default = "default_db_cache_mib")]
    pub db_cache_mib: u32,
    /// Owned work (store doc harvis/docs/decisions/axe-principal-isolation.md
    /// §3.2): what happens when a bot or task run changes work another
    /// principal owns (a task, goal, routine, service or tunnel).
    /// `enforce` (default) refuses it (403); `audit` (the revert) lets it
    /// through and records an `iam_events` `would_deny` row.
    #[serde(default)]
    pub owned_work: OwnedWork,
    /// Node binding (store doc
    /// harvis/docs/decisions/axe-principal-isolation.md §3.3): a node runs
    /// only work bound to it (its bots', `bots.node`), and a node key
    /// (`tokens.node`) speaks only for its own node. `enforce` (default)
    /// refuses a mismatch (`deny`); `audit` (the revert) refuses nothing and
    /// records an `iam_events` `would_deny` row.
    #[serde(default)]
    pub node_binding: NodeBinding,
}

/// `[server] node_binding`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeBinding {
    Audit,
    #[default]
    Enforce,
}

/// `[server] owned_work`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnedWork {
    Audit,
    #[default]
    Enforce,
}

fn default_max_connections() -> usize {
    4096
}

fn default_db_cache_mib() -> u32 {
    16
}

impl Default for MetricsConfig {
    fn default() -> Self {
        MetricsConfig {
            enabled: true,
            owners: Vec::new(),
            labels: Vec::new(),
        }
    }
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            cors_origins: default_cors_origins(),
            pause_wake_seconds: default_pause_wake_seconds(),
            domain: None,
            host_sep: None,
            scheme: None,
            no_auth: false,
            node_alerts: true,
            node_silent_seconds: default_node_silent_seconds(),
            workers: None,
            max_connections: default_max_connections(),
            db_cache_mib: default_db_cache_mib(),
            owned_work: OwnedWork::default(),
            node_binding: NodeBinding::default(),
        }
    }
}

impl Config {
    /// Whether the server offers tunnels: `[server] domain` is set and
    /// `[tunnels] enabled` is not `false`.
    pub fn tunnels_enabled(&self) -> bool {
        self.server.domain.is_some() && self.tunnels.enabled != Some(false)
    }
}

impl ServerConfig {
    /// `db_cache_mib` as SQLite `cache_size` values (negative KiB): the
    /// writer's, then each reader's.
    pub fn db_cache_kib(&self) -> (i64, i64) {
        let kib = i64::from(self.db_cache_mib) * 1024;
        (-kib, -(kib / 2))
    }

    /// The host model, when `domain` is set.
    pub fn hosts(&self) -> Result<Option<crate::hosts::Hosts>> {
        match &self.domain {
            Some(d) => Ok(Some(crate::hosts::Hosts::new(
                d,
                self.host_sep.as_deref(),
                self.scheme.as_deref(),
            )?)),
            None if self.host_sep.is_some() || self.scheme.is_some() => {
                bail!("server.host_sep and server.scheme need server.domain")
            }
            None => Ok(None),
        }
    }
}

fn default_pause_wake_seconds() -> u64 {
    600
}

fn default_node_silent_seconds() -> u64 {
    600
}

/// Effective dispatch settings for one task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub max_resumes: Option<u64>,
    pub max_runs: i64,
}

fn default_workspace_root() -> String {
    "~/workspace".into()
}
fn default_log_dir() -> String {
    "~/.local/state/axe/logs".into()
}
fn default_cli_dir() -> String {
    "~/.local/state/axe/clis".into()
}
fn default_poll_seconds() -> u64 {
    60
}
fn default_drain_abort_seconds() -> u64 {
    900
}
fn default_agents() -> Vec<String> {
    vec![crate::harness::DEFAULT_AGENT.into()]
}
fn default_strategy() -> Strategy {
    Strategy::Fixed
}
fn default_max_runs() -> i64 {
    6
}
fn default_pool_total() -> usize {
    1
}
fn default_cors_origins() -> Vec<String> {
    Vec::new()
}
fn default_sample_seconds() -> u64 {
    10
}
fn default_stale_seconds() -> u64 {
    30
}
fn default_cpu_window_seconds() -> u64 {
    60
}
fn default_disk_pause_below_gib() -> f64 {
    15.0
}
fn default_disk_resume_above_gib() -> f64 {
    20.0
}
fn default_memory_pause_below_percent() -> f64 {
    15.0
}
fn default_memory_resume_above_percent() -> f64 {
    20.0
}
fn default_cpu_pause_above_percent() -> f64 {
    90.0
}
fn default_cpu_resume_below_percent() -> f64 {
    80.0
}
fn default_session() -> String {
    "none".into()
}

/// Harness `h`'s built-in agent template (`harness::Harness::agent`).
pub fn builtin_agent(h: &crate::harness::Harness) -> Agent {
    let own = |t: &[&str]| t.iter().map(|a| a.to_string()).collect::<Vec<_>>();
    Agent {
        resume_cmd: Some(own(h.resume)),
        cmd: own(h.launch),
        session: h.session.into(),
        bot_args: None,
        harness: None,
        builtin: true,
    }
}

impl Default for Config {
    fn default() -> Self {
        Config::parse("").expect("empty config is valid")
    }
}

pub fn default_path() -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("AXE_CONFIG").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    dirs::home_dir()
        .map(|h| h.join(".config/axe/config.toml"))
        .context("cannot determine home directory")
}

/// The CLI's and node's bearer token file (an API key): `$AXE_TOKEN_FILE`,
/// default `~/.config/axe/token`. The server reads none.
pub fn token_path() -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("AXE_TOKEN_FILE").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    dirs::home_dir()
        .map(|h| h.join(".config/axe/token"))
        .context("cannot determine home directory")
}

/// Reads a token file; a missing or blank file means no token.
pub fn read_token(path: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(Some(s.trim().to_string()).filter(|t| !t.is_empty())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

pub fn expand_tilde(p: &str) -> PathBuf {
    if p == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(p));
    }
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(p)
}

/// Why a config with `[telegram]` does not load: Telegram channels live in
/// the database, managed with `axe bot channel telegram` (store doc
/// `harvis/docs/decisions/axe-channels-and-cloud-login.md`, section 3.4.7).
pub const TELEGRAM_REMOVED: &str =
    "[telegram] is no longer read from config.toml: Telegram channels \
live in the database. To import it, run `axe server import-channels` (or start the server once) \
with the previous axe release, or connect each bot with `axe bot channel telegram connect`; \
then remove [telegram] and its token files.";

impl Config {
    pub fn load(path: &Path) -> Result<Config> {
        match std::fs::read_to_string(path) {
            Ok(s) => Config::parse(&s).with_context(|| format!("config {}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
        }
    }

    pub fn parse(s: &str) -> Result<Config> {
        if let Ok(raw) = s.parse::<toml::Table>() {
            if raw.contains_key("telegram") {
                bail!("{TELEGRAM_REMOVED}");
            }
        }
        let (mut cfg, deprecated) = match deprecated::strip(s)? {
            None => (toml::from_str::<Config>(s)?, vec![]),
            Some((rest, lines)) => (rest.try_into::<Config>()?, lines),
        };
        cfg.deprecated = deprecated;
        // Each harness row's built-in agent, unless the file names that
        // agent (it replaces it whole) or, but for the default agent that
        // bots and unpinned tasks name, has its own agent of the harness.
        for h in crate::harness::HARNESSES {
            let own = cfg.agents.contains_key(h.agent)
                || (h.agent != crate::harness::DEFAULT_AGENT
                    && cfg.agents.values().any(|a| a.harness() == Some(h.name)));
            if !own {
                cfg.agents.insert(h.agent.into(), builtin_agent(h));
            }
        }
        cfg.validate()?;
        Ok(cfg)
    }

    // Deprecated keys: warned about for one release, then removed (with
    // their fields) and refused as unknown keys.
    /// Keys that still load but do nothing, one line each, for the server
    /// to print at startup.
    pub fn deprecation_warnings(&self) -> Vec<String> {
        let mut out = Vec::new();
        for (key, set) in [
            ("public_url", &self.blobs.public_url),
            ("link_url", &self.blobs.link_url),
        ] {
            if set.is_some() {
                out.push(format!(
                    "[blobs] {key} is ignored and will be refused in the next release: \
                     links derive from [server] domain; remove it"
                ));
            }
        }
        out
    }

    /// A bot's agent must be an `[agents.*]` entry whose template has bot
    /// arguments (`runtime_config::bot_args`). Node runtimes (`codex-1`) are the
    /// server's to check against the node's report (`bot_runtime_ok`).
    pub fn validate_bot_agent(&self, agent: &str) -> Result<()> {
        match self.agents.get(agent) {
            None => bail!("unknown agent {agent:?}"),
            Some(a) if crate::runtime_config::bot_args(a.harness(), a).is_none() => {
                bail!("agent {agent:?} has no bot_args; it cannot run bots")
            }
            Some(_) => Ok(()),
        }
    }

    pub fn validate_agent(&self, agent: Option<&str>) -> Result<()> {
        if let Some(name) = agent {
            if !self.agents.contains_key(name) {
                bail!("unknown agent {name:?}");
            }
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<()> {
        if self.server.node_silent_seconds == 0 {
            bail!("server.node_silent_seconds must be at least 1");
        }
        if self.server.max_connections == 0 {
            bail!("server.max_connections must be at least 1");
        }
        if self.server.db_cache_mib == 0 {
            bail!("server.db_cache_mib must be at least 1");
        }
        if self.server.workers == Some(0) {
            bail!("server.workers must be at least 1 (or unset: one per CPU core)");
        }
        if self.poll_seconds == 0 {
            bail!("poll_seconds must be >= 1");
        }
        self.services.validate()?;
        self.tunnels.validate()?;
        self.node_metrics.validate()?;
        self.log.validate()?;
        if let Some(s3) = &self.blobs.s3 {
            s3.validate()?;
        }
        self.server.hosts()?;
        self.forms.validate()?;
        if self.tunnels.enabled == Some(true) && self.server.domain.is_none() {
            bail!(
                "tunnels.enabled = true needs server.domain (tunnels live on t-<id>{{host_sep}}<domain>); \
                 set server.domain or remove tunnels.enabled"
            );
        }
        for (name, r) in &self.repos {
            r.validate().with_context(|| format!("repos.{name}"))?;
        }
        for (name, a) in &self.agents {
            if a.resume_cmd.as_ref().is_some_and(|c| c.is_empty()) {
                bail!("agents.{name}.resume_cmd is empty");
            }
            if a.cmd.is_empty() {
                bail!("agents.{name}.cmd is empty");
            }
            a.session_mode()
                .with_context(|| format!("agents.{name}.session"))?;
            if let Some(h) = &a.harness {
                if !crate::harness::known(h) {
                    bail!(
                        "agents.{name}.harness: unknown harness {h:?} (expected one of {})",
                        crate::harness::names()
                    );
                }
            }
            for arg in a.cmd.iter().chain(a.resume_cmd.iter().flatten()) {
                check_vars(arg, &[]).with_context(|| format!("agents.{name}"))?;
            }
            for arg in a.bot_args.iter().flatten() {
                check_vars(arg, &BOT_VARS).with_context(|| format!("agents.{name}.bot_args"))?;
            }
        }
        let check_agents = |list: &[String], at: &str| -> Result<()> {
            if list.is_empty() {
                bail!("{at}: agents list is empty");
            }
            for a in list {
                if !self.agents.contains_key(a) {
                    bail!("{at}: unknown agent {a:?}");
                }
            }
            Ok(())
        };
        check_agents(&self.defaults.agents, "defaults")?;
        for (i, r) in self.rules.iter().enumerate() {
            if let Some(a) = &r.agents {
                check_agents(a, &format!("rule[{i}] ({})", r.matcher.key()))?;
            }
        }
        for (key, names, extra) in [
            ("metrics.owners", &self.metrics.owners, "-_.:@"),
            ("metrics.labels", &self.metrics.labels, "-_."),
        ] {
            for p in names {
                if p.is_empty()
                    || !p
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
                {
                    bail!("{key}: {p:?} must be ASCII letters, digits or one of {extra:?}");
                }
                if crate::metrics::RESERVED.contains(&p.as_str()) {
                    bail!("{key}: {p:?} is a reserved label");
                }
            }
        }
        if self.pool.total == 0 {
            bail!("pool.total must be >= 1");
        }
        if self.pool.bots == Some(0) {
            bail!("pool.bots must be >= 1 (omit it for one slot per active bot)");
        }
        if let Some(r) = &self.resources {
            r.validate()?;
        }
        crate::housekeeping::Rules::new(self).context("housekeeping")?;
        Ok(())
    }

    /// Concurrent task agents the node runs.
    pub fn pool_total(&self) -> usize {
        self.pool.total
    }

    /// Concurrent bot runs, separate from `pool_total`; `None` means one per
    /// active bot.
    pub fn pool_bots(&self) -> Option<usize> {
        self.pool.bots
    }

    pub fn workspace_root(&self) -> PathBuf {
        expand_tilde(&self.workspace_root)
    }
    /// The canonical clone of repo `name` (`[repos.<name>] path`).
    pub fn repo_path(&self, name: &str) -> PathBuf {
        match self.repos.get(name).and_then(|r| r.path.as_deref()) {
            Some(p) => expand_tilde(p),
            None => self.workspace_root().join(name),
        }
    }
    /// `[repos.<name>] url`: where a missing canonical clone is cloned from.
    pub fn repo_url(&self, name: &str) -> Option<&str> {
        self.repos.get(name).and_then(|r| r.url.as_deref())
    }
    /// Parent of task run workspaces (`[worktrees] run_root`).
    pub fn run_root(&self) -> PathBuf {
        match self.worktrees.as_ref().and_then(|w| w.run_root.as_deref()) {
            Some(p) => expand_tilde(p),
            None => self.workspace_root().join(".runs"),
        }
    }
    pub fn log_dir(&self) -> PathBuf {
        expand_tilde(&self.log_dir)
    }
    /// The node's harness CLI folder ([`crate::harness_cli`]): `$AXE_CLI_DIR`,
    /// else `cli_dir`.
    pub fn cli_dir(&self) -> PathBuf {
        match std::env::var("AXE_CLI_DIR") {
            Ok(d) if !d.is_empty() => expand_tilde(&d),
            _ => expand_tilde(&self.cli_dir),
        }
    }
    /// Filesystem watched by resource admission.
    pub fn resources_path(&self) -> PathBuf {
        match self.resources.as_ref().and_then(|r| r.path.as_deref()) {
            Some(p) => expand_tilde(p),
            None => self.workspace_root(),
        }
    }

    /// True when `[defaults]` or a `[[rule]]` sets `agents` or `strategy`:
    /// deprecated selection settings, replaced by stored rules (`rule.rs`).
    pub fn sets_legacy_selection(&self) -> bool {
        let d = Defaults::default();
        self.defaults.agents != d.agents
            || self.defaults.strategy != d.strategy
            || self
                .rules
                .iter()
                .any(|r| r.agents.is_some() || r.strategy.is_some())
    }

    /// `[defaults]` and `[[rule]]` agent lists as stored rules, for the one-time
    /// import: the default rule, then one rule per `[[rule]]` with `agents`
    /// (`match.label`, or its old name `match.project`, and `match.owner`
    /// carry over; its file position is its
    /// priority, so the last applicable rule still wins). Each agent becomes
    /// its harness. Refused, with the reason, when that could change
    /// selection: an agent with no harness, an agent that is not the only
    /// agent of its harness, or a round-robin strategy.
    /// `harness` names each agent's harness, or why it has none it alone
    /// runs: the registry's runtimes back the agents
    /// (`runtime::Registry::sole_harness`).
    pub fn rules_to_import_with(
        &self,
        harness: &dyn Fn(&str) -> std::result::Result<String, String>,
    ) -> std::result::Result<Vec<crate::rule::NewRule>, String> {
        let uses = |agents: &[String]| -> std::result::Result<Vec<crate::rule::Use>, String> {
            agents
                .iter()
                .map(|a| {
                    Ok(crate::rule::Use {
                        harness: harness(a)?,
                        model: None,
                        effort: None,
                    })
                })
                .collect()
        };
        let round_robin = |s: Option<Strategy>, at: &str| match s {
            Some(Strategy::RoundRobin) => Err(format!("{at} uses strategy round_robin")),
            _ => Ok(()),
        };
        round_robin(Some(self.defaults.strategy), "[defaults]")?;
        let mut out = vec![crate::rule::NewRule {
            on: Vec::new(),
            matcher: crate::rule::Match::default(),
            uses: uses(&self.defaults.agents)?,
            priority: 0,
        }];
        for (i, r) in self.rules.iter().enumerate() {
            round_robin(r.strategy, &format!("rule[{i}] ({})", r.matcher.key()))?;
            let Some(agents) = &r.agents else { continue };
            out.push(crate::rule::NewRule {
                on: Vec::new(),
                matcher: crate::rule::Match {
                    label: r.matcher.label.clone(),
                    owner: r.matcher.owner.clone(),
                    ..Default::default()
                },
                uses: uses(agents)?,
                priority: i as i64 + 1,
            });
        }
        Ok(out)
    }

    /// The run limits of a task with `labels` and
    /// `owner`.
    pub fn resolve(&self, labels: &[String], owner: Option<&str>) -> Resolved {
        // Catch-all rules first, then by how many keys they match, each in
        // file order, so the last most specific applicable rule wins.
        let mut rules: Vec<&Rule> = self
            .rules
            .iter()
            .filter(|r| r.matcher.matches(labels, owner))
            .collect();
        rules.sort_by_key(|r| r.matcher.specificity());

        let d = &self.defaults;
        let mut out = Resolved {
            max_resumes: d.max_resumes,
            max_runs: d.max_runs,
        };
        for r in rules {
            if let Some(m) = r.max_resumes {
                out.max_resumes = Some(m);
            }
            if let Some(m) = r.max_runs {
                out.max_runs = m;
            }
        }
        out
    }
}

/// Placeholders an agent command template may use.
pub const TEMPLATE_VARS: [&str; 5] = ["session_id", "prompt", "cwd", "task_id", "project"];

/// The config `axe init` writes: a `stub` agent for a first run without a
/// model, with [`STARTER_RUNTIME`] as its runtime. It must parse
/// (`tests/config.rs`).
pub const STARTER: &str = r#"# axe config: `axe config` prints it resolved; every field is in `Config`
# (crates/axe-core/src/config.rs). The server checks `--agent` names against this
# file; restart `axe server` after other edits.

# Each task runs in <workspace_root>/.runs/task-<id>; a repo's clone defaults
# to <workspace_root>/<name>.
workspace_root = "~/workspace"

# How often `axe node` checks for new tasks, in seconds (default 60).
poll_seconds = 5

# A node runs only the runtimes in [runtimes] dir (default `runtimes` next
# to this file): with none, tasks wait. Add one from the portal's Runtimes
# view or with `axe runtimes add claude-code`.
#
# A stub agent: no model. It notes where it ran and marks its task done.
# `axe init` also writes its runtime, `runtimes/stub/runtime.toml`.
#   axe task add --label demo --title "first task" --agent stub
#   axe node --once
[agents.stub]
cmd = ["sh", "-c", "axe task note \"$AXE_TASK\" \"stub agent ran in $PWD\" && axe task set \"$AXE_TASK\" --state done"]
session = "none"
"#;

/// `runtimes/stub/runtime.toml`, which `axe init` writes next to
/// [`STARTER`]: the stub agent's runtime (a plain command: no login).
pub const STARTER_RUNTIME: &str = "agent = \"stub\"\n";

/// Extra placeholders only `bot_args` may use. `system_prompt_toml` and
/// `hooks_toml` are the system prompt and the inbox
/// hooks as TOML values, for CLIs that take them as config overrides (Codex
/// `-c key=value`); `bot_agent` is the name of the agent file a bot run
/// writes its system prompt to, for CLIs that read it from one
/// (`harness::Harness::bot_agent_file`, Antigravity `--agent`);
/// `hook_plugin` is the path of the run's in-process inbox hook adapter
/// (`harness::Harness::hook_plugin`, OpenCode `plugins`), empty without one.
pub const BOT_VARS: [&str; 6] = [
    "system_prompt_file",
    "settings_file",
    "system_prompt_toml",
    "hooks_toml",
    "bot_agent",
    "hook_plugin",
];

/// Rejects `{name}` placeholders that are not in [`TEMPLATE_VARS`] or `extra`.
fn check_vars(arg: &str, extra: &[&str]) -> Result<()> {
    let mut rest = arg;
    while let Some(start) = rest.find('{') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('}') else { break };
        let name = &after[..end];
        let ident = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if ident && !TEMPLATE_VARS.contains(&name) && !extra.contains(&name) {
            bail!(
                "unknown template variable {{{name}}} (expected one of {})",
                TEMPLATE_VARS
                    .iter()
                    .chain(extra)
                    .copied()
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        rest = &after[end + 1..];
    }
    Ok(())
}

/// Keys removed for good (store doc `harvis/docs/decisions/axe-feature-flags.md`,
/// PR 3): the behaviour each switched is always on. For one release a file
/// that still sets one loads, with a warning, instead of failing on an
/// unknown field. The next release deletes this module, and such a file
/// fails to load.
pub mod deprecated {
    use anyhow::Result;

    /// `(section, key, why)`; key `*` is the whole section. `[node]` is
    /// the `[dispatcher]` alias.
    const REMOVED: [(&str, &str, &str); 7] = [
        (
            "defaults",
            "transcribe_voice",
            "voice transcription is always on",
        ),
        ("services", "enabled", "the node always supervises services"),
        (
            "dispatcher",
            "housekeep",
            "the node always applies housekeeping (`axe housekeeping --dry-run` reports)",
        ),
        (
            "node",
            "housekeep",
            "the node always applies housekeeping (`axe housekeeping --dry-run` reports)",
        ),
        (
            "cli",
            "*",
            "the skill refresh is always on; AXE_UPDATE_CHECK=0 turns the release check off",
        ),
        ("experimental", "axe_chat", "axe_chat is always on"),
        (
            "experimental",
            "voice_fix",
            "voice correction was removed; voice notes get the plain transcript",
        ),
    ];

    /// `None` when `text` sets no removed key (or is not TOML: the normal
    /// parse reports that); else the table without them and one warning
    /// line per key. `[dispatcher]`/`[node]` left empty goes too.
    pub fn strip(text: &str) -> Result<Option<(toml::Table, Vec<String>)>> {
        let Ok(mut table) = text.parse::<toml::Table>() else {
            return Ok(None);
        };
        let mut lines = Vec::new();
        for (section, key, why) in REMOVED {
            let Some(toml::Value::Table(t)) = table.get_mut(section) else {
                continue;
            };
            if key == "*" {
                table.remove(section);
                lines.push(format!("[{section}] is ignored and will be refused in the next release: {why}; remove it"));
                continue;
            }
            if t.remove(key).is_none() {
                continue;
            }
            lines.push(format!(
                "[{section}] {key} is ignored and will be refused in the next release: {why}; remove it"
            ));
            if matches!(section, "dispatcher" | "node") && t.is_empty() {
                table.remove(section);
            }
        }
        Ok((!lines.is_empty()).then_some((table, lines)))
    }

    /// Prints each of `cfg`'s warnings to stderr as `<who>: config: <line>`.
    pub fn warn(cfg: &super::Config, who: &str) {
        for l in &cfg.deprecated {
            crate::warn!("{who}: config: {l}");
        }
    }

    #[cfg(test)]
    mod tests {
        use super::super::Config;

        #[test]
        fn removed_keys_load_with_one_warning_each() {
            let cfg = Config::parse(
                "[defaults]\ntranscribe_voice = false\nmax_runs = 4\n\
                 [services]\nenabled = false\nlog_bytes = 8192\n\
                 [dispatcher]\nhousekeep = \"apply\"\n\
                 [cli]\nskill_refresh = false\nupdate_check = false\n",
            )
            .unwrap();
            // The keys around them still apply.
            assert_eq!(cfg.defaults.max_runs, 4);
            assert_eq!(cfg.services.log_bytes, 8192);
            assert_eq!(cfg.deprecated.len(), 4, "{:?}", cfg.deprecated);
            for (w, key) in cfg.deprecated.iter().zip([
                "[defaults] transcribe_voice",
                "[services] enabled",
                "[dispatcher] housekeep",
                "[cli]",
            ]) {
                assert!(w.starts_with(key), "{w}");
                assert!(w.contains("next release"), "{w}");
            }
            // hlab's line, under the `[node]` alias too.
            for section in ["dispatcher", "node"] {
                let cfg = Config::parse(&format!("[{section}]\nhousekeep = \"apply\"\n")).unwrap();
                assert_eq!(cfg.deprecated.len(), 1);
                assert!(cfg.deprecated[0].starts_with(&format!("[{section}] housekeep")));
            }
        }

        #[test]
        fn a_config_that_still_turns_voice_correction_on_starts_with_a_warning() {
            let cfg = Config::parse("[experimental]\nvoice_fix = true\n").unwrap();
            assert_eq!(cfg.deprecated.len(), 1, "{:?}", cfg.deprecated);
            assert!(
                cfg.deprecated[0].starts_with("[experimental] voice_fix is ignored"),
                "{}",
                cfg.deprecated[0]
            );
        }

        #[test]
        fn clean_configs_have_no_warnings_and_unknown_keys_still_fail() {
            assert!(Config::parse("").unwrap().deprecated.is_empty());
            assert!(Config::parse(crate::config::STARTER)
                .unwrap()
                .deprecated
                .is_empty());
            for bad in [
                "[services]\nenabled = true\nbogus = 1\n",
                "[dispatcher]\nhousekeep = \"apply\"\nbogus = 1\n",
                "[defaults]\nbogus = 1\n",
                "[node_metrics]\nsample_seconds = 0\n",
            ] {
                assert!(Config::parse(bad).is_err(), "{bad}");
            }
            let err = Config::parse("[node_metrics]\nsample_seconds = 0\n").unwrap_err();
            assert!(
                format!("{err:#}").contains("node_metrics.sample_seconds"),
                "{err:#}"
            );
            assert_eq!(
                Config::parse("[node_metrics]\nsample_seconds = 1\n")
                    .unwrap()
                    .node_metrics
                    .sample_seconds,
                1
            );
        }
    }
}
