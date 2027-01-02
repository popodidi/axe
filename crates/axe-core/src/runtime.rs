//! Runtimes: a harness plus its logins, held by the node. A runtime has one
//! login per provider, and a login is never shared between runtimes: Claude
//! and Codex hold exactly one (Anthropic or OpenAI by their own logins, or
//! for Claude one provider-table key, `provider.rs`), and a harness whose
//! row takes the provider table holds one key per provider.
//!
//! Each `<dir>/<name>/runtime.toml` in `[runtimes] dir` (default `runtimes`
//! next to the config file, `~/.config/axe/runtimes`) is one runtime:
//! its harness, the `[agents.*]` command template that drives it and the login
//! directory the CLI keeps its credentials in. The node never reads,
//! copies or writes the login itself: it only points the CLI at its directory
//! ([`crate::harness::Harness::login_env`]), and the CLI's own default
//! directory is adopted in place by setting nothing. Keys from a sealed form
//! are stored in `<name>/login/<VAR>` and reach the CLI as variables. Each runtime's health (ok, limited
//! until a time, needs_login, degraded, disabled) lives in `<name>/state.json`
//! next to it (limited with no end is out of credit: it waits for a
//! passing check); a run's failure class (`failure.rs`) moves it, and the server
//! sees it only through [`Registry::heartbeat`], which carries no credential,
//! path or token.
//!
//! A node runs nothing but these: with no runtime, its queued tasks and
//! bot wakes wait. A runtime whose agent template has no harness (a plain
//! command, such as the starter `stub`) has no login and no probe.
use crate::telemetry::child::{Child, Start as _};
use crate::telemetry::names::Program;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{expand_tilde, Config};
use crate::failure::{Failure, AUTH_INVALID, OUT_OF_CREDIT, PROVIDER_UNAVAILABLE, QUOTA_EXHAUSTED};

pub(crate) mod claude;
pub use claude::{listed_limits, model_notice_resolved, quota_from_log, ModelLimit};

/// An empty string explicitly clears the name. Check before trimming so a
/// trailing newline or tab cannot slip through.
pub fn display_name(text: &str) -> Result<Option<&str>> {
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        bail!("display name must be one line without control characters");
    }
    let name = text.trim();
    if name.is_empty() || name.chars().count() > 80 {
        bail!("display name must be 1 to 80 characters");
    }
    Ok(Some(name))
}

/// Node reports can predate display names or contain invalid text.
pub fn reported_display_name(r: &Value) -> Option<&str> {
    display_name(r["display_name"].as_str()?).ok().flatten()
}

/// In command output, keep the argument to type next to a custom name.
pub fn identified(r: &Value) -> String {
    let id = r["name"].as_str().unwrap_or("?");
    reported_display_name(r).map_or_else(|| id.to_owned(), |label| format!("{label} [{id}]"))
}

/// Ignore invalid hand edits. A cosmetic setting must never stop work.
fn read_display_name(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path.with_file_name("display-name")).ok()?;
    display_name(&text).ok().flatten().map(str::to_owned)
}

pub const OK: &str = "ok";
pub const LIMITED: &str = "limited";
pub const NEEDS_LOGIN: &str = "needs_login";
pub const DEGRADED: &str = "degraded";
pub const DISABLED: &str = "disabled";
/// Reported, never stored: the runtime's CLI is not on the node's `PATH`
/// ([`crate::harness::on_path`]) or is outside axe's pinned line
/// ([`crate::harness_cli`]), so it can neither run nor log in; it comes
/// back by itself once the CLI is installed.
pub const NOT_INSTALLED: &str = "not_installed";
/// Reported, never stored: the node is installing the runtime's CLI.
pub const INSTALLING: &str = "installing";
/// Alert classes of a finished CLI install ([`Registry::tick`]).
pub const INSTALLED: &str = "installed";
pub const INSTALL_FAILED: &str = "install_failed";

fn status_name(s: &crate::harness_cli::Status) -> &'static str {
    match s {
        crate::harness_cli::Status::Ready { .. } => "ready",
        crate::harness_cli::Status::Installing { .. } => INSTALLING,
        crate::harness_cli::Status::Missing { .. } => NOT_INSTALLED,
    }
}

/// Alert classes of a login check right after a login ([`Registry::check_now`]).
pub const LOGIN_OK: &str = "login_ok";
pub const LOGIN_FAILED: &str = "login_failed";
/// Alert class and state of a runtime `/runtimes` Add made that was removed
/// again: its first login failed its check, or none came in time
/// ([`Health::login_by`]).
pub const ADD_REMOVED: &str = "add_removed";
pub const REMOVED: &str = "removed";
/// Time to deliver and check a login that came at its form's last moment.
pub const LOGIN_MARGIN: i64 = 300;
/// How long a runtime Add made waits for a login to start: a login form's
/// default life, plus [`LOGIN_MARGIN`].
pub const ADD_START_WAIT: i64 = crate::sealed::DEFAULT_TTL + LOGIN_MARGIN;
/// The longest a runtime Add made can wait for its first login: the
/// longest sealed form or web login, plus [`LOGIN_MARGIN`]. A runtime saved
/// before [`Health::login_by`] existed waits this long from its Add.
pub const ADD_LOGIN_WAIT: i64 = crate::sealed::MAX_TTL + LOGIN_MARGIN;

/// Longest a web login (`codex login --device-auth`, `claude auth login`)
/// may wait for the owner before it is stopped: the longest sealed form.
pub const DEVICE_LOGIN_MAX: Duration = Duration::from_secs(crate::sealed::MAX_TTL as u64);

/// Longest a web login may run once a code was passed to it: the CLI
/// trades a good code in seconds, but asks again for one it cannot use
/// (`claude auth login` on a code without its `#state`), and nobody answers.
pub const DEVICE_CODE_WAIT: Duration = Duration::from_secs(120);

/// A web login in progress ([`Runtime::device_login`]).
pub struct DeviceLogin {
    /// What the CLI printed first: the URL, and Codex's one-time code.
    pub output: String,
    /// Where the code the page shows goes when the CLI waits for it (Claude).
    pub code: Option<CodeInput>,
}

/// Quiet time after a web login's link (and code) that ends its first
/// output: whatever else it says belongs to the same burst.
const DEVICE_OUTPUT_QUIET: Duration = Duration::from_millis(300);

/// The sign-in link in what a web login printed.
pub fn device_link(output: &str) -> Option<&str> {
    output
        .split_whitespace()
        .find(|w| w.starts_with("https://"))
        .map(|w| w.trim_end_matches(['.', ',', ')', '"', '\'']))
}

/// The one-time code in what a web login printed: capitals and digits in
/// dash-joined groups (`ABCD-1234`).
pub fn device_code(output: &str) -> Option<&str> {
    output
        .split(|c: char| c.is_whitespace() || c == ':')
        .find(|w| {
            let groups: Vec<&str> = w.split('-').collect();
            groups.len() >= 2
                && groups.iter().all(|g| {
                    g.len() >= 4
                        && g.chars()
                            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                })
        })
}

/// The stdin of a web login waiting for a code, and when that login is
/// stopped.
pub struct CodeInput {
    stdin: std::process::ChildStdin,
    deadline: std::sync::Arc<std::sync::Mutex<Instant>>,
}

impl CodeInput {
    /// Writes `code` and a newline to the login, which then has `wait`
    /// ([`DEVICE_CODE_WAIT`]) to end before it is stopped and fails.
    pub fn pass(&mut self, code: &str, wait: Duration) -> std::io::Result<()> {
        use std::io::Write as _;
        let r = self
            .stdin
            .write_all(format!("{code}\n").as_bytes())
            .and_then(|_| self.stdin.flush());
        let mut d = self.deadline.lock().unwrap_or_else(|e| e.into_inner());
        *d = (*d).min(Instant::now() + wait);
        r
    }
}

/// How long a runtime stays limited when the quota reset time is unknown.
pub const LIMITED_DEFAULT_SECONDS: i64 = 3600;
/// How often a runtime that needs a login is probed (`probe`).
pub const PROBE_EVERY: Duration = Duration::from_secs(300);
/// Longest a probe may run before it counts as failed.
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest failure message kept (as `failure::Failure::to_json`).
const MAX_MESSAGE: usize = 200;

/// `[runtimes]` in the node config.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Section {
    /// The registry: one `<name>/runtime.toml` per runtime; default
    /// `runtimes` next to the config file ([`Section::path`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
}

impl Section {
    /// `dir`, else `runtimes` next to the config file.
    pub fn path(&self) -> PathBuf {
        match &self.dir {
            Some(d) => expand_tilde(d),
            None => crate::config::beside_config("runtimes"),
        }
    }
}

/// `<dir>/<name>/runtime.toml`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    /// Default: the harness of `agent` (none for a plain command).
    harness: Option<String>,
    /// The `[agents.*]` command template; default: the only agent of `harness`.
    agent: Option<String>,
    /// Where the CLI keeps this runtime's login; default: the CLI's own
    /// default directory, adopted in place.
    login_dir: Option<String>,
    /// A label for people (`max`, `pro`, `api`); shown, never used.
    plan: Option<String>,
    #[serde(default)]
    disabled: bool,
    /// Command that exits 0 while the login is valid; default per harness.
    probe: Option<Vec<String>>,
}

/// A run's failure, as recorded on its runtime.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LastFailure {
    pub class: String,
    pub message: String,
    /// Unix seconds.
    pub at: i64,
}

/// Persisted runtime health (`state.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Health {
    pub state: String,
    /// Unix seconds when `limited` or `degraded` ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_failure: Option<LastFailure>,
    /// The harness's latest quota report (Claude Code `rate_limit_event`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_limits: BTreeMap<String, ModelLimit>,
    /// Last reset notified per family and severity. Retry clears the hold,
    /// but must not repeat a notice for the same window.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    model_notices: BTreeMap<String, i64>,
    /// The state the owner was last sent a card for; cleared back at `ok`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerted: Option<String>,
    /// Unix seconds when the latest passing login probe started: runs spawned
    /// before it may hold an older credential, so their login failures do not
    /// mark the runtime ([`Registry::mark`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_at: Option<i64>,
    /// Unix seconds when `/runtimes` Add made this runtime; cleared by its
    /// first passing login. A runtime still waiting for that login is
    /// removed when the login fails its check or at `login_by`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_at: Option<i64>,
    /// Unix seconds by which a runtime Add made must have its first login:
    /// [`ADD_START_WAIT`] after the Add, moved to the end of each login
    /// started on it (its form's expiry, a web login's longest wait) plus
    /// [`LOGIN_MARGIN`]. An abandoned add leaves nothing behind for long.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_by: Option<i64>,
    /// Each provider key login's state by provider id (`ok`, `needs_login`,
    /// `degraded`), as its last key check found it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub providers: BTreeMap<String, String>,
}

impl Runtime {
    /// Made by `/runtimes` and still waiting for its first login: it takes
    /// no run and is not shown as a runtime yet (login first).
    pub fn pending(&self) -> bool {
        self.health.added_at.is_some() && self.health.never_logged_in()
    }
}

impl Health {
    /// Needs a login and never passed one: no login check passed and no run
    /// failed on it. Shown as "not logged in" with a Log in button.
    pub fn never_logged_in(&self) -> bool {
        self.state == NEEDS_LOGIN && self.login_at.is_none() && self.last_failure.is_none()
    }
}

impl Default for Health {
    fn default() -> Self {
        Health {
            state: OK.into(),
            until: None,
            last_failure: None,
            quota: None,
            model_limits: BTreeMap::new(),
            model_notices: BTreeMap::new(),
            alerted: None,
            login_at: None,
            added_at: None,
            login_by: None,
            providers: BTreeMap::new(),
        }
    }
}

/// Sends provider key checks to `http://host:port` + each check's path
/// instead of the provider ([`Registry::with_key_check_base`]), and its
/// model price lookups too (`provider::ModelPrices`): a node in a test or
/// scratch run against a local provider mock.
pub const KEY_CHECK_BASE_ENV: &str = "AXE_KEY_CHECK_BASE";

/// The node's runtimes as its main loop last saw them, for the sealed form
/// desk: one registry per node, owned by the loop. `None` until the loop
/// has published it.
pub type Snapshot = std::sync::Arc<std::sync::Mutex<Option<Vec<Runtime>>>>;

#[derive(Debug, Clone)]
pub struct Runtime {
    pub name: String,
    /// Presentation only. Older nodes reject unknown runtime.toml keys.
    pub display_name: Option<String>,
    pub harness: String,
    /// The `[agents.*]` template it runs.
    pub agent: String,
    /// `None`: the CLI's default login directory.
    login_dir: Option<PathBuf>,
    pub plan: Option<String>,
    pub disabled: bool,
    probe: Vec<String>,
    /// `state.json`; `None` only for runtimes built in memory (tests).
    state_path: Option<PathBuf>,
    /// `<name>/login/`: credentials a sealed form login wrote (0600 files
    /// named by the variable the CLI reads).
    login_secrets: Option<PathBuf>,
    pub health: Health,
}

/// A card the owner should get: the runtime turned `state`.
#[derive(Debug, Clone, PartialEq)]
pub struct Alert {
    pub runtime: String,
    pub harness: String,
    pub state: String,
    pub class: String,
    pub message: String,
    pub until: Option<i64>,
    /// The quota report a [`NEARLY_OUT`] card is about.
    pub quota: Option<Value>,
    /// The provider whose login it is about, on a runtime whose logins
    /// accumulate (one provider's key out of credit); `None`: the runtime.
    pub provider: Option<String>,
}

impl Alert {
    pub fn to_json(&self) -> Value {
        let mut v = json!({"runtime":self.runtime,"harness":self.harness,"state":self.state,
               "class":self.class,"message":self.message,"until":self.until});
        if let Some(q) = &self.quota {
            v["quota"] = q.clone();
        }
        if let Some(p) = &self.provider {
            v["provider"] = json!(p);
        }
        v
    }

    /// A card of a check the owner asked for on a runtime (or a provider
    /// login) that was out of credit: it is no state episode of its own.
    pub fn credit_check(&self) -> bool {
        matches!(self.class.as_str(), CREDIT_OK | CREDIT_FAILED)
    }
}

/// The episode a runtime card of `class` and `state` is one of
/// ([`Health::alerted`]): its state, or out of credit.
pub fn alert_episode<'a>(class: &'a str, state: &'a str) -> &'a str {
    match class {
        OUT_OF_CREDIT => OUT_OF_CREDIT,
        _ => state,
    }
}

/// Alert class of a passing check of a runtime that was out of credit: its
/// out-of-credit cards close ("works again"), and no new card goes out.
pub const CREDIT_OK: &str = "credit_ok";
/// Alert class of a failed check of a runtime that is out of credit.
pub const CREDIT_FAILED: &str = "credit_failed";

/// Alert class of a working runtime whose weekly quota reached
/// [`crate::routing::NEARLY_OUT`]: one card per runtime per quota window.
pub const NEARLY_OUT: &str = "nearly_out";

/// The weekly quota window (its reset, Unix seconds) that quota report `q`
/// puts at or above [`crate::routing::NEARLY_OUT`], unless `alerted` (the
/// window the owner already got a card for) is that window. A report of
/// another window (five hours) never counts.
pub fn nearly_out_window(q: &Value, alerted: Option<i64>) -> Option<i64> {
    if q["window"] != "seven_day" {
        return None;
    }
    let used = q["utilization"].as_f64()?;
    let window = q["resets_at"].as_i64()?;
    (used >= crate::routing::NEARLY_OUT && alerted != Some(window)).then_some(window)
}

/// The reset (Unix seconds) of quota report `q` while it holds its runtime:
/// its status is `rejected` and its reset is after `now`. A run would be
/// refused until then, so the runtime is limited before one fails
/// ([`Registry::tick`]).
pub fn quota_hold(q: &Value, now: i64) -> Option<i64> {
    if q["window"] == claude::MODEL_WINDOW || q["status"] != "rejected" {
        return None;
    }
    // Seconds in the stream; accept milliseconds too.
    let t = q["resets_at"].as_i64()?;
    let t = if t > 100_000_000_000 { t / 1000 } else { t };
    (t > now).then_some(t)
}

fn unix_now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

/// Variables a runtime sets and removes in its CLI's environment.
pub type LoginEnv = (Vec<(&'static str, String)>, Vec<&'static str>);

/// The CLI's default login directory, per harness.
fn default_login(harness: &str) -> Option<&'static str> {
    crate::harness::get(harness).map(|h| h.default_login)
}

/// Makes `login` (a runtime's own home) a view of the node user's home
/// `real`: every entry of `real` is linked in, except the paths `own`
/// (the CLI's login and state, [`crate::harness::Harness::home_own`]),
/// which stay the runtime's; a directory holding one of them (`.config`
/// for `.config/antigravity`) is a real directory whose other entries are
/// linked. An entry already in `login` (a link, or a file a run made) is
/// kept. Idempotent; nothing when `login` is `real`.
pub fn link_home(login: &Path, real: &Path, own: &[&str]) -> Result<()> {
    fn walk(login: &Path, real: &Path, rel: &Path, own: &[&Path]) -> Result<()> {
        let dir = real.join(rel);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Ok(());
        };
        for e in entries.flatten() {
            let r = rel.join(e.file_name());
            if own.iter().any(|o| *o == r) {
                continue;
            }
            let at = login.join(&r);
            if own.iter().any(|o| o.starts_with(&r)) {
                if !at.is_dir() {
                    std::fs::create_dir_all(&at)
                        .with_context(|| format!("create {}", at.display()))?;
                }
                walk(login, real, &r, own)?;
                continue;
            }
            if std::fs::symlink_metadata(&at).is_err() {
                std::os::unix::fs::symlink(e.path(), &at)
                    .with_context(|| format!("link {}", at.display()))?;
            }
        }
        Ok(())
    }
    if login == real || real.starts_with(login) {
        return Ok(());
    }
    let own: Vec<&Path> = own.iter().map(Path::new).collect();
    walk(login, real, Path::new(""), &own)
}

/// The provider `id` a runtime of `harness` can hold a key login for.
pub fn login_provider(harness: &str, id: &str) -> Result<&'static crate::provider::Provider> {
    let Some(h) = crate::harness::get(harness) else {
        bail!("unknown harness {harness:?}");
    };
    let Some(p) = crate::provider::get(id) else {
        bail!(
            "unknown provider {id:?} (expected one of {})",
            crate::provider::ids()
        );
    };
    if !h.takes_provider(p) {
        let of: Vec<&str> = crate::provider::of_harness(harness)
            .filter(|p| h.takes_provider(p))
            .map(|p| p.id)
            .collect();
        match of[..] {
            [] => bail!("{harness} runtimes take no provider login"),
            _ => bail!(
                "{harness} runtimes take no {id} login (they take {})",
                of.join(", ")
            ),
        }
    }
    Ok(p)
}

/// The file a custom provider's base URL is kept in, beside its key
/// (`<name>/login/OTHER_BASE_URL`).
fn base_url_file(p: &crate::provider::Provider) -> &'static str {
    match p.id {
        crate::provider::OTHER => "OTHER_BASE_URL",
        _ => "BASE_URL",
    }
}

/// The variables Claude Code reads to reach provider `p`'s
/// Anthropic-Messages endpoint with `key` as a bearer token, and those it
/// must not see: an Anthropic key would be sent along to the provider
/// (`x-api-key`), and a setup token would be read ahead of the login dir.
/// A run no rule names a model for runs the row's `default_model`
/// (`ANTHROPIC_MODEL`). `url` is `Other…`'s base URL; it has no default or
/// tier models, so a rule names its model ([`tier_env`]).
fn anthropic_env(p: &crate::provider::Provider, key: String, url: Option<String>) -> LoginEnv {
    let mut set = vec![
        (
            "ANTHROPIC_BASE_URL",
            url.or(p.anthropic_url.map(String::from))
                .unwrap_or_default(),
        ),
        ("ANTHROPIC_AUTH_TOKEN", key),
        // Empty, not only removed: Claude Code reads a key kept in its
        // login directory when the variable is unset (OpenRouter's guide).
        ("ANTHROPIC_API_KEY", String::new()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
    ];
    // The row's default model when no rule names one (`--model` wins over
    // it): Claude Code's own default is its Opus alias, which on OpenRouter
    // is the row's Opus tier.
    if !p.default_model.is_empty() {
        set.push(("ANTHROPIC_MODEL", p.default_model.to_string()));
    }
    if let Some(m) = &p.claude_models {
        set.extend([
            ("ANTHROPIC_DEFAULT_OPUS_MODEL", m.opus.to_string()),
            ("ANTHROPIC_DEFAULT_SONNET_MODEL", m.sonnet.to_string()),
            ("ANTHROPIC_DEFAULT_HAIKU_MODEL", m.haiku.to_string()),
            ("CLAUDE_CODE_SUBAGENT_MODEL", m.subagent.to_string()),
        ]);
    }
    (set, vec!["CLAUDE_CODE_OAUTH_TOKEN"])
}

/// Claude Code's tier variables for a run of `with` on a provider's
/// Anthropic-Messages endpoint whose model is none of the row's tier models
/// (`claude-code:openrouter/deepseek/deepseek-v4-flash`): every tier on that
/// model, so background and subagent calls stay on the model the rule
/// picked instead of the row's defaults (OpenRouter's are Claude models).
/// Empty otherwise; set after [`Runtime::env`], which it overrides.
pub fn tier_env(with: Option<&crate::rule::Use>) -> Vec<(&'static str, String)> {
    let Some(u) = with else { return vec![] };
    let (Some(h), Some(p), Some(model)) =
        (crate::harness::get(&u.harness), u.provider(), u.cli_model())
    else {
        return vec![];
    };
    if h.accumulates() || (p.anthropic_url.is_none() && !p.custom) {
        return vec![];
    }
    let bare = |m: &str| m.trim_end_matches("[1m]").to_string();
    if let Some(m) = &p.claude_models {
        if [m.opus, m.sonnet, m.haiku, m.subagent]
            .iter()
            .any(|t| bare(t) == bare(&model))
        {
            return vec![];
        }
    }
    TIER_VARS.into_iter().map(|v| (v, model.clone())).collect()
}

/// Claude Code's model variables per tier.
const TIER_VARS: [&str; 4] = [
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
];

/// How each harness can be logged in ([`crate::harness::Harness::logins`]).
pub fn login_methods(
    harness: &str,
) -> &'static [(&'static str, Option<&'static str>, &'static str)] {
    crate::harness::get(harness).map_or(&[], |h| h.logins)
}

/// The format a login method's credential has, for the sealed form and
/// [`Runtime::login`]: the CLI would take a malformed one and only fail on
/// a later run.
pub fn login_check(harness: &str, method: &str) -> Option<crate::sealed::Check> {
    let (_, prefix, min, max) = crate::harness::get(harness)?
        .login_checks
        .iter()
        .find(|(m, ..)| *m == method)?;
    Some(crate::sealed::Check {
        prefix: (*prefix).into(),
        min: Some(*min),
        max: Some(*max),
        chars: Some(crate::sealed::Chars::Nospace),
    })
}

/// Exits 0 while logged in: `claude auth status`, `codex login status`.
fn default_probe(harness: &str) -> Vec<String> {
    crate::harness::get(harness)
        .map_or(&[][..], |h| h.probe)
        .iter()
        .map(|s| s.to_string())
        .collect()
}

impl Runtime {
    /// The CLI's login directory, which also holds its session transcripts;
    /// `None` for a harness axe does not know.
    pub fn login_root(&self) -> Option<PathBuf> {
        let default = default_login(&self.harness)?;
        Some(
            self.login_dir
                .clone()
                .unwrap_or_else(|| expand_tilde(default)),
        )
    }

    /// Healthy at `now`: ok, or limited/degraded past its end. Out of
    /// credit (limited with no end) waits for a passing check.
    pub fn healthy(&self, now: i64) -> bool {
        match self.health.state.as_str() {
            OK => !self.disabled,
            LIMITED => !self.disabled && self.health.until.is_some_and(|u| u <= now),
            DEGRADED => !self.disabled && self.health.until.is_none_or(|u| u <= now),
            _ => false,
        }
    }

    /// Its provider refused for lack of prepaid credit: limited
    /// with no end, until a check passes ([`Registry::check_now`]).
    pub fn out_of_credit(&self) -> bool {
        self.health.state == LIMITED && self.health.until.is_none()
    }

    /// The meter its line shows ([`crate::harness::Meter`]): from its login,
    /// not its harness alone. An API key or a provider key is billed per
    /// use; the harness's own subscription login has the row's meter.
    pub fn meter(&self) -> crate::harness::Meter {
        let Some(h) = crate::harness::get(&self.harness) else {
            return crate::harness::Meter::None;
        };
        let api_key = self.login_secrets.as_ref().is_some_and(|dir| {
            login_methods(&self.harness)
                .iter()
                .filter(|(m, ..)| *m == "api_key")
                .filter_map(|(_, v, _)| *v)
                .any(|v| dir.join(v).is_file())
        });
        h.meter_of(api_key || !self.providers().is_empty())
    }

    /// The state shown at `now` (a lapsed limit shows as ok).
    pub fn state(&self, now: i64) -> &str {
        if self.disabled {
            return DISABLED;
        }
        match self.health.state.as_str() {
            LIMITED | DEGRADED if self.healthy(now) => OK,
            s => s,
        }
    }

    /// Variables to set and to remove in the CLI's environment: a runtime on
    /// the CLI's default directory removes the variables, so the CLI finds
    /// its login exactly where it always has (`HOME` stays: it is the
    /// default). A runtime whose login directory is a home
    /// ([`crate::harness::Harness::home_own`]) has its links to the node
    /// user's home refreshed here, before every launch ([`link_home`]).
    pub fn env(&self) -> LoginEnv {
        let Some(h) = crate::harness::get(&self.harness) else {
            return (vec![], vec![]);
        };
        let (mut set, mut remove): (Vec<(&'static str, String)>, _) = (
            h.cli_env.iter().map(|(k, v)| (*k, v.to_string())).collect(),
            vec![],
        );
        for (var, sub) in h.login_env {
            match &self.login_dir {
                Some(d) if sub.is_empty() => set.push((*var, d.display().to_string())),
                Some(d) => set.push((*var, d.join(sub).display().to_string())),
                None if *var == "HOME" => {}
                None => remove.push(*var),
            }
        }
        if let (Some(d), false, Some(home)) = (
            &self.login_dir,
            h.home_own.is_empty(),
            std::env::var_os("HOME").map(PathBuf::from),
        ) {
            if let Err(e) = link_home(d, &home, h.home_own) {
                crate::warn!("axe node: runtime {}: link its home: {e:#}", self.name);
            }
        }
        let Some(dir) = &self.login_secrets else {
            return (set, remove);
        };
        // Credentials from a sealed form login: the CLI reads them from the
        // environment, ahead of its login directory.
        let keys = self.provider_keys();
        if let (
            crate::harness::Providers::Fixed(_, Some(crate::harness::Endpoint::Anthropic)),
            Some((p, key)),
        ) = (h.providers, keys.into_iter().next())
        {
            // A provider login replaces the harness's own: its variables
            // only, never an Anthropic credential next to them.
            let (s, r) = anthropic_env(p, key, self.base_url(p.id));
            set.extend(s);
            remove.extend(r);
            return (set, remove);
        }
        for (_, v, _) in login_methods(&self.harness) {
            let Some(v) = v else { continue };
            if let Ok(value) = std::fs::read_to_string(dir.join(v)) {
                set.push((v, value.trim().to_string()));
            }
        }
        if h.accumulates() {
            for (p, key) in self.provider_keys() {
                set.push((p.env, key));
            }
        }
        (set, remove)
    }

    /// The base URL stored with provider `id`'s key (`Other…`).
    pub fn base_url(&self, id: &str) -> Option<String> {
        let p = crate::provider::get(id).filter(|p| p.custom)?;
        let dir = self.login_secrets.as_ref()?;
        let url = std::fs::read_to_string(dir.join(base_url_file(p))).ok()?;
        Some(url.trim().to_string()).filter(|u| !u.is_empty())
    }

    /// Stores `url` as the base URL of custom provider `id`'s login, ahead
    /// of its key ([`Runtime::login_key`]).
    pub fn set_base_url(&self, id: &str, url: &str) -> Result<()> {
        let Some(dir) = &self.login_secrets else {
            bail!("runtime {} is not in the runtime registry", self.name);
        };
        let p = login_provider(&self.harness, id)?;
        if !p.custom {
            bail!("{} takes no base URL", p.label);
        }
        let url = url.trim();
        crate::provider::check_base_url(url)?;
        crate::sealed::write_private_file(&dir.join(base_url_file(p)), url.as_bytes())
    }

    /// The key check of provider `p` for this runtime
    /// ([`crate::provider::Provider::check_call`]).
    pub fn check_call(&self, p: &crate::provider::Provider) -> Option<crate::provider::Call> {
        let anthropic = crate::harness::get(&self.harness).is_some_and(|h| !h.accumulates());
        p.check_call(self.base_url(p.id).as_deref(), anthropic)
    }

    /// The provider logins it holds, for its config file: each on its
    /// row's default model, and the model `with` names declared under its
    /// provider (a run's rule; `Other…` has no default, so only a rule's).
    pub fn held(&self, with: Option<&crate::rule::Use>) -> Vec<crate::harness::Held> {
        let named = with.and_then(|u| Some((u.provider()?.id, u.model.as_deref()?)));
        self.providers()
            .into_iter()
            .map(|id| {
                let row = crate::provider::get(id).map_or("", |p| p.default_model);
                let mut models: Vec<String> = Some(row.to_string())
                    .filter(|m| !m.is_empty())
                    .into_iter()
                    .collect();
                if let Some((_, m)) = named.filter(|(p, _)| *p == id) {
                    // `provider/model`: the model after the provider.
                    let bare = m.split_once('/').map_or(m, |(_, rest)| rest);
                    if !models.iter().any(|x| x == bare) {
                        models.push(bare.to_string());
                    }
                }
                crate::harness::Held {
                    id,
                    models,
                    base_url: self.base_url(id),
                }
            })
            .collect()
    }

    /// The provider keys this runtime holds, in provider-table order.
    fn provider_keys(&self) -> Vec<(&'static crate::provider::Provider, String)> {
        let (Some(dir), Some(h)) = (&self.login_secrets, crate::harness::get(&self.harness)) else {
            return vec![];
        };
        crate::provider::of_harness(&self.harness)
            .filter(|p| h.takes_provider(p))
            .filter_map(|p| {
                let key = std::fs::read_to_string(dir.join(p.env)).ok()?;
                let key = key.trim();
                (!key.is_empty()).then(|| (p, key.to_string()))
            })
            .collect()
    }

    /// The providers this runtime holds a key login for (by stored file;
    /// no key is read).
    pub fn providers(&self) -> Vec<&'static str> {
        let (Some(dir), Some(h)) = (&self.login_secrets, crate::harness::get(&self.harness)) else {
            return vec![];
        };
        crate::provider::of_harness(&self.harness)
            .filter(|p| h.takes_provider(p) && dir.join(p.env).is_file())
            .filter(|p| !p.custom || dir.join(base_url_file(p)).is_file())
            .map(|p| p.id)
            .collect()
    }

    /// Whether `u` runs on this runtime, health aside: its harness, and the
    /// provider login the entry's model needs ([`crate::rule::Use::fits`]).
    pub fn serves(&self, u: &crate::rule::Use) -> bool {
        u.fits_runtime(&self.name, &self.harness, &self.providers())
    }

    /// Whether `u` can run here at `now`: the runtime is healthy, serves it,
    /// and the login for its model's provider passed its last key check
    /// (or was not checked yet).
    pub fn runs(&self, u: &crate::rule::Use, now: i64) -> bool {
        self.healthy(now)
            && self.model_hold(u.model.as_deref(), now).is_none()
            && self.serves(u)
            && u.provider().is_none_or(|p| self.provider_ok(p.id))
    }

    /// Whether this runtime's login for provider `id` did not fail its last
    /// key check: `ok`, or not checked yet.
    pub fn provider_ok(&self, id: &str) -> bool {
        self.health.providers.get(id).is_none_or(|s| s == OK)
    }

    /// Whether its login can be checked: a probe command, or a provider key.
    fn checkable(&self) -> bool {
        !self.probe.is_empty() || !self.providers().is_empty()
    }

    /// Every file a login stores for the CLI's environment: the login
    /// methods' variables and the provider keys it can hold.
    fn stored_vars(&self) -> Vec<&'static str> {
        let h = crate::harness::get(&self.harness);
        let mut v: Vec<&'static str> = login_methods(&self.harness)
            .iter()
            .filter_map(|(_, v, _)| *v)
            .collect();
        for p in crate::provider::of_harness(&self.harness)
            .filter(|p| h.is_some_and(|h| h.takes_provider(p)))
        {
            v.push(p.env);
            if p.custom {
                v.push(base_url_file(p));
            }
        }
        v
    }

    /// Logs this runtime in with `value` by `method` ([`login_methods`]):
    /// stores the credential the CLI reads from the environment (replacing
    /// the other one), or runs the CLI's own login with the value on stdin.
    /// With `provider`, `value` is that provider's API key
    /// ([`Runtime::login_key`]). The value is never in an argument, a log or
    /// an error.
    pub fn login(
        &self,
        cfg: &Config,
        method: &str,
        provider: Option<&str>,
        value: &str,
    ) -> Result<()> {
        let Some(dir) = &self.login_secrets else {
            bail!("runtime {} is not in the runtime registry", self.name);
        };
        if let Some(id) = provider {
            if method != "api_key" {
                bail!("a {id} login is an API key (api_key), not {method}");
            }
            return self.login_key(id, value);
        }
        if crate::harness::get(&self.harness).is_some_and(|h| h.accumulates()) {
            bail!(
                "runtime {} ({}) logs in per provider: name one ({})",
                self.name,
                self.harness,
                crate::provider::of_harness(&self.harness)
                    .map(|p| p.id)
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        let Some((_, var, _)) = login_methods(&self.harness)
            .iter()
            .find(|(m, _, _)| *m == method)
        else {
            bail!(
                "runtime {} ({}) has no {method} login",
                self.name,
                self.harness
            );
        };
        if method == "device" {
            bail!("a device code login takes no value");
        }
        if value.is_empty() {
            bail!("the credential is empty");
        }
        if let Some(p) = login_check(&self.harness, method).and_then(|c| c.problem(value)) {
            bail!("the {method} {p}");
        }
        if value.contains(['\n', '\r', '\0']) {
            bail!("the credential must be one line");
        }
        match var {
            Some(var) => {
                crate::sealed::write_private_file(&dir.join(var), value.as_bytes())?;
                self.remove_stored(&[var]);
                Ok(())
            }
            None => {
                let args = crate::harness::get(&self.harness).map_or(&[][..], |h| h.stdin_login);
                self.cli_login(cfg, args, value)?;
                self.remove_stored(&[]);
                Ok(())
            }
        }
    }

    /// Stores `key` as this runtime's login for provider `id`, to be checked
    /// next ([`Registry::check_now`]). A harness that holds one login
    /// ([`crate::harness::Providers::Fixed`]) drops its other credentials; one
    /// that takes the provider table keeps its other providers' keys and
    /// replaces only this provider's.
    pub fn login_key(&self, id: &str, key: &str) -> Result<()> {
        let Some(dir) = &self.login_secrets else {
            bail!("runtime {} is not in the runtime registry", self.name);
        };
        let p =
            login_provider(&self.harness, id).with_context(|| format!("runtime {}", self.name))?;
        if key.is_empty() {
            bail!("the {} API key is empty", p.label);
        }
        if let Some(problem) = p.check().problem(key) {
            bail!("the {} API key {problem}", p.label);
        }
        if key.contains(['\n', '\r', '\0']) {
            bail!("the credential must be one line");
        }
        if p.custom && self.base_url(id).is_none() {
            bail!("the {} login needs its base URL", p.label);
        }
        crate::sealed::write_private_file(&dir.join(p.env), key.as_bytes())?;
        if !crate::harness::get(&self.harness).is_some_and(|h| h.accumulates()) {
            let url = base_url_file(p);
            self.remove_stored(&[p.env, url]);
        }
        self.write_config()
    }

    /// Drops this runtime's login for provider `id` (a key whose first
    /// check failed: nothing was added) and rewrites its config.
    pub fn remove_key(&self, id: &str) -> Result<()> {
        let (Some(dir), Some(p)) = (&self.login_secrets, crate::provider::get(id)) else {
            return Ok(());
        };
        match std::fs::remove_file(dir.join(p.env)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(e).with_context(|| format!("remove the {} key", p.label));
            }
            _ => {}
        }
        if p.custom {
            let _ = std::fs::remove_file(dir.join(base_url_file(p)));
        }
        self.write_config()
    }

    /// Writes the config file axe keeps for the CLI in this runtime's login
    /// directory ([`crate::harness::Harness::config`]) from the provider
    /// logins it holds. Nothing for a harness with no such file, or a
    /// runtime on the CLI's default directory (the owner's own config).
    pub fn write_config(&self) -> Result<()> {
        self.write_config_for(None)
    }

    /// [`Runtime::write_config`] before a run of `with`: a model its rule
    /// names is declared under its provider too ([`Runtime::held`]), since
    /// OpenCode refuses a model its catalog lacks unless declared, and
    /// `Other…`'s models are known only from the rule.
    pub fn write_config_for(&self, with: Option<&crate::rule::Use>) -> Result<()> {
        let (Some(h), Some(dir)) = (crate::harness::get(&self.harness), &self.login_dir) else {
            return Ok(());
        };
        for (rel, text) in h.config.render(&self.held(with)) {
            let path = dir.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .with_context(|| format!("create {}", parent.display()))?;
            }
            if std::fs::read_to_string(&path).ok().as_deref() == Some(text.as_str()) {
                continue;
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, &text).with_context(|| format!("write {}", tmp.display()))?;
            std::fs::rename(&tmp, &path).with_context(|| format!("write {}", path.display()))?;
        }
        Ok(())
    }

    /// Deletes the stored credentials other than `keep`: a login that
    /// replaces the last one.
    fn remove_stored(&self, keep: &[&str]) {
        let Some(dir) = &self.login_secrets else {
            return;
        };
        for v in self.stored_vars() {
            if !keep.contains(&v) {
                let _ = std::fs::remove_file(dir.join(v));
            }
        }
    }

    /// Starts the CLI's web login and returns what it printed first (ANSI
    /// codes removed): until its link, and its code when it prints one, are
    /// there and it falls quiet ([`DEVICE_OUTPUT_QUIET`]), it exits, or
    /// `wait` passes; with the login's stdin when it reads a
    /// code there. `codex login --device-auth` prints a URL and a one-time
    /// code the owner enters on the page; `claude auth login` prints a
    /// claude.ai URL and reads the code that page shows from stdin
    /// ([`DeviceLogin::code`]). The login keeps running in the background
    /// until it ends or [`DEVICE_LOGIN_MAX`] passes; `done` gets its outcome.
    /// A passing Claude login removes the runtime's stored token and API key,
    /// which Claude Code would read ahead of the new login.
    pub fn device_login(
        &self,
        cfg: &Config,
        wait: Duration,
        done: impl FnOnce(bool) + Send + 'static,
    ) -> Result<DeviceLogin> {
        if !login_methods(&self.harness)
            .iter()
            .any(|(m, _, _)| *m == "device")
        {
            bail!(
                "runtime {} ({}) has no device code login",
                self.name,
                self.harness
            );
        }
        let Some(secrets) = self.login_secrets.clone() else {
            bail!("runtime {} is not in the runtime registry", self.name);
        };
        let (args, reads_code) =
            crate::harness::get(&self.harness).map_or((&[][..], false), |h| h.device_login);
        let stdin = match reads_code {
            true => Stdio::piped(),
            false => Stdio::null(),
        };
        let mut cmd = self.cli(cfg, args)?;
        if reads_code {
            // No browser on the node: the URL goes to the owner.
            cmd.env("BROWSER", "/bin/false");
        }
        let mut child = cmd
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn_as(Program::Harness)
            .map_err(|e| self.not_started(cfg, "the device login", e))?;
        let code = child.stdin.take();
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        for pipe in [
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let tx = tx.clone();
            std::thread::spawn(move || {
                use std::io::BufRead as _;
                for line in std::io::BufReader::new(pipe).lines().map_while(Result::ok) {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let end = Instant::now() + wait;
        let mut lines = Vec::new();
        // All the owner needs is printed: only the rest of its burst is left.
        let mut complete = false;
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            let left = if complete {
                left.min(DEVICE_OUTPUT_QUIET)
            } else {
                left
            };
            match rx.recv_timeout(left) {
                Ok(l) => {
                    let l = strip_ansi(&l);
                    if !l.trim().is_empty() && lines.len() < 20 {
                        lines.push(l.trim_end().to_string());
                        let said = lines.join("\n");
                        complete = device_link(&said).is_some()
                            && (reads_code || device_code(&said).is_some());
                    }
                }
                Err(_) => break,
            }
        }
        let name = self.name.clone();
        // A passing login replaces the credentials stored for the CLI's
        // environment (Claude Code reads them ahead of its new login),
        // provider keys included.
        let stale = self.stored_vars();
        let printed = !lines.is_empty();
        let deadline =
            std::sync::Arc::new(std::sync::Mutex::new(Instant::now() + DEVICE_LOGIN_MAX));
        let end = std::sync::Arc::clone(&deadline);
        std::thread::spawn(move || {
            // Drain the rest so the CLI never blocks on a full pipe.
            let drain = std::thread::spawn(move || for _ in rx {});
            let (ok, stopped) = loop {
                let end = *end.lock().unwrap_or_else(|e| e.into_inner());
                match child.try_wait() {
                    Ok(Some(s)) => break (s.success(), false),
                    Ok(None) if printed && Instant::now() < end => {
                        std::thread::sleep(Duration::from_millis(200))
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break (false, printed);
                    }
                }
            };
            let _ = drain.join();
            if ok {
                for v in stale {
                    let _ = std::fs::remove_file(secrets.join(v));
                }
            }
            crate::warn!(
                "axe node: runtime {name}: device login {}",
                match (ok, stopped) {
                    (true, _) => "succeeded",
                    (false, true) => "failed: stopped, it did not end in time",
                    (false, false) => "failed",
                }
            );
            done(ok);
        });
        if !printed {
            bail!("runtime {}: the device login printed nothing", self.name);
        }
        Ok(DeviceLogin {
            output: lines.join("\n"),
            code: code
                .filter(|_| reads_code)
                .map(|stdin| CodeInput { stdin, deadline }),
        })
    }

    /// The CLI this runtime's agent template runs (its first argument).
    pub fn program(&self, cfg: &Config) -> Result<String> {
        cfg.agents
            .get(&self.agent)
            .and_then(|a| a.cmd.first().cloned())
            .with_context(|| format!("runtime {}: agent {} has no command", self.name, self.agent))
    }

    /// Why `what` (a login) did not start: a CLI that is not installed
    /// says so, with how to install it ([`crate::harness::Harness::install`]).
    fn not_started(&self, cfg: &Config, what: &str, e: std::io::Error) -> anyhow::Error {
        if e.kind() != std::io::ErrorKind::NotFound {
            return anyhow::Error::new(e).context(format!("runtime {}: start {what}", self.name));
        }
        let program = self.program(cfg).unwrap_or_default();
        let mut t = format!(
            "runtime {}: {program} is not installed on this node (not on its PATH)",
            self.name
        );
        if let Some(i) = crate::harness::get(&self.harness)
            .map(|h| h.install())
            .filter(|i| !i.is_empty())
        {
            t.push_str(&format!("; {i}"));
        }
        anyhow::anyhow!(t)
    }

    /// The runtime's CLI with `args` in its login environment.
    pub fn cli(&self, cfg: &Config, args: &[&str]) -> Result<Command> {
        let mut cmd = Command::new(self.program(cfg)?);
        cmd.args(args);
        let (set, remove) = self.env();
        for v in remove {
            cmd.env_remove(v);
        }
        for (k, v) in set {
            cmd.env(k, v);
        }
        Ok(cmd)
    }

    fn cli_login(&self, cfg: &Config, args: &[&str], value: &str) -> Result<()> {
        use std::io::Write as _;
        let mut child = self
            .cli(cfg, args)?
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn_as(Program::Harness)
            .map_err(|e| self.not_started(cfg, "the login", e))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(value.as_bytes())?;
        }
        let started = Instant::now();
        let status = loop {
            if let Some(s) = child.try_wait()? {
                break s;
            }
            if started.elapsed() > PROBE_TIMEOUT {
                let _ = child.kill();
                let _ = child.wait();
                bail!("runtime {}: the login timed out", self.name);
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        if !status.success() {
            let mut err = String::new();
            if let Some(mut e) = child.stderr.take() {
                use std::io::Read as _;
                let _ = e.read_to_string(&mut err);
            }
            let err = err.replace(value, "<redacted>");
            let err: String = err.trim().chars().take(MAX_MESSAGE).collect();
            bail!("runtime {}: the login failed ({status}): {err}", self.name);
        }
        Ok(())
    }

    /// Where a probe's output goes: `<name>/probe.log`, next to `state.json`.
    fn probe_log(&self) -> Option<PathBuf> {
        self.state_path
            .as_ref()
            .map(|p| p.with_file_name("probe.log"))
    }

    /// The last probe's output, one line, without the login's own values
    /// and at most [`MAX_MESSAGE`] characters; `None` when it printed nothing.
    fn probe_output(&self) -> Option<String> {
        let text = std::fs::read_to_string(self.probe_log()?).ok()?;
        let mut text = strip_ansi(&text);
        let fixed = crate::harness::get(&self.harness).map_or(&[][..], |h| h.cli_env);
        for (k, v) in self.env().0 {
            if !v.is_empty() && !fixed.iter().any(|(f, _)| *f == k) {
                text = text.replace(&v, "<redacted>");
            }
        }
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        (!line.is_empty()).then(|| line.chars().take(MAX_MESSAGE).collect())
    }

    fn save(&self) -> Result<()> {
        let Some(path) = &self.state_path else {
            return Ok(());
        };
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&self.health)?)
            .with_context(|| format!("write {}", tmp.display()))?;
        std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))
    }
}

pub struct Registry {
    pub runtimes: Vec<Runtime>,
    /// `[runtimes] dir`, where [`Registry::create`] and [`Registry::remove`]
    /// keep their changes; `None` only for a registry built in memory.
    dir: Option<PathBuf>,
    /// Running probes: the check, when it started, and its Unix start.
    probes: BTreeMap<String, (Probe, Instant, i64)>,
    /// Running quota commands ([`Registry::start_usage`]): the command, when
    /// it started, and where its output goes.
    usage: BTreeMap<String, (Child, Instant, PathBuf)>,
    probed: BTreeMap<String, Instant>,
    /// Probes that check a login just made: their outcome is a card.
    checks: std::collections::BTreeSet<String>,
    /// Of [`Registry::checks`], those of a runtime that was out of credit
    /// (or held a provider login that was) when the check started.
    credit_checks: std::collections::BTreeSet<String>,
    /// Of [`Registry::checks`], those of a provider key a login just stored
    /// ([`Registry::check_login`]), by runtime.
    new_keys: BTreeMap<String, &'static str>,
    /// Why the last login of each runtime name failed its check, until the
    /// next one starts or the name is added again: also of a runtime that
    /// went with it, for who waits for the login. Kept in memory.
    failed_logins: BTreeMap<String, LastFailure>,
    /// Check cards ready before their probe ran (it could not start).
    ready: Vec<Alert>,
    /// The weekly quota window each runtime last got a nearly-out card for
    /// ([`nearly_out_window`]). Kept in memory: after a restart the server
    /// skips a card for a window whose card is still open.
    nearly_out: BTreeMap<String, i64>,
    /// Where key checks go instead of each provider's host (tests).
    key_check_base: Option<String>,
    /// The program each `[agents.*]` template starts (its command's first
    /// word), with the harness it drives: what must be installed for a
    /// runtime on it to run or log in ([`Registry::installed`]).
    programs: BTreeMap<String, (Option<String>, String)>,
    /// The `PATH` installs are looked up in; `None`: the node's own (in
    /// unit tests: everything counts as installed).
    path: Option<std::ffi::OsString>,
    /// The node's own CLI installs ([`crate::harness_cli`]); `None`: a CLI
    /// is only looked up on the `PATH` (the CLI and the server's copies).
    clis: Option<std::sync::Arc<crate::harness_cli::Clis>>,
}

/// Whether a runtime's CLI can start ([`Registry::cli_state`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliState {
    Ready,
    Installing,
    /// Why not: missing, outside the pinned line, or a failed install.
    Missing(String),
}

/// A running login check: the harness's probe command, or the provider
/// key checks of a runtime with key logins (a thread).
enum Probe {
    Cmd(Child),
    Keys(std::sync::mpsc::Receiver<Vec<(&'static str, crate::provider::KeyCheck)>>),
}

impl Probe {
    fn stop(self) {
        if let Probe::Cmd(mut c) = self {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Registry {
    /// The registry `cfg` describes; see the module docs.
    pub fn load(cfg: &Config) -> Result<Registry> {
        let mut reg = Registry::load_runtimes(cfg)?;
        reg.programs = cfg
            .agents
            .iter()
            .filter_map(|(name, a)| {
                let program = a.cmd.first()?.clone();
                Some((name.clone(), (a.harness().map(String::from), program)))
            })
            .collect();
        Ok(reg)
    }

    fn load_runtimes(cfg: &Config) -> Result<Registry> {
        let dir = cfg.runtimes.path();
        let mut runtimes = Vec::new();
        // No registry yet: no runtime, so nothing runs until one is added.
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e.collect::<std::io::Result<Vec<_>>>(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(e),
        }
        .with_context(|| format!("runtimes.dir {}", dir.display()))?;
        for entry in entries {
            let file = entry.path().join("runtime.toml");
            if !file.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let rt = Runtime::read(cfg, &name, &file)
                .with_context(|| format!("runtime {}", file.display()))?;
            // The config follows the version that wrote it: rewritten here.
            if let Err(e) = rt.write_config() {
                crate::warn!("axe node: runtime {name}: config: {e:#}");
            }
            runtimes.push(rt);
        }
        runtimes.sort_by(|a, b| a.name.cmp(&b.name));
        check_logins(&runtimes)?;
        let mut reg = Registry::new(runtimes);
        reg.dir = Some(dir);
        // Key checks against a local provider stand-in (tests, a scratch
        // node): the key would go there instead of to the provider.
        if let Some(base) = std::env::var(KEY_CHECK_BASE_ENV)
            .ok()
            .filter(|b| !b.is_empty())
        {
            crate::info!("axe node: provider key checks go to {base} ({KEY_CHECK_BASE_ENV})");
            reg = reg.with_key_check_base(&base);
        }
        Ok(reg)
    }

    /// Adds a runtime of `harness` and persists it in the registry
    /// directory: the next free name (`claude-2`, `codex-3`), its own login
    /// directory under `<name>/home` (sharing [`shared_entries`] with the
    /// CLI's default directory), and the agent template the harness's
    /// other runtimes use. It starts as needing a login (no card: the owner
    /// just asked for it), so no run goes to it before its login check
    /// passes. Returns its name.
    pub fn create(&mut self, cfg: &Config, harness: &str) -> Result<String> {
        let Some(dir) = self.dir.clone() else {
            bail!("this node has no runtime registry ([runtimes] dir)");
        };
        let Some(prefix) = name_prefix(harness) else {
            bail!("runtimes of harness {harness:?} cannot be added here");
        };
        // A login could not start: the node installs the CLI first (its
        // card offers the login), else says how to install it.
        let mut install = false;
        if let Some(agent) = self.add_agent(harness) {
            match self.cli_state(&agent) {
                CliState::Ready | CliState::Installing => {}
                CliState::Missing(_) if self.managed_harness(&agent).is_some() => install = true,
                CliState::Missing(why) => bail!("{why}"),
            }
        }
        let name = self.create_runtime(cfg, harness, &dir, prefix)?;
        self.failed_logins.remove(&name);
        if install {
            self.install(&name)?;
        }
        Ok(name)
    }

    fn create_runtime(
        &mut self,
        cfg: &Config,
        harness: &str,
        dir: &Path,
        prefix: &str,
    ) -> Result<String> {
        // One login at a time per harness: a runtime still waiting for its
        // first login is reused, its wait started again.
        if let Some(rt) = self
            .runtimes
            .iter_mut()
            .find(|r| r.harness == harness && r.pending())
        {
            let now = unix_now();
            rt.health.added_at = Some(now);
            rt.health.login_by = rt.health.login_by.max(Some(now + ADD_START_WAIT));
            rt.save()?;
            return Ok(rt.name.clone());
        }
        let agent = match self.of(harness).next() {
            Some(r) => r.agent.clone(),
            None => {
                let of: Vec<&String> = cfg
                    .agents
                    .iter()
                    .filter(|(_, a)| a.harness() == Some(harness))
                    .map(|(n, _)| n)
                    .collect();
                match of[..] {
                    [] => bail!("no [agents.*] entry drives harness {harness}"),
                    [one, ..] => one.clone(),
                }
            }
        };
        let name = (1..)
            .map(|n| format!("{prefix}-{n}"))
            .find(|n| self.get(n).is_none() && !dir.join(n).exists())
            .expect("a free name");
        let home = dir.join(&name);
        let login_dir = home.join("home");
        std::fs::create_dir_all(&login_dir)
            .with_context(|| format!("create {}", login_dir.display()))?;
        {
            use std::os::unix::fs::PermissionsExt as _;
            for d in [&home, &login_dir] {
                std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))?;
            }
        }
        for (_, sub) in crate::harness::get(harness).map_or(&[][..], |h| h.login_env) {
            if !sub.is_empty() {
                std::fs::create_dir_all(login_dir.join(sub))
                    .with_context(|| format!("create {}", login_dir.join(sub).display()))?;
            }
        }
        if let Some(default) = default_login(harness) {
            let default = expand_tilde(default);
            for e in shared_entries(harness) {
                // Linked even when missing, so a later install shows up too.
                if let Err(err) = std::os::unix::fs::symlink(default.join(e), login_dir.join(e)) {
                    crate::warn!("axe node: runtime {name}: share {e}: {err}");
                }
            }
        }
        let made = (|| -> Result<Runtime> {
            let toml = format!(
                "# Added from /runtimes; remove it there too.\n\
                 harness = {}\nagent = {}\nlogin_dir = {}\n",
                toml_str(harness),
                toml_str(&agent),
                toml_str(&login_dir.display().to_string())
            );
            let now = unix_now();
            let health = Health {
                state: NEEDS_LOGIN.into(),
                alerted: Some(NEEDS_LOGIN.into()),
                added_at: Some(now),
                login_by: Some(now + ADD_START_WAIT),
                ..Health::default()
            };
            std::fs::write(home.join("state.json"), serde_json::to_vec_pretty(&health)?)?;
            crate::sealed::write_private_file(&home.join("runtime.toml"), toml.as_bytes())?;
            let rt = Runtime::read(cfg, &name, &home.join("runtime.toml"))?;
            rt.write_config()?;
            let mut all = self.runtimes.clone();
            all.push(rt.clone());
            check_logins(&all)?;
            Ok(rt)
        })();
        let rt = match made {
            Ok(rt) => rt,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&home);
                return Err(e.context(format!("add runtime {name}")));
            }
        };
        self.runtimes.push(rt);
        self.runtimes.sort_by(|a, b| a.name.cmp(&b.name));
        crate::info!("axe node: runtime {name} ({harness}) added; it needs a login");
        Ok(name)
    }

    /// Removes runtime `name` from the registry and its directory, refused
    /// while it has `live` runs. Its stored credentials and a login
    /// directory inside its registry folder are deleted with it; a login
    /// directory elsewhere (the CLI's default one) is left in place. Returns
    /// what happened to its login files, for the owner.
    pub fn remove(&mut self, name: &str, live: usize) -> Result<String> {
        let Some(dir) = self.dir.clone() else {
            bail!("this node has no runtime registry ([runtimes] dir)");
        };
        let Some(rt) = self.get(name) else {
            bail!("no runtime {name} on this node");
        };
        if live > 0 {
            bail!(
                "runtime {name} has {live} live run{}; remove it once {} finished",
                if live == 1 { "" } else { "s" },
                if live == 1 { "it has" } else { "they have" }
            );
        }
        let home = dir.join(name);
        let login = match (&rt.login_dir, default_login(&rt.harness)) {
            (Some(d), _) if d.starts_with(&home) => {
                "its login (stored credentials and login directory) was deleted with it".to_string()
            }
            (Some(_), _) => "its stored credentials were deleted; its login directory outside \
                 the registry was left in place"
                .to_string(),
            (None, Some(default)) => format!(
                "its stored credentials were deleted; the CLI's default login ({default}) was \
                 left in place"
            ),
            (None, None) => "its stored credentials were deleted".to_string(),
        };
        if let Some((probe, _, _)) = self.probes.remove(name) {
            probe.stop();
        }
        std::fs::remove_dir_all(&home).with_context(|| format!("remove {}", home.display()))?;
        self.probed.remove(name);
        self.checks.remove(name);
        self.ready.retain(|a| a.runtime != name);
        self.runtimes.retain(|r| r.name != name);
        crate::info!("axe node: runtime {name} removed");
        Ok(login)
    }

    /// Change only this node's label, including while the runtime is busy.
    pub fn set_display_name(&mut self, name: &str, text: &str) -> Result<Option<String>> {
        let label = display_name(text)?;
        let rt = self
            .get_mut(name)
            .with_context(|| format!("no runtime {name} on this node"))?;
        let path = rt
            .state_path
            .as_ref()
            .context("runtime has no registry")?
            .with_file_name("display-name");
        match label {
            Some(s) => crate::sealed::write_private(&path, s.as_bytes())?,
            None => match std::fs::remove_file(path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            },
        }
        rt.display_name = label.map(str::to_owned);
        Ok(rt.display_name.clone())
    }

    pub fn new(runtimes: Vec<Runtime>) -> Registry {
        Registry {
            runtimes,
            dir: None,
            probes: BTreeMap::new(),
            usage: BTreeMap::new(),
            probed: BTreeMap::new(),
            checks: Default::default(),
            credit_checks: Default::default(),
            failed_logins: Default::default(),
            new_keys: Default::default(),
            ready: Vec::new(),
            nearly_out: BTreeMap::new(),
            key_check_base: None,
            programs: BTreeMap::new(),
            path: None,
            clis: None,
        }
    }

    /// The node's registry: it installs the CLIs its runtimes need
    /// ([`Registry::tick`]) and reports their state.
    pub fn with_clis(mut self, clis: std::sync::Arc<crate::harness_cli::Clis>) -> Registry {
        self.clis = Some(clis);
        self
    }

    /// The harness whose CLI the node installs for agent template `agent`:
    /// one whose command starts that harness's binary.
    fn managed_harness(&self, agent: &str) -> Option<&'static crate::harness::Harness> {
        self.clis.as_ref()?;
        let (h, p) = self.programs.get(agent)?;
        crate::harness::get(h.as_deref()?).filter(|h| h.bin == p)
    }

    /// Whether the program agent template `agent` starts can start; an
    /// agent the registry was not loaded with counts as installed.
    pub fn cli_state(&self, agent: &str) -> CliState {
        use crate::harness_cli::Status;
        // Unit tests run on hosts with or without the real CLIs: only a
        // test that sets a `PATH` or the node's installs checks.
        if cfg!(test) && self.path.is_none() && self.clis.is_none() {
            return CliState::Ready;
        }
        if let (Some(h), Some(c)) = (self.managed_harness(agent), &self.clis) {
            return match c.status(h) {
                Status::Ready { .. } => CliState::Ready,
                Status::Installing { .. } => CliState::Installing,
                Status::Missing { reason } => CliState::Missing(reason),
            };
        }
        match self.programs.get(agent) {
            Some((h, p)) if !crate::harness::on_path(p, self.path.as_deref()) => {
                CliState::Missing(self.not_installed_text(h.as_deref().unwrap_or(""), agent))
            }
            _ => CliState::Ready,
        }
    }

    /// Looks installs up in `path` instead of the node's `PATH` (tests).
    pub fn with_path(mut self, path: impl Into<std::ffi::OsString>) -> Registry {
        self.path = Some(path.into());
        self
    }

    fn agent_installed(&self, agent: &str) -> bool {
        self.cli_state(agent) == CliState::Ready
    }

    /// Whether runtime `rt`'s CLI is installed: it can run and log in.
    pub fn installed(&self, rt: &Runtime) -> bool {
        self.agent_installed(&rt.agent)
    }

    /// The agent template a new runtime of `harness` gets ([`Registry::create`]):
    /// that of a runtime of it, else the first `[agents.*]` entry driving it.
    fn add_agent(&self, harness: &str) -> Option<String> {
        self.of(harness)
            .next()
            .map(|r| r.agent.clone())
            .or_else(|| {
                self.programs
                    .iter()
                    .find(|(_, (h, _))| h.as_deref() == Some(harness))
                    .map(|(n, _)| n.clone())
            })
    }

    /// `Antigravity is not installed on this node (agy is not on its
    /// PATH).`: a CLI the node does not install itself (no [`Clis`], or an
    /// agent running another program).
    ///
    /// [`Clis`]: crate::harness_cli::Clis
    fn not_installed_text(&self, harness: &str, agent: &str) -> String {
        let h = crate::harness::get(harness);
        let program = self.programs.get(agent).map_or("", |(_, p)| p.as_str());
        format!(
            "{} is not installed on this node ({program} is not on its PATH).",
            h.map_or(harness, |h| h.display)
        )
    }

    /// Installs the pinned CLI of `target` (a runtime, or a harness) in the
    /// background (`/runtimes` Install, `axe runtimes install`); the
    /// runtime's card reports the outcome. Returns `{"harness", "runtime",
    /// "state", "version"}`.
    pub fn install(&mut self, target: &str) -> Result<Value> {
        let (h, runtime) = self.cli_target(target)?;
        let clis = self.clis.clone().expect("cli_target checks");
        let st = clis.start(h, "install", runtime.clone())?;
        Ok(
            json!({"harness": h.name, "runtime": runtime, "state": status_name(&st),
                  "version": h.cli.min, "at": unix_now()}),
        )
    }

    /// Upgrades the CLI of runtime `runtime` (every runtime's, for `None`)
    /// to its line's latest release, in the background (`axe runtimes
    /// upgrade`; never by itself). Returns `{"harnesses": [...], "at"}`; each
    /// outcome shows in the report's `clis` once it is done.
    pub fn upgrade(&mut self, runtime: Option<&str>) -> Result<Value> {
        let targets: Vec<(&'static crate::harness::Harness, Option<String>)> = match runtime {
            Some(r) => vec![self.cli_target(r)?],
            None => {
                let mut v: Vec<_> = self
                    .runtimes
                    .iter()
                    .filter(|r| !r.disabled)
                    .filter_map(|r| self.managed_harness(&r.agent))
                    .map(|h| (h, None))
                    .collect();
                v.sort_by_key(|(h, _)| h.name);
                v.dedup_by_key(|(h, _)| h.name);
                if v.is_empty() {
                    bail!("no runtime on this node has a CLI axe installs");
                }
                v
            }
        };
        let clis = self.clis.clone().expect("cli_target checks");
        let at = unix_now();
        let mut started = vec![];
        let mut refused = serde_json::Map::new();
        for (h, by) in targets {
            match clis.start(h, "upgrade", by) {
                Ok(_) => started.push(h.name),
                Err(e) => {
                    refused.insert(h.name.into(), json!(format!("{e:#}")));
                }
            }
        }
        Ok(json!({"harnesses": started, "refused": refused, "at": at}))
    }

    /// The harness (and runtime, when `target` names one) whose CLI the
    /// node installs for `target`.
    fn cli_target(
        &self,
        target: &str,
    ) -> Result<(&'static crate::harness::Harness, Option<String>)> {
        if self.clis.is_none() {
            bail!("this node does not install CLIs");
        }
        let (agent, runtime) = match self.get(target) {
            Some(rt) => (Some(rt.agent.clone()), Some(rt.name.clone())),
            None if crate::harness::known(target) => (self.add_agent(target), None),
            None => bail!("no runtime or harness {target:?} on this node"),
        };
        agent
            .as_deref()
            .and_then(|a| self.managed_harness(a))
            .map(|h| (h, runtime))
            .with_context(|| format!("{target}: its agent does not run a CLI axe installs"))
    }

    /// Installs the CLIs of enabled runtimes that are missing or outside
    /// their line, and turns finished installs into cards.
    fn tick_clis(&mut self) -> Vec<Alert> {
        let Some(clis) = self.clis.clone() else {
            return vec![];
        };
        let need: Vec<_> = self
            .runtimes
            .iter()
            .filter(|r| !r.disabled)
            .filter_map(|r| self.managed_harness(&r.agent))
            .collect();
        clis.ensure(need);
        let mut alerts = vec![];
        for (harness, o) in clis.take_finished() {
            // Upgrades answer the command that asked for them.
            if o.op != "install" {
                continue;
            }
            let rt =
                o.by.as_deref()
                    .and_then(|n| self.get(n))
                    .or_else(|| self.of(harness).next());
            let Some(rt) = rt else { continue };
            let (class, message) = match &o.error {
                Some(e) => (INSTALL_FAILED, e.clone()),
                None => (INSTALLED, o.to.map(|v| v.to_string()).unwrap_or_default()),
            };
            alerts.push(Alert {
                runtime: rt.name.clone(),
                harness: rt.harness.clone(),
                state: rt.health.state.clone(),
                class: class.into(),
                message,
                until: None,
                quota: None,
                provider: None,
            });
        }
        alerts
    }

    /// Every harness CLI the node installs for a runtime, or has started to
    /// install (first-run setup installs before it adds a runtime, and shows
    /// why one failed), for the report ([`crate::harness_cli::Clis::report`]).
    fn clis_report(&self) -> Value {
        let Some(clis) = &self.clis else {
            return json!({});
        };
        let mut out = serde_json::Map::new();
        for rt in &self.runtimes {
            if let Some(h) = self.managed_harness(&rt.agent) {
                out.entry(h.name).or_insert_with(|| clis.report(h));
            }
        }
        for h in clis.with_jobs() {
            out.entry(h.name).or_insert_with(|| clis.report(h));
        }
        Value::Object(out)
    }

    /// The harnesses a runtime could be added for whose CLI is not
    /// installed: Add offers them no login.
    pub fn not_installed(&self) -> Vec<&'static str> {
        crate::harness::HARNESSES
            .iter()
            .filter(|h| {
                self.add_agent(h.name)
                    .is_some_and(|a| !self.agent_installed(&a))
            })
            .map(|h| h.name)
            .collect()
    }

    /// Sends key checks to `base` (`http://127.0.0.1:port`), keeping each
    /// provider's path: for tests against a local mock.
    pub fn with_key_check_base(mut self, base: &str) -> Registry {
        self.key_check_base = Some(base.trim_end_matches('/').to_string());
        self
    }

    pub fn get(&self, name: &str) -> Option<&Runtime> {
        self.runtimes.iter().find(|r| r.name == name)
    }

    fn get_mut(&mut self, name: &str) -> Option<&mut Runtime> {
        self.runtimes.iter_mut().find(|r| r.name == name)
    }

    /// The runtime a stored session, run or pin names. Sessions recorded
    /// before runtimes existed name their agent template (`claude`): they ran
    /// on the default login, so they belong to the runtime that adopts it.
    pub fn resolve(&self, name: &str) -> Option<&Runtime> {
        self.get(name).or_else(|| {
            self.runtimes
                .iter()
                .find(|r| r.agent == name && r.login_dir.is_none())
        })
    }

    /// Runtimes that run agent template `agent`, by name.
    pub fn of_agent<'a>(&'a self, agent: &'a str) -> impl Iterator<Item = &'a Runtime> + 'a {
        self.runtimes.iter().filter(move |r| r.agent == agent)
    }

    /// Runtimes of `harness`; none for `""`: plain commands (no harness)
    /// never stand in for each other.
    pub fn of<'a>(&'a self, harness: &'a str) -> impl Iterator<Item = &'a Runtime> + 'a {
        self.runtimes
            .iter()
            .filter(move |r| !harness.is_empty() && r.harness == harness)
    }

    /// Whether any runtime can take a run now.
    pub fn any_healthy(&self, now: i64) -> bool {
        self.runtimes.iter().any(|r| r.healthy(now))
    }

    /// Records a run's failure class on its runtime.
    /// Quota limits it until the reset (an hour when unknown), an invalid login
    /// needs a new one, an unavailable provider degrades it for `backoff`
    /// seconds. Returns the card to send when the runtime newly turned
    /// limited or needs_login.
    ///
    /// `started_at` is when the run read its credential (Unix seconds): an
    /// invalid login from a run started before the latest confirmed login
    /// ([`Health::login_at`]) is that older credential's, so it is ignored.
    pub fn mark(
        &mut self,
        name: &str,
        f: &Failure,
        backoff: i64,
        now: i64,
        started_at: i64,
    ) -> Option<Alert> {
        self.mark_run(name, None, f, backoff, now, started_at)
    }

    /// [`Registry::mark`] for a run on `provider`'s login (`None`: the
    /// runtime's own). Out of credit is a login's: a runtime
    /// whose logins accumulate keeps working on its other providers and
    /// only that provider's login turns out of credit; any other runtime
    /// turns limited with no end. Either waits for a passing check, and the
    /// card goes out once per episode.
    pub fn mark_run(
        &mut self,
        name: &str,
        provider: Option<&str>,
        f: &Failure,
        backoff: i64,
        now: i64,
        started_at: i64,
    ) -> Option<Alert> {
        let rt = self.get_mut(name)?;
        if f.class == AUTH_INVALID && rt.health.login_at.is_some_and(|l| started_at < l) {
            crate::warn!(
                "axe node: runtime {name}: ignoring {AUTH_INVALID} from a run started before the latest confirmed login"
            );
            return None;
        }
        let message: String = f.message.chars().take(MAX_MESSAGE).collect();
        rt.health.last_failure = Some(LastFailure {
            class: f.class.into(),
            message: message.clone(),
            at: now,
        });
        let table = crate::harness::get(&rt.harness).is_some_and(|h| h.accumulates());
        if let (OUT_OF_CREDIT, true, Some(p)) = (f.class, table, provider) {
            let p = p.to_string();
            let newly = rt.health.providers.get(&p).map(String::as_str) != Some(OUT_OF_CREDIT);
            rt.health.providers.insert(p.clone(), OUT_OF_CREDIT.into());
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
            return newly.then(|| Alert {
                runtime: rt.name.clone(),
                harness: rt.harness.clone(),
                state: LIMITED.into(),
                class: OUT_OF_CREDIT.into(),
                message,
                until: None,
                quota: None,
                provider: Some(p),
            });
        }
        let (state, until) = match f.class {
            OUT_OF_CREDIT => (LIMITED, None),
            QUOTA_EXHAUSTED => (
                LIMITED,
                Some(
                    f.retry_at
                        .filter(|t| *t > now)
                        .unwrap_or(now + LIMITED_DEFAULT_SECONDS),
                ),
            ),
            AUTH_INVALID => (NEEDS_LOGIN, None),
            PROVIDER_UNAVAILABLE => (DEGRADED, Some(now + backoff.max(1))),
            _ => return None,
        };
        rt.health.state = state.into();
        rt.health.until = until;
        // Out of credit is an episode of its own, apart from a quota limit.
        let episode = alert_episode(f.class, state);
        let alert = (matches!(state, LIMITED | NEEDS_LOGIN)
            && rt.health.alerted.as_deref() != Some(episode))
        .then(|| Alert {
            runtime: rt.name.clone(),
            harness: rt.harness.clone(),
            state: state.into(),
            class: f.class.into(),
            message,
            until,
            quota: None,
            provider: None,
        });
        if let Err(e) = rt.save() {
            crate::warn!("axe node: runtime {name}: {e:#}");
        }
        alert
    }

    /// Clears `name`'s `limited` or `degraded` state back to ok, in memory
    /// and in its state file, whatever its end time (`axe runtimes retry`,
    /// /runtimes Retry): for a limit the runtime's own provider has already
    /// lifted, or one a proxy in front of it never really had. Not gated on
    /// the login probe. Returns what happened; a runtime that needs a login
    /// is refused, since a retry cannot fix it.
    pub fn retry(&mut self, name: &str) -> Result<String> {
        let rt = self
            .get_mut(name)
            .with_context(|| format!("no runtime {name} on this node"))?;
        let stuck: Vec<String> = rt
            .health
            .providers
            .iter()
            .filter(|(_, s)| matches!(s.as_str(), OUT_OF_CREDIT | DEGRADED))
            .map(|(p, _)| p.clone())
            .collect();
        let model_held = rt.model_hold(None, unix_now()).is_some();
        match rt.health.state.as_str() {
            LIMITED | DEGRADED => {}
            NEEDS_LOGIN => bail!("runtime {name} needs a login; a retry cannot fix that"),
            _ if !stuck.is_empty() || model_held => {}
            s => return Ok(format!("runtime {name} is already {s}")),
        }
        let was = rt.health.state.clone();
        if matches!(was.as_str(), LIMITED | DEGRADED) {
            rt.health.state = OK.into();
            rt.health.until = None;
            rt.health.alerted = None;
            // A rejected quota report would limit it again at the next tick:
            // the owner's retry outranks it until a run reports anew.
            if rt
                .health
                .quota
                .as_ref()
                .and_then(|q| quota_hold(q, unix_now()))
                .is_some()
            {
                rt.health.quota = None;
            }
        }
        for l in rt.health.model_limits.values_mut() {
            l.held = false;
        }
        for p in stuck {
            rt.health.providers.insert(p, OK.into());
        }
        rt.save()?;
        self.credit_checks.remove(name);
        if was == OK && model_held {
            return Ok(format!("runtime {name} holds cleared"));
        }
        Ok(format!("runtime {name} cleared from {was} to ok"))
    }

    /// The owner got the card for `state` of `name`.
    pub fn alerted(&mut self, name: &str, state: &str) {
        if let Some(rt) = self.get_mut(name) {
            rt.health.alerted = Some(state.into());
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
    }

    /// Keeps the latest quota a run of `name` reported. Returns the
    /// nearly-out card when the report puts a working runtime's week at or
    /// above [`crate::routing::NEARLY_OUT`] for the first time in its window.
    pub fn set_quota(&mut self, name: &str, quota: Value) -> Option<Alert> {
        let alerted = self.nearly_out.get(name).copied();
        let rt = self.get_mut(name)?;
        if rt.health.quota.as_ref() != Some(&quota) {
            rt.health.quota = Some(quota.clone());
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
        // Nearly out is a subscription window's: a runtime billed per use
        // gets no such card (#6261). A rejected report gets the limited
        // card instead ([`Registry::tick`]).
        if rt.health.state != OK
            || rt.meter() != crate::harness::Meter::Window
            || quota_hold(&quota, unix_now()).is_some()
        {
            return None;
        }
        let window = nearly_out_window(&quota, alerted)?;
        let alert = Alert {
            runtime: rt.name.clone(),
            harness: rt.harness.clone(),
            state: OK.into(),
            class: NEARLY_OUT.into(),
            message: String::new(),
            until: Some(window),
            quota: Some(quota),
            provider: None,
        };
        self.nearly_out.insert(name.to_string(), window);
        Some(alert)
    }

    /// Whether something the owner may be waiting for is under way: a login
    /// check, or a CLI install. The node then looks at it every pass.
    pub fn busy(&self) -> bool {
        !self.checks.is_empty() || self.clis.as_ref().is_some_and(|c| c.busy())
    }

    /// Lapsed limits return to ok, and the card episode ends with them. A
    /// runtime `/runtimes` Add made that got no login by its
    /// [`Health::login_by`] is removed; returns its card.
    pub fn tick(&mut self, now: i64) -> Vec<Alert> {
        let abandoned: Vec<(String, String)> = self
            .runtimes
            .iter()
            .filter(|r| r.health.never_logged_in() && !self.checks.contains(&r.name))
            .filter(|r| {
                let by =
                    (r.health.login_by).or_else(|| r.health.added_at.map(|a| a + ADD_LOGIN_WAIT));
                r.health.added_at.is_some() && by.is_some_and(|b| now >= b)
            })
            .map(|r| (r.name.clone(), r.harness.clone()))
            .collect();
        let mut alerts = self.tick_clis();
        for (name, harness) in abandoned {
            let why = "no login was finished in time".to_string();
            alerts.extend(self.remove_added(&name, &harness, ADD_REMOVED, why));
        }
        // A working runtime whose latest quota report is rejected is limited
        // until its reset: the next run would fail on it (task 3126).
        for rt in &mut self.runtimes {
            for l in rt.health.model_limits.values_mut() {
                if l.resets_at.is_some_and(|t| t <= now) {
                    l.held = false;
                    l.utilization = None;
                    l.resets_at = None;
                }
            }
            let Some(until) = rt.health.quota.as_ref().and_then(|q| quota_hold(q, now)) else {
                continue;
            };
            if rt.disabled || rt.health.state != OK {
                continue;
            }
            let window = rt.health.quota.as_ref().and_then(|q| q["window"].as_str());
            let message = match window {
                Some(w) => format!("quota report: rejected ({w} window)"),
                None => "quota report: rejected".to_string(),
            };
            rt.health.state = LIMITED.into();
            rt.health.until = Some(until);
            if rt.health.alerted.as_deref() != Some(LIMITED) {
                alerts.push(Alert {
                    runtime: rt.name.clone(),
                    harness: rt.harness.clone(),
                    state: LIMITED.into(),
                    class: QUOTA_EXHAUSTED.into(),
                    message,
                    until: Some(until),
                    quota: None,
                    provider: None,
                });
            }
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {}: {e:#}", rt.name);
            }
        }
        for rt in &mut self.runtimes {
            if matches!(rt.health.state.as_str(), LIMITED | DEGRADED)
                && !rt.out_of_credit()
                && rt.health.until.is_none_or(|u| u <= now)
            {
                rt.health.state = OK.into();
                rt.health.until = None;
                rt.health.alerted = None;
                if let Err(e) = rt.save() {
                    crate::warn!("axe node: runtime {}: {e:#}", rt.name);
                }
            }
        }
        alerts
    }

    /// Removes runtime `name`, which `/runtimes` Add made and which never
    /// logged in (so it never took a run), and returns the owner's card.
    /// A login of runtime `name` started that can finish until `until` (its
    /// form's expiry, a web login's longest wait): a runtime Add made waits
    /// for it, plus [`LOGIN_MARGIN`]. Other runtimes are unchanged.
    pub fn login_started(&mut self, name: &str, until: i64) {
        let Some(rt) = self.get_mut(name).filter(|r| r.pending()) else {
            return;
        };
        let by = Some(until + LOGIN_MARGIN);
        if rt.health.login_by < by {
            rt.health.login_by = by;
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
    }

    /// The owner abandoned the add of runtime `name` (the portal's Cancel):
    /// removed if it is still waiting for its first login, else refused and
    /// kept, so a login that passed meanwhile is not lost.
    pub fn cancel_add(&mut self, name: &str, live: usize) -> Result<String> {
        match self.get(name) {
            None => bail!("unknown runtime {name:?}"),
            Some(r) if !r.pending() => {
                bail!("runtime {name} is not waiting for its first login; it was kept")
            }
            Some(_) => self.remove(name, live),
        }
    }

    fn remove_added(
        &mut self,
        name: &str,
        harness: &str,
        class: &str,
        why: String,
    ) -> Option<Alert> {
        match self.remove(name, 0) {
            Ok(_) => Some(Alert {
                runtime: name.into(),
                harness: harness.into(),
                state: REMOVED.into(),
                class: class.into(),
                message: why,
                until: None,
                quota: None,
                provider: None,
            }),
            Err(e) => {
                crate::warn!("axe node: runtime {name}: remove after a failed Add: {e:#}");
                None
            }
        }
    }

    /// Checks the login of `name` now, as a probe does, because a login was
    /// just made or the owner asked (Check on an out-of-credit card): a
    /// probe already running is replaced, and the outcome comes back from
    /// [`Registry::probe`] as a card for the owner (ok, or still needing a
    /// login with the probe's output). A passing check ends out of credit.
    /// The periodic probe keeps its cadence from here.
    pub fn check_now(&mut self, name: &str) {
        self.check_login(name, None)
    }

    /// [`Registry::check_now`] after a login that stored provider
    /// `provider`'s key: the card is about that key alone (ready with that
    /// provider, or the key didn't work), and a key that fails its first
    /// check is dropped, so nothing was added. The runtime's other keys
    /// are checked too, for their states.
    pub fn check_login(&mut self, name: &str, provider: Option<&str>) {
        let Some(rt) = self.get(name) else {
            crate::info!("axe node: runtime {name}: logged in, but not in this node's registry");
            return;
        };
        if rt.disabled || !rt.checkable() {
            crate::info!(
                "axe node: runtime {name}: logged in; no login check (disabled or no probe)"
            );
            return;
        }
        let credit = rt.out_of_credit() || rt.health.providers.values().any(|s| s == OUT_OF_CREDIT);
        if let Some((probe, _, _)) = self.probes.remove(name) {
            probe.stop();
        }
        crate::info!("axe node: runtime {name}: logged in; checking the login now");
        if credit {
            self.credit_checks.insert(name.to_string());
        } else {
            self.credit_checks.remove(name);
        }
        self.checks.insert(name.to_string());
        self.failed_logins.remove(name);
        match provider.and_then(crate::provider::get) {
            Some(p) => self.new_keys.insert(name.to_string(), p.id),
            None => self.new_keys.remove(name),
        };
        self.start_probe(name);
    }

    fn start_probe(&mut self, name: &str) {
        let Some(rt) = self.get(name) else {
            return;
        };
        // A runtime on provider keys is checked by each provider's free key
        // check: a CLI's own status command only sees that a key is set.
        let keys: Vec<_> = rt
            .provider_keys()
            .into_iter()
            .map(|(p, key)| (p, key, rt.check_call(p)))
            .collect();
        if !keys.is_empty() {
            if let Some(log) = rt.probe_log() {
                let _ = std::fs::remove_file(log);
            }
            let base = self.key_check_base.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                use crate::provider::{check_key, KeyCheck};
                let timeout = crate::provider::KEY_CHECK_TIMEOUT;
                let out: Vec<_> = keys
                    .into_iter()
                    .map(|(p, key, check)| match check {
                        None => (p.id, KeyCheck::Bad("no base URL is stored".into())),
                        Some(c) => (p.id, check_key(&c.on(base.as_deref()), &key, timeout)),
                    })
                    .collect();
                let _ = tx.send(out);
            });
            self.probed.insert(name.to_string(), Instant::now());
            self.probes.insert(
                name.to_string(),
                (Probe::Keys(rx), Instant::now(), unix_now()),
            );
            return;
        }
        let argv = rt.probe.clone();
        let (set, remove) = rt.env();
        let out = rt.probe_log();
        self.probed.insert(name.to_string(), Instant::now());
        let started_at = unix_now();
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]).stdin(Stdio::null());
        match out.as_ref().map(std::fs::File::create) {
            Some(Ok(f)) => {
                let err = f.try_clone().map_or(Stdio::null(), Stdio::from);
                cmd.stdout(f).stderr(err);
            }
            _ => {
                cmd.stdout(Stdio::null()).stderr(Stdio::null());
            }
        }
        for v in remove {
            cmd.env_remove(v);
        }
        for (k, v) in set {
            cmd.env(k, v);
        }
        match cmd.spawn_as(Program::Harness) {
            Ok(child) => {
                self.probes.insert(
                    name.to_string(),
                    (Probe::Cmd(child), Instant::now(), started_at),
                );
            }
            Err(e) => {
                crate::warn!("axe node: runtime {name}: probe {argv:?}: {e}");
                let status = format!("the login check did not start: {e}");
                if let Some(a) = self.finished(name, false, &status, started_at) {
                    self.ready.push(a);
                }
            }
        }
    }

    /// After a run of `name` on a harness whose quota is a command
    /// ([`crate::harness::QuotaSource::AgyUsage`]): starts `agy usage --json`
    /// in the runtime's environment, its output to `<name>/usage.json`;
    /// [`Registry::probe`] reads it when it finishes. Non-blocking, one at a
    /// time per runtime.
    pub fn start_usage(&mut self, name: &str) {
        if self.usage.contains_key(name) {
            return;
        }
        let Some(rt) = self.get(name) else {
            return;
        };
        if crate::harness::get(&rt.harness).map(|h| h.quota)
            != Some(crate::harness::QuotaSource::AgyUsage)
        {
            return;
        }
        let Some(out) = rt
            .state_path
            .as_ref()
            .map(|p| p.with_file_name("usage.json"))
        else {
            return;
        };
        let (set, remove) = rt.env();
        let Ok(f) = std::fs::File::create(&out) else {
            return;
        };
        let mut cmd = Command::new("agy");
        // Tests look CLIs up on their own PATH ([`Registry::with_path`]).
        if let Some(path) = &self.path {
            cmd.env("PATH", path);
        }
        cmd.args(["usage", "--json"])
            .stdin(Stdio::null())
            .stdout(f)
            .stderr(Stdio::null());
        for v in remove {
            cmd.env_remove(v);
        }
        for (k, v) in set {
            cmd.env(k, v);
        }
        match cmd.spawn_as(Program::Harness) {
            Ok(child) => {
                self.usage
                    .insert(name.to_string(), (child, Instant::now(), out));
            }
            Err(e) => crate::warn!("axe node: runtime {name}: agy usage: {e}"),
        }
    }

    /// Finished quota commands: their reports, kept as a run's would be
    /// ([`Registry::set_quota`]); returns the nearly-out cards.
    fn collect_usage(&mut self) -> Vec<Alert> {
        let mut done = Vec::new();
        for (name, (child, started, out)) in &mut self.usage {
            match child.try_wait() {
                Ok(Some(status)) => {
                    done.push((name.clone(), status.success().then(|| out.clone())))
                }
                Ok(None) if started.elapsed() < PROBE_TIMEOUT => {}
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    done.push((name.clone(), None));
                }
            }
        }
        let mut alerts = Vec::new();
        for (name, out) in done {
            self.usage.remove(&name);
            let quota = out
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|t| quota_from_agy_usage(&t));
            if let Some(q) = quota {
                alerts.extend(self.set_quota(&name, q));
            }
        }
        alerts
    }

    /// Probes runtimes that need a login, at most every [`PROBE_EVERY`], with
    /// the harness's status command in the runtime's environment: a zero exit
    /// makes the runtime ok again. A probe never marks a runtime unhealthy.
    /// Non-blocking: a started probe is collected on a later call. Returns
    /// the cards of finished [`Registry::check_now`] checks.
    pub fn probe(&mut self) -> Vec<Alert> {
        let mut done = Vec::new();
        let timed_out = || format!("timed out after {}s", PROBE_TIMEOUT.as_secs());
        for (name, (probe, started, at)) in &mut self.probes {
            let late = started.elapsed() >= PROBE_TIMEOUT;
            match probe {
                Probe::Cmd(child) => match child.try_wait() {
                    Ok(Some(status)) => done.push((
                        name.clone(),
                        status.success(),
                        status.to_string(),
                        *at,
                        None,
                    )),
                    Ok(None) if !late => {}
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        done.push((name.clone(), false, timed_out(), *at, None));
                    }
                },
                Probe::Keys(rx) => match rx.try_recv() {
                    Ok(checks) => {
                        let (ok, status) = key_outcome(&checks);
                        done.push((name.clone(), ok, status, *at, Some(checks)));
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) if !late => {}
                    Err(_) => done.push((name.clone(), false, timed_out(), *at, None)),
                },
            }
        }
        let mut alerts = std::mem::take(&mut self.ready);
        alerts.extend(self.collect_usage());
        for (name, mut ok, mut status, at, checks) in done {
            self.probes.remove(&name);
            let new_key = self.new_keys.remove(&name);
            if let Some(checks) = checks {
                if let Some(id) = new_key {
                    // The card is the new key's own outcome.
                    let mine: Vec<_> = checks.iter().filter(|(p, _)| *p == id).cloned().collect();
                    (ok, status) = match mine.is_empty() {
                        true => (false, "the key is not stored".into()),
                        false => key_outcome(&mine),
                    };
                    if !ok {
                        self.drop_key(&name, id);
                    }
                }
                self.provider_states(&name, &checks);
            }
            let mut card = self.finished(&name, ok, &status, at);
            if let (Some(a), Some(id)) = (card.as_mut(), new_key) {
                if matches!(a.class.as_str(), LOGIN_OK | LOGIN_FAILED) {
                    a.provider = Some(id.to_string());
                }
            }
            alerts.extend(card);
        }
        let due: Vec<String> = self
            .runtimes
            .iter()
            .filter(|r| r.health.state == NEEDS_LOGIN && !r.disabled && r.checkable())
            .filter(|r| !self.probes.contains_key(&r.name))
            .filter(|r| {
                self.probed
                    .get(&r.name)
                    .is_none_or(|at| at.elapsed() >= PROBE_EVERY)
            })
            .map(|r| r.name.clone())
            .collect();
        for name in due {
            self.start_probe(&name);
        }
        alerts
    }

    /// Drops runtime `name`'s key for provider `id`, whose first check
    /// failed: the login added nothing.
    fn drop_key(&mut self, name: &str, id: &str) {
        let Some(rt) = self.get_mut(name) else {
            return;
        };
        if let Err(e) = rt.remove_key(id) {
            crate::warn!("axe node: runtime {name}: drop the {id} key: {e:#}");
        }
        crate::warn!("axe node: runtime {name}: the new {id} key failed its check; dropped");
    }

    /// Records each provider key's state from its key check; drops the
    /// state of providers the runtime no longer holds a key for.
    fn provider_states(
        &mut self,
        name: &str,
        checks: &[(&'static str, crate::provider::KeyCheck)],
    ) {
        use crate::provider::KeyCheck;
        let Some(rt) = self.get_mut(name) else {
            return;
        };
        let held = rt.providers();
        let mut states = rt.health.providers.clone();
        states.retain(|id, _| held.contains(&id.as_str()));
        for (id, c) in checks {
            if !held.contains(id) {
                continue;
            }
            let state = match c {
                KeyCheck::Ok => OK,
                KeyCheck::Bad(_) => NEEDS_LOGIN,
                KeyCheck::Unknown(_) => DEGRADED,
            };
            states.insert(id.to_string(), state.into());
        }
        if states != rt.health.providers {
            rt.health.providers = states;
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
    }

    /// A probe of `name` started at `started_at` ended: a pass confirms the
    /// login as of then and makes a runtime that needs a login ok again.
    /// Returns the card when it was a [`Registry::check_now`] check.
    fn finished(&mut self, name: &str, ok: bool, status: &str, started_at: i64) -> Option<Alert> {
        let check = self.checks.remove(name);
        let credit = self.credit_checks.remove(name) && check;
        let rt = self.get_mut(name)?;
        if ok && rt.health.login_at.is_none_or(|l| l < started_at) {
            rt.health.login_at = Some(started_at);
            rt.health.added_at = None;
            rt.health.login_by = None;
            if rt.health.state != NEEDS_LOGIN {
                if let Err(e) = rt.save() {
                    crate::warn!("axe node: runtime {name}: {e:#}");
                }
            }
        }
        // A login probe (e.g. `claude auth status`) can pass with no credit.
        // Only a check requested while out of credit can lift that hold.
        if ok && (rt.health.state == NEEDS_LOGIN || (credit && rt.out_of_credit())) {
            crate::info!("axe node: runtime {name}: login probe passed; ok again");
            rt.health.state = OK.into();
            rt.health.until = None;
            rt.health.alerted = None;
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
        if !check {
            return None;
        }
        let message = match ok {
            true => String::new(),
            false => rt.probe_output().unwrap_or_else(|| status.to_string()),
        };
        crate::warn!(
            "axe node: runtime {name}: login check {}",
            if ok { "passed" } else { "failed" }
        );
        if !ok {
            let failure = LastFailure {
                class: LOGIN_FAILED.into(),
                message: message.chars().take(MAX_MESSAGE).collect(),
                at: unix_now(),
            };
            self.failed_logins.insert(name.to_string(), failure);
        }
        let rt = self.get(name)?;
        // The first login of a runtime Add made failed: Add made nothing.
        if !ok && rt.health.added_at.is_some() && rt.health.never_logged_in() {
            let harness = rt.harness.clone();
            return self.remove_added(name, &harness, LOGIN_FAILED, message);
        }
        let rt = self.get(name)?;
        let class = match (credit, ok) {
            (true, true) => CREDIT_OK,
            (true, false) => CREDIT_FAILED,
            (false, true) => LOGIN_OK,
            (false, false) => LOGIN_FAILED,
        };
        Some(Alert {
            runtime: rt.name.clone(),
            harness: rt.harness.clone(),
            state: rt.health.state.clone(),
            class: class.into(),
            message,
            until: None,
            quota: None,
            provider: None,
        })
    }

    /// What the server gets about each runtime: name, harness, plan, state,
    /// limit end, last failure, quota and live runs. Never a credential, a
    /// login directory or a token.
    pub fn heartbeat(&self, in_use: impl Fn(&str) -> usize, now: i64) -> Value {
        self.heartbeat_for(in_use, now, crate::version::PROTOCOL)
    }

    /// Older servers forward raw node reports. Keep names off that wire
    /// until the server can also validate edits and resolve names by node.
    pub fn heartbeat_for(&self, in_use: impl Fn(&str) -> usize, now: i64, protocol: u32) -> Value {
        let list: Vec<Value> = self
            .runtimes
            .iter()
            .map(|r| {
                // Not installed: it can neither run nor log in (a disabled
                // runtime stays disabled).
                let cli = match r.disabled {
                    true => CliState::Ready,
                    false => self.cli_state(&r.agent),
                };
                let missing = cli != CliState::Ready;
                let state = match &cli {
                    CliState::Ready => r.state(now),
                    CliState::Installing => INSTALLING,
                    CliState::Missing(_) => NOT_INSTALLED,
                };
                let mut v = json!({
                    "name": r.name,
                    "harness": r.harness,
                    "agent": r.agent,
                    "default_login": r.login_dir.is_none(),
                    "pending": r.pending(),
                    "plan": r.plan,
                    "state": state,
                    "never_logged_in": r.health.never_logged_in(),
                    "healthy": !missing && r.healthy(now),
                    "until": (!r.healthy(now)).then_some(r.health.until).flatten(),
                    "last_failure": r.health.last_failure,
                    "quota": r.health.quota,
                    // The one meter its line shows, from its login.
                    "meter": r.meter().as_str(),
                    "out_of_credit": r.out_of_credit(),
                    // Provider key logins and their last key check (ids and
                    // states only).
                    "providers": r.providers().iter().map(|id| json!({
                        "id": id,
                        "state": r.health.providers.get(*id).map_or("unchecked", |s| s.as_str()),
                    })).collect::<Vec<_>>(),
                    "in_use": in_use(&r.name),
                });
                if let Some(label) = r.display_name.as_ref().filter(|_| protocol >= 6) {
                    v["display_name"] = json!(label);
                }
                if !r.health.model_limits.is_empty() {
                    v["model_limits"] = json!(r.health.model_limits.values().collect::<Vec<_>>());
                }
                if let CliState::Missing(why) = &cli {
                    v["install"] = json!(why);
                }
                if let (Some(h), Some(c)) = (self.managed_harness(&r.agent), &self.clis) {
                    v["cli"] = c.report(h);
                }
                v
            })
            .collect();
        let mut report = json!({"managed": true, "list": list, "not_installed": self.not_installed(),
               "failed_logins": self.failed_logins, "clis": self.clis_report()});
        if protocol >= 6 {
            report["display_names"] = json!(true);
        }
        report
    }
}

/// Never two runtimes on one login (#2779): quota and expiry are a login's.
fn check_logins(runtimes: &[Runtime]) -> Result<()> {
    for (i, a) in runtimes.iter().enumerate() {
        for b in &runtimes[i + 1..] {
            // A plain command (no harness) has no login to share.
            if !a.harness.is_empty() && a.harness == b.harness && a.login_dir == b.login_dir {
                bail!(
                    "runtimes {} and {} share one {} login; give each its own login_dir",
                    a.name,
                    b.name,
                    a.harness
                );
            }
        }
    }
    Ok(())
}

/// When the earliest unhealthy runtime of `rts` may be healthy again (a
/// lapsing limit, else the next login probe).
pub fn next_healthy_of<'a>(rts: impl IntoIterator<Item = &'a Runtime>, now: i64) -> i64 {
    next_lapse_of(rts, now).unwrap_or(now + PROBE_EVERY.as_secs() as i64)
}

/// When the earliest limit or degradation of a runtime of `rts` lapses on
/// its own; `None`: none will (every unhealthy one needs a login or is
/// disabled), so only the owner can bring one back.
pub fn next_lapse_of<'a>(rts: impl IntoIterator<Item = &'a Runtime>, now: i64) -> Option<i64> {
    rts.into_iter()
        .filter(|r| !r.disabled)
        .filter_map(|r| match r.health.state.as_str() {
            LIMITED | DEGRADED => r.health.until,
            _ => None,
        })
        .filter(|u| *u > now)
        .min()
}

/// Whether provider key checks `checks` pass (one working key is enough:
/// runs go to a provider whose key works), and their failures, one line.
fn key_outcome(checks: &[(&'static str, crate::provider::KeyCheck)]) -> (bool, String) {
    use crate::provider::KeyCheck;
    let ok = checks.iter().any(|(_, c)| *c == KeyCheck::Ok);
    let failed: Vec<String> = checks
        .iter()
        .filter_map(|(id, c)| {
            let label = crate::provider::get(id).map_or(*id, |p| p.label);
            match c {
                KeyCheck::Ok => None,
                KeyCheck::Bad(m) | KeyCheck::Unknown(m) => Some(format!("{label}: {m}")),
            }
        })
        .collect();
    let status = match (ok, failed.is_empty()) {
        (true, true) => "key check passed".to_string(),
        _ => failed.join("; ").chars().take(MAX_MESSAGE).collect(),
    };
    (ok, status)
}

/// What a runtime [`Registry::create`] adds shares with the CLI's default
/// directory, as links ([`crate::harness::Harness::shared`]).
fn shared_entries(harness: &str) -> &'static [&'static str] {
    crate::harness::get(harness).map_or(&[], |h| h.shared)
}

/// The name stem of runtimes [`Registry::create`] adds, per harness.
fn name_prefix(harness: &str) -> Option<&'static str> {
    crate::harness::get(harness).map(|h| h.name_prefix)
}

/// A TOML basic string.
fn toml_str(s: &str) -> String {
    toml::Value::String(s.to_string()).to_string()
}

impl Runtime {
    fn read(cfg: &Config, name: &str, path: &Path) -> Result<Runtime> {
        crate::db::validate_name("runtime", name)?;
        let text = std::fs::read_to_string(path)?;
        let f: File = toml::from_str(&text)?;
        let (harness, agent) = match (f.harness, f.agent) {
            (h, Some(a)) => {
                let Some(t) = cfg.agents.get(&a) else {
                    bail!("agent {a:?} is not in [agents]");
                };
                let own = t.harness().unwrap_or("");
                match h {
                    Some(h) if h != own => bail!("agent {a:?} does not drive harness {h}"),
                    _ => (own.to_string(), a),
                }
            }
            (Some(h), None) => {
                let of: Vec<&String> = cfg
                    .agents
                    .iter()
                    .filter(|(_, a)| a.harness() == Some(h.as_str()))
                    .map(|(n, _)| n)
                    .collect();
                let agent = match of[..] {
                    [one] => one.clone(),
                    [] => bail!("no [agents.*] entry drives harness {h}"),
                    _ => bail!(
                        "several agents drive harness {h} ({}); set agent",
                        of.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
                    ),
                };
                (h, agent)
            }
            (None, None) => bail!("set harness or agent"),
        };
        // A plain command (no harness) has no login to point at.
        let default_dir = match harness.as_str() {
            "" => None,
            h => Some(default_login(h).with_context(|| {
                format!(
                    "unknown harness {h:?} (expected one of {})",
                    crate::harness::names()
                )
            })?),
        };
        // The CLI's default directory is adopted in place: nothing is set.
        let login_dir = f
            .login_dir
            .map(|d| expand_tilde(&d))
            .filter(|d| Some(d.clone()) != default_dir.map(expand_tilde));
        let probe = f.probe.unwrap_or_else(|| default_probe(&harness));
        let state_path = path.with_file_name("state.json");
        let health = match std::fs::read(&state_path) {
            Ok(b) => serde_json::from_slice(&b)
                .with_context(|| format!("read {}", state_path.display()))?,
            // Never checked: no run goes to it before its login probe
            // passes (the probe runs at once; no card). Without a probe it
            // is trusted as before.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !probe.is_empty() => Health {
                state: NEEDS_LOGIN.into(),
                alerted: Some(NEEDS_LOGIN.into()),
                ..Health::default()
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Health::default(),
            Err(e) => return Err(e).with_context(|| format!("read {}", state_path.display())),
        };
        Ok(Runtime {
            name: name.into(),
            display_name: read_display_name(path),
            harness,
            agent,
            login_dir,
            plan: f.plan,
            disabled: f.disabled,
            probe,
            login_secrets: Some(path.with_file_name("login")),
            state_path: Some(state_path),
            health,
        })
    }
}

/// `s` without ANSI escape sequences.
fn strip_ansi(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// A quota window's name from its length: `five_hour`, `seven_day` (what
/// Claude Code reports, and what the week meter and routing read), else
/// `<n>_day` or `<n>_minute`.
fn window_of(minutes: i64) -> String {
    match minutes {
        300 => "five_hour".into(),
        10080 => "seven_day".into(),
        m if m > 0 && m % 1440 == 0 => format!("{}_day", m / 1440),
        m => format!("{m}_minute"),
    }
}

/// A quota report from Codex's `rate_limits` (`primary` and `secondary`
/// windows, each `used_percent`, `window_minutes` and `resets_at`): the
/// window most used (the longer on a tie), rejected once it is used up.
pub fn codex_quota(limits: &Value) -> Option<Value> {
    let (used, minutes, reset) = ["primary", "secondary"]
        .iter()
        .filter_map(|k| {
            let w = &limits[k];
            Some((
                w["used_percent"].as_f64()?,
                w["window_minutes"].as_i64()?,
                w["resets_at"].as_i64()?,
            ))
        })
        .max_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)))?;
    Some(json!({
        "status": if used >= 100.0 { "rejected" } else { "allowed" },
        "window": window_of(minutes),
        "utilization": used / 100.0,
        "resets_at": reset,
    }))
}

/// The session rollout of Codex thread `thread` under `sessions`
/// (`YYYY/MM/DD/rollout-<time>-<thread>.jsonl`), newest days first.
fn codex_rollout(sessions: &Path, thread: &str) -> Option<PathBuf> {
    let suffix = format!("-{thread}.jsonl");
    let newest_first = |d: &Path| {
        let mut v: Vec<PathBuf> = std::fs::read_dir(d)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .collect();
        v.sort_unstable_by(|a, b| b.cmp(a));
        v
    };
    for year in newest_first(sessions) {
        for month in newest_first(&year) {
            for day in newest_first(&month) {
                let found = newest_first(&day).into_iter().find(|f| {
                    f.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(&suffix))
                });
                if found.is_some() {
                    return found;
                }
            }
        }
    }
    None
}

/// The latest quota a Codex run reported: `codex exec --json` prints none,
/// so the run log gives the thread (`thread.started`) and the session
/// rollout under the login directory `home` its last `rate_limits`
/// (an `event_msg` of type `token_count`; codex-cli 0.173, task 3153).
pub fn quota_from_codex(log: &Path, home: &Path) -> Option<Value> {
    use std::io::{BufRead, BufReader};
    let thread = BufReader::new(std::fs::File::open(log).ok()?)
        .split(b'\n')
        .map_while(Result::ok)
        .find_map(|line| {
            let text = String::from_utf8_lossy(&line);
            if !text.contains("\"thread.started\"") {
                return None;
            }
            let v: Value = serde_json::from_str(text.trim()).ok()?;
            v["thread_id"].as_str().map(String::from)
        })
        .filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))?;
    let rollout = codex_rollout(&home.join("sessions"), &thread)?;
    let mut last = None;
    for line in BufReader::new(std::fs::File::open(rollout).ok()?).split(b'\n') {
        let Ok(line) = line else { break };
        let text = String::from_utf8_lossy(&line);
        if !text.contains("\"rate_limits\":{") {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(text.trim()) {
            if v["payload"]["rate_limits"].is_object() {
                last = Some(v["payload"]["rate_limits"].clone());
            }
        }
    }
    codex_quota(&last?)
}

/// The quota in `agy usage --json` output (agy 1.5.22): of every model
/// group's `weekly` and `5h` buckets (`remaining_fraction`, `reset_time`),
/// the one most used (weekly on a tie), named with its group; a bucket
/// never used (reset at the epoch) does not count. Rejected once used up.
pub fn quota_from_agy_usage(text: &str) -> Option<Value> {
    use time::format_description::well_known::Rfc3339;
    let v = text.lines().rev().find_map(|l| {
        serde_json::from_str::<Value>(l.trim())
            .ok()
            .filter(Value::is_object)
    })?;
    let mut best: Option<(f64, bool, i64, &str)> = None;
    for g in v["command"]["data"]["groups"].as_array()? {
        for b in g["buckets"].as_array().into_iter().flatten() {
            let weekly = b["window"] == "weekly";
            if !weekly && b["window"] != "5h" {
                continue;
            }
            let (Some(left), Some(reset)) = (
                b["remaining_fraction"].as_f64(),
                b["reset_time"]
                    .as_str()
                    .and_then(|t| time::OffsetDateTime::parse(t, &Rfc3339).ok())
                    .map(|t| t.unix_timestamp())
                    .filter(|t| *t > 0),
            ) else {
                continue;
            };
            let used = (1.0 - left).clamp(0.0, 1.0);
            if best.is_none_or(|(u, w, ..)| (used, weekly) > (u, w)) {
                best = Some((used, weekly, reset, g["name"].as_str().unwrap_or_default()));
            }
        }
    }
    let (used, weekly, reset, group) = best?;
    Some(json!({
        "status": if used >= 1.0 { "rejected" } else { "allowed" },
        "window": if weekly { "seven_day" } else { "five_hour" },
        "group": group,
        "utilization": used,
        "resets_at": reset,
    }))
}

/// `GET /api/runtimes`: the runtimes in the node's last report (an
/// admission report, `admission::reported`), and whether it is stale.
pub fn view(admission: &Value) -> Value {
    let age = admission["report_age_seconds"].as_u64();
    let stale = age.is_none_or(|a| a > crate::admission::REPORT_STALE.as_secs());
    json!({
        "managed": admission["runtimes"]["managed"],
        "can_set_display_name": admission["runtimes"]["display_names"] == true,
        // Harnesses whose CLI the node lacks: no Add login for them.
        "not_installed": admission["runtimes"]["not_installed"].as_array().cloned().unwrap_or_default(),
        // The node's CLI installs, by harness (`axe runtimes upgrade` waits on them).
        "clis": admission["runtimes"]["clis"].clone(),
        // The last failed login check by runtime name, also of a runtime
        // that was removed with it.
        "failed_logins": admission["runtimes"]["failed_logins"].clone(),
        "runtimes": admission["runtimes"]["list"].as_array().cloned().unwrap_or_default(),
        "report_age_seconds": age,
        "stale": stale,
        "key": admission["forms"],
    })
}

/// The listed runtime a bot's primary or backup `name` runs on, as the node
/// resolves a pin (`Dispatcher::pin_runtime`): that runtime, or the one on
/// agent `name`'s default login, else a runtime of agent template `name`, a
/// healthy one first, on the harness's own logins before a provider key.
/// Pending runtimes ([`Runtime::pending`]) are not runtimes yet.
pub fn resolve_listed<'a>(list: &'a [Value], name: &str) -> Option<&'a Value> {
    let shown = || list.iter().filter(|r| r["pending"] != true);
    let of = || shown().filter(move |r| r["agent"] == name);
    let own = || of().filter(|r| r["providers"].as_array().is_none_or(|p| p.is_empty()));
    shown()
        .find(|r| r["name"] == name)
        .or_else(|| of().find(|r| r["default_login"] == true))
        .or_else(|| own().find(|r| r["healthy"] == true))
        .or_else(|| own().next())
        .or_else(|| of().find(|r| r["healthy"] == true))
        .or_else(|| of().next())
}

/// Why and until when bot wakes are held ([`wake_hold`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeHold {
    /// Unix seconds; `None`: no end (out of credit, it waits for a check).
    pub until: Option<i64>,
    /// `runtime limited` or `runtime out of credit`.
    pub why: &'static str,
}

impl WakeHold {
    /// The hold for the API, its end in RFC 3339.
    pub fn for_api(&self) -> crate::bot::WakeHold {
        crate::bot::WakeHold {
            until: self.until.map(crate::bot::ts),
            why: self.why.into(),
        }
    }
}

/// The hold on a bot's wakes at `now`: none of its candidate runtimes
/// (matching rule `uses` in `list`, a [`view`]'s runtimes, with `primary`
/// and optional `backup` where that rule names them, or alone without one) can run now, and at least one will recover
/// on its own (limited/degraded) or is out of credit. `None`: a candidate is
/// healthy (or no candidate is limited/out of credit).
pub fn wake_hold(
    list: &[Value],
    primary: &str,
    backup: Option<&str>,
    rule_uses: &[crate::rule::Use],
    now: i64,
) -> Option<WakeHold> {
    let primary = match primary.trim() {
        "" => crate::harness::DEFAULT_AGENT,
        p => p,
    };
    let mut pins = vec![primary];
    pins.extend(backup);
    // A list that names neither (a rule for the wake's channel) runs on neither.
    pins.retain(|p| rule_uses.is_empty() || rule_uses.iter().any(|u| u.harness == *p));
    let candidates = candidates(list, &pins, rule_uses, now);
    if candidates.is_empty() {
        return None;
    }
    if candidates
        .iter()
        .any(|(r, p, hold)| hold.is_none() && candidate_healthy(r, *p, now))
    {
        return None;
    }
    let earliest_until = candidates
        .iter()
        .filter_map(|(r, p, hold)| {
            if candidate_healthy(r, *p, now) {
                return *hold;
            }
            if (r["state"] == LIMITED || r["state"] == DEGRADED) && r["out_of_credit"] != true {
                return r["until"].as_i64().max(*hold);
            }
            None
        })
        .filter(|&u| u > now)
        .min();
    if earliest_until.is_some() {
        return Some(WakeHold {
            until: earliest_until,
            why: "runtime limited",
        });
    }
    let out_of_credit = candidates.iter().any(|(r, p, _)| {
        r["out_of_credit"] == true
            || (r["state"] == LIMITED && r["until"].as_i64().is_none())
            || p.is_some_and(|p| provider_state(r, p) == Some("out_of_credit"))
    });
    if out_of_credit {
        return Some(WakeHold {
            until: None,
            why: "runtime out of credit",
        });
    }
    None
}

type Candidate<'a> = (
    &'a Value,
    Option<&'static crate::provider::Provider>,
    Option<i64>,
);

/// The listed runtimes a run may use: each of `pins` (a runtime or agent
/// name, [`resolve_listed`]), then each runtime serving one of `uses`.
fn candidates<'a>(
    list: &'a [Value],
    pins: &[&str],
    uses: &[crate::rule::Use],
    now: i64,
) -> Vec<Candidate<'a>> {
    let hold = |r: &Value, model: Option<&str>| {
        listed_limits(r)
            .into_iter()
            .filter(|l| l.holds(model, now))
            .filter_map(|l| l.resets_at)
            .max()
    };
    let mut out: Vec<Candidate<'a>> = Vec::new();
    for p in pins {
        if let Some(rt) = resolve_listed(list, p) {
            out.push((rt, None, hold(rt, None)));
        }
    }
    for u in uses {
        let provider = u.provider();
        for r in crate::placement::runtimes_of(list, u) {
            out.push((r, provider, hold(r, u.model.as_deref())));
        }
    }
    out
}

fn provider_state<'a>(r: &'a Value, p: &crate::provider::Provider) -> Option<&'a str> {
    r["providers"]
        .as_array()?
        .iter()
        .find(|k| k["id"] == p.id)
        .and_then(|k| k["state"].as_str())
}

/// Whether listed runtime `r` (a [`view`]'s) can run an entry on
/// provider `p` (`None`: its own) at `now`.
pub fn listed_runs(r: &Value, p: Option<&crate::provider::Provider>, now: i64) -> bool {
    r["pending"] != true && candidate_healthy(r, p, now)
}

fn candidate_healthy(r: &Value, p: Option<&crate::provider::Provider>, now: i64) -> bool {
    let rt_healthy = r["healthy"] == true
        || ((r["state"] == LIMITED || r["state"] == DEGRADED)
            && r["out_of_credit"] != true
            && r["until"].as_i64().is_some_and(|u| u <= now));
    rt_healthy && p.is_none_or(|p| matches!(provider_state(r, p), None | Some("ok" | "unchecked")))
}

/// Stage 2's health check on one node (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.1): whether
/// a run pinned to `pins` (a bot's primary and backup, a task's agent) or
/// walking `uses` has a healthy runtime in `list` (a [`view`]'s runtimes)
/// at `now`. `None`: none of them is listed there (the node says what it
/// lacks when it runs).
pub fn can_run(list: &[Value], pins: &[&str], uses: &[crate::rule::Use], now: i64) -> Option<bool> {
    let c = candidates(list, pins, uses, now);
    if c.is_empty() {
        return None;
    }
    Some(
        c.iter()
            .any(|(r, p, hold)| hold.is_none() && candidate_healthy(r, *p, now)),
    )
}

/// Report-side equivalent of [`Runtime::serves`].
pub fn listed_serves(r: &Value, u: &crate::rule::Use) -> bool {
    let held: Vec<&str> = r["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["id"].as_str())
        .collect();
    u.fits_runtime(
        r["name"].as_str().unwrap_or_default(),
        r["harness"].as_str().unwrap_or_default(),
        &held,
    )
}

/// Adds each runtime's `uses` to a [`view`]: `primary of <bots>`,
/// `backup of <bots>`, and `fallback of <bots>` from each bot
/// `(name, primary, backup, rule_uses)`, and `tasks` when it serves one of
/// `task_uses` (what selection rules pick for tasks: its harness, and the
/// provider login the entry's model needs, [`crate::rule::Use::fits`]).
pub fn with_uses(
    view: &mut Value,
    bots: &[(String, String, Option<String>, Vec<crate::rule::Use>)],
    task_uses: &[crate::rule::Use],
) {
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    // runtime -> [primary, backup, fallback] -> bots
    let mut roles: BTreeMap<String, [Vec<&str>; 3]> = BTreeMap::new();
    for (bot, primary, backup, rule_uses) in bots {
        for (i, name) in [Some(primary), backup.as_ref()].into_iter().enumerate() {
            let Some(rt) = name.and_then(|n| resolve_listed(&list, n)) else {
                continue;
            };
            let rt = rt["name"].as_str().unwrap_or_default().to_string();
            let entry = &mut roles.entry(rt).or_default()[i];
            if !entry.contains(&bot.as_str()) {
                entry.push(bot);
            }
        }
        for u in rule_uses {
            for r in crate::placement::runtimes_of(&list, u) {
                let rt = r["name"].as_str().unwrap_or_default().to_string();
                let slot = roles.entry(rt).or_default();
                if !slot.iter().any(|v| v.contains(&bot.as_str())) {
                    slot[2].push(bot);
                }
            }
        }
    }
    if let Some(l) = view["runtimes"].as_array_mut() {
        for r in l {
            let name = r["name"].as_str().unwrap_or_default().to_string();
            let mut u: Vec<String> = match roles.get(&name) {
                Some([p, b, f]) => [("primary", p), ("backup", b), ("fallback", f)]
                    .into_iter()
                    .filter(|(_, bots)| !bots.is_empty())
                    .map(|(role, bots)| format!("{role} of {}", bots.join(", ")))
                    .collect(),
                None => vec![],
            };
            if r["pending"] != true && task_uses.iter().any(|u| listed_serves(r, u)) {
                u.push("tasks".into());
            }
            r["uses"] = json!(u);
        }
    }
}

/// Fake `claude auth login`: prints the sign-in URL and the paste
/// prompt (no newline), reads the code from stdin (asking again while it
/// has no `#`) and, for `good#state`, saves a login in its config
/// directory.
#[cfg(test)]
pub(crate) const FAKE_CLAUDE_LOGIN: &str = r#"#!/bin/sh
[ "$1 $2 $3" = "auth login --claudeai" ] || exit 3
[ "$BROWSER" = /bin/false ] || exit 4
echo "Opening browser to sign in..."
echo "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&state=x"
printf 'Paste code here if prompted > '
read code
while [ "${code#*#}" = "$code" ]; do
  printf "That doesn't look like the full code. Paste code here if prompted > "
  read code || exit 1
done
[ "$code" = "good#state" ] || { echo "Couldn't log in: That code wasn't accepted"; exit 1; }
echo '{}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
echo "Login successful."
"#;

/// A fake `agy acp --login` (the text 1.5.21 prints, store doc
/// harvis/research/20261202-antigravity-harness.md section 8): a Google
/// link, then the code or landing URL on stdin; a good one is kept as a
/// file token in `$HOME/.gemini` (file storage forced).
#[cfg(test)]
pub(crate) const FAKE_AGY_LOGIN: &str = r#"#!/bin/sh
[ "$1 $2" = "acp --login" ] || exit 3
[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = true ] || exit 4
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 5
echo "Open this link in a browser to log in with Google:"
echo
echo "  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y"
echo
echo "Then paste the authorization code, or the full URL of the page you land on, and press Enter:"
read code
[ "$code" = "4/good-code" ] || { echo "error: invalid authorization code"; exit 1; }
mkdir -p "$HOME/.gemini/antigravity-cli" && echo '{}' > "$HOME/.gemini/antigravity-cli/token"
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A fake Codex: `login --with-api-key` keeps stdin in `$CODEX_HOME/key`
    /// (and refuses `bad`, echoing it); `login --device-auth` prints a link
    /// and a code in colour, then exits 0 after a moment.
    const FAKE_CODEX: &str = r#"#!/bin/sh
case "$1 $2" in
"login --with-api-key")
  read -r key
  if [ "$key" = "sk-bad-key-1xxxxxxxxxxxx" ]; then echo "invalid key $key" >&2; exit 1; fi
  printf '%s' "$key" > "$CODEX_HOME/key"; exit 0;;
"login --device-auth")
  printf '\033[1mOpen https://example.test/device\033[0m\nCode: ABCD-1234\n'; sleep 1; exit 0;;
esac
exit 2
"#;

    fn registry(dir: &Path) -> (Config, Registry) {
        let codex = dir.join("fake-codex");
        crate::harness_cli::write_script(&codex, FAKE_CODEX);
        let reg = dir.join("runtimes");
        for (name, toml) in [
            ("claude-1", "harness = \"claude-code\"\n"),
            (
                "codex-1",
                &format!(
                    "harness = \"codex\"\nlogin_dir = \"{}\"\n",
                    dir.join("codex-home").display()
                ),
            ),
        ] {
            std::fs::create_dir_all(reg.join(name)).unwrap();
            std::fs::write(
                reg.join(name).join("runtime.toml"),
                format!("{toml}probe = [\"false\"]\n"),
            )
            .unwrap();
        }
        std::fs::create_dir_all(dir.join("codex-home")).unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\n\
             [agents.codex]\ncmd = [\"{}\"]\nsession = \"none\"\nharness = \"codex\"\n",
            reg.display(),
            codex.display()
        ))
        .unwrap();
        let r = Registry::load(&cfg).unwrap();
        (cfg, r)
    }

    #[test]
    fn claude_scopes_follow_the_claiming_model_and_only_rejection_holds() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let name = "claude-1";
        let now = unix_now();
        let end = now + 86400;
        let path = tmp.path().join("events");
        reg.get_mut(name).unwrap().health.state = OK.into();
        let report = |reg: &mut Registry, model: &str, info: Value| {
            std::fs::write(
                &path,
                json!({"type":"rate_limit_event","rate_limit_info":info}).to_string(),
            )
            .unwrap();
            reg.record_claude(name, &path, Some(model))
        };
        let other = json!({"status":"allowed","rateLimitType":"seven_day",
            "unifiedWindows":{"seven_day":{"utilization":0.35,"status":"allowed"}},
            "usageScopes":{"others":{"scope":{"utilization":0.18,"at_limit":false}}}});
        report(&mut reg, "opus", other.clone());
        assert!(reg.get(name).unwrap().health.model_limits.is_empty());
        let mut info = json!({"status":"allowed_warning","rateLimitType":"seven_day_overage_included","resetsAt":end,
            "unifiedWindows":{"seven_day":{"utilization":0.71,"status":"allowed"},
                "seven_day_overage_included":{"utilization":0.99,"status":"allowed_warning"}},
            "usageScopes":{"claimed":{"usage_scope":"scope","utilization":0.99,"at_limit":true},"others":{}}});
        let (alerts, scoped) = report(&mut reg, "claude-fable-5", info.clone());
        assert!(!scoped);
        assert_eq!(alerts[0].class, NEARLY_OUT);
        assert!(report(&mut reg, "fable", info.clone()).0.is_empty());
        let rt = reg.get(name).unwrap();
        assert!(rt.model_hold(Some("fable"), now).is_none());
        assert_eq!(rt.health.quota.as_ref().unwrap()["utilization"], 0.71);
        info["status"] = json!("rejected");
        info["isUsingOverage"] = json!(true);
        info["unifiedWindows"]["seven_day_overage_included"] =
            json!({"status":"rejected","utilization":1});
        info["usageScopes"]["claimed"]["utilization"] = json!(1);
        let (alerts, scoped) = report(&mut reg, "fable", info.clone());
        assert!(scoped);
        assert_eq!(alerts.len(), 1);
        assert!(report(&mut reg, "fable", info.clone()).0.is_empty());
        reg.tick(now);
        let mut reg = Registry::load(&cfg).unwrap();
        report(&mut reg, "opus", other);
        report(
            &mut reg,
            "opus",
            json!({"status":"allowed","rateLimitType":"seven_day"}),
        );
        let rt = reg.get(name).unwrap();
        assert!(rt.healthy(now));
        assert_eq!(
            rt.model_hold(Some("claude-fable-6"), now)
                .unwrap()
                .utilization,
            Some(0.18)
        );
        assert!(rt.model_hold(None, now).is_some());
        assert!(rt.model_hold(Some("opus"), now).is_none());
        assert!(rt.model_hold(Some("fable"), end).is_none());
        let hb = reg.heartbeat(|_| 0, now);
        let list = hb["list"].as_array().unwrap();
        let mut plan = crate::placement::Plan {
            nodes: vec!["node:test".into()],
            ..Default::default()
        };
        for m in ["fable", "opus"] {
            plan.entries.push(crate::rule::Use {
                node: None,
                harness: name.into(),
                model: Some(m.into()),
                effort: None,
            });
        }
        assert_eq!(
            wake_hold(list, name, None, &plan.entries[..1], now)
                .unwrap()
                .until,
            Some(end)
        );
        assert!(wake_hold(list, name, None, &plan.entries, now).is_none());
        let tuples = crate::placement::tuples(&plan, &|_| Some(list.clone()));
        let (status, chosen) = crate::placement::walk(
            &tuples,
            &|_| crate::placement::NodeView {
                live: true,
                room: true,
                runtimes: Some(list.clone()),
            },
            now,
        );
        assert_eq!(chosen, Some(1));
        assert!(matches!(&status[0],crate::placement::Status::Out(why) if why.contains("Fable")));
        // A second node without the new report fields remains eligible.
        plan.nodes.push("node:second".into());
        let by_node = |n: &str| {
            let mut reports = list.clone();
            if n == "node:second" {
                for r in &mut reports {
                    r.as_object_mut().unwrap().remove("model_limits");
                }
            }
            Some(reports)
        };
        let tuples = crate::placement::tuples(&plan, &by_node);
        let (_, chosen) = crate::placement::walk(
            &tuples,
            &|n| crate::placement::NodeView {
                live: true,
                room: true,
                runtimes: by_node(n),
            },
            now,
        );
        let chosen = &tuples[chosen.unwrap()];
        assert_eq!(chosen.node, "node:second");
        assert_eq!(chosen.entry.model.as_deref(), Some("fable"));
        plan.profile_model = Some("opus".into());
        assert_eq!(
            plan.model_on("node:test", &list[0], Some(&plan.entries[0]))
                .as_deref(),
            Some("opus")
        );
        plan.task_uses = plan.entries.clone();
        assert_eq!(
            plan.model_on("node:test", &list[0], Some(&plan.entries[0]))
                .as_deref(),
            Some("fable")
        );
        reg.retry(name).unwrap();
        assert!(Registry::load(&cfg)
            .unwrap()
            .get(name)
            .unwrap()
            .model_hold(None, now)
            .is_none());
        assert!(report(&mut reg, "fable", info.clone()).0.is_empty());
        reg.tick(end);
        let limit = &reg.get(name).unwrap().health.model_limits["scope:scope"];
        assert!(!limit.held && limit.utilization.is_none());
        assert_eq!(limit.model, "Fable");
        info["rateLimitType"] = json!("five_hour");
        assert!(!report(&mut reg, "fable", info).1);
        reg.tick(now);
        assert!(!reg.get(name).unwrap().healthy(now));
    }

    /// `agy usage --json` on agy 1.5.22 (hlab, 2026-12-10), trimmed.
    const AGY_USAGE: &str = r#"{"conversation_id":"","status":"SUCCESS","response":"…","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.8627786040306091,"reset_time":"2026-12-13T01:15:07Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"2026-12-10T12:39:28Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}"#;

    #[test]
    fn codex_and_antigravity_report_their_quota_windows() {
        // Codex: the thread from the run log, its rollout's last rate_limits.
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("codex-home");
        let thread = "019b0c1d-aaaa-7bbb-8ccc-0123456789ab";
        let day = home.join("sessions/2026/12/10");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::create_dir_all(home.join("sessions/2026/12/09")).unwrap();
        let limits = |week: f64, five: f64| {
            json!({"timestamp":"2026-12-10T01:02:04Z","type":"event_msg","payload":{"type":"token_count","info":null,
                "rate_limits":{"limit_id":"codex","primary":{"used_percent":five,"window_minutes":300,"resets_at":1_800_000_000},
                "secondary":{"used_percent":week,"window_minutes":10080,"resets_at":1_800_300_000},
                "credits":null,"plan_type":"plus","rate_limit_reached_type":null}}})
            .to_string()
        };
        let rollout = [
            json!({"type":"session_meta","payload":{"id":thread}}).to_string(),
            limits(10.0, 5.0),
            r#"{"type":"event_msg","payload":{"type":"token_count","rate_limits":null}}"#
                .to_string(),
            limits(30.0, 42.0),
        ]
        .join("\n");
        std::fs::write(
            day.join(format!("rollout-2026-12-10T01-02-03-{thread}.jsonl")),
            rollout,
        )
        .unwrap();
        // Another thread's rollout the same day is not this run's.
        std::fs::write(
            day.join("rollout-2026-12-10T00-00-00-other.jsonl"),
            limits(99.0, 99.0),
        )
        .unwrap();
        let log = tmp.path().join("run.log");
        std::fs::write(
            &log,
            format!("{{\"type\":\"thread.started\",\"thread_id\":\"{thread}\"}}\n{{\"type\":\"turn.completed\"}}\n"),
        )
        .unwrap();
        let five = json!({"status":"allowed","window":"five_hour","utilization":0.42,"resets_at":1_800_000_000});
        assert_eq!(quota_from_codex(&log, &home), Some(five.clone()));
        let codex = crate::harness::get("codex").unwrap();
        assert_eq!(codex.quota.read(&log, Some(&home)), Some(five));
        assert_eq!(codex.quota.read(&log, None), None);
        // No thread in the log, or no rollout for it: nothing.
        std::fs::write(&log, "{\"type\":\"turn.completed\"}\n").unwrap();
        assert_eq!(quota_from_codex(&log, &home), None);
        std::fs::write(
            &log,
            "{\"type\":\"thread.started\",\"thread_id\":\"gone\"}\n",
        )
        .unwrap();
        assert_eq!(quota_from_codex(&log, &home), None);
        // The window most used, the longer on a tie; used up is rejected.
        let w = |used: f64, minutes: i64| json!({"used_percent":used,"window_minutes":minutes,"resets_at":7});
        let q =
            codex_quota(&json!({"primary": w(100.0, 300), "secondary": w(100.0, 10080)})).unwrap();
        assert_eq!(
            (q["window"].as_str(), q["status"].as_str()),
            (Some("seven_day"), Some("rejected"))
        );
        let q = codex_quota(&json!({"primary": w(0.0, 10080), "secondary": null})).unwrap();
        assert_eq!(
            (q["window"].as_str(), q["status"].as_str()),
            (Some("seven_day"), Some("allowed"))
        );
        assert_eq!(
            codex_quota(&json!({"primary": w(1.0, 1440)})).unwrap()["window"],
            "1_day"
        );
        assert_eq!(
            codex_quota(&json!({"primary": null, "secondary": null})),
            None
        );

        // Antigravity: the most used bucket; buckets never used do not count.
        let q = quota_from_agy_usage(AGY_USAGE).unwrap();
        assert_eq!(q["window"], "seven_day");
        assert_eq!(q["group"], "Gemini Models");
        assert_eq!(q["status"], "allowed");
        assert_eq!(q["resets_at"], 1_797_124_507);
        assert!((q["utilization"].as_f64().unwrap() - 0.1372).abs() < 1e-3);
        let out = AGY_USAGE.replace(
            "\"remaining_fraction\":1,\"reset_time\":\"2026",
            "\"remaining_fraction\":0,\"reset_time\":\"2026",
        );
        let q = quota_from_agy_usage(&format!("warning: something\n{out}\n")).unwrap();
        assert_eq!(
            (q["window"].as_str(), q["status"].as_str()),
            (Some("five_hour"), Some("rejected"))
        );
        assert_eq!(q["utilization"], 1.0);
        assert_eq!(
            quota_from_agy_usage("Please sign in to view account usage"),
            None
        );
        assert_eq!(
            crate::harness::get("antigravity")
                .unwrap()
                .quota
                .read(&log, Some(&home)),
            None
        );
    }

    #[test]
    fn an_antigravity_run_reads_its_quota_from_agy_usage_after_it_ends() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        // The fake CLI answers in the runtime's HOME, as the real one reads it.
        let agy = bin.join("agy");
        crate::harness_cli::write_script(
            &agy,
            // Builtins only: its PATH is `bin` alone.
            &format!("#!/bin/sh\n[ \"$1 $2\" = \"usage --json\" ] || exit 2\necho \"$HOME\" > \"$HOME/asked\"\necho '{AGY_USAGE}'\n"),
        );
        let dir = tmp.path().join("runtimes");
        let home = tmp.path().join("agy-home");
        std::fs::create_dir_all(dir.join("antigravity-1")).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            dir.join("antigravity-1/runtime.toml"),
            format!(
                "harness = \"antigravity\"\nlogin_dir = \"{}\"\n",
                home.display()
            ),
        )
        .unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.antigravity]\ncmd = [\"agy\"]\nharness = \"antigravity\"\n",
            dir.display()
        ))
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap().with_path(&bin);
        reg.start_usage("antigravity-1");
        reg.start_usage("antigravity-1");
        let started = Instant::now();
        while reg.get("antigravity-1").unwrap().health.quota.is_none() {
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "no quota from agy usage"
            );
            reg.probe();
            std::thread::sleep(Duration::from_millis(20));
        }
        let q = reg
            .get("antigravity-1")
            .unwrap()
            .health
            .quota
            .clone()
            .unwrap();
        assert_eq!(
            (q["window"].as_str(), q["group"].as_str()),
            (Some("seven_day"), Some("Gemini Models"))
        );
        assert_eq!(
            std::fs::read_to_string(home.join("asked")).unwrap().trim(),
            home.display().to_string()
        );
        assert!(reg.usage.is_empty());
        // Another harness runs no command.
        std::fs::create_dir_all(tmp.path().join("x")).unwrap();
        let (_cfg, mut other) = registry(&tmp.path().join("x"));
        other.start_usage("codex-1");
        assert!(other.usage.is_empty());
    }

    #[test]
    fn a_claude_login_is_a_private_env_credential_replacing_the_other() {
        const OAT: &str = "sk-ant-oat01-dummy123xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        const KEY: &str = "sk-ant-api03-dummy1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let rt = reg.get("claude-1").unwrap();
        rt.login(&cfg, "token", None, OAT).unwrap();
        let file = tmp
            .path()
            .join("runtimes/claude-1/login/CLAUDE_CODE_OAUTH_TOKEN");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), OAT);
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let (set, _) = rt.env();
        assert!(set.contains(&("CLAUDE_CODE_OAUTH_TOKEN", OAT.into())));
        rt.login(&cfg, "api_key", None, KEY).unwrap();
        let (set, _) = rt.env();
        assert!(set.contains(&("ANTHROPIC_API_KEY", KEY.into())));
        assert!(!set.iter().any(|(k, _)| *k == "CLAUDE_CODE_OAUTH_TOKEN"));
        assert!(rt.login(&cfg, "device", None, "").is_err());
        assert!(rt.login(&cfg, "bogus", None, "x").is_err());
        assert!(rt.login(&cfg, "token", None, "a\nb").is_err());
        // A malformed credential is refused by name and nothing is stored:
        // never trimmed or rewritten, never a later "Not logged in".
        let err = |v: &str| rt.login(&cfg, "token", None, v).unwrap_err().to_string();
        let wrapped = format!("{} {}", &OAT[..50], &OAT[50..]);
        assert_eq!(
            err(&wrapped),
            "the token contains 1 space: likely a wrapped line"
        );
        assert_eq!(
            err(&format!("{OAT}\n")),
            "the token contains 1 line break at the start or end"
        );
        assert_eq!(
            err("sk-ant-api03-abc"),
            "the token must start with sk-ant-oat01-"
        );
        assert_eq!(
            err(&OAT[..60]),
            "the token is too short (60 characters; expected at least 90)"
        );
        assert!(rt.env().0.contains(&("ANTHROPIC_API_KEY", KEY.into())));
    }

    #[test]
    fn a_codex_api_key_goes_to_its_cli_on_stdin_and_errors_hide_it() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let rt = reg.get("codex-1").unwrap();
        rt.login(&cfg, "api_key", None, "sk-codex-9xxxxxxxxxxxxxxx")
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("codex-home/key")).unwrap(),
            "sk-codex-9xxxxxxxxxxxxxxx"
        );
        let e = rt
            .login(&cfg, "api_key", None, "sk-bad-key-1xxxxxxxxxxxx")
            .unwrap_err()
            .to_string();
        assert!(e.contains("login failed"), "{e}");
        assert!(
            e.contains("<redacted>") && !e.contains("sk-bad-key-1xxxxxxxxxxxx"),
            "{e}"
        );
    }

    #[test]
    fn a_codex_device_login_relays_its_link_and_code() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let rt = reg.get("codex-1").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let out = rt
            .device_login(&cfg, Duration::from_millis(500), move |ok| {
                tx.send(ok).unwrap();
            })
            .unwrap();
        assert_eq!(
            out.output,
            "Open https://example.test/device\nCode: ABCD-1234"
        );
        assert!(out.code.is_none(), "Codex reads no code");
        assert!(rx.recv_timeout(Duration::from_secs(10)).unwrap());
    }

    /// The first output is over once the link and the code are there, not
    /// when the wait is; a login that prints no link still takes the wait,
    /// and one that dies at once does not.
    #[test]
    fn a_web_login_returns_as_soon_as_it_said_everything() {
        let login = |script: &str, wait: Duration| {
            let tmp = tempfile::tempdir().unwrap();
            let (cfg, reg) = registry(tmp.path());
            let rt = reg.get("codex-1").unwrap();
            let program = &cfg.agents[&rt.agent].cmd[0];
            crate::harness_cli::write_script(std::path::Path::new(program), script);
            let started = Instant::now();
            let out = rt.device_login(&cfg, wait, |_| {}).unwrap().output;
            (out, started.elapsed())
        };
        let long = Duration::from_secs(20);
        let (out, took) = login(
            "#!/bin/sh\necho 'Open https://example.test/device'\nsleep 0.6\necho 'Code: ABCD-1234'\necho 'Never share it'\nsleep 30\n",
            long,
        );
        assert_eq!(
            out,
            "Open https://example.test/device\nCode: ABCD-1234\nNever share it"
        );
        assert!(took < Duration::from_secs(10), "{took:?}");
        let (out, took) = login("#!/bin/sh\necho 'no network'\nexit 1\n", long);
        assert_eq!(out, "no network");
        assert!(took < Duration::from_secs(10), "{took:?}");
        let wait = Duration::from_millis(700);
        let (out, took) = login("#!/bin/sh\necho 'please wait'\nsleep 30\n", wait);
        assert_eq!(out, "please wait");
        assert!(took >= wait, "{took:?}");
    }

    #[test]
    fn a_claude_web_login_relays_its_link_and_takes_the_code_on_stdin() {
        const OAT: &str = "sk-ant-oat01-dummy123xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let claude = dir.join("fake-claude");
        crate::harness_cli::write_script(&claude, super::FAKE_CLAUDE_LOGIN);
        let home = dir.join("claude-home");
        std::fs::create_dir_all(dir.join("runtimes/claude-2")).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            dir.join("runtimes/claude-2/runtime.toml"),
            format!(
                "harness = \"claude-code\"\nlogin_dir = \"{}\"\n",
                home.display()
            ),
        )
        .unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.claude]\ncmd = [\"{}\"]\nharness = \"claude-code\"\n",
            dir.join("runtimes").display(),
            claude.display()
        ))
        .unwrap();
        let reg = Registry::load(&cfg).unwrap();
        let rt = reg.get("claude-2").unwrap();
        // A stored token would hide the new login: it goes once that works.
        rt.login(&cfg, "token", None, OAT).unwrap();
        let login = |code: &str| {
            let (tx, rx) = std::sync::mpsc::channel();
            let mut l = rt
                .device_login(&cfg, Duration::from_millis(800), move |ok| {
                    tx.send(ok).unwrap();
                })
                .unwrap();
            assert_eq!(
                l.output,
                "Opening browser to sign in...\nIf the browser didn't open, visit: \
                 https://claude.ai/oauth/authorize?code=true&state=x"
            );
            let mut input = l.code.take().expect("Claude reads the code on stdin");
            input.pass(code, DEVICE_CODE_WAIT).unwrap();
            rx.recv_timeout(Duration::from_secs(10)).unwrap()
        };
        assert!(!login("bad#code"), "a refused code fails the login");
        assert!(rt
            .env()
            .0
            .iter()
            .any(|(k, _)| *k == "CLAUDE_CODE_OAUTH_TOKEN"));
        assert!(login("good#state"));
        assert!(home.join(".credentials.json").exists());
        assert!(
            !rt.env()
                .0
                .iter()
                .any(|(k, _)| *k == "CLAUDE_CODE_OAUTH_TOKEN"),
            "the stale token was removed"
        );
    }

    /// A runtime whose CLI is not on the node's PATH reports
    /// `not_installed` with how to install it, Add refuses its harness, and
    /// it is back as before once the CLI is installed (task 2734).
    #[test]
    fn a_runtime_whose_cli_is_not_installed_reports_so_and_takes_no_add() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let rd = dir.join("runtimes/antigravity-1");
        std::fs::create_dir_all(&rd).unwrap();
        std::fs::write(rd.join("runtime.toml"), "harness = \"antigravity\"\n").unwrap();
        std::fs::write(rd.join("state.json"), r#"{"state":"ok"}"#).unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n",
            dir.join("runtimes").display()
        ))
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap().with_path(&bin);
        let hb = reg.heartbeat(|_| 0, unix_now());
        let rt = &hb["list"][0];
        assert_eq!(rt["state"], NOT_INSTALLED);
        assert_eq!(rt["healthy"], false);
        assert_eq!(
            rt["install"],
            "Antigravity is not installed on this node (agy is not on its PATH)."
        );
        // Every built-in harness's CLI is missing from this PATH.
        assert_eq!(
            hb["not_installed"],
            json!(crate::harness::HARNESSES
                .iter()
                .map(|h| h.name)
                .collect::<Vec<_>>())
        );
        let e = reg.create(&cfg, "antigravity").unwrap_err().to_string();
        assert_eq!(
            e,
            "Antigravity is not installed on this node (agy is not on its PATH)."
        );
        let e = reg
            .get("antigravity-1")
            .unwrap()
            .device_login(&cfg, Duration::from_millis(100), |_| {})
            .err()
            .unwrap();
        // The process's PATH, which the login spawns with, may have `agy`:
        // only a login that did not start must say why.
        if !crate::harness::on_path("agy", None) {
            assert!(e.to_string().contains("agy is not installed"), "{e:#}");
        }
        // Installed: as before.
        let agy = bin.join("agy");
        crate::harness_cli::write_script(&agy, "#!/bin/sh\nexit 0\n");
        let hb = reg.heartbeat(|_| 0, unix_now());
        assert_eq!(hb["list"][0]["state"], OK);
        assert_eq!(hb["list"][0]["healthy"], true);
        assert!(hb["list"][0].get("install").is_none());
        assert!(!hb["not_installed"]
            .as_array()
            .unwrap()
            .contains(&json!("antigravity")));
        assert_eq!(reg.create(&cfg, "antigravity").unwrap(), "antigravity-2");
    }

    /// The node's own installs (task 2735): a runtime whose CLI is missing
    /// is installed at the pinned version in the background (`installing`,
    /// then its card offers the login); a failed install stays
    /// `not_installed` with the reason, and Install tries again.
    #[test]
    fn the_node_installs_a_missing_cli_and_cards_the_outcome() {
        use crate::harness_cli::{write_script, Clis, Store};
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let rd = dir.join("runtimes/claude-1");
        std::fs::create_dir_all(&rd).unwrap();
        std::fs::write(rd.join("runtime.toml"), "harness = \"claude-code\"\n").unwrap();
        std::fs::write(rd.join("state.json"), r#"{"state":"needs_login"}"#).unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n",
            dir.join("runtimes").display()
        ))
        .unwrap();
        let pin = crate::harness::get("claude-code").unwrap().cli.min;
        // npm fails until the registry comes back.
        let npm = dir.join("npm");
        let flag = dir.join("online");
        write_script(
            &npm,
            &format!(
                r#"#!/bin/sh
[ -e "{flag}" ] || {{ echo "npm error network request failed, reason: getaddrinfo ENOTFOUND" >&2; exit 1; }}
mkdir -p "$4/bin"; printf '#!/bin/sh\necho "{pin} (Claude Code)"\n' > "$4/bin/claude"; chmod 755 "$4/bin/claude"
"#,
                flag = flag.display(),
                pin = pin
            ),
        );
        let mut store = Store::new(dir.join("clis"));
        store.npm = npm.into();
        let path = store.bin_dir();
        let clis = Clis::with_path(store, &path);
        let mut reg = Registry::load(&cfg).unwrap().with_clis(clis);
        let until = |reg: &mut Registry, class: &str| -> Alert {
            let started = Instant::now();
            loop {
                if let Some(a) = reg.tick(unix_now()).into_iter().find(|a| a.class == class) {
                    return a;
                }
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "no {class} card"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let a = until(&mut reg, INSTALL_FAILED);
        assert_eq!(a.runtime, "claude-1");
        assert!(a.message.contains("ENOTFOUND"), "{}", a.message);
        let hb = reg.heartbeat(|_| 0, unix_now());
        assert_eq!(hb["list"][0]["state"], NOT_INSTALLED);
        assert!(hb["list"][0]["install"]
            .as_str()
            .unwrap()
            .contains("ENOTFOUND"));
        assert_eq!(hb["clis"]["claude-code"]["state"], "missing");
        // Not retried by itself.
        assert!(reg.tick(unix_now()).is_empty());
        assert_eq!(
            reg.heartbeat(|_| 0, unix_now())["list"][0]["state"],
            NOT_INSTALLED
        );
        // Install (the card's button) once the network is back.
        std::fs::write(&flag, "").unwrap();
        let v = reg.install("claude-1").unwrap();
        assert_eq!(v["harness"], "claude-code");
        assert_eq!(v["version"], pin);
        let a = until(&mut reg, INSTALLED);
        assert_eq!(
            (a.runtime.as_str(), a.state.as_str(), a.message.as_str()),
            ("claude-1", NEEDS_LOGIN, pin)
        );
        let hb = reg.heartbeat(|_| 0, unix_now());
        assert_eq!(hb["list"][0]["state"], NEEDS_LOGIN);
        assert_eq!(hb["list"][0]["cli"]["version"], pin);
        assert_eq!(hb["list"][0]["cli"]["managed"], true);
        assert_eq!(hb["clis"]["claude-code"]["last"]["to"], pin);
    }

    /// First-run setup installs a CLI before any runtime exists: the report
    /// still says why it failed (Pi on a Mac without Node.js), so the
    /// app does not wait on it forever.
    #[test]
    fn a_failed_install_is_reported_with_no_runtime_yet() {
        use crate::harness_cli::{Clis, Store};
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n",
            dir.join("runtimes").display()
        ))
        .unwrap();
        let mut store = Store::new(dir.join("clis"));
        store.npm = dir.join("no-npm").into();
        let path = store.bin_dir();
        let mut reg = Registry::load(&cfg)
            .unwrap()
            .with_clis(Clis::with_path(store, &path));
        assert_eq!(reg.heartbeat(|_| 0, unix_now())["clis"], json!({}));
        reg.install("pi").unwrap();
        let started = Instant::now();
        let cli = loop {
            let cli = reg.heartbeat(|_| 0, unix_now())["clis"]["pi"].clone();
            assert!(cli.is_object(), "reported from the start of the install");
            if cli["state"] != "installing" {
                break cli;
            }
            assert!(started.elapsed() < Duration::from_secs(20), "no outcome");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(cli["state"], "missing");
        assert!(
            cli["last"]["error"]
                .as_str()
                .unwrap()
                .contains("install Node.js"),
            "{cli}"
        );
    }

    /// An Antigravity runtime from Add: its own home as `HOME` (the CLI
    /// keeps its login under it), self-update off and file token storage on
    /// every launch, and Google sign-in relayed as a link plus the pasted
    /// code. A runtime on the default login keeps the node's `HOME`.
    #[test]
    fn an_antigravity_runtime_signs_in_with_google_in_its_own_home() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let agy = dir.join("fake-agy");
        crate::harness_cli::write_script(&agy, super::FAKE_AGY_LOGIN);
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.antigravity]\ncmd = [\"{}\"]\n\
             session = \"jsonl:conversation_id\"\nharness = \"antigravity\"\n",
            dir.join("runtimes").display(),
            agy.display()
        ))
        .unwrap();
        std::fs::create_dir_all(dir.join("runtimes")).unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        assert_eq!(reg.create(&cfg, "antigravity").unwrap(), "antigravity-1");
        let rt = reg.get("antigravity-1").unwrap().clone();
        let home = dir.join("runtimes/antigravity-1/home");
        assert_eq!(rt.login_root(), Some(home.clone()));
        let (set, remove) = rt.env();
        assert!(remove.is_empty(), "{remove:?}");
        for (k, v) in [
            ("HOME", home.display().to_string()),
            ("AGY_CLI_DISABLE_AUTO_UPDATE", "true".into()),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "true".into()),
        ] {
            assert!(set.contains(&(k, v.clone())), "{k}={v} in {set:?}");
        }
        assert_eq!(rt.probe, ["agy", "usage", "--json"]);
        // Its quota windows from `agy usage` (task 3153).
        assert_eq!(rt.meter(), crate::harness::Meter::Window);
        // No key, no provider: sign-in only (owner msg #6704).
        assert!(rt
            .login(&cfg, "api_key", None, "AIzaSyA-xxxxxxxxxxxxxxxxxxx")
            .is_err());
        assert!(rt
            .login(
                &cfg,
                "api_key",
                Some("google"),
                "AIzaSyA-xxxxxxxxxxxxxxxxxxx"
            )
            .is_err());

        let login = |code: &str| {
            let (tx, rx) = std::sync::mpsc::channel();
            let mut l = rt
                .device_login(&cfg, Duration::from_millis(800), move |ok| {
                    tx.send(ok).unwrap();
                })
                .unwrap();
            assert_eq!(
                l.output,
                "Open this link in a browser to log in with Google:\n  \
                 https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n\
                 Then paste the authorization code, or the full URL of the page you land on, \
                 and press Enter:"
            );
            let mut input = l.code.take().expect("agy reads the code on stdin");
            input.pass(code, DEVICE_CODE_WAIT).unwrap();
            rx.recv_timeout(Duration::from_secs(10)).unwrap()
        };
        assert!(!login("4/bad-code"), "a refused code fails the login");
        assert!(login("4/good-code"));
        assert!(home.join(".gemini/antigravity-cli/token").exists());

        // The default login (`login_dir` the CLI's own, `~`): HOME stays.
        std::fs::create_dir_all(dir.join("runtimes/antigravity-9")).unwrap();
        std::fs::write(
            dir.join("runtimes/antigravity-9/runtime.toml"),
            "harness = \"antigravity\"\nlogin_dir = \"~\"\n",
        )
        .unwrap();
        let reg = Registry::load(&cfg).unwrap();
        let rt = reg.get("antigravity-9").unwrap();
        let (set, remove) = rt.env();
        assert!(
            remove.is_empty() && !set.iter().any(|(k, _)| *k == "HOME"),
            "{set:?}"
        );
        assert!(set.contains(&("AGY_CLI_DISABLE_AUTO_UPDATE", "true".into())));
        assert_eq!(rt.login_root(), Some(expand_tilde("~")));
    }

    /// A runtime's own home links the node user's home, except what the CLI
    /// keeps as its own: its login and state stay apart, while git, gh and
    /// axe find their usual files. A file a run made is kept.
    #[test]
    fn a_runtime_home_links_the_user_home_except_the_cli_own() {
        let tmp = tempfile::tempdir().unwrap();
        let (real, login) = (tmp.path().join("real"), tmp.path().join("rt/home"));
        for f in [
            ".gitconfig",
            ".config/gh/hosts.yml",
            ".config/axe/token",
            ".config/antigravity/plugin-secrets.json",
            ".gemini/antigravity-cli/token",
            ".local/bin/agy",
        ] {
            std::fs::create_dir_all(real.join(f).parent().unwrap()).unwrap();
            std::fs::write(real.join(f), f).unwrap();
        }
        std::fs::create_dir_all(&login).unwrap();
        std::fs::write(login.join(".bash_history"), "mine").unwrap();
        let own = [".gemini", ".config/antigravity"];
        link_home(&login, &real, &own).unwrap();
        link_home(&login, &real, &own).unwrap();
        let link = |p: &str| std::fs::read_link(login.join(p)).ok();
        assert_eq!(link(".gitconfig"), Some(real.join(".gitconfig")));
        assert_eq!(link(".local"), Some(real.join(".local")));
        assert!(login.join(".config").is_dir() && link(".config").is_none());
        assert_eq!(link(".config/gh"), Some(real.join(".config/gh")));
        assert_eq!(
            std::fs::read_to_string(login.join(".config/axe/token")).unwrap(),
            ".config/axe/token"
        );
        assert!(!login.join(".gemini").exists());
        assert!(!login.join(".config/antigravity").exists());
        assert_eq!(
            std::fs::read_to_string(login.join(".bash_history")).unwrap(),
            "mine"
        );
        // A new entry of the user's home shows up at the next launch.
        std::fs::write(real.join(".npmrc"), "x").unwrap();
        link_home(&login, &real, &own).unwrap();
        assert_eq!(link(".npmrc"), Some(real.join(".npmrc")));
        // Never a home inside itself.
        link_home(&real, &real, &own).unwrap();
        assert!(std::fs::read_link(real.join(".gitconfig")).is_err());
    }

    /// Collects `reg`'s probes until `f` holds or 10 seconds pass.
    fn collect(reg: &mut Registry, f: impl Fn(&Registry, &[Alert]) -> bool) -> Vec<Alert> {
        let end = Instant::now() + Duration::from_secs(10);
        let mut all = Vec::new();
        loop {
            all.extend(reg.probe());
            if f(reg, &all) || Instant::now() > end {
                return all;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_stored_login_is_checked_at_once_and_its_outcome_is_a_card() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, _) = registry(tmp.path());
        let dir = tmp.path().join("runtimes/claude-1");
        // Passes only with the good token; otherwise says why, with the token.
        std::fs::write(
            dir.join("runtime.toml"),
            "harness = \"claude-code\"\nprobe = [\"sh\", \"-c\", \
             \"[ \\\"$CLAUDE_CODE_OAUTH_TOKEN\\\" = sk-ant-oat01-goodxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ] || \
             { printf '\\\\033[1mInvalid token %s\\\\033[0m\\\\n' \\\"$CLAUDE_CODE_OAUTH_TOKEN\\\" >&2; exit 1; }\"]\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("state.json"),
            r#"{"state":"needs_login","alerted":"needs_login"}"#,
        )
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap();

        // The periodic probe runs and fails: no card, still needs a login.
        let alerts = collect(&mut reg, |r, _| {
            r.probes.is_empty() && r.probed.contains_key("claude-1")
        });
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(reg.get("claude-1").unwrap().health.state, NEEDS_LOGIN);
        // Its next run is minutes away.
        assert!(reg.probe().is_empty() && reg.probes.is_empty());

        // A bad login: checked now, the card says why and hides the value.
        let rt = reg.get("claude-1").unwrap().clone();
        rt.login(&cfg, "token", None, "sk-ant-oat01-bad-oat-77xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        let a = &alerts[0];
        assert_eq!(
            (a.class.as_str(), a.state.as_str()),
            (LOGIN_FAILED, NEEDS_LOGIN)
        );
        assert_eq!(a.message, "Invalid token <redacted>");

        // A good login: checked now, ok again, and the card says so.
        rt.login(&cfg, "token", None, "sk-ant-oat01-goodxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (LOGIN_OK, OK)
        );
        let rt = reg.get("claude-1").unwrap();
        assert_eq!(
            (rt.health.state.as_str(), rt.health.alerted.as_deref()),
            (OK, None)
        );
        let saved: Health =
            serde_json::from_slice(&std::fs::read(dir.join("state.json")).unwrap()).unwrap();
        assert_eq!(saved.state, OK);

        // An ok runtime is checked too; a failure reports but keeps it ok.
        rt.login(&cfg, "token", None, "sk-ant-oat01-worsexxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (LOGIN_FAILED, OK)
        );
        // The periodic probe of an ok runtime never runs, nor makes a card.
        assert!(reg.probe().is_empty() && reg.probes.is_empty());
    }
    /// A Claude runtime takes one provider key instead of an Anthropic
    /// login (still one login: each replaces the last), reaches it through
    /// the provider's Anthropic endpoint with the key as a bearer only, and
    /// its login check is the provider's free key check.
    #[test]
    fn a_claude_provider_login_replaces_the_last_and_is_a_bearer_only() {
        const OAT: &str = "sk-ant-oat01-dummy123xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        const DS: &str = "dummy-deepseek-key-0000000000";
        let or = format!("sk-or-v1-{}", "0a".repeat(32));
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let login = tmp.path().join("runtimes/claude-1/login");
        let rt = reg.get("claude-1").unwrap();
        rt.login(&cfg, "token", None, OAT).unwrap();
        rt.login(&cfg, "api_key", Some("deepseek"), DS).unwrap();
        assert!(!login.join("CLAUDE_CODE_OAUTH_TOKEN").exists());
        assert_eq!(
            std::fs::read_to_string(login.join("DEEPSEEK_API_KEY")).unwrap(),
            DS
        );
        assert_eq!(rt.providers(), ["deepseek"]);
        let (set, remove) = rt.env();
        let get = |k: &str| set.iter().find(|(x, _)| *x == k).map(|(_, v)| v.as_str());
        assert_eq!(
            get("ANTHROPIC_BASE_URL"),
            Some("https://api.deepseek.com/anthropic")
        );
        assert_eq!(get("ANTHROPIC_AUTH_TOKEN"), Some(DS));
        assert_eq!(get("ANTHROPIC_API_KEY"), Some(""), "never an x-api-key");
        assert_eq!(
            get("ANTHROPIC_DEFAULT_OPUS_MODEL"),
            Some("deepseek-flash[1m]")
        );
        assert_eq!(
            get("ANTHROPIC_DEFAULT_SONNET_MODEL"),
            Some("deepseek-flash[1m]")
        );
        assert_eq!(get("ANTHROPIC_DEFAULT_HAIKU_MODEL"), Some("deepseek-flash"));
        assert_eq!(get("CLAUDE_CODE_SUBAGENT_MODEL"), Some("deepseek-flash"));
        assert_eq!(get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), Some("1"));
        // No rule naming a model: the row's default, not Claude's Opus.
        assert_eq!(get("ANTHROPIC_MODEL"), Some("deepseek-flash"));
        assert_eq!(get("DEEPSEEK_API_KEY"), None);
        assert_eq!(get("CLAUDE_CODE_OAUTH_TOKEN"), None);
        assert!(remove.contains(&"CLAUDE_CODE_OAUTH_TOKEN"), "{remove:?}");
        assert!(remove.contains(&"CLAUDE_CONFIG_DIR"), "default login kept");

        // Another provider replaces it; an Anthropic login replaces that.
        rt.login(&cfg, "api_key", Some("openrouter"), &or).unwrap();
        assert!(!login.join("DEEPSEEK_API_KEY").exists());
        let (set, _) = rt.env();
        assert!(set.contains(&("ANTHROPIC_BASE_URL", "https://openrouter.ai/api".into())));
        assert!(set.contains(&("ANTHROPIC_AUTH_TOKEN", or.clone())));
        assert!(set.contains(&("ANTHROPIC_MODEL", "~anthropic/claude-sonnet-latest".into())));
        const KEY: &str = "sk-ant-api03-dummy1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        rt.login(&cfg, "api_key", None, KEY).unwrap();
        assert!(!login.join("OPENROUTER_API_KEY").exists());
        assert!(rt.providers().is_empty());
        let (set, _) = rt.env();
        assert!(set.contains(&("ANTHROPIC_API_KEY", KEY.into())));
        assert!(!set
            .iter()
            .any(|(k, _)| k.starts_with("ANTHROPIC_BASE") || *k == "ANTHROPIC_AUTH_TOKEN"));
        // A passing web sign-in drops a provider key too.
        assert!(rt.stored_vars().contains(&"DEEPSEEK_API_KEY"));

        // Refused, naming why, and nothing stored.
        let err =
            |m: &str, p: &str, v: &str| format!("{:#}", rt.login(&cfg, m, Some(p), v).unwrap_err());
        assert!(err("api_key", "nope", DS).contains("unknown provider \"nope\""));
        assert!(err("token", "deepseek", DS).contains("is an API key"));
        assert_eq!(
            err("api_key", "openrouter", DS),
            "the OpenRouter API key must start with sk-or-v1-"
        );
        assert_eq!(
            err("api_key", "deepseek", "short"),
            "the DeepSeek API key is too short (5 characters; expected at least 20)"
        );
        let codex = reg.get("codex-1").unwrap();
        let e = codex
            .login(&cfg, "api_key", Some("deepseek"), DS)
            .unwrap_err();
        assert!(
            format!("{e:#}").contains("codex runtimes take no provider login"),
            "{e:#}"
        );
        assert!(rt.providers().is_empty());

        // The login check is the key check, not the CLI's status command
        // (`false` here): a working key passes, a wrong one says why.
        let (base, seen) = crate::provider::tests::mock(DS);
        let mut reg = Registry::load(&cfg).unwrap().with_key_check_base(&base);
        let rt = reg.get("claude-1").unwrap().clone();
        rt.login(&cfg, "api_key", Some("deepseek"), DS).unwrap();
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (LOGIN_OK, OK)
        );
        let head = seen.recv().unwrap();
        assert!(head.starts_with("GET /models HTTP/1.1"), "{head}");
        assert!(head.contains(&format!("Bearer {DS}")), "{head}");
        let rt = reg.get("claude-1").unwrap();
        assert_eq!(
            rt.health.providers.get("deepseek").map(String::as_str),
            Some(OK)
        );
        let hb = reg.heartbeat(|_| 0, 0);
        assert_eq!(
            hb["list"][0]["providers"],
            json!([{"id": "deepseek", "state": "ok"}])
        );
        assert!(!hb.to_string().contains(DS));

        let bad = "wrong-deepseek-key-00000000";
        rt.login(&cfg, "api_key", Some("deepseek"), bad).unwrap();
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_FAILED, "{alerts:?}");
        assert!(
            alerts[0]
                .message
                .starts_with("DeepSeek: wrong API key (HTTP 401)"),
            "{alerts:?}"
        );
        assert!(!alerts[0].message.contains(bad));
        assert_eq!(
            reg.get("claude-1")
                .unwrap()
                .health
                .providers
                .get("deepseek")
                .map(String::as_str),
            Some(NEEDS_LOGIN)
        );
    }

    /// A harness that takes the provider table holds one key per provider:
    /// logins accumulate (a new key replaces only its own provider's), each
    /// reaches the CLI under its own variable, the login directory is the
    /// row's variables, and each key's check sets that provider's health.
    #[test]
    fn a_provider_model_off_the_rows_tiers_takes_every_claude_tier() {
        let u = |m: &str| crate::rule::Use {
            node: None,
            harness: "claude-code".into(),
            model: Some(m.into()),
            effort: None,
        };
        let env = tier_env(Some(&u("openrouter/deepseek/deepseek-v4-flash")));
        assert_eq!(env.len(), 4);
        assert!(env.iter().all(|(_, v)| v == "deepseek/deepseek-v4-flash"));
        assert!(env.contains(&(
            "CLAUDE_CODE_SUBAGENT_MODEL",
            "deepseek/deepseek-v4-flash".into()
        )));
        // A row tier model keeps the row's mapping ([1m] included).
        assert!(tier_env(Some(&u("deepseek/deepseek-flash"))).is_empty());
        // No provider, another harness, or no rule: nothing.
        assert!(tier_env(Some(&u("opus"))).is_empty());
        let mut oc = u("openrouter/deepseek/deepseek-v4-flash");
        oc.harness = "opencode".into();
        assert!(tier_env(Some(&oc)).is_empty());
        assert!(tier_env(None).is_empty());
    }

    #[test]
    fn provider_table_logins_accumulate_with_per_provider_health() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let home = dir.join("runtimes/keys-1/home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            dir.join("runtimes/keys-1/runtime.toml"),
            format!(
                "harness = \"keys-test\"\nlogin_dir = \"{}\"\n",
                home.display()
            ),
        )
        .unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.kt]\ncmd = [\"keys-test\"]\nharness = \"keys-test\"\n",
            dir.join("runtimes").display()
        ))
        .unwrap();
        let (base, seen) = crate::provider::tests::mock("ak-good-key-1");
        let mut reg = Registry::load(&cfg).unwrap().with_key_check_base(&base);
        let rt = reg.get("keys-1").unwrap().clone();
        assert_eq!(rt.health.state, OK, "no probe command: trusted until a key");
        let e = rt
            .login(&cfg, "api_key", None, "ak-good-key-1")
            .unwrap_err();
        assert!(
            e.to_string()
                .contains("logs in per provider: name one (acme, acme2)"),
            "{e}"
        );

        rt.login(&cfg, "api_key", Some("acme"), "ak-first-key")
            .unwrap();
        rt.login(&cfg, "api_key", Some("acme2"), "acme2-bad-key")
            .unwrap();
        rt.login(&cfg, "api_key", Some("acme"), "ak-good-key-1")
            .unwrap();
        assert_eq!(rt.providers(), ["acme", "acme2"]);
        let (set, remove) = rt.env();
        assert!(remove.is_empty(), "{remove:?}");
        for (k, v) in [
            ("XDG_CONFIG_HOME", home.join("config").display().to_string()),
            ("XDG_DATA_HOME", home.join("data").display().to_string()),
            ("ACME_API_KEY", "ak-good-key-1".into()),
            ("ACME2_API_KEY", "acme2-bad-key".into()),
        ] {
            assert!(set.contains(&(k, v.clone())), "{k}={v} in {set:?}");
        }

        // One key works: the runtime works, and each provider has its state.
        reg.check_now("keys-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_OK, "{alerts:?}");
        let mut paths: Vec<String> = seen
            .try_iter()
            .map(|h| h.lines().next().unwrap().to_string())
            .collect();
        paths.sort();
        assert_eq!(paths, ["GET /key HTTP/1.1", "GET /v1/models HTTP/1.1"]);
        let states = &reg.get("keys-1").unwrap().health.providers;
        assert_eq!(states.get("acme").map(String::as_str), Some(OK));
        assert_eq!(states.get("acme2").map(String::as_str), Some(NEEDS_LOGIN));
        let hb = reg.heartbeat(|_| 0, 0);
        assert_eq!(
            hb["list"][0]["providers"],
            json!([{"id": "acme", "state": "ok"},
                {"id": "acme2", "state": "needs_login"}])
        );
        // Persisted with the runtime's health; an older file without it loads.
        let saved: Health =
            serde_json::from_slice(&std::fs::read(dir.join("runtimes/keys-1/state.json")).unwrap())
                .unwrap();
        assert_eq!(saved.providers.len(), 2);
        let old: Health = serde_json::from_str(r#"{"state":"ok"}"#).unwrap();
        assert!(old.providers.is_empty());

        // No working key: the check fails, naming each provider, no key.
        rt.login(&cfg, "api_key", Some("acme"), "ak-revoked-1")
            .unwrap();
        reg.check_now("keys-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_FAILED, "{alerts:?}");
        let m = &alerts[0].message;
        assert!(m.starts_with("Acme: wrong API key (HTTP 401)"), "{m}");
        assert!(m.contains("; Acme Two: wrong API key (HTTP 401)"), "{m}");
        assert!(!m.contains("revoked") && !m.contains("bad-key"), "{m}");
    }

    /// An OpenCode runtime from Add: its own XDG directories, a config axe
    /// writes from its keys (never a key in it), and a card per key login
    /// about that key: a new provider's key that fails its first check is
    /// dropped (nothing was added), and on a runtime with no other key the
    /// runtime goes too.
    #[test]
    fn an_opencode_runtime_writes_its_config_and_drops_a_failed_new_key() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let (base, _seen) = crate::provider::tests::mock("good-deepseek-key-123456");
        let mut reg = reg.with_key_check_base(&base);
        assert_eq!(reg.create(&cfg, "opencode").unwrap(), "opencode-1");
        let home = tmp.path().join("runtimes/opencode-1/home");
        let config = home.join("config/opencode/opencode.json");
        let read =
            || -> Value { serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap() };
        assert_eq!(read()["update"], "disable");
        assert!(read().get("model").is_none(), "no provider yet");
        let rt = reg.get("opencode-1").unwrap().clone();
        assert_eq!(rt.agent, "opencode");
        let (set, remove) = rt.env();
        assert!(remove.is_empty());
        for (var, sub) in [
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_CACHE_HOME", "cache"),
        ] {
            assert!(
                set.contains(&(var, home.join(sub).display().to_string())),
                "{var}"
            );
            assert!(home.join(sub).is_dir(), "{sub}");
        }
        assert!(std::fs::read_dir(&home).unwrap().all(|e| !e
            .unwrap()
            .file_type()
            .unwrap()
            .is_symlink()));

        // The first key: the config names its provider's default model.
        rt.login(
            &cfg,
            "api_key",
            Some("deepseek"),
            "good-deepseek-key-123456",
        )
        .unwrap();
        assert_eq!(read()["model"], "deepseek/deepseek-flash");
        assert!(!std::fs::read_to_string(&config)
            .unwrap()
            .contains("good-deepseek"));
        reg.check_login("opencode-1", Some("deepseek"));
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_OK, "{alerts:?}");
        assert_eq!(alerts[0].provider.as_deref(), Some("deepseek"));
        assert_eq!(reg.get("opencode-1").unwrap().state(unix_now()), OK);

        // Add provider with a wrong key: dropped, the runtime keeps working.
        let bad = format!("sk-or-v1-{}", "0".repeat(64));
        rt.login(&cfg, "api_key", Some("openrouter"), &bad).unwrap();
        assert_eq!(rt.providers(), ["deepseek", "openrouter"]);
        reg.check_login("opencode-1", Some("openrouter"));
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_FAILED, "{alerts:?}");
        assert_eq!(alerts[0].provider.as_deref(), Some("openrouter"));
        assert!(alerts[0]
            .message
            .starts_with("OpenRouter: wrong API key (HTTP 401)"));
        assert!(!alerts[0].message.contains(&bad));
        let rt = reg.get("opencode-1").unwrap();
        assert_eq!(rt.state(unix_now()), OK);
        assert_eq!(rt.providers(), ["deepseek"]);
        assert!(!rt.health.providers.contains_key("openrouter"));
        assert_eq!(read()["model"], "deepseek/deepseek-flash");

        // A first key that fails: Add made nothing.
        assert_eq!(reg.create(&cfg, "opencode").unwrap(), "opencode-2");
        let two = reg.get("opencode-2").unwrap().clone();
        two.login(&cfg, "api_key", Some("deepseek"), "wrong-deepseek-key-1234")
            .unwrap();
        reg.check_login("opencode-2", Some("deepseek"));
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (LOGIN_FAILED, REMOVED),
            "{alerts:?}"
        );
        assert_eq!(alerts[0].provider.as_deref(), Some("deepseek"));
        assert!(reg.get("opencode-2").is_none());
        assert!(!tmp.path().join("runtimes/opencode-2").exists());
        // Who waits for it still learns why, until the name is used again.
        let failed = |reg: &Registry| {
            view(&json!({"runtimes": reg.heartbeat(|_| 0, unix_now())}))["failed_logins"].clone()
        };
        let why = failed(&reg)["opencode-2"].clone();
        assert_eq!(why["class"], LOGIN_FAILED);
        assert_eq!(why["message"], alerts[0].message);
        assert!(why["at"].as_i64().is_some());
        assert_eq!(reg.create(&cfg, "opencode").unwrap(), "opencode-2");
        assert!(failed(&reg)["opencode-2"].is_null());
        reg.remove("opencode-2", 0).unwrap();

        // A restart rewrites the config of the version that loads it.
        std::fs::write(&config, "{}").unwrap();
        let reg = Registry::load(&cfg).unwrap();
        assert!(reg.get("opencode-1").is_some());
        assert_eq!(read()["model"], "deepseek/deepseek-flash");

        // A run whose rule names a model declares it beside the row's
        // default; the config's default stays the row's, nothing stored.
        let rt = reg.get("opencode-1").unwrap();
        let rule = |m: &str| crate::rule::Use {
            node: None,
            harness: "opencode".into(),
            model: Some(m.into()),
            effort: None,
        };
        rt.write_config_for(Some(&rule("deepseek/deepseek-v4-pro")))
            .unwrap();
        assert_eq!(read()["model"], "deepseek/deepseek-flash");
        assert_eq!(
            read()["provider"]["deepseek"],
            serde_json::json!({"models": {"deepseek-flash": {}, "deepseek-v4-pro": {}}})
        );
        // A model on a provider it holds no key for declares nothing.
        rt.write_config_for(Some(&rule("openrouter/openai/gpt-6.2-sol")))
            .unwrap();
        assert!(read()["provider"].get("openrouter").is_none());
        let state =
            std::fs::read_to_string(tmp.path().join("runtimes/opencode-1/state.json")).unwrap();
        assert!(!state.contains("models"), "{state}");
    }

    /// A `state.json` from a version that stored a picked model per
    /// provider (`models`, axe#281) still loads; the field is dropped.
    #[test]
    fn a_stored_model_pick_is_ignored() {
        let h: Health = serde_json::from_str(
            r#"{"state":"ok","providers":{"openrouter":"ok"},"models":{"openrouter":"openai/gpt-6.2-sol"}}"#,
        )
        .unwrap();
        assert_eq!(h.state, OK);
        assert!(!serde_json::to_string(&h).unwrap().contains("models"));
    }

    /// `Other…` has no default model: its config declares the provider
    /// only before a run whose rule names its model.
    #[test]
    fn other_is_declared_with_the_model_a_rule_names() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let mut reg = reg;
        assert_eq!(reg.create(&cfg, "opencode").unwrap(), "opencode-1");
        let rt = reg.get("opencode-1").unwrap().clone();
        rt.set_base_url(crate::provider::OTHER, "https://llm.example.test/v1")
            .unwrap();
        rt.login(&cfg, "api_key", Some(crate::provider::OTHER), "k-123")
            .unwrap();
        assert_eq!(rt.providers(), [crate::provider::OTHER]);
        let config = tmp
            .path()
            .join("runtimes/opencode-1/home/config/opencode/opencode.json");
        let read =
            || -> Value { serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap() };
        assert!(read().get("model").is_none(), "{}", read());
        assert!(read().get("provider").is_none(), "{}", read());
        let with = crate::rule::Use {
            node: None,
            harness: "opencode".into(),
            model: Some("other/qwen2.5-coder".into()),
            effort: None,
        };
        let held = rt.held(Some(&with));
        assert_eq!(held[0].models, ["qwen2.5-coder"]);
        rt.write_config_for(Some(&with)).unwrap();
        assert_eq!(read()["model"], "other/qwen2.5-coder");
        assert_eq!(
            read()["provider"]["other"]["models"],
            serde_json::json!({"qwen2.5-coder": {}})
        );
        assert_eq!(
            read()["provider"]["other"]["options"]["baseURL"],
            "https://llm.example.test/v1"
        );
    }

    /// A Pi runtime from Add: its own agent directory with the settings axe
    /// writes from its keys (provider and model, never a key), keys in the
    /// environment, and the same per-provider logins as OpenCode.
    #[test]
    fn a_pi_runtime_writes_its_settings_from_its_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, reg) = registry(tmp.path());
        let (base, _seen) = crate::provider::tests::mock("good-deepseek-key-123456");
        let mut reg = reg.with_key_check_base(&base);
        assert_eq!(reg.create(&cfg, "pi").unwrap(), "pi-1");
        let home = tmp.path().join("runtimes/pi-1/home");
        let settings = home.join("agent/settings.json");
        let read =
            || -> Value { serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap() };
        assert!(read().get("defaultProvider").is_none(), "no provider yet");
        let rt = reg.get("pi-1").unwrap().clone();
        assert_eq!(rt.agent, "pi");
        let (set, remove) = rt.env();
        assert!(remove.is_empty());
        assert!(set.contains(&(
            "PI_CODING_AGENT_DIR",
            home.join("agent").display().to_string()
        )));

        rt.login(
            &cfg,
            "api_key",
            Some("deepseek"),
            "good-deepseek-key-123456",
        )
        .unwrap();
        assert_eq!(
            (
                read()["defaultProvider"].as_str(),
                read()["defaultModel"].as_str()
            ),
            (Some("deepseek"), Some("deepseek-flash"))
        );
        assert!(!std::fs::read_to_string(&settings)
            .unwrap()
            .contains("good-deepseek"));
        reg.check_login("pi-1", Some("deepseek"));
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_OK, "{alerts:?}");
        let rt = reg.get("pi-1").unwrap().clone();
        assert_eq!(rt.state(unix_now()), OK);
        let (set, _) = rt.env();
        assert!(set.contains(&("DEEPSEEK_API_KEY", "good-deepseek-key-123456".into())));
        assert_eq!(rt.login_root(), Some(home.clone()));
    }

    /// Nearly out (owner msg #6148): a weekly quota at or above 80% sends
    /// one card per runtime per quota window; a new window re-arms it.
    #[test]
    fn nearly_out_is_one_card_per_runtime_per_week_window() {
        let week = |used: f64, window: i64| json!({"status":"allowed","window":"seven_day","utilization":used,"resets_at":window});
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("runtimes/claude-1");
        let (cfg, _) = registry(tmp.path());
        std::fs::write(dir.join("state.json"), r#"{"state":"ok"}"#).unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        let w1 = 1_800_000_000;
        // 79%: no card.
        assert_eq!(reg.set_quota("claude-1", week(0.79, w1)), None);
        // 80%: the card, with the report it is about.
        let a = reg
            .set_quota("claude-1", week(0.8, w1))
            .expect("a card at 80%");
        assert_eq!(
            (a.class.as_str(), a.state.as_str(), a.until),
            (NEARLY_OUT, OK, Some(w1))
        );
        assert_eq!(a.to_json()["quota"]["utilization"], 0.8);
        // A second report in the same window: no second card.
        assert_eq!(reg.set_quota("claude-1", week(0.86, w1)), None);
        assert_eq!(reg.set_quota("claude-1", week(0.95, w1)), None);
        // A five-hour window never counts.
        let five = json!({"window":"five_hour","utilization":0.99,"resets_at":w1 + 7});
        assert_eq!(reg.set_quota("claude-1", five), None);
        assert_eq!(
            reg.get("claude-1").unwrap().health.quota.as_ref().unwrap()["window"],
            "five_hour"
        );
        // A new window re-arms it: low first, then 80% again.
        let w2 = w1 + 7 * 86_400;
        assert_eq!(reg.set_quota("claude-1", week(0.1, w2)), None);
        let a = reg
            .set_quota("claude-1", week(0.81, w2))
            .expect("a card in the new window");
        assert_eq!(a.until, Some(w2));
        // A runtime that is not working gets its own card, not this one.
        let quota = Failure {
            class: QUOTA_EXHAUSTED,
            status: Some(429),
            message: "limit".into(),
            retry_at: Some(unix_now() + 3600),
        };
        let now = unix_now();
        reg.mark("claude-1", &quota, 60, now, now);
        assert_eq!(reg.set_quota("claude-1", week(0.9, w2 + 1)), None);
        // The pure rule, as the unit it is.
        assert_eq!(nearly_out_window(&week(0.79, w1), None), None);
        assert_eq!(nearly_out_window(&week(0.8, w1), None), Some(w1));
        assert_eq!(nearly_out_window(&week(0.8, w1), Some(w1)), None);
        assert_eq!(nearly_out_window(&week(0.8, w2), Some(w1)), Some(w2));
    }

    /// A rejected quota report with a future reset limits a working runtime
    /// until that reset at the next tick, before any run fails on it (task
    /// 3126): one limited card, then ok again once the reset passes. An
    /// allowed or past report leaves it ok; a retry outranks the report.
    #[test]
    fn a_rejected_quota_report_limits_the_runtime_until_its_reset() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("runtimes/claude-1");
        let (cfg, _) = registry(tmp.path());
        let now = unix_now();
        let reset = now + 2 * 86_400;
        let report = |status: &str, at: i64| json!({"status": status, "window": "seven_day", "utilization": 1.0, "resets_at": at});
        // As a pilot's state.json had it: ok, with a rejected report.
        let state = json!({"state": "ok", "quota": report("rejected", reset)});
        std::fs::write(dir.join("state.json"), state.to_string()).unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        assert_eq!(reg.get("claude-1").unwrap().state(now), OK);
        let alerts = reg.tick(now);
        let a = alerts
            .iter()
            .find(|a| a.runtime == "claude-1")
            .expect("a limited card");
        assert_eq!(
            (a.state.as_str(), a.class.as_str(), a.until),
            (LIMITED, QUOTA_EXHAUSTED, Some(reset))
        );
        assert!(a.message.contains("seven_day"), "{}", a.message);
        let rt = reg.get("claude-1").unwrap();
        assert_eq!((rt.state(now), rt.health.until), (LIMITED, Some(reset)));
        assert!(!rt.healthy(now));
        let hb = reg.heartbeat(|_| 0, now);
        let listed = hb["list"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == "claude-1")
            .unwrap();
        assert_eq!(
            (&listed["state"], &listed["until"]),
            (&json!(LIMITED), &json!(reset))
        );
        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("state.json")).unwrap())
                .unwrap();
        assert_eq!(
            (&saved["state"], &saved["until"]),
            (&json!(LIMITED), &json!(reset))
        );
        // Once the card went out, no second one while it holds.
        reg.alerted("claude-1", LIMITED);
        assert!(reg.tick(now + 60).iter().all(|a| a.runtime != "claude-1"));
        // The reset passes: ok again, and the stale report holds nothing.
        reg.tick(reset);
        assert_eq!(reg.get("claude-1").unwrap().state(reset), OK);
        reg.tick(reset + 1);
        assert_eq!(reg.get("claude-1").unwrap().state(reset + 1), OK);
        // An allowed report never limits it; a rejected one in milliseconds does.
        reg.set_quota("claude-1", report("allowed", now + 86_400));
        reg.tick(now);
        assert_eq!(reg.get("claude-1").unwrap().state(now), OK);
        assert_eq!(
            reg.set_quota("claude-1", report("rejected", reset * 1000)),
            None,
            "no nearly-out card for a rejected report"
        );
        reg.tick(now);
        assert_eq!(reg.get("claude-1").unwrap().health.until, Some(reset));
        // The owner's retry clears it, and the report does not limit it again.
        reg.retry("claude-1").unwrap();
        reg.tick(now);
        assert_eq!(reg.get("claude-1").unwrap().state(now), OK);
        // The pure rule.
        assert_eq!(quota_hold(&report("rejected", reset), now), Some(reset));
        assert_eq!(quota_hold(&report("rejected", now), now), None);
        assert_eq!(quota_hold(&report("allowed", reset), now), None);
        assert_eq!(quota_hold(&json!({"status": "rejected"}), now), None);
    }

    /// `retry` forces a limited or degraded runtime back to ok, in memory and
    /// in `state.json`, ahead of its end time; it refuses a runtime that needs
    /// a login and leaves an ok one alone.
    #[test]
    fn retry_clears_a_limit_before_its_end() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, _) = registry(tmp.path());
        let mut reg = Registry::load(&cfg).unwrap();
        let now = unix_now();
        let quota = Failure {
            class: QUOTA_EXHAUSTED,
            status: Some(429),
            message: "quota exhausted".into(),
            retry_at: None,
        };
        reg.mark("codex-1", &quota, 60, now, now);
        let rt = reg.get("codex-1").unwrap();
        assert_eq!(rt.health.state, LIMITED);
        assert!(!rt.healthy(now), "limited for an hour");

        let note = reg.retry("codex-1").unwrap();
        assert!(note.contains("limited to ok"), "{note}");
        let rt = reg.get("codex-1").unwrap();
        assert!(rt.healthy(now));
        assert_eq!((rt.health.until, rt.health.alerted.clone()), (None, None));
        let saved =
            std::fs::read_to_string(tmp.path().join("runtimes/codex-1/state.json")).unwrap();
        let saved: Value = serde_json::from_str(&saved).unwrap();
        assert_eq!(saved["state"], OK, "{saved}");
        assert!(saved.get("until").is_none(), "{saved}");
        // The last failure stays on record.
        assert_eq!(saved["last_failure"]["class"], QUOTA_EXHAUSTED);

        // Degraded clears the same way; an ok runtime is left alone.
        reg.mark(
            "codex-1",
            &Failure {
                class: PROVIDER_UNAVAILABLE,
                status: Some(503),
                message: "down".into(),
                retry_at: None,
            },
            600,
            now,
            now,
        );
        assert_eq!(reg.get("codex-1").unwrap().health.state, DEGRADED);
        assert!(reg.retry("codex-1").unwrap().contains("degraded to ok"));
        assert!(reg.retry("codex-1").unwrap().contains("already ok"));

        // Needs a login: a retry cannot fix it.
        let expired = Failure {
            class: AUTH_INVALID,
            status: None,
            message: "expired".into(),
            retry_at: None,
        };
        reg.mark("claude-1", &expired, 60, now, now);
        let err = reg.retry("claude-1").unwrap_err().to_string();
        assert!(err.contains("needs a login"), "{err}");
        assert_eq!(reg.get("claude-1").unwrap().health.state, NEEDS_LOGIN);
        assert!(reg.retry("nope-1").is_err());
    }

    #[test]
    fn a_login_failure_from_a_run_older_than_the_confirmed_login_is_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, _) = registry(tmp.path());
        let dir = tmp.path().join("runtimes/claude-1");
        std::fs::write(
            dir.join("runtime.toml"),
            "harness = \"claude-code\"\nprobe = [\"sh\", \"-c\", \
             \"[ \\\"$CLAUDE_CODE_OAUTH_TOKEN\\\" = sk-ant-oat01-goodxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ]\"]\n",
        )
        .unwrap();
        // It was ok (checked before).
        std::fs::write(dir.join("state.json"), r#"{"state":"ok"}"#).unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        let expired = Failure {
            class: AUTH_INVALID,
            status: None,
            message: "this login reached its time limit".into(),
            retry_at: None,
        };

        // A run started on the old login fails: needs a login.
        let t0 = unix_now() - 600;
        assert!(reg.mark("claude-1", &expired, 60, t0 + 10, t0).is_some());
        assert_eq!(reg.get("claude-1").unwrap().health.state, NEEDS_LOGIN);

        // The new login is stored and its check passes: ok, login confirmed.
        let before_login = unix_now() - 1;
        let rt = reg.get("claude-1").unwrap().clone();
        rt.login(&cfg, "token", None, "sk-ant-oat01-goodxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
        reg.check_now("claude-1");
        collect(&mut reg, |_, a| !a.is_empty());
        let health = &reg.get("claude-1").unwrap().health;
        assert_eq!(health.state, OK);
        let login_at = health
            .login_at
            .expect("the passing check confirms the login");
        assert!(login_at > before_login);
        let saved: Health =
            serde_json::from_slice(&std::fs::read(dir.join("state.json")).unwrap()).unwrap();
        assert_eq!(saved.login_at, Some(login_at));

        // A run spawned before the login ends later with the old credential's
        // failure: the runtime stays ok, no card, no recorded failure.
        let alert = reg.mark("claude-1", &expired, 60, login_at + 180, before_login);
        assert!(alert.is_none(), "{alert:?}");
        let health = &reg.get("claude-1").unwrap().health;
        assert_eq!(health.state, OK);
        assert_eq!(
            health.last_failure.as_ref().map(|f| f.at),
            Some(t0 + 10),
            "the stale failure is not recorded"
        );
        // Other classes from an older run still count (the quota is the account's).
        let quota = Failure {
            class: QUOTA_EXHAUSTED,
            status: Some(429),
            message: "limit".into(),
            retry_at: None,
        };
        assert!(reg
            .mark("claude-1", &quota, 60, login_at + 190, before_login)
            .is_some());
        reg.tick(login_at + 190 + LIMITED_DEFAULT_SECONDS);

        // A run started on the new login that fails still marks the runtime.
        assert!(reg
            .mark("claude-1", &expired, 60, login_at + 200, login_at)
            .is_some());
        assert_eq!(reg.get("claude-1").unwrap().health.state, NEEDS_LOGIN);
    }

    #[test]
    fn display_names_are_local_and_leave_runtime_selection_and_health_alone() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let (cfg, mut west) = registry(a.path());
        let (_, mut east) = registry(b.path());
        let id = "claude-1";
        let before = west.get(id).unwrap().clone();
        let label = "Claude someone@example.com";
        west.set_display_name(id, label).unwrap();
        east.set_display_name(id, "East").unwrap();
        let mut west = Registry::load(&cfg).unwrap();
        assert_eq!(west.get(id).unwrap().display_name.as_deref(), Some(label));
        assert_eq!(east.get(id).unwrap().display_name.as_deref(), Some("East"));
        assert_eq!(west.get(id).unwrap().health, before.health);
        assert_eq!(west.get(id).unwrap().env(), before.env());
        assert!(west.resolve(label).is_none());
        let legacy = west.heartbeat_for(|_| 2, 1, 5);
        assert!(legacy.get("display_names").is_none());
        assert!(legacy["list"][0].get("display_name").is_none());
        let report = west.heartbeat(|_| 2, 1);
        assert_eq!(report["display_names"], true);
        let list = report["list"].as_array().unwrap();
        assert_eq!(resolve_listed(list, id).unwrap()["display_name"], label);
        assert_eq!(resolve_listed(list, id).unwrap()["in_use"], 2);
        assert!(resolve_listed(list, label).is_none());
        let rule = crate::rule::Use::rule_entry(id);
        assert!(rule.targets(&west.get(id).unwrap().name, "claude-code"));
        assert!(!rule.targets(label, "claude-code"));
        for bad in [
            "  ",
            "a\nb",
            "a\r",
            "a\t",
            "\x1b[0m",
            "\u{2028}",
            "a\u{2029}b",
            "a\u{202e}",
            &"a".repeat(81),
        ] {
            assert!(west.set_display_name(id, bad).is_err());
            assert_eq!(west.get(id).unwrap().display_name.as_deref(), Some(label));
        }
        west.set_display_name(id, &"名".repeat(80)).unwrap();
        assert!(west.set_display_name("missing", "X").is_err());
        west.set_display_name(id, "").unwrap();
        west.set_display_name(id, "").unwrap();
        assert!(Registry::load(&cfg)
            .unwrap()
            .get(id)
            .unwrap()
            .display_name
            .is_none());
    }

    #[test]
    fn runtimes_added_and_removed_persist_with_their_own_logins() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let dir = tmp.path().join("runtimes");

        // A second and a third Claude: next free names, each its own login.
        assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-2");
        // One login at a time: Add again while claude-2 waits for its first
        // login reuses it.
        assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-2");
        reg.get_mut("claude-2").unwrap().health.login_at = Some(1);
        assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-3");
        assert_eq!(reg.create(&cfg, "codex").unwrap(), "codex-2");
        assert!(reg.create(&cfg, "gemini").is_err());
        let names = |r: &Registry| {
            r.runtimes
                .iter()
                .map(|r| r.name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(&reg),
            ["claude-1", "claude-2", "claude-3", "codex-1", "codex-2"]
        );
        let two = reg.get("claude-2").unwrap();
        assert_eq!((two.agent.as_str(), two.state(0)), ("claude", NEEDS_LOGIN));
        // No card for a runtime the owner just added.
        assert_eq!(two.health.alerted.as_deref(), Some(NEEDS_LOGIN));
        let home = dir.join("claude-2/home");
        assert_eq!(
            two.env().0,
            vec![
                ("DISABLE_AUTOUPDATER", "1".to_string()),
                ("CLAUDE_CONFIG_DIR", home.display().to_string())
            ]
        );
        assert_eq!(
            std::fs::metadata(&home).unwrap().permissions().mode() & 0o777,
            0o700
        );
        // It shares the owner's instructions, never the default login.
        assert_eq!(
            std::fs::read_link(home.join("CLAUDE.md")).unwrap(),
            expand_tilde("~/.claude").join("CLAUDE.md")
        );
        assert!(std::fs::symlink_metadata(home.join(".credentials.json")).is_err());
        // Its login goes to its own folder.
        two.login(&cfg, "token", None, "sk-ant-oat01-oat-twoxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
        assert!(dir.join("claude-2/login/CLAUDE_CODE_OAUTH_TOKEN").is_file());

        // A restart loads the same runtimes, with their state.
        let mut reg = Registry::load(&cfg).unwrap();
        assert_eq!(
            names(&reg),
            ["claude-1", "claude-2", "claude-3", "codex-1", "codex-2"]
        );
        assert_eq!(reg.get("claude-3").unwrap().health.state, NEEDS_LOGIN);

        // Removal is refused while it has live runs, and works when idle.
        let e = reg.remove("claude-2", 1).unwrap_err().to_string();
        assert!(e.contains("has 1 live run"), "{e}");
        assert!(dir.join("claude-2/runtime.toml").is_file());
        let note = reg.remove("claude-2", 0).unwrap();
        assert!(note.contains("deleted with it"), "{note}");
        assert!(!dir.join("claude-2").exists());
        assert!(reg.remove("claude-2", 0).is_err());
        // Its links went with it, not what they point at.
        let codex_two = dir.join("codex-2/home");
        let target = std::fs::read_link(codex_two.join("AGENTS.md")).unwrap();
        assert_eq!(target, expand_tilde("~/.codex").join("AGENTS.md"));
        // A runtime on the CLI's default login leaves that login in place.
        let note = reg.remove("claude-1", 0).unwrap();
        assert!(
            note.contains("default login (~/.claude) was left in place"),
            "{note}"
        );
        // A login directory outside the registry is kept.
        let note = reg.remove("codex-1", 0).unwrap();
        assert!(
            note.contains("outside the registry was left in place"),
            "{note}"
        );
        assert!(tmp.path().join("codex-home").is_dir());
        // The next add reuses claude-3, still waiting for its first login.
        assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-3");
        let reg = Registry::load(&cfg).unwrap();
        assert_eq!(names(&reg), ["claude-3", "codex-2"]);
    }

    /// A node runs only its registry: none on disk is no runtime, never one
    /// per agent on the default login. A plain command (no harness) is a
    /// runtime only when the registry names it, with no login or probe.
    #[test]
    fn the_registry_is_the_only_source_of_runtimes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("runtimes");
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = {:?}\n[agents.claude]\ncmd = [\"claude\"]\n\
             [agents.stub]\ncmd = [\"true\"]\nsession = \"none\"\n",
            dir.to_str().unwrap()
        ))
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        assert!(reg.runtimes.is_empty());
        assert!(!reg.any_healthy(0));
        // The first add makes the directory.
        assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-1");
        std::fs::create_dir_all(dir.join("stub")).unwrap();
        std::fs::write(dir.join("stub/runtime.toml"), "agent = \"stub\"\n").unwrap();
        let reg = Registry::load(&cfg).unwrap();
        let names: Vec<&str> = reg.runtimes.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, ["claude-1", "stub"]);
        let stub = reg.get("stub").unwrap();
        assert_eq!((stub.harness.as_str(), stub.agent.as_str()), ("", "stub"));
        assert!(stub.healthy(0) && stub.probe.is_empty());
        // A harness the agent does not drive, or neither key, is refused.
        std::fs::write(
            dir.join("stub/runtime.toml"),
            "agent = \"stub\"\nharness = \"codex\"\n",
        )
        .unwrap();
        assert!(Registry::load(&cfg).is_err());
        std::fs::write(dir.join("stub/runtime.toml"), "plan = \"x\"\n").unwrap();
        assert!(Registry::load(&cfg).is_err());
        // Omitted, the directory is `runtimes` next to the config file.
        assert_eq!(
            Config::parse("").unwrap().runtimes.path(),
            crate::config::default_path()
                .unwrap()
                .with_file_name("runtimes")
        );
    }

    /// Adds codex-2 as /runtimes Add does, with `probe` as its login check.
    fn add_codex(cfg: &Config, reg: &mut Registry, probe: &str) -> Registry {
        assert_eq!(reg.create(cfg, "codex").unwrap(), "codex-2");
        let toml = cfg_dir(cfg).join("codex-2/runtime.toml");
        let mut text = std::fs::read_to_string(&toml).unwrap();
        text.push_str(&format!("probe = {probe}\n"));
        std::fs::write(&toml, text).unwrap();
        Registry::load(cfg).unwrap()
    }

    fn cfg_dir(cfg: &Config) -> PathBuf {
        cfg.runtimes.path()
    }

    #[test]
    fn a_runtime_never_logged_in_is_reported_so_until_a_login_or_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(&cfg, &mut reg, "[\"false\"]");
        let never = |reg: &Registry| {
            reg.heartbeat(|_| 0, 0)["list"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["name"] == "codex-2")
                .unwrap()["never_logged_in"]
                .clone()
        };
        assert_eq!(never(&reg), true);
        // A run that failed on a login is a lost login, not a new one.
        let f = Failure {
            class: AUTH_INVALID,
            status: None,
            message: "expired".into(),
            retry_at: None,
        };
        reg.mark("codex-2", &f, 60, unix_now(), unix_now());
        assert_eq!(never(&reg), false);
    }

    #[test]
    fn an_added_runtime_whose_first_login_fails_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(
            &cfg,
            &mut reg,
            "[\"sh\", \"-c\", \"echo Not logged in; exit 1\"]",
        );
        reg.check_now("codex-2");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (LOGIN_FAILED, REMOVED)
        );
        assert!(alerts[0].message.contains("Not logged in"), "{alerts:?}");
        assert!(reg.get("codex-2").is_none());
        assert!(!cfg_dir(&cfg).join("codex-2").exists());
        // A runtime that was not added by /runtimes is never removed so.
        let tmp = tempfile::tempdir().unwrap();
        let (_, mut reg) = registry(tmp.path());
        reg.check_now("codex-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].state, NEEDS_LOGIN, "{alerts:?}");
        assert!(reg.get("codex-1").is_some());
    }

    #[test]
    fn an_added_runtime_left_without_a_login_is_removed_after_the_wait() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(&cfg, &mut reg, "[\"false\"]");
        let added = reg.get("codex-2").unwrap().health.added_at.unwrap();
        // No login started: it waits a login form's life, not the longest.
        assert!(reg.tick(added + ADD_START_WAIT - 1).is_empty());
        assert!(reg.get("codex-2").is_some());
        // It survives a node restart with its deadline.
        let mut reg = Registry::load(&cfg).unwrap();
        let alerts = reg.tick(added + ADD_START_WAIT);
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (ADD_REMOVED, REMOVED)
        );
        assert!(reg.get("codex-2").is_none());
        assert!(!cfg_dir(&cfg).join("codex-2").exists());

        // Once logged in it stays, however long ago it was added.
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(&cfg, &mut reg, "[\"true\"]");
        reg.check_now("codex-2");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_OK);
        let h = &reg.get("codex-2").unwrap().health;
        assert_eq!((h.state.as_str(), h.added_at), (OK, None));
        assert!(reg.tick(unix_now() + 10 * ADD_LOGIN_WAIT).is_empty());
        assert!(reg.get("codex-2").is_some());
    }

    #[test]
    fn an_added_runtime_waits_for_the_login_started_on_it_then_goes() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(&cfg, &mut reg, "[\"false\"]");
        let added = reg.get("codex-2").unwrap().health.added_at.unwrap();
        // A web login that can run for an hour: kept until it ends.
        let until = added + crate::sealed::MAX_TTL;
        reg.login_started("codex-2", until);
        // A later form expiring sooner does not cut that wait short.
        reg.login_started("codex-2", added + 60);
        let mut reg = Registry::load(&cfg).unwrap();
        assert!(reg.tick(added + ADD_START_WAIT).is_empty());
        assert!(reg.tick(until + LOGIN_MARGIN - 1).is_empty());
        // Its form expired with no login: removed, with a card.
        let alerts = reg.tick(until + LOGIN_MARGIN);
        assert_eq!(
            (alerts.len(), alerts[0].class.as_str()),
            (1, ADD_REMOVED),
            "{alerts:?}"
        );
        assert!(reg.get("codex-2").is_none());
        assert!(!cfg_dir(&cfg).join("codex-2").exists());

        // A runtime that is not waiting for its first login has no deadline.
        let tmp = tempfile::tempdir().unwrap();
        let (_, mut reg) = registry(tmp.path());
        reg.login_started("codex-1", 0);
        assert_eq!(reg.get("codex-1").unwrap().health.login_by, None);
    }

    #[test]
    fn cancelling_an_add_removes_only_a_runtime_still_waiting_for_its_login() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, mut reg) = registry(tmp.path());
        let mut reg = add_codex(&cfg, &mut reg, "[\"true\"]");
        reg.cancel_add("codex-2", 0).unwrap();
        assert!(reg.get("codex-2").is_none());
        assert!(!cfg_dir(&cfg).join("codex-2").exists());
        // Its login passed first: Cancel keeps it.
        let mut reg = add_codex(&cfg, &mut reg, "[\"true\"]");
        reg.check_now("codex-2");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_OK);
        let err = reg.cancel_add("codex-2", 0).unwrap_err().to_string();
        assert!(err.contains("not waiting for its first login"), "{err}");
        assert!(reg.get("codex-2").is_some());
        assert!(reg.cancel_add("codex-1", 0).is_err());
        assert!(reg.cancel_add("nope", 0).is_err());
    }

    #[test]
    fn a_runtime_never_checked_needs_its_login_probe_first() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, _) = registry(tmp.path());
        let dir = cfg_dir(&cfg);
        // registry() writes no state.json: both wait for their probe, no card.
        let reg = Registry::load(&cfg).unwrap();
        for name in ["claude-1", "codex-1"] {
            let h = &reg.get(name).unwrap().health;
            assert_eq!(
                (h.state.as_str(), h.alerted.as_deref()),
                (NEEDS_LOGIN, Some(NEEDS_LOGIN))
            );
            assert!(!reg.get(name).unwrap().healthy(unix_now()));
        }
        // A runtime with no login check is trusted as before.
        std::fs::write(
            dir.join("codex-1/runtime.toml"),
            "harness = \"codex\"\nprobe = []\n",
        )
        .unwrap();
        let reg = Registry::load(&cfg).unwrap();
        assert_eq!(reg.get("codex-1").unwrap().health.state, OK);
        // A passing probe makes it ok and records the check.
        std::fs::write(
            dir.join("claude-1/runtime.toml"),
            "harness = \"claude-code\"\nprobe = [\"true\"]\n",
        )
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        collect(&mut reg, |r, _| {
            r.get("claude-1").unwrap().health.state == OK
        });
        assert_eq!(reg.get("claude-1").unwrap().health.state, OK);
        let saved: Health =
            serde_json::from_slice(&std::fs::read(dir.join("claude-1/state.json")).unwrap())
                .unwrap();
        assert_eq!(saved.state, OK);
        assert!(saved.login_at.is_some());
    }

    /// The runtimes view resolves a template pin and marks task runtimes as
    /// the node picks: a bare Claude entry or a `claude` pin stays on
    /// Anthropic logins, a `provider/model` entry on that provider's.
    #[test]
    fn listed_uses_follow_provider_logins() {
        let rt = |name: &str, providers: &[&str], healthy: bool| {
            json!({"name": name, "harness": "claude-code", "agent": "claude",
                   "healthy": healthy,
                   "providers": providers.iter().map(|p| json!({"id": p, "state": "ok"})).collect::<Vec<_>>()})
        };
        let list = vec![
            rt("claude-1", &[], false),
            rt("claude-ds", &["deepseek"], true),
        ];
        assert_eq!(resolve_listed(&list, "claude").unwrap()["name"], "claude-1");
        let only_ds = vec![rt("claude-ds", &["deepseek"], true)];
        assert_eq!(
            resolve_listed(&only_ds, "claude").unwrap()["name"],
            "claude-ds"
        );
        let uses = |u: &[&str]| -> Vec<String> {
            let mut v = json!({"runtimes": list.clone()});
            let u: Vec<crate::rule::Use> = u.iter().map(|u| u.parse().unwrap()).collect();
            with_uses(&mut v, &[], &u);
            v["runtimes"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["uses"] == json!(["tasks"]))
                .map(|r| r["name"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(uses(&["claude-code:opus"]), ["claude-1"]);
        assert_eq!(
            uses(&["claude-code:deepseek/deepseek-flash"]),
            ["claude-ds"]
        );
        assert_eq!(
            uses(&["claude-code:deepseek/deepseek-flash", "claude-code"]),
            ["claude-1", "claude-ds"]
        );
        assert!(uses(&["codex"]).is_empty());
    }

    /// The meter comes from the login (store doc
    /// harvis/research/20261201-claude-code-providers.md, section 3.5): a
    /// Claude subscription login shows its week, an API key or a provider
    /// key its spend, a Codex login its window (task 3153); nearly out is the
    /// window's only.
    #[test]
    fn the_meter_follows_the_login() {
        use crate::harness::Meter;
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, _) = registry(tmp.path());
        std::fs::write(
            tmp.path().join("runtimes/claude-1/state.json"),
            r#"{"state":"ok"}"#,
        )
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        let claude = reg.get("claude-1").unwrap().clone();
        assert_eq!(claude.meter(), Meter::Window, "web sign-in");
        assert_eq!(reg.get("codex-1").unwrap().meter(), Meter::Window);
        claude
            .login(
                &cfg,
                "token",
                None,
                &format!("sk-ant-oat01-{}", "a".repeat(95)),
            )
            .unwrap();
        assert_eq!(claude.meter(), Meter::Window, "a setup token is the plan's");
        claude
            .login(
                &cfg,
                "api_key",
                None,
                &format!("sk-ant-api03-{}", "b".repeat(90)),
            )
            .unwrap();
        assert_eq!(claude.meter(), Meter::Spend, "an API key bills per use");
        let hb = reg.heartbeat(|_| 0, unix_now());
        let meters: Vec<&str> = hb["list"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["meter"].as_str().unwrap())
            .collect();
        assert_eq!(meters, ["spend", "window"]);
        assert_eq!(hb["list"][0]["out_of_credit"], false);
        // A week report on a runtime billed per use: kept, but no card.
        let week = json!({"window":"seven_day","utilization":0.95,"resets_at":1_800_000_000});
        assert_eq!(reg.set_quota("claude-1", week), None);
        assert!(reg.get("claude-1").unwrap().health.quota.is_some());
        // A provider-table harness is billed per use, whatever its row says.
        let keys = crate::harness::get("keys-test").unwrap();
        assert_eq!(keys.meter_of(false), Meter::Spend);
        let codex = crate::harness::get("codex").unwrap();
        assert_eq!(codex.meter_of(false), Meter::Window);
        assert_eq!(codex.quota, crate::harness::QuotaSource::CodexRollout);
        assert_eq!(Meter::parse("spend"), Some(Meter::Spend));
        assert_eq!(Meter::parse("?"), None);
    }

    fn out_of_credit(message: &str) -> Failure {
        Failure {
            class: OUT_OF_CREDIT,
            status: Some(402),
            message: message.into(),
            retry_at: None,
        }
    }

    /// Out of credit (HTTP 402, store doc
    /// harvis/research/20261201-open-harness-runtimes.md section 4.2): the
    /// runtime is limited with no end, one card on the first 402, never
    /// lapsing on its own; a passing check (Check on the card) ends it,
    /// and a failing one says it is still out.
    #[test]
    fn out_of_credit_waits_for_a_passing_check() {
        let tmp = tempfile::tempdir().unwrap();
        registry(tmp.path());
        let two = tmp.path().join("runtimes/claude-2");
        std::fs::create_dir_all(two.join("home")).unwrap();
        std::fs::write(
            two.join("runtime.toml"),
            format!(
                "harness = \"claude-code\"\nlogin_dir = \"{}\"\nprobe = [\"true\"]\n",
                two.join("home").display()
            ),
        )
        .unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\n\
             [agents.codex]\ncmd = [\"codex\"]\nsession = \"none\"\nharness = \"codex\"\n",
            tmp.path().join("runtimes").display()
        ))
        .unwrap();
        let mut reg = Registry::load(&cfg).unwrap();
        let now = unix_now();
        // A login probe already in flight can pass even with no credit.
        assert!(reg.probe().is_empty());
        assert!(reg.probes.contains_key("claude-2"));
        let a = reg
            .mark(
                "claude-2",
                &out_of_credit("Insufficient Balance"),
                60,
                now,
                now,
            )
            .expect("a card on the first 402");
        assert_eq!(
            (
                a.state.as_str(),
                a.class.as_str(),
                a.until,
                a.provider.as_deref()
            ),
            (LIMITED, OUT_OF_CREDIT, None, None)
        );
        assert!(a.to_json()["provider"].is_null());
        reg.alerted("claude-2", alert_episode(&a.class, &a.state));
        let alerts = collect(&mut reg, |r, _| !r.probes.contains_key("claude-2"));
        assert!(alerts.is_empty());
        let rt = reg.get("claude-2").unwrap();
        assert!(rt.health.login_at.is_some(), "the login probe passed");
        assert!(rt.out_of_credit());
        assert!(!rt.healthy(now + 30 * 86_400), "no end time: never lapses");
        assert_eq!(
            next_lapse_of([rt], now),
            None,
            "only the owner brings it back"
        );
        // A second 402 in the episode: no second card.
        assert_eq!(
            reg.mark("claude-2", &out_of_credit("again"), 60, now + 5, now + 5),
            None
        );
        // Ticks do not lapse it.
        reg.tick(now + 30 * 86_400);
        let hb = reg.heartbeat(|_| 0, now + 30 * 86_400);
        let two = &hb["list"][1];
        assert_eq!(two["name"], "claude-2");
        assert_eq!(
            (
                &two["state"],
                &two["out_of_credit"],
                &two["healthy"],
                &two["until"]
            ),
            (&json!("limited"), &json!(true), &json!(false), &Value::Null)
        );
        // A quota limit after a 402 episode is its own episode (and the
        // reverse): a quota card was sent, a 402 still gets one.
        let quota = Failure {
            class: QUOTA_EXHAUSTED,
            status: Some(429),
            message: "limit".into(),
            retry_at: Some(now + 3600),
        };
        let q = reg.mark("claude-1", &quota, 60, now, now).unwrap();
        reg.alerted("claude-1", alert_episode(&q.class, &q.state));
        assert!(reg
            .mark("claude-1", &out_of_credit("broke"), 60, now, now)
            .is_some());

        // Check: the probe passes, the runtime works again, and the card
        // that comes back closes the out-of-credit cards.
        reg.check_now("claude-2");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (CREDIT_OK, OK),
            "{alerts:?}"
        );
        assert!(alerts[0].credit_check());
        let rt = reg.get("claude-2").unwrap();
        assert!(rt.healthy(unix_now()) && !rt.out_of_credit());
        assert_eq!(rt.health.alerted, None, "the next 402 is a new episode");
        assert!(reg
            .mark("claude-2", &out_of_credit("again"), 60, now, now)
            .is_some());
        // A check that fails (claude-1's probe is `false`): still out.
        reg.check_now("claude-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(
            (alerts[0].class.as_str(), alerts[0].state.as_str()),
            (CREDIT_FAILED, LIMITED),
            "{alerts:?}"
        );
        assert!(reg.get("claude-1").unwrap().out_of_credit());
        // The owner's retry clears the hold without another probe.
        reg.retry("claude-1").unwrap();
        assert!(reg.get("claude-1").unwrap().healthy(unix_now()));
        // A login check of a runtime that is not out of credit stays one.
        reg.check_now("codex-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, LOGIN_FAILED, "{alerts:?}");
    }

    /// On a runtime whose logins accumulate, a 402 is one provider's: that
    /// login turns out of credit (one card, about the provider), the
    /// runtime keeps working on its others, and a passing key check ends
    /// it.
    #[test]
    fn a_provider_login_runs_out_of_credit_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let home = dir.join("runtimes/keys-1/home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            dir.join("runtimes/keys-1/runtime.toml"),
            format!(
                "harness = \"keys-test\"\nlogin_dir = \"{}\"\n",
                home.display()
            ),
        )
        .unwrap();
        let cfg = Config::parse(&format!(
            "[runtimes]\ndir = \"{}\"\n[agents.kt]\ncmd = [\"keys-test\"]\nharness = \"keys-test\"\n",
            dir.join("runtimes").display()
        ))
        .unwrap();
        let (base, _seen) = crate::provider::tests::mock("ak-good-key-1");
        let mut reg = Registry::load(&cfg).unwrap().with_key_check_base(&base);
        let rt = reg.get("keys-1").unwrap().clone();
        rt.login(&cfg, "api_key", Some("acme"), "ak-good-key-1")
            .unwrap();
        rt.login(&cfg, "api_key", Some("acme2"), "ak-good-key-1")
            .unwrap();
        assert_eq!(rt.meter(), crate::harness::Meter::Spend);
        let now = unix_now();
        let a = reg
            .mark_run("keys-1", Some("acme2"), &out_of_credit("402"), 60, now, now)
            .expect("a card for the provider's login");
        assert_eq!(
            (a.state.as_str(), a.class.as_str(), a.provider.as_deref()),
            (LIMITED, OUT_OF_CREDIT, Some("acme2"))
        );
        assert_eq!(a.to_json()["provider"], "acme2");
        assert_eq!(
            reg.mark_run("keys-1", Some("acme2"), &out_of_credit("402"), 60, now, now),
            None,
            "one card per episode"
        );
        let rt = reg.get("keys-1").unwrap();
        assert!(rt.healthy(now) && !rt.out_of_credit(), "it runs Acme still");
        let on = |m: &str| -> crate::rule::Use { format!("keys-test:{m}").parse().unwrap() };
        assert!(rt.runs(&on("acme/acme-1"), now));
        assert!(!rt.runs(&on("acme2/big"), now));
        let hb = reg.heartbeat(|_| 0, now);
        assert_eq!(
            hb["list"][0]["providers"],
            json!([{"id": "acme", "state": "unchecked"},
                {"id": "acme2", "state": "out_of_credit"}])
        );
        // Check: both keys pass, the provider works again.
        reg.check_now("keys-1");
        let alerts = collect(&mut reg, |_, a| !a.is_empty());
        assert_eq!(alerts[0].class, CREDIT_OK, "{alerts:?}");
        let rt = reg.get("keys-1").unwrap();
        assert!(rt.runs(&on("acme2/big"), now));
    }

    #[test]
    fn wake_hold_and_with_uses_cover_multi_hop_rule_fallbacks() {
        let now = 1_000;
        let uses = vec![
            crate::rule::Use::rule_entry("claude-1:opus:medium"),
            crate::rule::Use::rule_entry("codex-1:gpt-5.4:medium"),
            crate::rule::Use::rule_entry("antigravity-1:neon:medium"),
        ];
        // Primary + backup down, rule hop #2 healthy -> not held.
        let list = vec![
            json!({"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false,"until":1500}),
            json!({"name":"codex-2","agent":"codex","harness":"codex","state":"limited","healthy":false,"until":1600}),
            json!({"name":"codex-1","agent":"codex","harness":"codex","state":"limited","healthy":false,"until":1400}),
            json!({"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"ok","healthy":true}),
        ];
        assert_eq!(
            wake_hold(&list, "claude-1", Some("codex-2"), &uses, now),
            None
        );

        // All candidates limited with different until timestamps -> earliest until.
        let all_limited = vec![
            json!({"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false,"until":1800}),
            json!({"name":"codex-1","agent":"codex","harness":"codex","state":"limited","healthy":false,"until":1300}),
            json!({"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"limited","healthy":false,"until":1500}),
            // Unrelated runtime with earlier until must be ignored.
            json!({"name":"claude-2","agent":"claude","harness":"claude-code","state":"limited","healthy":false,"until":1100}),
        ];
        assert_eq!(
            wake_hold(&all_limited, "claude-1", None, &uses, now),
            Some(WakeHold {
                until: Some(1300),
                why: "runtime limited",
            })
        );

        // Primary out_of_credit + rule hop #1 limited until T + rule hop #2 needs_login -> Some(T).
        let mixed = vec![
            json!({"name":"claude-1","agent":"claude","harness":"claude-code","state":"limited","healthy":false,"out_of_credit":true}),
            json!({"name":"codex-1","agent":"codex","harness":"codex","state":"limited","healthy":false,"until":1700}),
            json!({"name":"antigravity-1","agent":"antigravity","harness":"antigravity","state":"needs_login","healthy":false}),
        ];
        assert_eq!(
            wake_hold(&mixed, "claude-1", None, &uses, now),
            Some(WakeHold {
                until: Some(1700),
                why: "runtime limited",
            })
        );

        // A channel rule's list without the bot's own runtime: that one,
        // working, does not run the wake.
        let own = json!({"name":"claude-3","agent":"claude","harness":"claude-code","state":"ok","healthy":true});
        let list = [all_limited.clone(), vec![own]].concat();
        assert_eq!(
            wake_hold(&list, "claude-3", None, &uses, now).map(|h| h.until),
            Some(Some(1300))
        );
        assert_eq!(wake_hold(&list, "claude-3", None, &[], now), None);

        // with_uses labels rule fallback runtimes as `fallback of <bot>` without duplicating primary.
        let mut view = json!({"runtimes": all_limited});
        with_uses(
            &mut view,
            &[("cos".into(), "claude-1".into(), None, uses)],
            &[],
        );
        let rt_uses = |name: &str| -> Vec<String> {
            view["runtimes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["name"] == name)
                .unwrap()["uses"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(rt_uses("claude-1"), vec!["primary of cos"]);
        assert_eq!(rt_uses("codex-1"), vec!["fallback of cos"]);
        assert_eq!(rt_uses("antigravity-1"), vec!["fallback of cos"]);
        assert!(rt_uses("claude-2").is_empty());
    }
}
