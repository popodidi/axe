//! Runtimes: a harness plus its logins, held by the node. A runtime has one
//! login per provider, and a login is never shared between runtimes: Claude
//! and Codex hold exactly one (Anthropic or OpenAI by their own logins, or
//! for Claude one provider-table key, `provider.rs`), and a harness whose
//! row takes the provider table holds one key per provider.
//!
//! With `[runtimes] dir` set, each `<dir>/<name>/runtime.toml` is one runtime:
//! its harness, the `[agents.*]` command template that drives it and the login
//! directory the CLI keeps its credentials in. The node never reads,
//! copies or writes the login itself: it only points the CLI at its directory
//! ([`crate::harness::Harness::login_env`]), and the CLI's own default
//! directory is adopted in place by setting nothing. Keys from a sealed form
//! are stored in `<name>/login/<VAR>` and reach the CLI as variables. Each runtime's health (ok, limited
//! until a time, needs_login, degraded, disabled) lives in `<name>/state.json`
//! next to it; a run's failure class (`failure.rs`) moves it, and the server
//! sees it only through [`Registry::heartbeat`], which carries no credential,
//! path or token.
//!
//! Without `[runtimes]`, every `[agents.*]` entry is a runtime of its own on
//! the node's default login, always healthy: selection and retries work
//! as before.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{expand_tilde, Config};
use crate::failure::{Failure, AUTH_INVALID, PROVIDER_UNAVAILABLE, QUOTA_EXHAUSTED};

pub const OK: &str = "ok";
pub const LIMITED: &str = "limited";
pub const NEEDS_LOGIN: &str = "needs_login";
pub const DEGRADED: &str = "degraded";
pub const DISABLED: &str = "disabled";

/// Alert classes of a login check right after a login ([`Registry::check_now`]).
pub const LOGIN_OK: &str = "login_ok";
pub const LOGIN_FAILED: &str = "login_failed";
/// Alert class and state of a runtime `/runtimes` Add made that was removed
/// again: its first login failed its check, or none came within
/// [`ADD_LOGIN_WAIT`].
pub const ADD_REMOVED: &str = "add_removed";
pub const REMOVED: &str = "removed";
/// How long a runtime `/runtimes` Add made waits for its first login
/// before it is removed: the longest sealed form, plus a margin for its
/// login check.
pub const ADD_LOGIN_WAIT: i64 = crate::sealed::MAX_TTL + 600;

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
    /// The registry: one `<name>/runtime.toml` per runtime.
    pub dir: String,
}

/// `<dir>/<name>/runtime.toml`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    harness: String,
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
    /// removed when the login fails its check or after [`ADD_LOGIN_WAIT`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_at: Option<i64>,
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
            alerted: None,
            login_at: None,
            added_at: None,
            providers: BTreeMap::new(),
        }
    }
}

/// The node's registry as its main loop last saw it (`managed`, runtimes),
/// for the sealed form desk: one registry per node, owned by the loop.
/// `None` until the loop has published it.
pub type Snapshot = std::sync::Arc<std::sync::Mutex<Option<(bool, Vec<Runtime>)>>>;

#[derive(Debug, Clone)]
pub struct Runtime {
    pub name: String,
    pub harness: String,
    /// The `[agents.*]` template it runs.
    pub agent: String,
    /// `None`: the CLI's default login directory.
    login_dir: Option<PathBuf>,
    pub plan: Option<String>,
    pub disabled: bool,
    probe: Vec<String>,
    /// `state.json`; `None` for implicit runtimes (nothing is persisted).
    state_path: Option<PathBuf>,
    /// `<name>/login/`: credentials a sealed form login wrote (0600 files
    /// named by the variable the CLI reads); `None` for implicit runtimes.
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
}

impl Alert {
    pub fn to_json(&self) -> Value {
        let mut v = json!({"runtime":self.runtime,"harness":self.harness,"state":self.state,
               "class":self.class,"message":self.message,"until":self.until});
        if let Some(q) = &self.quota {
            v["quota"] = q.clone();
        }
        v
    }
}

/// Alert class of a working runtime whose weekly quota reached
/// [`crate::routing::NEARLY_OUT`]: one card per runtime per quota window.
pub const NEARLY_OUT: &str = "nearly_out";

/// The weekly quota window (its reset, Unix seconds) that quota report `q`
/// puts at or above [`crate::routing::NEARLY_OUT`], unless `alerted` (the
/// window the owner already got a card for) is that window. A report of
/// another window (five hours) never counts.
pub fn nearly_out_window(q: &Value, alerted: Option<i64>) -> Option<i64> {
    if !q["window"]
        .as_str()
        .is_some_and(|w| w.starts_with("seven_day"))
    {
        return None;
    }
    let used = q["utilization"].as_f64()?;
    let window = q["resets_at"].as_i64()?;
    (used >= crate::routing::NEARLY_OUT && alerted != Some(window)).then_some(window)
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

/// The variables Claude Code reads to reach provider `p`'s
/// Anthropic-Messages endpoint with `key` as a bearer token, and those it
/// must not see: an Anthropic key would be sent along to the provider
/// (`x-api-key`), and a setup token would be read ahead of the login dir.
fn anthropic_env(p: &crate::provider::Provider, key: String) -> LoginEnv {
    let mut set = vec![
        (
            "ANTHROPIC_BASE_URL",
            p.anthropic_url.unwrap_or_default().to_string(),
        ),
        ("ANTHROPIC_AUTH_TOKEN", key),
        // Empty, not only removed: Claude Code reads a key kept in its
        // login directory when the variable is unset (OpenRouter's guide).
        ("ANTHROPIC_API_KEY", String::new()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
    ];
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

    /// Healthy at `now`: ok, or limited/degraded past its end.
    pub fn healthy(&self, now: i64) -> bool {
        match self.health.state.as_str() {
            OK => !self.disabled,
            LIMITED | DEGRADED => !self.disabled && self.health.until.is_none_or(|u| u <= now),
            _ => false,
        }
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
    /// its login exactly where it always has.
    pub fn env(&self) -> LoginEnv {
        let Some(h) = crate::harness::get(&self.harness) else {
            return (vec![], vec![]);
        };
        let (mut set, mut remove) = (vec![], vec![]);
        for (var, sub) in h.login_env {
            match &self.login_dir {
                Some(d) if sub.is_empty() => set.push((*var, d.display().to_string())),
                Some(d) => set.push((*var, d.join(sub).display().to_string())),
                None => remove.push(*var),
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
            let (s, r) = anthropic_env(p, key);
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
            .map(|p| p.id)
            .collect()
    }

    /// Whether `u` runs on this runtime, health aside: its harness, and the
    /// provider login the entry's model needs ([`crate::rule::Use::fits`]).
    pub fn serves(&self, u: &crate::rule::Use) -> bool {
        u.fits(&self.harness, &self.providers())
    }

    /// Whether `u` can run here at `now`: the runtime is healthy, serves it,
    /// and the login for its model's provider passed its last key check
    /// (or was not checked yet).
    pub fn runs(&self, u: &crate::rule::Use, now: i64) -> bool {
        self.healthy(now) && self.serves(u) && u.provider().is_none_or(|p| self.provider_ok(p.id))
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
        v.extend(
            crate::provider::of_harness(&self.harness)
                .filter(|p| h.is_some_and(|h| h.takes_provider(p)))
                .map(|p| p.env),
        );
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
        crate::sealed::write_private_file(&dir.join(p.env), key.as_bytes())?;
        if !crate::harness::get(&self.harness).is_some_and(|h| h.accumulates()) {
            self.remove_stored(&[p.env]);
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

    /// Starts the CLI's web login and returns what it printed in the first
    /// `wait` (ANSI codes removed), with the login's stdin when it reads a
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
            .spawn()
            .with_context(|| format!("runtime {}: start the device login", self.name))?;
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
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(l) => {
                    let l = strip_ansi(&l);
                    if !l.trim().is_empty() && lines.len() < 20 {
                        lines.push(l.trim_end().to_string());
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
            eprintln!(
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
            .spawn()
            .with_context(|| format!("runtime {}: start the login", self.name))?;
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
        for (_, v) in self.env().0 {
            if !v.is_empty() {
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
    /// Loaded from `[runtimes] dir`: health is tracked and acted on.
    pub managed: bool,
    /// `[runtimes] dir`, where [`Registry::create`] and [`Registry::remove`]
    /// keep their changes; `None` for implicit runtimes.
    dir: Option<PathBuf>,
    /// Running probes: the check, when it started, and its Unix start.
    probes: BTreeMap<String, (Probe, Instant, i64)>,
    probed: BTreeMap<String, Instant>,
    /// Probes that check a login just made: their outcome is a card.
    checks: std::collections::BTreeSet<String>,
    /// Check cards ready before their probe ran (it could not start).
    ready: Vec<Alert>,
    /// The weekly quota window each runtime last got a nearly-out card for
    /// ([`nearly_out_window`]). Kept in memory: after a restart the server
    /// skips a card for a window whose card is still open.
    nearly_out: BTreeMap<String, i64>,
    /// Where key checks go instead of each provider's host (tests).
    key_check_base: Option<String>,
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
        let Some(section) = &cfg.runtimes else {
            // A harness's built-in agent is no runtime here unless it is the
            // default one: a node without `[runtimes]` runs the agents its
            // file sets, plus `claude`.
            let runtimes = cfg
                .agents
                .iter()
                .filter(|(name, a)| !a.builtin || *name == crate::harness::DEFAULT_AGENT)
                .map(|(name, a)| Runtime {
                    name: name.clone(),
                    harness: a.harness().unwrap_or("").to_string(),
                    agent: name.clone(),
                    login_dir: None,
                    plan: None,
                    disabled: false,
                    probe: vec![],
                    state_path: None,
                    login_secrets: None,
                    health: Health::default(),
                })
                .collect();
            return Ok(Registry::new(runtimes, false));
        };
        let dir = expand_tilde(&section.dir);
        let mut runtimes = Vec::new();
        let entries =
            std::fs::read_dir(&dir).with_context(|| format!("runtimes.dir {}", dir.display()))?;
        for entry in entries {
            let entry = entry?;
            let file = entry.path().join("runtime.toml");
            if !file.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let rt = Runtime::read(cfg, &name, &file)
                .with_context(|| format!("runtime {}", file.display()))?;
            runtimes.push(rt);
        }
        runtimes.sort_by(|a, b| a.name.cmp(&b.name));
        check_logins(&runtimes)?;
        let mut reg = Registry::new(runtimes, true);
        reg.dir = Some(dir);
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
        // One login at a time per harness: a runtime still waiting for its
        // first login is reused, its wait started again.
        if let Some(rt) = self
            .runtimes
            .iter_mut()
            .find(|r| r.harness == harness && r.pending())
        {
            rt.health.added_at = Some(unix_now());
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
                    eprintln!("axe node: runtime {name}: share {e}: {err}");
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
            let health = Health {
                state: NEEDS_LOGIN.into(),
                alerted: Some(NEEDS_LOGIN.into()),
                added_at: Some(unix_now()),
                ..Health::default()
            };
            std::fs::write(home.join("state.json"), serde_json::to_vec_pretty(&health)?)?;
            crate::sealed::write_private_file(&home.join("runtime.toml"), toml.as_bytes())?;
            let rt = Runtime::read(cfg, &name, &home.join("runtime.toml"))?;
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
        eprintln!("axe node: runtime {name} ({harness}) added; it needs a login");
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
        eprintln!("axe node: runtime {name} removed");
        Ok(login)
    }

    pub fn new(runtimes: Vec<Runtime>, managed: bool) -> Registry {
        Registry {
            runtimes,
            managed,
            dir: None,
            probes: BTreeMap::new(),
            probed: BTreeMap::new(),
            checks: Default::default(),
            ready: Vec::new(),
            nearly_out: BTreeMap::new(),
            key_check_base: None,
        }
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

    /// The harness of the runtime agent `name` resolves to (as a task pin
    /// does: a runtime name, else a runtime of that template), when every
    /// runtime of that harness runs the same agent template (its logins are
    /// interchangeable), for the one-time rule import
    /// ([`Config::rules_to_import_with`]).
    pub fn sole_harness(&self, name: &str) -> std::result::Result<String, String> {
        let rt = self
            .resolve(name)
            .or_else(|| self.of_agent(name).next())
            .ok_or(format!("no runtime for agent {name:?}"))?;
        if rt.harness.is_empty() {
            return Err(format!("runtime {:?} has no harness", rt.name));
        }
        let other: Vec<String> = self
            .of(&rt.harness)
            .filter(|r| r.agent != rt.agent)
            .map(|r| format!("{:?}", r.name))
            .collect();
        if !other.is_empty() {
            return Err(format!(
                "runtimes {:?}, {} share harness {} with other agent templates",
                rt.name,
                other.join(", "),
                rt.harness
            ));
        }
        Ok(rt.harness.clone())
    }

    /// Runtimes that run agent template `agent`, by name.
    pub fn of_agent<'a>(&'a self, agent: &'a str) -> impl Iterator<Item = &'a Runtime> + 'a {
        self.runtimes.iter().filter(move |r| r.agent == agent)
    }

    /// Runtimes of `harness`.
    pub fn of<'a>(&'a self, harness: &'a str) -> impl Iterator<Item = &'a Runtime> + 'a {
        self.runtimes.iter().filter(move |r| r.harness == harness)
    }

    /// Whether any runtime can take a run now.
    pub fn any_healthy(&self, now: i64) -> bool {
        self.runtimes.iter().any(|r| r.healthy(now))
    }

    /// When the earliest unhealthy runtime of `harnesses` may be healthy again
    /// (a lapsing limit, else the next login probe).
    pub fn next_healthy(&self, harnesses: &[&str], now: i64) -> i64 {
        let of = self
            .runtimes
            .iter()
            .filter(|r| harnesses.contains(&r.harness.as_str()));
        next_healthy_of(of, now)
    }

    /// Records a run's failure class on its runtime (managed registries only).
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
        if !self.managed {
            return None;
        }
        let rt = self.get_mut(name)?;
        if f.class == AUTH_INVALID && rt.health.login_at.is_some_and(|l| started_at < l) {
            eprintln!(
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
        let (state, until) = match f.class {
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
        let alert = (matches!(state, LIMITED | NEEDS_LOGIN)
            && rt.health.alerted.as_deref() != Some(state))
        .then(|| Alert {
            runtime: rt.name.clone(),
            harness: rt.harness.clone(),
            state: state.into(),
            class: f.class.into(),
            message,
            until,
            quota: None,
        });
        if let Err(e) = rt.save() {
            eprintln!("axe node: runtime {name}: {e:#}");
        }
        alert
    }

    /// The owner got the card for `state` of `name`.
    pub fn alerted(&mut self, name: &str, state: &str) {
        if let Some(rt) = self.get_mut(name) {
            rt.health.alerted = Some(state.into());
            if let Err(e) = rt.save() {
                eprintln!("axe node: runtime {name}: {e:#}");
            }
        }
    }

    /// Keeps the latest quota a run of `name` reported. Returns the
    /// nearly-out card when the report puts a working runtime's week at or
    /// above [`crate::routing::NEARLY_OUT`] for the first time in its window.
    pub fn set_quota(&mut self, name: &str, quota: Value) -> Option<Alert> {
        let managed = self.managed;
        let alerted = self.nearly_out.get(name).copied();
        let rt = self.get_mut(name)?;
        if rt.health.quota.as_ref() != Some(&quota) {
            rt.health.quota = Some(quota.clone());
            if let Err(e) = rt.save() {
                eprintln!("axe node: runtime {name}: {e:#}");
            }
        }
        if !managed || rt.health.state != OK {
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
        };
        self.nearly_out.insert(name.to_string(), window);
        Some(alert)
    }

    /// Lapsed limits return to ok, and the card episode ends with them. A
    /// runtime `/runtimes` Add made that got no login within
    /// [`ADD_LOGIN_WAIT`] is removed; returns its card.
    pub fn tick(&mut self, now: i64) -> Vec<Alert> {
        let abandoned: Vec<(String, String)> = self
            .runtimes
            .iter()
            .filter(|r| r.health.never_logged_in() && !self.checks.contains(&r.name))
            .filter(|r| r.health.added_at.is_some_and(|a| now - a >= ADD_LOGIN_WAIT))
            .map(|r| (r.name.clone(), r.harness.clone()))
            .collect();
        let mut alerts = Vec::new();
        for (name, harness) in abandoned {
            let wait = format!("no login within {} minutes of Add", ADD_LOGIN_WAIT / 60);
            alerts.extend(self.remove_added(&name, &harness, ADD_REMOVED, wait));
        }
        for rt in &mut self.runtimes {
            if matches!(rt.health.state.as_str(), LIMITED | DEGRADED)
                && rt.health.until.is_none_or(|u| u <= now)
            {
                rt.health.state = OK.into();
                rt.health.until = None;
                rt.health.alerted = None;
                if let Err(e) = rt.save() {
                    eprintln!("axe node: runtime {}: {e:#}", rt.name);
                }
            }
        }
        alerts
    }

    /// Removes runtime `name`, which `/runtimes` Add made and which never
    /// logged in (so it never took a run), and returns the owner's card.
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
            }),
            Err(e) => {
                eprintln!("axe node: runtime {name}: remove after a failed Add: {e:#}");
                None
            }
        }
    }

    /// Checks the login of `name` now, as a probe does, because a login was
    /// just made: a probe already running is replaced, and the outcome comes
    /// back from [`Registry::probe`] as a card for the owner (ok, or still
    /// needing a login with the probe's output). The periodic probe keeps
    /// its cadence from here.
    pub fn check_now(&mut self, name: &str) {
        if !self.managed {
            return;
        }
        let Some(rt) = self.get(name) else {
            eprintln!("axe node: runtime {name}: logged in, but not in this node's registry");
            return;
        };
        if rt.disabled || !rt.checkable() {
            eprintln!("axe node: runtime {name}: logged in; no login check (disabled or no probe)");
            return;
        }
        if let Some((probe, _, _)) = self.probes.remove(name) {
            probe.stop();
        }
        eprintln!("axe node: runtime {name}: logged in; checking the login now");
        self.checks.insert(name.to_string());
        self.start_probe(name);
    }

    fn start_probe(&mut self, name: &str) {
        let Some(rt) = self.get(name) else {
            return;
        };
        // A runtime on provider keys is checked by each provider's free key
        // check: a CLI's own status command only sees that a key is set.
        let keys = rt.provider_keys();
        if !keys.is_empty() {
            if let Some(log) = rt.probe_log() {
                let _ = std::fs::remove_file(log);
            }
            let base = self.key_check_base.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let out = keys
                    .into_iter()
                    .map(|(p, key)| {
                        let url = match &base {
                            Some(b) => crate::provider::on_base(b, p.key_check),
                            None => p.key_check.to_string(),
                        };
                        let timeout = crate::provider::KEY_CHECK_TIMEOUT;
                        (p.id, crate::provider::check_key(&url, &key, timeout))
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
        match cmd.spawn() {
            Ok(child) => {
                self.probes.insert(
                    name.to_string(),
                    (Probe::Cmd(child), Instant::now(), started_at),
                );
            }
            Err(e) => {
                eprintln!("axe node: runtime {name}: probe {argv:?}: {e}");
                let status = format!("the login check did not start: {e}");
                if let Some(a) = self.finished(name, false, &status, started_at) {
                    self.ready.push(a);
                }
            }
        }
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
        for (name, ok, status, at, checks) in done {
            self.probes.remove(&name);
            if let Some(checks) = checks {
                self.provider_states(&name, &checks);
            }
            alerts.extend(self.finished(&name, ok, &status, at));
        }
        if !self.managed {
            return alerts;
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
                eprintln!("axe node: runtime {name}: {e:#}");
            }
        }
    }

    /// A probe of `name` started at `started_at` ended: a pass confirms the
    /// login as of then and makes a runtime that needs a login ok again.
    /// Returns the card when it was a [`Registry::check_now`] check.
    fn finished(&mut self, name: &str, ok: bool, status: &str, started_at: i64) -> Option<Alert> {
        let check = self.checks.remove(name);
        let rt = self.get_mut(name)?;
        if ok && rt.health.login_at.is_none_or(|l| l < started_at) {
            rt.health.login_at = Some(started_at);
            rt.health.added_at = None;
            if rt.health.state != NEEDS_LOGIN {
                if let Err(e) = rt.save() {
                    eprintln!("axe node: runtime {name}: {e:#}");
                }
            }
        }
        if ok && rt.health.state == NEEDS_LOGIN {
            eprintln!("axe node: runtime {name}: login probe passed; ok again");
            rt.health.state = OK.into();
            rt.health.until = None;
            rt.health.alerted = None;
            if let Err(e) = rt.save() {
                eprintln!("axe node: runtime {name}: {e:#}");
            }
        }
        if !check {
            return None;
        }
        let message = match ok {
            true => String::new(),
            false => rt.probe_output().unwrap_or_else(|| status.to_string()),
        };
        eprintln!(
            "axe node: runtime {name}: login check {}",
            if ok { "passed" } else { "failed" }
        );
        // The first login of a runtime Add made failed: Add made nothing.
        if !ok && rt.health.added_at.is_some() && rt.health.never_logged_in() {
            let harness = rt.harness.clone();
            return self.remove_added(name, &harness, LOGIN_FAILED, message);
        }
        let rt = self.get(name)?;
        Some(Alert {
            runtime: rt.name.clone(),
            harness: rt.harness.clone(),
            state: rt.health.state.clone(),
            class: if ok { LOGIN_OK } else { LOGIN_FAILED }.into(),
            message,
            until: None,
            quota: None,
        })
    }

    /// What the server gets about each runtime: name, harness, plan, state,
    /// limit end, last failure, quota and live runs. Never a credential, a
    /// login directory or a token.
    pub fn heartbeat(&self, in_use: impl Fn(&str) -> usize, now: i64) -> Value {
        let list: Vec<Value> = self
            .runtimes
            .iter()
            .map(|r| {
                json!({
                    "name": r.name,
                    "harness": r.harness,
                    "agent": r.agent,
                    "default_login": r.login_dir.is_none(),
                    "pending": r.pending(),
                    "plan": r.plan,
                    "state": r.state(now),
                    "never_logged_in": r.health.never_logged_in(),
                    "healthy": r.healthy(now),
                    "until": (!r.healthy(now)).then_some(r.health.until).flatten(),
                    "last_failure": r.health.last_failure,
                    "quota": r.health.quota,
                    // Provider key logins and their last key check (ids and
                    // states only).
                    "providers": r.providers().iter().map(|id| json!({
                        "id": id,
                        "state": r.health.providers.get(*id).map_or("unchecked", |s| s.as_str()),
                    })).collect::<Vec<_>>(),
                    "in_use": in_use(&r.name),
                })
            })
            .collect();
        json!({"managed": self.managed, "list": list})
    }
}

/// Never two runtimes on one login (#2779): quota and expiry are a login's.
fn check_logins(runtimes: &[Runtime]) -> Result<()> {
    for (i, a) in runtimes.iter().enumerate() {
        for b in &runtimes[i + 1..] {
            if a.harness == b.harness && a.login_dir == b.login_dir {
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
        let Some(default_dir) = default_login(&f.harness) else {
            bail!(
                "unknown harness {:?} (expected one of {})",
                f.harness,
                crate::harness::names()
            );
        };
        let agent = match f.agent {
            Some(a) => {
                let Some(t) = cfg.agents.get(&a) else {
                    bail!("agent {a:?} is not in [agents]");
                };
                if t.harness() != Some(f.harness.as_str()) {
                    bail!("agent {a:?} does not drive harness {}", f.harness);
                }
                a
            }
            None => {
                let of: Vec<&String> = cfg
                    .agents
                    .iter()
                    .filter(|(_, a)| a.harness() == Some(f.harness.as_str()))
                    .map(|(n, _)| n)
                    .collect();
                match of[..] {
                    [one] => one.clone(),
                    [] => bail!("no [agents.*] entry drives harness {}", f.harness),
                    _ => bail!(
                        "several agents drive harness {} ({}); set agent",
                        f.harness,
                        of.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
                    ),
                }
            }
        };
        // The CLI's default directory is adopted in place: nothing is set.
        let login_dir = f
            .login_dir
            .map(|d| expand_tilde(&d))
            .filter(|d| *d != expand_tilde(default_dir));
        let probe = f.probe.unwrap_or_else(|| default_probe(&f.harness));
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
            harness: f.harness,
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

/// The latest quota window a Claude Code run reported (its last
/// `rate_limit_event`): status, window type, utilization (0-1) and reset.
pub fn quota_from_log(path: &Path) -> Option<Value> {
    use std::io::{BufRead, BufReader};
    let reader = BufReader::new(std::fs::File::open(path).ok()?);
    let mut last = None;
    for line in reader.split(b'\n') {
        let Ok(line) = line else { break };
        let text = String::from_utf8_lossy(&line);
        if !text.contains("\"type\":\"rate_limit_event\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        if v["type"] == "rate_limit_event" {
            last = Some(v["rate_limit_info"].clone());
        }
    }
    let info = last.filter(Value::is_object)?;
    let kind = info["rateLimitType"].as_str();
    let utilization = kind
        .and_then(|k| info["unifiedWindows"][k]["utilization"].as_f64())
        .or_else(|| info["utilization"].as_f64());
    Some(json!({
        "status": info["status"],
        "window": kind,
        "utilization": utilization,
        "resets_at": info["resetsAt"],
    }))
}

/// `GET /api/runtimes`: the runtimes in the node's last report (an
/// admission report, `admission::reported`), and whether it is stale.
pub fn view(admission: &Value) -> Value {
    let age = admission["report_age_seconds"].as_u64();
    let stale = age.is_none_or(|a| a > crate::admission::REPORT_STALE.as_secs());
    json!({
        "managed": admission["runtimes"]["managed"],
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

/// Adds each runtime's `uses` to a [`view`]: `primary of <bots>` and
/// `backup of <bots>` from each bot `(name, primary, backup)`, and `tasks`
/// when it serves one of `task_uses` (what selection rules pick for tasks:
/// its harness, and the provider login the entry's model needs,
/// [`crate::rule::Use::fits`]).
pub fn with_uses(
    view: &mut Value,
    bots: &[(String, String, Option<String>)],
    task_uses: &[crate::rule::Use],
) {
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    // runtime -> role -> bots
    let mut roles: BTreeMap<String, [Vec<&str>; 2]> = BTreeMap::new();
    for (bot, primary, backup) in bots {
        for (i, name) in [Some(primary), backup.as_ref()].into_iter().enumerate() {
            let Some(rt) = name.and_then(|n| resolve_listed(&list, n)) else {
                continue;
            };
            let rt = rt["name"].as_str().unwrap_or_default().to_string();
            roles.entry(rt).or_default()[i].push(bot);
        }
    }
    if let Some(l) = view["runtimes"].as_array_mut() {
        for r in l {
            let name = r["name"].as_str().unwrap_or_default().to_string();
            let mut u: Vec<String> = match roles.get(&name) {
                Some([p, b]) => [("primary", p), ("backup", b)]
                    .into_iter()
                    .filter(|(_, bots)| !bots.is_empty())
                    .map(|(role, bots)| format!("{role} of {}", bots.join(", ")))
                    .collect(),
                None => vec![],
            };
            let harness = r["harness"].as_str().unwrap_or_default();
            let held: Vec<&str> = r["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p["id"].as_str())
                .collect();
            if r["pending"] != true && task_uses.iter().any(|u| u.fits(harness, &held)) {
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
        std::fs::write(&codex, FAKE_CODEX).unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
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
        // Without a registry there is nowhere to keep a login.
        let plain =
            Config::parse("[agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\n")
                .unwrap();
        let implicit = Registry::load(&plain).unwrap();
        assert!(implicit
            .get("claude")
            .unwrap()
            .login(&plain, "token", None, "x")
            .is_err());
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

    #[test]
    fn a_claude_web_login_relays_its_link_and_takes_the_code_on_stdin() {
        const OAT: &str = "sk-ant-oat01-dummy123xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let claude = dir.join("fake-claude");
        std::fs::write(&claude, super::FAKE_CLAUDE_LOGIN).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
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
            json!([{"id": "acme", "state": "ok"}, {"id": "acme2", "state": "needs_login"}])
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
            vec![("CLAUDE_CONFIG_DIR", home.display().to_string())]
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

        // Implicit runtimes cannot change.
        let plain =
            Config::parse("[agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\n")
                .unwrap();
        let mut implicit = Registry::load(&plain).unwrap();
        assert!(implicit.create(&plain, "claude-code").is_err());
        assert!(implicit.remove("claude", 0).is_err());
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
        expand_tilde(&cfg.runtimes.as_ref().unwrap().dir)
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
        assert!(reg.tick(added + ADD_LOGIN_WAIT - 1).is_empty());
        assert!(reg.get("codex-2").is_some());
        // It survives a node restart with its Add time.
        let mut reg = Registry::load(&cfg).unwrap();
        let alerts = reg.tick(added + ADD_LOGIN_WAIT);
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
}
