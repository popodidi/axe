use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::log_format::LogFormat;
use crate::node_link::Store;
use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::activity;
use crate::admission::{self, Gate};
use crate::agent_proc::{self, kill_child, kill_tree, Proc, Worker};
pub use crate::agent_proc::{otel_resource_attributes, parse_jsonl_session, render};
use crate::config::{Config, Prompts, SessionMode};
use crate::db::{self, Changes, Claim, Task};
use crate::node_metrics;
use crate::rule::Use;
use crate::runtime::{self, Registry};
use crate::runtime_config::{self, RuntimeConfig};

mod bots;
mod pre_check;
mod pushed;
pub mod services;
pub use bots::{splice_bot_args, voice_wakes, write_bot_agent, BOT_AGENT_TOOLS};

const TICK: Duration = Duration::from_secs(2);
/// How often an idle node asks for ready bots: a message wake is due 0.5 s
/// after the owner's last message (`bot::QUIET_MS`), and this bounds the
/// delay past that. One cheap read per tick.
const BOT_TICK: Duration = Duration::from_millis(250);
/// Longest gap between admission reports while no new sample was taken.
const REPORT_EVERY: Duration = Duration::from_secs(10);
/// How often a drain past its deadline re-checks protected runs.
const DRAIN_CHECK: Duration = Duration::from_secs(10);
/// How long a drain lets live bot runs finish once every task run has ended.
const DRAIN_BOT_GRACE: Duration = Duration::from_secs(60);
/// `finish` note of a run aborted by a bounded drain.
const DRAIN_ABORT_NOTE: &str = "aborted by rollout drain";
/// How often a settled run's task is read ([`Dispatcher::settled`]).
const SETTLE_READ: Duration = Duration::from_secs(10);

/// The runtime of a new run (`runtime.rs`), what picked it, and the `use`
/// entry whose model and effort it runs with (none: the agent's own defaults).
#[derive(Debug, Clone)]
struct Pick {
    /// The runtime's name; without `[runtimes]`, the agent's.
    agent: String,
    rule: String,
    with: Option<Use>,
    /// True when `with` came from the task's own `--use` override, so a
    /// routine template's legacy `model`/`effort` profile must not replace it.
    task_use: bool,
    /// The cost controls of the routine that created the task, if any.
    profile: Option<crate::routine::Profile>,
}

/// Why no runtime was picked.
#[derive(Debug)]
enum NoPick {
    /// Nothing configured can run it: the task escalates; a bot waits.
    Missing(String),
    /// Runtimes exist but none is healthy now: the task waits until `until`.
    Unhealthy { until: i64, note: String },
}

impl NoPick {
    fn note(self) -> String {
        match self {
            NoPick::Missing(n) | NoPick::Unhealthy { note: n, .. } => n,
        }
    }
}

/// The admission reason while the node drains (SIGUSR1).
fn drain_reason(unit: Option<&str>, since: &str) -> String {
    match unit {
        Some(u) => format!("node draining for a restart ({u}) since {since}"),
        None => format!("node draining for a restart since {since}"),
    }
}

/// This process's systemd unit (`axe-node.service`), from the last component
/// of its cgroup v2 path; `None` outside a service.
fn node_unit() -> Option<String> {
    let text = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    unit_of_cgroup(&text)
}

fn unit_of_cgroup(text: &str) -> Option<String> {
    let path = text.lines().find_map(|l| l.strip_prefix("0::"))?;
    let last = path.trim_end().rsplit('/').next()?;
    last.ends_with(".service").then(|| last.to_string())
}

fn now_unix() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

struct Run {
    resume_count: u64,
    resumed: bool,
    task_id: i64,
    /// The task's owner (`unowned` for none), for the node's run counts.
    owner: String,
    claim: String,
    session_mode: SessionMode,
    session_id: Option<String>,
    log_path: PathBuf,
    pick: Pick,
    child: Worker,
    /// Row in the `runs` table.
    run_id: i64,
    activity: Option<String>,
    log_len: u64,
    /// The server recorded this run's drain abort; only the kill may remain.
    drain_aborting: bool,
    /// Unix seconds when the run read its runtime's login.
    started_at: i64,
    /// The runtime's harness, whose parser reads the log.
    harness: String,
    /// The provider login the run used, on a runtime whose logins
    /// accumulate ([`run_provider`]).
    provider: Option<&'static str>,
    /// The `provider/model` it runs, when its log does not say ([`run_model`]).
    model: Option<String>,
    /// Whether its session is over though its process lives on ([`Dispatcher::settled`]).
    settle: agent_proc::Settle,
    /// When the node last read the task for [`Dispatcher::settled`].
    settle_read: Option<Instant>,
}

/// A session mode as configured (`Agent::session`), for a hand-off.
fn session_mode_str(m: &SessionMode) -> String {
    match m {
        SessionMode::Preset => "preset".into(),
        SessionMode::None => "none".into(),
        SessionMode::Jsonl(k) => format!("jsonl:{k}"),
    }
}

impl Run {
    /// What the next process needs to adopt this run across a re-exec.
    fn handed(&self) -> crate::self_upgrade::HandedRun {
        crate::self_upgrade::HandedRun {
            pid: self.child.pid(),
            start_time: agent_proc::start_time(self.child.pid()),
            run_id: self.run_id,
            task_id: self.task_id,
            owner: self.owner.clone(),
            claim: self.claim.clone(),
            resume_count: self.resume_count,
            resumed: self.resumed,
            session_mode: session_mode_str(&self.session_mode),
            session_id: self.session_id.clone(),
            log_path: self.log_path.clone(),
            log_len: self.log_len,
            activity: self.activity.clone(),
            started_at: self.started_at,
            harness: self.harness.clone(),
            provider: self.provider.map(String::from),
            model: self.model.clone(),
            agent: self.pick.agent.clone(),
            rule: self.pick.rule.clone(),
            with: self.pick.with.as_ref().map(Use::to_string),
            profile: self.pick.profile.clone(),
        }
    }

    /// A handed-over run as this process's own, its process `child`.
    fn adopted(h: crate::self_upgrade::HandedRun, child: Worker) -> Result<Run> {
        let session_mode = match h.session_mode.as_str() {
            "preset" => SessionMode::Preset,
            "none" => SessionMode::None,
            m => match m.strip_prefix("jsonl:") {
                Some(k) if !k.is_empty() => SessionMode::Jsonl(k.to_string()),
                _ => anyhow::bail!("invalid session mode {m:?}"),
            },
        };
        let provider = match &h.provider {
            Some(p) => Some(
                crate::provider::get(p)
                    .with_context(|| format!("unknown provider {p}"))?
                    .id,
            ),
            None => None,
        };
        let with = h.with.as_deref().map(str::parse::<Use>).transpose()?;
        Ok(Run {
            resume_count: h.resume_count,
            resumed: h.resumed,
            task_id: h.task_id,
            owner: h.owner,
            claim: h.claim,
            session_mode,
            session_id: h.session_id,
            log_path: h.log_path,
            pick: Pick {
                agent: h.agent,
                rule: h.rule,
                with,
                task_use: false,
                profile: h.profile,
            },
            child,
            run_id: h.run_id,
            activity: h.activity,
            log_len: h.log_len,
            drain_aborting: false,
            started_at: h.started_at,
            harness: h.harness,
            provider,
            model: h.model,
            settle: Default::default(),
            settle_read: None,
        })
    }
}

/// The provider login a run of `with` on runtime `rt` uses, when its
/// logins accumulate: the model's provider, else the runtime's first (its
/// config default). `None` on any other runtime: its one login is the
/// runtime's.
pub(crate) fn run_provider(rt: &runtime::Runtime, with: Option<&Use>) -> Option<&'static str> {
    crate::harness::get(&rt.harness).filter(|h| h.accumulates())?;
    with.and_then(|u| u.provider())
        .map(|p| p.id)
        .or_else(|| rt.providers().first().copied())
}

/// The `provider/model` a run of `with` on runtime `rt` runs, on a runtime
/// whose logins accumulate (its CLI's log does not name it): the entry's
/// model, else the runtime's config default, its first provider's row
/// default (`harness::ConfigFile`). Recorded with the run's usage
/// ([`crate::usage::Parsed::with_model`]).
pub(crate) fn run_model(rt: &runtime::Runtime, with: Option<&Use>) -> Option<String> {
    crate::harness::get(&rt.harness).filter(|h| h.accumulates())?;
    if let Some(m) = with.and_then(|u| u.model.clone()) {
        return Some(m);
    }
    let p = crate::provider::get(rt.providers().first()?)?;
    Some(p.default_model)
        .filter(|m| !m.is_empty())
        .map(|m| format!("{}/{m}", p.id))
}

impl Dispatcher {
    /// A run's usage on runtime `agent` as stored: its models as
    /// `provider/model` on the provider that bills it ([`Self::priced_provider`]),
    /// and a model nothing priced at that provider's own price
    /// ([`crate::usage::Parsed::priced_by`]).
    pub(crate) fn priced(
        &mut self,
        usage: crate::usage::Parsed,
        agent: &str,
        provider: Option<&'static str>,
    ) -> crate::usage::Parsed {
        let provider = self.priced_provider(agent, provider);
        usage
            .on_provider(provider)
            .priced_by(provider, |m| self.prices.price(m))
    }

    /// The provider that bills a run on runtime `agent`: its provider login
    /// (`provider`, on a runtime whose logins accumulate), else the one
    /// provider key the runtime holds (Claude Code on DeepSeek). `None` for
    /// a runtime on its tool's own login. Its models are recorded as
    /// `provider/model` ([`crate::usage::Parsed::on_provider`]).
    pub(crate) fn priced_provider(
        &self,
        agent: &str,
        provider: Option<&'static str>,
    ) -> Option<&'static str> {
        provider.or_else(|| {
            self.runtimes
                .resolve(agent)
                .and_then(|r| r.providers().first().copied())
        })
    }
}

/// Progress of a bounded drain, from the first tick that saw SIGUSR1.
struct Drain {
    abort_at: Instant,
    next_check: Instant,
    /// Set when the last task run ends; bots are not admitted after it.
    bots_until: Option<Instant>,
}

pub struct Dispatcher {
    cfg: Config,
    store: Store,
    runs: Vec<Run>,
    server_url: Option<String>,
    /// Provider prices of models axe's table does not hold (OpenRouter).
    prices: crate::provider::ModelPrices,
    /// Resource admission; `None` when `[resources]` is not configured.
    gate: Option<Gate>,
    admission: admission::Handle,
    /// Fresh-session fallbacks held by a paused gate. Each keeps its claim and
    /// slot (and spends no further run budget) until admission reopens.
    deferred: Vec<Deferred>,
    /// Routine pre-checks running before a task's first agent run; each holds
    /// its claim and a task slot (`dispatch/pre_check.rs`).
    pre_checks: Vec<pre_check::PreCheck>,
    /// The server refused `routine_profile` (an older server); logged once.
    profiles_unsupported: bool,
    /// The last admission report to the server.
    reported: Option<Reported>,
    /// The manual admission hold file (`axe admission hold`).
    hold_path: PathBuf,
    /// Hold reason last written to the journal, so only changes are logged.
    hold_logged: Option<String>,
    /// When to retry reporting a lapsed hold after a failed report.
    lapse_retry: Option<Instant>,
    /// Live bot runs, in their own pool (see `dispatch/bots.rs`).
    bots: Vec<bots::BotRun>,
    /// Claimed bot runs whose voice messages are being transcribed before
    /// they spawn; they hold a bot slot (`dispatch/bots.rs`).
    preparing: Vec<bots::Preparing>,
    /// Voice messages queued for live bot runs being transcribed on arrival,
    /// one worker at a time (`dispatch/bots.rs`, `poll_queued_voices`).
    queued_voices: Option<bots::VoiceWorker>,
    /// Pushed voice messages waiting for that worker.
    voices: Vec<crate::bot::QueuedVoice>,
    /// The server refused bot operations (an older server); logged once.
    bots_unsupported: bool,
    drain: Option<Drain>,
    /// When the admission report first saw the drain flag (RFC3339).
    drain_since: Option<String>,
    /// The runtimes runs go to, with their health (`runtime.rs`).
    runtimes: Registry,
    /// Cards to the owner not yet accepted by the server.
    alerts: Vec<runtime::Alert>,
    /// The last alert send failed; logged once per streak.
    alert_failed: bool,
    /// Why claims are held for runtime health, as last logged.
    runtime_hold_logged: Option<String>,
    /// Bots held for runtime health, with the reason last logged.
    bots_held: BTreeMap<String, String>,
    /// The sealed form key's public half (`sealed::Desk::public`), reported
    /// to the server; null when the key does not exist.
    form_key: Value,
    /// Bot services (`dispatch/services.rs`); run only by a long-running
    /// dispatcher (not `--once`).
    services: services::Supervisor,
    /// Service notices not yet accepted by the server, oldest first.
    service_notices: Vec<crate::service::Notice>,
    /// The services the server last declared to this node, those the
    /// self-fence killed left out; `None` until it did.
    declared: Option<Vec<crate::service::Service>>,
    /// The link they are followed on (`Push::link`), the last push applied
    /// on it (0: none) and the last report sent on it.
    service_link: u64,
    service_seq: u64,
    service_told: Option<crate::service::Report>,
    /// When the declarations were last applied (polling: last asked for).
    service_sync: Option<Instant>,
    /// The last service sync or notice failed; logged once per streak.
    service_sync_failed: bool,
    /// The server has been silent for the self-fence time and the node
    /// fenced its services (store doc ST-2 B).
    services_fenced: bool,
    /// A drain woke the owning bots: services keep running until then.
    services_warned_until: Option<Instant>,
    /// A server drain with `--stop-services` stopped the services; they
    /// start again at the next sync once it is lifted.
    services_stopped_by_drain: bool,
    /// Node observability samples (`node_metrics.rs`).
    node_sampler: node_metrics::Sampler,
    /// When the next sample is due.
    next_sample: Instant,
    /// Version skew and self-upgrade (`self_upgrade.rs`).
    up: crate::self_upgrade::Upgrader,
    /// What it said on its last tick: run, pause or drain for an upgrade.
    skew: crate::self_upgrade::Step,
    /// A drained upgrade for `axe node` to swap in and re-exec.
    ready: Option<crate::self_upgrade::Ready>,
    /// Task runs handed to the next process with `ready`: never killed on
    /// drop; [`Dispatcher::handoff_failed`] ends them if no exec worked.
    handing: Vec<Run>,
}

/// An admission report as sent ([`Dispatcher::report_admission`]).
struct Reported {
    /// Gate sample count.
    samples: u64,
    /// (task, bot) slot use.
    used: (usize, usize),
    held: Value,
    view: Value,
    at: Instant,
    /// The link it went out during (`Push::link`).
    link: u64,
}

/// The public half of the sealed form key at `path`, when it exists (the
/// control connection makes it at start).
fn form_key(path: &std::path::Path) -> Value {
    if !path.exists() {
        return Value::Null;
    }
    match crate::sealed::Key::load_or_create(path) {
        Ok(k) => json!({"pubkey": k.pubkey(), "fingerprint": k.fingerprint()}),
        Err(e) => {
            axe_core::warn!("axe node: sealed form key: {e:#}");
            Value::Null
        }
    }
}

/// A resume-to-fresh fallback waiting for resource admission.
struct Deferred {
    task_id: i64,
    claim: String,
    pick: Pick,
}

/// Escalates a node-claimed task; its session resumes once ops resolves the cause.
fn block_changes(task_id: i64, blocker: &str) -> Changes {
    Changes {
        state: Some("escalated".into()),
        note: Some(db::block_note(
            blocker,
            "ops: inspect the run log and fix the cause",
            &format!("axe task set {task_id} --state pending"),
        )),
        ..Default::default()
    }
}

fn dep_lines(label: &str, deps: &[db::DepRef]) -> String {
    let mut s = format!("{label}:");
    if deps.is_empty() {
        s.push_str(" -");
    }
    for d in deps {
        s.push_str(&format!("\n  #{} {} {}", d.id, d.status, d.title));
    }
    s
}

/// Derived state label shared by `axe task list` and `axe task show`: dependency
/// waits read `blocked (deps #1, #2)` (`hold+deps` with a stored hold), wake waits
/// read `waiting until <time>`; otherwise the derived status. The web mirrors it
/// in `taskStatusLabel` (`web/lib/model.ts`).
pub fn status_label(t: &Task) -> String {
    if t.state == "pending" && t.waiting_on.is_empty() && t.sleeping() {
        return format!("waiting until {}", t.not_before.as_deref().unwrap_or("?"));
    }
    if t.waiting_on.is_empty() || t.status != "blocked" {
        return t.status.clone();
    }
    let kind = if t.state == "blocked" {
        "hold+deps"
    } else {
        "deps"
    };
    format!("blocked ({kind} {})", db::ids(&t.waiting_on))
}

/// Why the task cannot be claimed, or `None` when it is ready, running or done.
pub fn wait_reason(t: &Task) -> Option<String> {
    let deps = (!t.waiting_on.is_empty())
        .then(|| format!("waiting on prerequisites {}", db::ids(&t.waiting_on)));
    match (t.state.as_str(), deps) {
        ("blocked" | "escalated", Some(d)) => Some(format!(
            "hold (resolve it explicitly) and {d}; both must clear"
        )),
        ("blocked" | "escalated", None) => {
            Some("hold: resolve it explicitly, then set pending".into())
        }
        ("pending", Some(d)) => Some(format!("{d}; becomes ready automatically")),
        ("pending", None) if t.sleeping() => {
            Some(format!("{}; becomes ready automatically", status_label(t)))
        }
        (_, Some(d)) => Some(format!("{d} (prerequisite reopened; not cancelled)")),
        _ => None,
    }
}

/// Prerequisites and dependents with their status.
pub fn format_deps(t: &Task) -> String {
    let mut s = format!(
        "{}\n{}",
        dep_lines("blocked_by", &t.deps.blocked_by),
        dep_lines("blocks", &t.deps.blocks)
    );
    if let Some(r) = wait_reason(t) {
        s.push_str(&format!("\nwaiting: {r}"));
    }
    s
}

pub fn format_show(t: &Task) -> String {
    let label = status_label(t);
    let state = if t.status == t.state {
        label
    } else {
        format!("{label} (stored {})", t.state)
    };
    let mut s = format!(
        "id: {}\ntitle: {}\nstate: {}\nclaimed_by: {}\nruns: {}\ncreated_at: {}\nupdated_at: {}",
        t.id,
        t.title,
        state,
        t.claimed_by.as_deref().unwrap_or("-"),
        t.runs,
        t.created_at,
        t.updated_at,
    );
    s.push_str(&format!("\nagent: {}", t.agent.as_deref().unwrap_or("-")));
    s.push_str(&format!("\nowner: {}", t.owner.as_deref().unwrap_or("-")));
    let repos = match t.repos.as_deref() {
        Some(r) if !r.is_empty() => r.join(", "),
        _ => "none".into(),
    };
    s.push_str(&format!("\nrepos: {repos}"));
    if !t.labels.is_empty() {
        s.push_str(&format!("\nlabels: {}", t.labels.join(", ")));
    }
    if let Some(at) = &t.not_before {
        s.push_str(&format!("\nnot_before: {at}"));
    }
    let bare = |n: &str| n.strip_prefix("node:").unwrap_or(n).to_string();
    if let Some(n) = &t.requested_node {
        s.push_str(&format!("\nrequested_node: {}", bare(n)));
    }
    if let Some(n) = &t.pinned_node {
        s.push_str(&format!("\npinned_node: {}", bare(n)));
    }
    if !t.deps.blocked_by.is_empty() || !t.deps.blocks.is_empty() {
        s.push('\n');
        s.push_str(&format_deps(t));
    }
    if !t.detail.is_empty() {
        s.push_str("\n\n");
        s.push_str(&t.detail);
    }
    s
}

/// Cuts every line longer than `max` chars to `max` chars plus `…`.
pub fn truncate_lines(text: &str, max: usize) -> String {
    text.split('\n')
        .map(|line| match line.char_indices().nth(max) {
            Some((i, _)) => format!("{}…", &line[..i]),
            None => line.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Formats one event; with `body_max`, body lines are cut by [`truncate_lines`].
pub fn format_event(e: &db::Event, body_max: Option<usize>) -> String {
    let mut s = format!("{} {} {}", e.at, e.actor, e.kind);
    match (&e.from_value, &e.to_value) {
        (Some(f), Some(t)) => s.push_str(&format!(" {f} -> {t}")),
        (None, Some(t)) => s.push_str(&format!(" {t}")),
        _ => {}
    }
    if let Some(b) = &e.body {
        match body_max {
            Some(max) => s.push_str(&format!(": {}", truncate_lines(b, max))),
            None => s.push_str(&format!(": {b}")),
        }
    }
    s
}

/// Built-in prompt for a task's first run, or a fresh session after a
/// fallback (`[prompts] fresh`).
pub fn fresh_prompt(id: i64, label: &str) -> String {
    Prompts::render(&Prompts::default().fresh, id, label)
}

/// Built-in prompt for resuming a task's stored session (`[prompts] resume`).
pub fn resume_prompt(id: i64) -> String {
    Prompts::render(&Prompts::default().resume, id, "")
}

/// Built-in text appended to the prompt of the run that follows a drain
/// abort (`[prompts] interrupted`).
pub fn interrupted_notice() -> String {
    Prompts::default().interrupted
}

impl Dispatcher {
    pub fn new(cfg: Config, store: Store) -> Self {
        let url = store.client.base().to_string();
        let minter = service_minter(&store);
        let cfg_forms_path = cfg.forms.key_path();
        let limits = node_metrics::Limits::from_env();
        if let Some(l) = limits.summary() {
            axe_core::info!("axe node: capacity limits from the environment: {l}");
        }
        let gate = cfg
            .resources
            .clone()
            .map(|r| Gate::new(r, cfg.resources_path()).with_limits(limits));
        let admission = match &gate {
            Some(g) => g.handle(),
            None => admission::handle(None),
        };
        // `axe node` checked the registry at startup; a registry that broke
        // since then runs nothing, loudly.
        let runtimes = Registry::load(&cfg).unwrap_or_else(|e| {
            axe_core::warn!("axe node: runtimes unavailable ({e:#}); nothing runs until it loads");
            Registry::new(Vec::new())
        });
        // The node installs its runtimes' CLIs into `cli_dir` (first on its
        // PATH since `axe node` started; task 2735).
        let runtimes = runtimes.with_clis(crate::harness_cli::Clis::new(
            crate::harness_cli::Store::new(cfg.cli_dir()),
        ));
        Dispatcher {
            store,
            runs: Vec::new(),
            server_url: Some(url.clone()),
            gate,
            admission,
            deferred: Vec::new(),
            pre_checks: Vec::new(),
            profiles_unsupported: false,
            prices: crate::provider::ModelPrices::new(
                std::env::var(crate::runtime::KEY_CHECK_BASE_ENV)
                    .ok()
                    .filter(|b| !b.is_empty()),
            ),
            reported: None,
            hold_path: admission::hold_path(),
            hold_logged: None,
            lapse_retry: None,
            bots: Vec::new(),
            preparing: Vec::new(),
            queued_voices: None,
            voices: Vec::new(),
            bots_unsupported: false,
            drain: None,
            drain_since: None,
            runtimes,
            alerts: Vec::new(),
            alert_failed: false,
            runtime_hold_logged: None,
            bots_held: BTreeMap::new(),
            form_key: form_key(&cfg_forms_path),
            services: services::Supervisor::new(
                cfg.services.clone(),
                cfg.log_dir(),
                cfg.run_root(),
                Some(url),
            )
            .with_minter(minter),
            service_notices: Vec::new(),
            service_sync: None,
            service_sync_failed: false,
            declared: None,
            service_link: 0,
            service_seq: 0,
            service_told: None,
            services_fenced: false,
            services_warned_until: None,
            services_stopped_by_drain: false,
            node_sampler: node_metrics::Sampler::new(cfg.run_root()).with_limits(limits),
            next_sample: Instant::now(),
            up: crate::self_upgrade::Upgrader::new(
                cfg.node.auto_upgrade,
                cfg.node.upgrade_abort_unprotected,
            ),
            skew: crate::self_upgrade::Step::Run,
            ready: None,
            handing: Vec::new(),
            cfg,
        }
    }

    /// Imports the config's `[defaults]`/`[[rule]]` agent lists as stored
    /// rules the first time (`rule::import`), once at start; stored rules
    /// pick every agent. A config that sets agent lists stored rules cannot
    /// express ([`Config::rules_to_import_with`], against the registry's
    /// runtimes) refuses to start, naming the fix.
    pub fn init_rules(&mut self) -> Result<()> {
        let rules = self
            .cfg
            .rules_to_import_with(&|a| self.runtimes.sole_harness(a));
        let rules = match rules {
            Ok(r) => r,
            Err(reason) if self.cfg.sets_legacy_selection() => anyhow::bail!(
                "axe node: refusing to start: the [defaults]/[[rule]] agent lists cannot be \
                 imported as stored rules ({reason}); fix: remove `agents` and `strategy` from \
                 [defaults] and [[rule]] in the node config and pick with `axe rule add`, or \
                 give each listed agent a harness no other runtime shares"
            ),
            // The built-in list: no stored rule, so the default harness picks.
            Err(_) => return Ok(()),
        };
        let body = json!({"rules":rules,"source":"dispatcher config [defaults]/[[rule]]"});
        let v = self
            .store
            .request::<Value>("rule_import", body)
            .context("axe node: import the config's agent lists as stored rules")?;
        if v["already"] != true {
            axe_core::info!("axe node: imported config rules once: {v}");
        }
        axe_core::info!("axe node: agents picked by stored rules (axe rule list)");
        if self.cfg.sets_legacy_selection() {
            axe_core::info!(
                "axe node: [defaults] and [[rule]] agents/strategy are deprecated \
                 and no longer pick agents; edit selection with axe rule"
            );
        }
        Ok(())
    }

    /// Live task and bot runs of runtime `name`.
    fn in_use(&self, name: &str) -> usize {
        self.runs.iter().filter(|r| r.pick.agent == name).count()
            + self.bots.iter().filter(|b| b.agent == name).count()
    }

    /// Whether runtime `name` can run a bot (it has bot arguments,
    /// `runtime_config::bot_args`) or, with `resume`, resume a session.
    fn can_run(&self, name: &str, bot: bool, resume: bool) -> bool {
        let Some(rt) = self.runtimes.get(name) else {
            return false;
        };
        self.cfg.agents.get(&rt.agent).is_some_and(|a| {
            (!bot || runtime_config::bot_args(Some(&rt.harness), a).is_some())
                && (!resume || a.resume_cmd.is_some())
        })
    }

    /// The runtimes `u` may run on, health aside ([`runtime::Runtime::serves`]:
    /// its harness, and the provider login its model needs); bots also need
    /// bot arguments.
    fn fit(&self, u: &Use, bot: bool) -> Vec<&runtime::Runtime> {
        // An entry naming an agent template no runtime is named after goes
        // to a runtime of that template, as a pin does.
        if u.names_runtime() && self.runtimes.get(&u.harness).is_none() {
            let picked = self
                .pin_runtime(&u.harness, now_unix())
                .map(|r| r.name.clone());
            return self
                .runtimes
                .runtimes
                .iter()
                .filter(|r| Some(&r.name) == picked.as_ref() && self.can_run(&r.name, bot, false))
                .collect();
        }
        self.runtimes
            .runtimes
            .iter()
            .filter(|r| r.serves(u) && self.can_run(&r.name, bot, false))
            .collect()
    }

    /// The least-used runtime of `fit` that runs `u` now (then by name).
    fn least_used<'a>(
        &self,
        fit: &[&'a runtime::Runtime],
        u: &Use,
        now: i64,
    ) -> Option<&'a runtime::Runtime> {
        fit.iter()
            .filter(|r| entry_runs(r, u, now))
            .min_by_key(|r| self.in_use(&r.name))
            .copied()
    }

    /// `name: state` of every unhealthy runtime of `harnesses`, for notes.
    fn unhealthy_states(&self, harnesses: &[&str], now: i64) -> String {
        let rts: Vec<&runtime::Runtime> = self
            .runtimes
            .runtimes
            .iter()
            .filter(|r| harnesses.contains(&r.harness.as_str()))
            .collect();
        down_states(&rts, None, now)
    }

    /// The resolved config's stored layers for a task or bot
    /// (`runtime_layers`), resolved with this node's `limits`.
    fn runtime_config(
        &self,
        subject: Value,
        limits: runtime_config::Limits,
    ) -> Result<RuntimeConfig> {
        let layers = self
            .store
            .request::<runtime_config::Layers>("runtime_layers", subject)?;
        Ok(RuntimeConfig::resolve(&layers, limits))
    }

    /// This node's run limits for a task with `labels` and `owner`.
    fn limits(&self, labels: &[String], owner: Option<&str>) -> runtime_config::Limits {
        runtime_config::Limits::of(&self.cfg, labels, owner)
    }

    /// [`NoPick::Missing`] for `what`, naming this node and the runtimes
    /// it has: a bot or task uses only its own node's runtimes.
    fn missing(&self, what: String) -> NoPick {
        let id = self
            .store
            .journal
            .lock()
            .map(|j| j.id.clone())
            .unwrap_or_default();
        let names: Vec<String> = self
            .runtimes
            .runtimes
            .iter()
            .map(|r| format!("{} ({})", r.name, r.harness))
            .collect();
        let has = match names.is_empty() {
            true => "no runtimes".to_string(),
            false => names.join(", "),
        };
        NoPick::Missing(format!("{what}: node {id} has {has}"))
    }

    /// Applies runtime health to a resolved config, the node's only part in
    /// selection (the server already chose this node for the list's first
    /// usable tuple, `axe_core::placement`):
    /// - a task pin: its runtime while healthy, else the least-used healthy
    ///   runtime of the same harness;
    /// - otherwise the `use` entries (projected onto this node) in order:
    ///   the first with a healthy runtime wins, the least used such runtime
    ///   (then by name); an entry naming a runtime with no model or effort
    ///   takes its harness's entry's ([`RuntimeConfig::entry_on`]); with
    ///   none left, a task [`Dispatcher::failover`]s and a bot waits.
    fn pick(&self, c: &RuntimeConfig, bot: bool) -> std::result::Result<Pick, NoPick> {
        let now = now_unix();
        // A pinned runtime takes the rule's first entry it serves, else
        // runs on its own default model.
        let pick = |rt: &runtime::Runtime, why: String| {
            let with = c.with(&rt.name, &rt.harness, &rt.providers());
            let task_use = c.is_task_use(with.as_ref());
            Pick {
                agent: rt.name.clone(),
                rule: why,
                with,
                task_use,
                profile: None,
            }
        };
        match (&c.runtime, bot) {
            (Some(name), _) => {
                // A pin naming an agent template (`claude`) that no runtime
                // adopts in place goes to a runtime of that template
                // (`claude-1`, added from /runtimes with its own login).
                let Some(rt) = self.pin_runtime(name, now) else {
                    return Err(self.missing(format!("unknown agent {name}")));
                };
                if rt.healthy(now) {
                    return Ok(pick(rt, c.why.clone()));
                }
                // A sibling on the same logins: a pin to a runtime on a
                // provider key stays on that provider.
                let harness = rt.harness.as_str();
                let held = rt.providers();
                let siblings: Vec<&runtime::Runtime> = self
                    .runtimes
                    .of(harness)
                    .filter(|r| r.providers() == held && self.can_run(&r.name, bot, false))
                    .collect();
                match siblings
                    .iter()
                    .filter(|r| r.healthy(now))
                    .min_by_key(|r| self.in_use(&r.name))
                {
                    Some(other) => Ok(pick(other, c.why.clone())),
                    None => Err(NoPick::Unhealthy {
                        until: runtime::next_healthy_of(siblings.iter().copied(), now),
                        note: format!(
                            "{} {name}: no healthy {harness} runtime: {}",
                            c.why,
                            down_states(&siblings, None, now)
                        ),
                    }),
                }
            }
            (None, _) => {
                let key = &c.rule_key;
                // Runtimes that serve an entry but cannot run it now, each
                // with the first entry it was down for.
                let mut down: Vec<(&runtime::Runtime, &Use)> = Vec::new();
                for u in &c.uses {
                    let fit = self.fit(u, bot);
                    // Among an entry's runtimes, a bot's last session
                    // runtime goes first while it can run (session first,
                    // `axe_core::placement::tuples`); a higher entry that
                    // recovered still wins.
                    let session = c.session_agent.as_deref().and_then(|sa| {
                        fit.iter()
                            .copied()
                            .find(|r| r.name == sa && entry_runs(r, u, now))
                    });
                    if let Some(rt) = session {
                        return Ok(Pick {
                            agent: rt.name.clone(),
                            rule: format!("{key} (session)"),
                            task_use: c.is_task_use(Some(u)),
                            with: Some(c.entry_on(u, &rt.name, &rt.harness, &rt.providers())),
                            profile: None,
                        });
                    }
                    if let Some(rt) = self.least_used(&fit, u, now) {
                        return Ok(Pick {
                            agent: rt.name.clone(),
                            rule: key.clone(),
                            task_use: c.is_task_use(Some(u)),
                            with: Some(c.entry_on(u, &rt.name, &rt.harness, &rt.providers())),
                            profile: None,
                        });
                    }
                    for r in fit {
                        if !down.iter().any(|(d, _)| d.name == r.name) {
                            down.push((r, u));
                        }
                    }
                }
                let tried: Vec<String> = c.uses.iter().map(Use::to_string).collect();
                // A bot waits for its own list: no failover to another
                // harness.
                if let Some(p) = self.failover(c, &down, bot, now).filter(|_| !bot) {
                    return Ok(p);
                }
                if !down.is_empty() {
                    let rts: Vec<&runtime::Runtime> = down.iter().map(|(r, _)| *r).collect();
                    return Err(NoPick::Unhealthy {
                        until: runtime::next_healthy_of(rts.iter().copied(), now),
                        note: format!(
                            "{key}: no healthy runtime for any use entry ({}): {}",
                            tried.join(", "),
                            down_states(&rts, Some(&down), now)
                        ),
                    });
                }
                Err(self.missing(format!(
                    "{key}: no configured agent for any use entry ({})",
                    tried.join(", ")
                )))
            }
        }
    }

    /// The last resort of a rule's pick, once no `use` entry has a runtime
    /// that can run it (`down`: the runtimes that serve an entry, each with
    /// the entry): when none will recover on its own (each needs a login or
    /// is disabled), the least-used healthy runtime of another harness (then
    /// by name), on that runtime's own default model. When every down entry
    /// names a provider (`provider/model`), that runtime needs a working
    /// login for one of those providers: failover never leaves the provider.
    /// A limit or outage that lapses keeps the task waiting for it, and so
    /// does a pin; a rule naming only harnesses with no runtime still
    /// escalates.
    fn failover(
        &self,
        c: &RuntimeConfig,
        down: &[(&runtime::Runtime, &Use)],
        bot: bool,
        now: i64,
    ) -> Option<Pick> {
        let serving = self
            .runtimes
            .runtimes
            .iter()
            .filter(|r| c.uses.iter().any(|u| r.serves(u)));
        if down.is_empty() || runtime::next_lapse_of(serving, now).is_some() {
            return None;
        }
        // A named runtime also lists its harness. Last-resort failover
        // must not silently substitute a sibling on the same harness.
        let listed: Vec<&str> = c
            .uses
            .iter()
            .map(|u| {
                if crate::harness::known(&u.harness) {
                    u.harness.as_str()
                } else {
                    self.runtimes
                        .get(&u.harness)
                        .map_or("", |r| r.harness.as_str())
                }
            })
            .collect();
        let providers: Option<Vec<&crate::provider::Provider>> =
            down.iter().map(|(_, u)| u.provider()).collect();
        let (rt, provider) = self
            .runtimes
            .runtimes
            .iter()
            .filter(|r| !r.harness.is_empty() && !listed.contains(&r.harness.as_str()))
            .filter(|r| r.healthy(now) && self.can_run(&r.name, bot, false))
            .filter_map(|r| match &providers {
                None => Some((r, None)),
                Some(ps) => ps
                    .iter()
                    .find(|p| r.providers().contains(&p.id) && r.provider_ok(p.id))
                    .map(|p| (r, Some(*p))),
            })
            .min_by_key(|(r, _)| (self.in_use(&r.name), r.name.clone()))?;
        let rts: Vec<&runtime::Runtime> = down.iter().map(|(r, _)| *r).collect();
        let states = down_states(&rts, Some(down), now);
        // A runtime holding several providers' keys runs that provider's
        // default model; any other runs its own default.
        let table = crate::harness::get(&rt.harness).is_some_and(|h| h.accumulates());
        // `Other…` has no default: the model the failed rule named on it.
        let with = provider.filter(|_| table).map(|p| Use {
            node: None,
            harness: rt.harness.clone(),
            model: match p.default_model {
                "" => down
                    .iter()
                    .find(|(_, u)| u.provider().is_some_and(|q| q.id == p.id))
                    .and_then(|(_, u)| u.model.clone()),
                m => Some(format!("{}/{m}", p.id)),
            },
            effort: None,
        });
        Some(Pick {
            agent: rt.name.clone(),
            rule: format!("{} failover ({states})", c.rule_key),
            with,
            task_use: false,
            profile: None,
        })
    }

    /// The runtime a pin names: that runtime (or the one adopting agent
    /// `name`'s default login), else a runtime of agent template `name`
    /// that no runtime adopts in place (`claude-1`, added from /runtimes with
    /// its own login), a healthy one first. A template pin names the
    /// harness's own provider, so its runtimes on that provider's logins come
    /// before those on a provider key (a `claude` pin stays on Anthropic
    /// while it has an Anthropic runtime).
    pub(crate) fn pin_runtime<'a>(
        &'a self,
        name: &'a str,
        now: i64,
    ) -> Option<&'a runtime::Runtime> {
        self.runtimes.resolve(name).or_else(|| {
            let of = || self.runtimes.of_agent(name);
            let own = || of().filter(|r| r.providers().is_empty());
            own()
                .find(|r| r.healthy(now))
                .or_else(|| own().next())
                .or_else(|| of().find(|r| r.healthy(now)))
                .or_else(|| of().next())
        })
    }

    /// Returns a claimed task to pending until `until` (Unix seconds),
    /// refunding the run: no runtime it may use is healthy now.
    fn release(&mut self, task_id: i64, claim: &str, until: i64, note: String) -> Result<()> {
        let wait = (until - now_unix()).max(60);
        self.store.request::<bool>(
            "release",
            json!({"task":task_id,"claim":claim,"wait":wait,
                   "note":format!("{}, retrying in {wait}s: {note}", crate::db::HELD_NOTE)}),
        )?;
        Ok(())
    }

    /// Applies the owner's registry changes (`/runtimes` Add and Remove):
    /// between picks, so no run starts on a runtime being removed. Each
    /// answer is `{"runtime", "note"}` or `{"error"}`.
    fn runtime_jobs(&mut self) {
        let jobs = std::mem::take(&mut *self.store.runtime_jobs.lock().unwrap());
        for (q, reply) in jobs {
            let r = match q["kind"].as_str() {
                Some("runtime_add") => self
                    .runtimes
                    .create(&self.cfg, q["harness"].as_str().unwrap_or(""))
                    .map(|name| json!({"runtime": name})),
                // `/runtimes` Install and `axe runtimes install|upgrade`:
                // started here, finished in the background.
                Some("runtime_install") => {
                    self.runtimes.install(q["target"].as_str().unwrap_or(""))
                }
                Some("runtime_upgrade") => self.runtimes.upgrade(q["runtime"].as_str()),
                // `axe runtimes retry`, /runtimes Retry: back to ok now.
                Some("runtime_retry") => {
                    let name = q["runtime"].as_str().unwrap_or("");
                    self.runtimes
                        .retry(name)
                        .map(|note| json!({"runtime": name, "note": note}))
                }
                // `"pending": true`: the portal's Cancel of an add, refused
                // once the runtime's first login passed.
                Some("runtime_remove") => {
                    let name = q["runtime"].as_str().unwrap_or("");
                    let live = self.in_use(name);
                    match q["pending"] == true {
                        true => self.runtimes.cancel_add(name, live),
                        false => self.runtimes.remove(name, live),
                    }
                    .map(|note| json!({"runtime": name, "note": note}))
                }
                // A login started (a form signed, a web login run): an
                // added runtime waits for it. Nobody waits for the answer.
                Some("runtime_login_started") => {
                    let name = q["runtime"].as_str().unwrap_or("");
                    self.runtimes
                        .login_started(name, q["until"].as_i64().unwrap_or(0));
                    Ok(json!({"runtime": name}))
                }
                // `axe admission hold|release` through the server: the hold
                // stays a file on this host, read before every claim.
                Some("admission_hold") => serde_json::from_value(q["hold"].clone())
                    .map_err(anyhow::Error::from)
                    .and_then(|h: admission::Hold| {
                        admission::write_hold(&self.hold_path, &h)?;
                        Ok(json!({"hold": admission::HoldState::Active(h).json(),
                                  "path": self.hold_path.display().to_string()}))
                    }),
                Some("admission_release") => admission::remove_hold(&self.hold_path)
                    .map(|r| json!({"released": r, "path": self.hold_path.display().to_string()})),
                _ => Err(anyhow::anyhow!("unknown runtime job")),
            };
            let _ = reply.try_send(r.unwrap_or_else(|e| json!({"error": format!("{e:#}")})));
        }
    }

    /// Lapses limits, probes logins and sends pending runtime cards.
    fn runtime_tick(&mut self) {
        self.runtime_jobs();
        // The one registry: the sealed form desk logs in from this copy.
        *self.store.runtimes.lock().unwrap() = Some(self.runtimes.runtimes.clone());
        let removed = self.runtimes.tick(now_unix());
        self.alerts.extend(removed);
        let logins = std::mem::take(&mut *self.store.logins.lock().unwrap());
        for (name, provider) in logins {
            self.runtimes.check_login(&name, provider.as_deref());
        }
        let checked = self.runtimes.probe();
        self.alerts.extend(checked);
        let mut i = 0;
        while i < self.alerts.len() {
            let a = self.alerts[i].clone();
            // The runtime (or its provider login) recovered before the card
            // went out: no card. A removed runtime's card always goes out.
            let rt = self.runtimes.get(&a.runtime);
            // A login check's card answers the owner's login: about the
            // runtime's state, even when it names the provider whose new
            // key it checked (a failed one is gone).
            let check = matches!(a.class.as_str(), runtime::LOGIN_OK | runtime::LOGIN_FAILED);
            let current = match a.provider.as_ref().filter(|_| !check) {
                Some(p) => rt
                    .and_then(|r| r.health.providers.get(p))
                    .map(|s| match s.as_str() {
                        crate::failure::OUT_OF_CREDIT => runtime::LIMITED,
                        s => s,
                    }),
                None => rt.map(|r| r.health.state.as_str()),
            };
            if a.state != runtime::REMOVED && current != Some(a.state.as_str()) {
                self.alerts.remove(i);
                continue;
            }
            match self.store.client.send::<Value>(
                "POST",
                "/api/dispatcher/runtime-alert",
                a.to_json(),
            ) {
                Ok(v) => {
                    axe_core::info!(
                        "axe node: runtime {} turned {}: card {v}",
                        a.runtime,
                        a.state
                    );
                    // A login check's card, a nearly-out card and a
                    // provider login's card are no runtime state episode of
                    // their own.
                    if !matches!(
                        a.class.as_str(),
                        runtime::LOGIN_OK
                            | runtime::LOGIN_FAILED
                            | runtime::NEARLY_OUT
                            | runtime::INSTALLED
                            | runtime::INSTALL_FAILED
                    ) && !a.credit_check()
                        && a.provider.is_none()
                    {
                        let episode = runtime::alert_episode(&a.class, &a.state);
                        self.runtimes.alerted(&a.runtime, episode);
                    }
                    self.alerts.remove(i);
                    self.alert_failed = false;
                }
                Err(e) => {
                    if !self.alert_failed {
                        axe_core::warn!("axe node: runtime {} card not sent yet: {e:#}", a.runtime);
                    }
                    self.alert_failed = true;
                    i += 1;
                }
            }
        }
    }

    /// Records what a finished run of runtime `name` said about its login:
    /// the latest quota (from the harness's quota source), and a failure
    /// class that marks the runtime, or `provider`'s login on it.
    /// `started_at`: when the run read the runtime's login (Unix seconds).
    fn note_runtime(
        &mut self,
        name: &str,
        provider: Option<&str>,
        failure: Option<&crate::failure::Failure>,
        log: &std::path::Path,
        started_at: i64,
    ) {
        let quota = self.runtimes.get(name).and_then(|r| {
            let h = crate::harness::get(&r.harness)?;
            h.quota.read(log, r.login_root().as_deref())
        });
        // A quota the CLI reports through a command is read when it ends.
        self.runtimes.start_usage(name);
        if let Some(q) = quota {
            // Nearly out: one card per runtime per quota window.
            if let Some(alert) = self.runtimes.set_quota(name, q) {
                self.alerts.push(alert);
            }
        }
        let Some(f) = failure else {
            return;
        };
        let backoff = crate::failure::api_backoff_seconds(1);
        if let Some(alert) =
            self.runtimes
                .mark_run(name, provider, f, backoff, now_unix(), started_at)
        {
            self.alerts.push(alert);
        }
        let r = self.runtimes.get(name);
        axe_core::info!(
            "axe node: runtime {name}: {} -> {}",
            f.class,
            r.map_or("?", |r| r.health.state.as_str())
        );
    }

    /// Replaces the resource gate (tests use controlled samples and clocks).
    pub fn with_gate(mut self, gate: Gate) -> Self {
        self.admission = gate.handle();
        self.gate = Some(gate);
        self
    }

    /// Reads the admission hold from `path` instead of `admission::hold_path()`.
    pub fn with_hold_path(mut self, path: PathBuf) -> Self {
        self.hold_path = path;
        self
    }

    /// Lets the node replace its binary `exe` with what `fetch` returns
    /// (`[node] auto_upgrade`); without it the node only pauses on skew.
    pub fn with_self_upgrade(mut self, exe: PathBuf, fetch: crate::self_upgrade::Fetch) -> Self {
        let up = std::mem::replace(
            &mut self.up,
            crate::self_upgrade::Upgrader::new(Default::default(), false),
        );
        self.up = up.with_exec(exe, fetch);
        self
    }

    /// What the process before this one handed over across a re-exec.
    pub fn handed(&mut self, h: &crate::self_upgrade::Handoff) {
        self.up.handed(h);
        self.send_upgrade_reports();
    }

    /// The upgrade to finish once [`Dispatcher::run`] returned: it drained
    /// for it.
    pub fn take_upgrade(&mut self) -> Option<crate::self_upgrade::Ready> {
        self.ready.take()
    }

    /// Draining to exit: for a rollout (SIGUSR1) or for a self-upgrade.
    /// The node stops once its runs are done.
    fn exiting(&self) -> bool {
        self.store.draining.load(Ordering::SeqCst)
            || matches!(self.skew, crate::self_upgrade::Step::Drain(_))
    }

    /// The drain the server holds for this node (`axe node drain`): the
    /// node keeps running, claims no new task and holds scheduled service
    /// runs; its bots keep answering; its long-running services stay up
    /// unless `stop_services`.
    fn server_drain(&self) -> crate::node_link::ServerDrain {
        *self.store.server_drain.lock().unwrap()
    }

    /// Draining: to exit ([`Dispatcher::exiting`]) or by the server
    /// ([`Dispatcher::server_drain`]). No new task session starts.
    fn draining(&self) -> bool {
        self.exiting() || self.server_drain().draining
    }

    /// Services are kept stopped: an exit drain, or a server drain that
    /// stops them.
    fn services_held(&self) -> bool {
        let d = self.server_drain();
        self.exiting() || (d.draining && d.stop_services)
    }

    /// One self-upgrade tick: poll the server's build when due, decide, and
    /// send the step reports.
    fn skew_tick(&mut self) {
        use crate::self_upgrade::Step;
        let now = Instant::now();
        // The register reply on each new link says the server's build; one
        // that restarts drops the link. Only a paused node, with work held,
        // asks in between.
        let paused = matches!(self.skew, Step::Pause(_));
        if self.up.poll_due(now, paused) && (paused || !self.store.push.full()) {
            self.poll_version();
        }
        let server = self.store.server.lock().unwrap().clone();
        let was_draining = matches!(self.skew, Step::Drain(_));
        self.skew = self.up.tick(&server, now);
        match &self.skew {
            Step::Drain(_) => self.up.draining(),
            // Called off (the server went back): a rollout drain goes on,
            // anything else admits again.
            _ if was_draining && !self.store.draining.load(Ordering::SeqCst) => {
                self.drain = None;
                self.drain_since = None;
                self.services_warned_until = None;
            }
            _ => {}
        }
        self.send_upgrade_reports();
    }

    /// `GET /api/version` into what the node knows of the server.
    fn poll_version(&mut self) {
        let v = self
            .store
            .client
            .clone()
            .fail_fast(Duration::from_secs(5))
            .get::<crate::version::Version>("/api/version", &[]);
        match v {
            Ok(v) if v.build.is_some() => {
                let mut s = self.store.server.lock().unwrap();
                s.build = v.build;
                s.protocol = v.protocol;
                s.min_protocol = v.min_protocol;
            }
            Ok(_) => {}
            Err(e) => axe_core::warn!("axe node: server version check failed: {e:#}"),
        }
    }

    /// `r`, with a 426 turned into a pause (the node never exits on skew).
    fn tolerate_skew(&mut self, r: Result<()>) -> Result<()> {
        let Err(e) = r else { return Ok(()) };
        let Some(u) = crate::version::UpgradeRequired::of(&e).cloned() else {
            return Err(e);
        };
        {
            let mut s = self.store.server.lock().unwrap();
            s.min_protocol = s.min_protocol.max(u.min_protocol);
        }
        self.up.poll_soon();
        self.skew_tick();
        Ok(())
    }

    /// Sends queued self-upgrade reports, oldest first; best effort.
    fn send_upgrade_reports(&mut self) {
        while let Some(r) = self.up.reports.first() {
            let mut body = serde_json::to_value(r).expect("report serializes");
            // Which node upgrades: the server tracks each one's own.
            body["id"] = json!(self.store.journal.lock().unwrap().id.clone());
            match self
                .store
                .client
                .clone()
                .fail_fast(Duration::from_secs(5))
                .send::<Value>("POST", "/api/dispatcher/upgrade", body)
            {
                Ok(_) => {
                    self.up.reports.remove(0);
                }
                Err(e) if crate::client::retryable(&e) => return,
                Err(e) => {
                    axe_core::warn!("axe node: upgrade report dropped: {e:#}");
                    self.up.reports.remove(0);
                }
            }
        }
    }

    /// The manual admission hold now; journals each change of state.
    fn hold(&mut self) -> admission::HoldState {
        let hold = admission::read_hold(&self.hold_path, time::OffsetDateTime::now_utc());
        let reason = hold.reason();
        if reason != self.hold_logged {
            match (&reason, &hold) {
                (Some(r), _) => axe_core::info!("axe admission: task admission held: {r}"),
                (None, admission::HoldState::Expired(h)) => {
                    axe_core::info!(
                        "axe admission: hold expired at {}; admitting tasks",
                        h.until
                    )
                }
                (None, _) => axe_core::info!("axe admission: hold released; admitting tasks"),
            }
            self.hold_logged = reason;
        }
        if let admission::HoldState::Expired(h) = &hold {
            self.hold_lapsed(h);
        }
        hold
    }

    /// Reports a lapsed hold to the server once, so its holder is told, then
    /// removes the file. A failed report is retried a minute later; the
    /// expired file admits meanwhile.
    fn hold_lapsed(&mut self, h: &admission::Hold) {
        if self.lapse_retry.is_some_and(|at| Instant::now() < at) {
            return;
        }
        let body = json!({"hold": h, "live_tasks": self.live_tasks()});
        match self
            .store
            .client
            .send::<serde_json::Value>("POST", "/api/admission/lapsed", body)
        {
            Ok(_) => {
                self.lapse_retry = None;
                if let Err(e) = admission::remove_hold(&self.hold_path) {
                    axe_core::warn!("axe admission: {e:#}");
                }
            }
            Err(e) => {
                if self.lapse_retry.is_none() {
                    axe_core::warn!("axe admission: lapsed hold report failed: {e:#}");
                }
                self.lapse_retry = Some(Instant::now() + Duration::from_secs(60));
            }
        }
    }

    /// Latest resource admission status, as reported to the server.
    pub fn admission(&self) -> admission::Handle {
        Arc::clone(&self.admission)
    }

    /// Live agent sessions, task and bot runs.
    pub fn live(&self) -> usize {
        self.runs.len() + self.pre_checks.len() + self.live_bots()
    }

    /// Live task runs; with deferred fallbacks they fill `[pool] total`.
    pub fn live_tasks(&self) -> usize {
        self.runs.len() + self.pre_checks.len()
    }

    /// Live bot runs; they fill `[pool] bots`, never `[pool] total`.
    pub fn live_bots(&self) -> usize {
        self.bots.len() + self.preparing.len()
    }

    /// Task and bot slot use for `axe admission show`: `bots.total` is the
    /// configured cap; with none the server says how many bots are active.
    fn pools(&self) -> serde_json::Value {
        let bots_total = match self.cfg.pool_bots() {
            Some(n) => Some(n),
            // The server counts them itself.
            None if self.store.push.full() => None,
            None => self
                .store
                .client
                .get::<Vec<serde_json::Value>>("/api/bots", &[])
                .ok()
                .map(|b| b.iter().filter(|b| b["state"] == "active").count()),
        };
        json!({
            "tasks": {"used": self.runs.len() + self.pre_checks.len() + self.deferred.len(), "total": self.cfg.pool_total()},
            "bots": {"used": self.live_bots(), "total": bots_total,
                "configured": self.cfg.pool_bots()},
        })
    }

    /// Running runs by kind, for node samples (`node_metrics::Runs`).
    pub fn running(&self) -> node_metrics::Runs {
        let mut r = node_metrics::Runs::default();
        let owners = self
            .runs
            .iter()
            .map(|x| &x.owner)
            .chain(self.pre_checks.iter().map(|p| &p.owner));
        for o in owners {
            *r.task.entry(o.clone()).or_default() += 1;
        }
        for b in &self.bots {
            *r.bot.entry(b.name.clone()).or_default() += 1;
        }
        (r.service, r.scheduled) = self.services.alive_by_kind();
        r
    }

    /// A node sample when one is due (every `[node_metrics] sample_seconds`).
    fn node_sample(&mut self) -> Option<node_metrics::Sample> {
        if Instant::now() < self.next_sample {
            return None;
        }
        let runs = self.running();
        let every = Duration::from_secs(self.cfg.node_metrics.sample_seconds);
        self.next_sample = Instant::now() + every;
        Some(self.node_sampler.sample(runs))
    }

    /// Fresh-session fallbacks waiting for resource admission.
    pub fn deferred(&self) -> usize {
        self.deferred.len()
    }

    /// One poll: reap finished sessions, take a due resource sample, then admit
    /// ready work. Tests drive the node with this and a fake clock.
    pub fn poll(&mut self) -> Result<()> {
        self.reap()?;
        self.reap_bots()?;
        self.update_activity()?;
        if let Some(g) = &mut self.gate {
            g.tick();
        }
        self.runtime_tick();
        self.schedule()?;
        self.report_admission();
        Ok(())
    }

    /// Kills live sessions and escalates their tasks, as on SIGTERM.
    pub fn shutdown(&mut self) -> Result<()> {
        self.stop_all()
    }

    /// Publishes the admission status to the server when it changes, with
    /// each node sample and on a new link (polling: after each new resource
    /// sample, and at least every `REPORT_EVERY`), so `axe admission show`
    /// and `axe task show` describe this node. Best effort: a failed report only
    /// lets the server's copy go stale, which it then reports as unknown.
    fn report_admission(&mut self) {
        let samples = self.gate.as_ref().map_or(0, |g| g.samples());
        // Slot use changes are reported at once too.
        let used = (self.runs.len() + self.deferred.len(), self.live_bots());
        // So is a hold being set, released or expiring.
        let hold = self.hold();
        let runtimes = self.runtimes.heartbeat(|n| self.in_use(n), now_unix());
        let draining = self.draining();
        let skew = match &self.skew {
            crate::self_upgrade::Step::Run => None,
            crate::self_upgrade::Step::Pause(w) | crate::self_upgrade::Step::Drain(w) => {
                Some(w.clone())
            }
        };
        let held = json!([
            hold.json(),
            runtimes,
            draining,
            skew,
            self.server_drain().stop_services,
            // A speech model download's progress, or another model change.
            self.store.stt.version()
        ]);
        // A due node sample rides on the report (`node_metrics.rs`).
        let sample = self.node_sample();
        let full = self.store.push.full();
        let link = self.store.push.link();
        let same = self
            .reported
            .as_ref()
            .is_some_and(|r| r.used == used && r.held == held);
        if !full
            && same
            && sample.is_none()
            && self
                .reported
                .as_ref()
                .is_some_and(|r| r.samples == samples && r.at.elapsed() < REPORT_EVERY)
        {
            return;
        }
        let (id, generation) = {
            let j = self.store.journal.lock().unwrap();
            (j.id.clone(), j.generation.clone())
        };
        let mut view = admission::view(&self.admission);
        admission::apply_hold(&mut view, &hold);
        if let (crate::self_upgrade::Step::Pause(why), false) = (&self.skew, draining) {
            view["admitting"] = json!(false);
            view["reason"] = json!(why);
            view["restarting"] = json!(false);
        }
        if draining {
            // A drain admits no new task session either: say so first, with
            // the unit and since when, so it is not taken for pressure.
            let since = self.drain_since.get_or_insert_with(db::now).clone();
            let why = match (&self.skew, self.store.draining.load(Ordering::SeqCst)) {
                (_, false) if !self.exiting() => {
                    let services = if self.server_drain().stop_services {
                        "services stopped"
                    } else {
                        "long-running services keep running"
                    };
                    format!("node drained (axe node drain; {services}) since {since}")
                }
                (crate::self_upgrade::Step::Drain(w), false) => format!("{w} since {since}"),
                _ => drain_reason(node_unit().as_deref(), &since),
            };
            let reason = match view["reason"]
                .as_str()
                .filter(|_| view["admitting"] == false)
            {
                Some(r) => format!("{why}; {r}"),
                None => why,
            };
            view["admitting"] = json!(false);
            view["reason"] = json!(reason);
            view["restarting"] = json!(false);
            view["draining"] = json!(true);
        }
        if full
            && same
            && sample.is_none()
            && self
                .reported
                .as_ref()
                .is_some_and(|r| r.link == link && admission::same_view(&r.view, &view))
        {
            return;
        }
        let said = view.clone();
        if full {
            view[admission::ON_CHANGE] = json!(true);
        }
        view["pools"] = self.pools();
        view["runtimes"] = runtimes;
        view["forms"] = self.form_key.clone();
        view["stt"] = self.store.stt.report();
        let mut body = json!({"id":id,"generation":generation,"admission":view});
        if let Some(s) = sample {
            body["sample"] = json!(s);
        }
        let sent =
            self.store
                .client
                .send::<serde_json::Value>("POST", "/api/dispatcher/admission", body);
        // The server's drain rides on its reply, and the speech model it
        // set for this node (absent from a server before per-node models).
        if let Ok(v) = &sent {
            crate::node_link::set_drain(
                &self.store.server_drain,
                crate::node_link::ServerDrain::of(v),
            );
            if let Some(m) = v.get("stt_model") {
                self.store.stt.set_configured(m.as_str().map(String::from));
            }
        }
        if !self.draining() {
            self.drain_since = None;
        }
        let failed = sent.err();
        // Log the first failure of a streak only, so an unreachable server
        // cannot flood the journal every sample.
        if let Some(e) = &failed {
            if self.reported.is_some() {
                axe_core::warn!("axe node: admission report failed: {e:#}");
            }
            self.reported = None;
        } else {
            self.reported = Some(Reported {
                samples,
                used,
                held,
                view: said,
                at: Instant::now(),
                link,
            });
        }
    }

    pub fn run(&mut self, once: bool, stop: Arc<AtomicBool>) -> Result<()> {
        // The link outlives a stop until the loop is done, so the services'
        // last state goes out on it.
        self.store.push.held.store(true, Ordering::SeqCst);
        let r = self.run_loop(once, stop);
        self.store.push.close(Duration::from_secs(5));
        r
    }

    fn run_loop(&mut self, once: bool, stop: Arc<AtomicBool>) -> Result<()> {
        // Below the server's `min_protocol` the import waits for the pause
        // to end (the node never exits on skew).
        let mut rules_pending = false;
        match self.init_rules() {
            Err(e) if !once && crate::version::UpgradeRequired::of(&e).is_some() => {
                rules_pending = true;
                self.tolerate_skew(Err(e))?;
            }
            r => r?,
        }
        let bots = self
            .cfg
            .pool_bots()
            .map_or("one per active bot".to_string(), |n| n.to_string());
        axe_core::info!("axe node: pool total={} bots={bots}", self.cfg.pool_total());
        let now = now_unix();
        let list: Vec<String> = self
            .runtimes
            .runtimes
            .iter()
            .map(|r| format!("{} ({}, {})", r.name, r.harness, r.state(now)))
            .collect();
        axe_core::info!("axe node: runtimes {}", list.join(", "));
        match &self.gate {
            Some(g) => axe_core::info!("axe node: resource admission {}", g.summary()),
            None => axe_core::info!("axe node: resource admission off (no [resources])"),
        }
        let poll = Duration::from_secs(self.cfg.poll_seconds);
        let mut next_poll = Instant::now();
        let mut next_bot_poll = Instant::now();
        let mut next_slow = Instant::now();
        let mut scheduled = false;
        loop {
            if stop.load(Ordering::SeqCst) {
                self.stop_all()?;
                return Ok(());
            }
            self.reap()?;
            self.reap_bots()?;
            // Run logs and runtime logins keep the general tick's pace, not
            // the bot tick's (a single pass runs them every step, as before).
            let slow = once || Instant::now() >= next_slow;
            if slow {
                next_slow = Instant::now() + TICK;
                self.update_activity()?;
            }
            if !once {
                self.services_tick();
            }
            let reopened = self.gate.as_mut().is_some_and(|g| g.tick());
            if slow {
                self.runtime_tick();
                // A single pass (`--once`) never pauses or upgrades: it
                // reports a skew as the error it is.
                if !once {
                    self.skew_tick();
                }
            }
            self.report_admission();
            if self.exiting() {
                if self.drain_step()? {
                    let hands_over = self.hands_over();
                    // Drained for an upgrade (not a rollout, which restarts
                    // the node itself): `axe node` swaps and re-execs.
                    let ready = match self.store.draining.load(Ordering::SeqCst) {
                        false => self.up.take_ready(),
                        true => None,
                    };
                    // Deferred fallbacks hold claims without a process and bots
                    // past their grace are still live: release them as a stop
                    // does, so a restart needs no reconciliation. Task runs
                    // the new build adopts keep running.
                    match ready {
                        Some(mut ready) if hands_over => {
                            self.stop_all_but(true)?;
                            ready.runs = self.hand_over();
                            self.ready = Some(ready);
                        }
                        ready => {
                            self.stop_all()?;
                            self.ready = ready;
                        }
                    }
                    return Ok(());
                }
                // Task runs may outlast the drain window, and bots warned of
                // their services stopping prepare for it: bots keep answering.
                let warning = self
                    .services_warned_until
                    .is_some_and(|t| Instant::now() < t);
                if self.pushed(once) {
                    // Pushed bot wakes go on while bots may answer; the
                    // rest are refused (the server offers them again).
                    self.send_telemetry();
                    let r = match !self.runs.is_empty() || warning {
                        true => self.take_dispatches(),
                        false => self.refuse_dispatches("draining"),
                    };
                    self.tolerate_skew(r)?;
                } else if (!self.runs.is_empty() || warning) && Instant::now() >= next_bot_poll {
                    let r = self.schedule_bots();
                    self.tolerate_skew(r)?;
                    next_bot_poll = Instant::now() + TICK;
                }
                self.nap(Duration::from_millis(200), &stop);
                continue;
            }
            if once {
                // A single pass waits for a complete CPU window instead of
                // reporting startup as pressure.
                let warming = self.gate.as_ref().is_some_and(|g| g.warming_up());
                if !scheduled && warming {
                    let due = self.gate.as_ref().map_or(TICK, |g| g.until_due());
                    sleep_interruptible(due.min(TICK), &stop);
                    continue;
                }
                // Deferred fallbacks hold claims: retry them when admission reopens.
                if !scheduled || (reopened && !self.deferred.is_empty()) {
                    self.schedule()?;
                    scheduled = true;
                }
                if self.live() == 0 && self.deferred.is_empty() {
                    return Ok(());
                }
                sleep_interruptible(Duration::from_millis(200), &stop);
                continue;
            }
            // Paused on skew: no claim and no new bot run; what runs goes on.
            let mut paused = matches!(self.skew, crate::self_upgrade::Step::Pause(_));
            // Drained by the server: no new task (the server lists none
            // either); bot wakes go on, so its bots hear of the drain.
            let drained = self.server_drain().draining;
            if rules_pending && !paused {
                let r = self.init_rules();
                rules_pending = r.is_err();
                self.tolerate_skew(r)?;
                paused = matches!(self.skew, crate::self_upgrade::Step::Pause(_));
            }
            if self.pushed(once) {
                // The server pushes ready work (`dispatch/pushed.rs`): the
                // node tells its room, takes what came and retries its
                // deferred fallbacks; it lists and claims nothing itself.
                self.send_telemetry();
                if (reopened || Instant::now() >= next_poll) && !paused {
                    let r = self.schedule_deferred().map(|_| ());
                    self.tolerate_skew(r)?;
                    next_poll = Instant::now() + poll;
                }
                let r = self.take_dispatches();
                self.tolerate_skew(r)?;
                next_bot_poll = Instant::now() + BOT_TICK;
            } else {
                if reopened || Instant::now() >= next_poll {
                    if !paused && !drained {
                        let r = self.schedule();
                        self.tolerate_skew(r)?;
                    }
                    next_poll = Instant::now() + poll;
                    next_bot_poll = Instant::now() + BOT_TICK;
                }
                // Bot wakes (messages) are latency sensitive: check them every bot tick.
                if Instant::now() >= next_bot_poll {
                    if !paused {
                        let r = self.schedule_bots();
                        self.tolerate_skew(r)?;
                    }
                    next_bot_poll = Instant::now() + BOT_TICK;
                }
            }
            let until_poll = next_poll.saturating_duration_since(Instant::now());
            let mut wait = TICK
                .min(until_poll)
                .min(next_bot_poll.saturating_duration_since(Instant::now()));
            if let Some(g) = &self.gate {
                wait = wait.min(g.until_due());
            }
            self.nap(wait, &stop);
        }
    }

    /// Sleeps `d`, or less: until a stop, or (under push dispatch) until
    /// the server pushes work or a cancel.
    fn nap(&self, d: Duration, stop: &AtomicBool) {
        if !self.store.push.on() {
            return sleep_interruptible(d, stop);
        }
        let end = Instant::now() + d;
        while !stop.load(Ordering::SeqCst) && Instant::now() < end {
            if !self.store.push.inbox.lock().unwrap().is_empty()
                || !self.store.push.cancels.lock().unwrap().is_empty()
                || !self.store.push.fenced.lock().unwrap().is_empty()
                || self.store.push.services.lock().unwrap().is_some()
                || !self.store.push.voices.lock().unwrap().is_empty()
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Live task runs carry over this drain's re-exec: a self-upgrade drain
    /// (not a rollout) to a build that adopts them.
    fn hands_over(&self) -> bool {
        !self.store.draining.load(Ordering::SeqCst)
            && matches!(self.skew, crate::self_upgrade::Step::Drain(_))
            && self.up.adopts()
    }

    /// One drain tick: past the deadline, abort unprotected task runs. True
    /// once every task run has ended (or, when they carry over the upgrade,
    /// every pre-check) and bots have finished or used their grace.
    fn drain_step(&mut self) -> Result<bool> {
        let now = Instant::now();
        let grace = Duration::from_secs(self.cfg.drain_abort_seconds);
        let hands_over = self.hands_over();
        // A rollout drain aborts unprotected task runs at its deadline; an
        // upgrade drain only with `upgrade_abort_unprotected`.
        let aborts = self.store.draining.load(Ordering::SeqCst) || self.up.abort_unprotected;
        self.drain.get_or_insert_with(|| {
            if hands_over {
                axe_core::info!("axe node: draining; task runs carry over the upgrade");
            } else if aborts {
                axe_core::info!(
                    "axe node: draining; aborting unprotected task runs after {}s",
                    grace.as_secs()
                );
            } else {
                axe_core::info!("axe node: draining; waiting for every run");
            }
            Drain {
                abort_at: now + grace,
                next_check: now,
                bots_until: None,
            }
        });
        // Services keep running until their bots had the warning window.
        let warned = self.warn_services_stop(now);
        let drain = self.drain.as_mut().expect("drain set above");
        if (hands_over || self.runs.is_empty()) && self.pre_checks.is_empty() {
            let until = *drain
                .bots_until
                .get_or_insert(now.max(warned) + DRAIN_BOT_GRACE);
            return Ok(now >= warned && (self.live_bots() == 0 || now >= until));
        }
        if aborts && now >= drain.abort_at && now >= drain.next_check {
            drain.next_check = now + DRAIN_CHECK;
            match hands_over {
                true => self.stop_pre_checks(DRAIN_ABORT_NOTE)?,
                false => self.abort_unprotected()?,
            }
        }
        Ok(false)
    }

    /// Aborts every task run the server does not hold as protected; the server
    /// returns each task to pending, in its session, with its budget intact.
    fn abort_unprotected(&mut self) -> Result<()> {
        self.stop_pre_checks("aborted by rollout drain")?;
        let mut i = 0;
        while i < self.runs.len() {
            let run_id = self.runs[i].run_id;
            if !self
                .store
                .request::<bool>("drain_abort", json!({"run":run_id}))?
            {
                i += 1;
                continue;
            }
            self.runs[i].drain_aborting = true;
            if let Err(e) = kill_tree(&mut self.runs[i].child) {
                axe_core::warn!("axe node: run {run_id} drain abort unconfirmed: {e:#}");
                i += 1;
                continue;
            }
            let run = self.runs.swap_remove(i);
            self.finish(run, None, DRAIN_ABORT_NOTE.into())?;
        }
        Ok(())
    }

    /// Admits ready bots, then ready tasks one at a time, oldest first, until
    /// the task pool is full or no ready work is left.
    fn schedule(&mut self) -> Result<()> {
        // Ready bots go first, in their own pool; the gate's normal pause does
        // not hold them (only its hard floor does).
        self.schedule_bots()?;
        if !self.schedule_deferred()? {
            return Ok(());
        }
        self.schedule_ready()
    }

    /// Deferred fallbacks already hold their claims and task slots: they go
    /// before new claims, each behind its own fresh admission check. False
    /// when the gate held one.
    fn schedule_deferred(&mut self) -> Result<bool> {
        while !self.deferred.is_empty() {
            if let Some(g) = &mut self.gate {
                if !g.check() {
                    return Ok(false);
                }
            }
            let d = self.deferred.remove(0);
            let task = self
                .store
                .request::<Task>("task", json!({"task":d.task_id}))?;
            // Someone resolved the task meanwhile: the claim is gone.
            if task.state != "in_progress" || task.claimed_by.as_deref() != Some(&d.claim) {
                continue;
            }
            if let Err(e) = self.spawn(&task, &d.pick, &d.claim, None, false) {
                self.block_claimed(task.id, &d.claim, format!("{e:#}"))?;
            }
        }
        Ok(true)
    }

    /// Claims ready tasks (pull) while the task pool has room.
    fn schedule_ready(&mut self) -> Result<()> {
        while self.live_tasks() + self.deferred.len() < self.cfg.pool_total() {
            // One ready task per owner, fairest first (`db::ready_heads`).
            let Some(next) = self
                .store
                .request::<Vec<db::Ready>>("ready", json!({}))?
                .into_iter()
                .next()
            else {
                return Ok(());
            };
            // A manual hold claims nothing; it is read before every claim so an
            // expiry re-admits without a restart.
            if self.hold().reason().is_some() {
                return Ok(());
            }
            // No healthy runtime: claim nothing (no run budget spent).
            let now = now_unix();
            let held = (!self.runtimes.any_healthy(now)).then(|| {
                let all: Vec<&str> = self
                    .runtimes
                    .runtimes
                    .iter()
                    .map(|r| r.harness.as_str())
                    .collect();
                self.unhealthy_states(&all, now)
            });
            if held != self.runtime_hold_logged {
                match &held {
                    Some(_) if self.runtimes.runtimes.is_empty() => axe_core::info!(
                        "axe node: claims held: no runtime; add one with `axe runtimes add <harness>` \
                         or the portal's Runtimes view"
                    ),
                    Some(why) => {
                        axe_core::info!("axe node: claims held: no healthy runtime ({why})")
                    }
                    None => axe_core::info!("axe node: a runtime is healthy again; claiming"),
                }
                self.runtime_hold_logged = held.clone();
            }
            if held.is_some() {
                return Ok(());
            }
            // Fresh resource sample before every claim, so each slot gets its own
            // decision and a paused gate claims nothing (no run budget spent).
            if let Some(g) = &mut self.gate {
                if !g.check() {
                    return Ok(());
                }
            }
            self.admit_one(&next, None)?;
        }
        Ok(())
    }

    /// Claims and spawns `next` with the limits its labels and owner
    /// resolve to. A task someone else claimed meanwhile is skipped: the
    /// caller lists the ready tasks again.
    /// A pushed task names its lease's `fence`. Returns whether it claimed.
    fn admit_one(&mut self, next: &db::Ready, fence: Option<i64>) -> Result<bool> {
        let limits = self.limits(&next.labels, next.owner.as_deref());
        let claim_id = format!("dispatch:{}", uuid::Uuid::new_v4());
        let mut body = json!({"task":next.id,"claim":claim_id,"max_runs":limits.max_runs});
        if let Some(f) = fence {
            body["fence"] = json!(f);
        }
        let task = match self.store.request::<Claim>("claim", body)? {
            Claim::Claimed(t) => *t,
            Claim::Blocked(_) | Claim::None => return Ok(false),
        };
        if let Some(f) = fence {
            self.store.set_fence(format!("task:{}", task.id), f)?;
        }
        self.admit_claimed(task, claim_id)?;
        Ok(true)
    }

    /// Spawns claimed `task` (or its pre-check), or gives the claim back.
    fn admit_claimed(&mut self, task: Task, claim_id: String) -> Result<()> {
        // The claimed task's own labels and owner, should they have changed.
        let limits = self.limits(&task.labels, task.owner.as_deref());
        let mut resume = self
            .store
            .request::<Option<db::Session>>("session", json!({"task":task.id}))?;
        // A rollout's abort costs the session none of its resume budget.
        let events = self
            .store
            .request::<Vec<db::Event>>("events", json!({"task":task.id}))?;
        let interrupted = events
            .iter()
            .rev()
            .find(|e| matches!(e.kind.as_str(), "run_start" | "run_interrupted"))
            .is_some_and(|e| e.kind == "run_interrupted");
        let first_run = !events.iter().any(|e| e.kind == "run_start");
        let profile = self.profile(task.id);
        let now = now_unix();
        // The runtime the stored session resumes on, or why it starts fresh.
        let mut fallback = None;
        let resume_on = resume.as_ref().and_then(|session| {
            let rt = self.runtimes.resolve(&session.agent);
            fallback = match rt {
                None => Some("stored agent no longer exists".to_string()),
                Some(_)
                    if limits
                        .max_resumes
                        .is_some_and(|max| !interrupted && session.resume_count >= max) =>
                {
                    Some("max_resumes reached".into())
                }
                Some(rt) if !self.can_run(&rt.name, false, true) => {
                    Some("stored agent has no resume_cmd".into())
                }
                Some(rt) if !rt.healthy(now) => {
                    Some(format!("stored runtime {} is {}", rt.name, rt.state(now)))
                }
                Some(_) => None,
            };
            rt.filter(|_| fallback.is_none()).map(|r| r.name.clone())
        });
        let config = self.runtime_config(json!({"task":task.id}), limits)?;
        let picked = if let Some(name) = resume_on {
            // The stored session resumes on its own runtime, with the model
            // and effort the rule gives that runtime's harness.
            let with = self
                .runtimes
                .get(&name)
                .and_then(|r| config.with(&r.name, &r.harness, &r.providers()));
            let task_use = config.is_task_use(with.as_ref());
            Ok(Pick {
                agent: name,
                rule: config.rule_key.clone(),
                with,
                task_use,
                profile: None,
            })
        } else {
            self.pick(&config, false)
        };
        let pick = match picked {
            Ok(p) => Pick { profile, ..p },
            Err(NoPick::Unhealthy { until, note }) => {
                self.release(task.id, &claim_id, until, note)?;
                return Ok(());
            }
            Err(e) => {
                self.block_claimed(task.id, &claim_id, e.note())?;
                return Ok(());
            }
        };
        if let Some(reason) = fallback {
            self.store.request::<serde_json::Value>("note",json!({"task":task.id,"claim":claim_id,"note":format!("fresh session fallback: {reason}")}))?;
            resume = None;
        }
        // A routine's pre-check runs before the task's first agent run only.
        if let Some(cmd) = pick.profile.as_ref().and_then(|p| p.pre_check.clone()) {
            if first_run && resume.is_none() {
                if let Err(e) = self.start_pre_check(&task, &pick, &claim_id, &cmd) {
                    self.block_claimed(task.id, &claim_id, format!("pre-check: {e:#}"))?;
                }
                return Ok(());
            }
        }
        if let Err(e) = self.spawn(&task, &pick, &claim_id, resume.as_ref(), interrupted) {
            self.block_claimed(task.id, &claim_id, format!("{e:#}"))?;
        }
        Ok(())
    }

    /// The folder a run of `task` works in, `$AXE_WORKTREE` and its cwd: its
    /// run workspace (with the pick's routine skill profile), with a worktree
    /// of each of its repos, none when it has none. Also the repos cloned
    /// first. A task created before run workspaces, with no repos and a
    /// directory left at the old [`legacy_task_dir`], resumes there unchanged
    /// so its session and work are not stranded; nothing creates one any more.
    fn run_dir(&self, task: &Task, pick: &Pick) -> Result<(PathBuf, Vec<String>)> {
        if task.repos.is_none() {
            if let Some(dir) = legacy_task_dir(&self.cfg, task) {
                return Ok((dir, Vec::new()));
            }
        }
        let skills = pick.profile.as_ref().and_then(|p| p.skills.as_deref());
        let server = self.store.server.lock().unwrap().clone();
        crate::run_workspace::build(
            &self.cfg,
            task,
            Some(&self.store.client),
            skills,
            Some(&server),
        )
    }

    /// The profile of the routine that created `task`; none for other
    /// tasks, or when the server is older than routine profiles.
    fn profile(&mut self, task: i64) -> Option<crate::routine::Profile> {
        match self
            .store
            .request::<Option<crate::routine::Profile>>("routine_profile", json!({"task":task}))
        {
            Ok(p) => p,
            Err(e) => {
                if !self.profiles_unsupported {
                    axe_core::warn!(
                        "axe node: routine profiles unavailable ({e:#}); tasks run without them"
                    );
                    self.profiles_unsupported = true;
                }
                None
            }
        }
    }

    fn block_claimed(&mut self, task_id: i64, claim: &str, note: String) -> Result<()> {
        self.store.request::<bool>(
            "block",
            json!({"task":task_id,"claim":claim,"note":block_changes(task_id,&note).note}),
        )?;
        Ok(())
    }

    fn spawn(
        &mut self,
        task: &Task,
        pick: &Pick,
        claim: &str,
        resume: Option<&db::Session>,
        interrupted: bool,
    ) -> Result<()> {
        let agent_name = pick.agent.as_str();
        let rt = self
            .runtimes
            .get(agent_name)
            .with_context(|| format!("unknown agent {agent_name}"))?
            .clone();
        let agent = self
            .cfg
            .agents
            .get(&rt.agent)
            .with_context(|| format!("unknown agent {}", rt.agent))?
            .clone();
        let session_mode = agent.session_mode()?;
        let (cwd, repos_cloned) = self.run_dir(task, pick)?;
        // Changes by others reach the session after its next tool call
        // (`task_inbox`); only in a generated run folder, never a legacy
        // worktree's checkout.
        let hook = crate::harness::get(&rt.harness).is_some_and(|h| h.inbox_hook);
        if hook && cwd.starts_with(self.cfg.run_root()) {
            // After an atomic binary replacement Linux reports
            // "<path> (deleted)"; the hook must call the installed path.
            let exe = std::env::current_exe().context("locate the axe binary")?;
            let exe = exe.display().to_string();
            let exe = exe.strip_suffix(" (deleted)").unwrap_or(&exe);
            let settings = cwd.join(".claude/settings.json");
            std::fs::write(&settings, crate::task_inbox::settings_json(exe))
                .with_context(|| format!("write {}", settings.display()))?;
        }
        let log_dir = self.cfg.log_dir();
        std::fs::create_dir_all(&log_dir)
            .with_context(|| format!("create log dir {}", log_dir.display()))?;
        let suffix = if resume.is_none()
            && log_dir
                .join(format!("{}-{}.log", task.id, task.runs))
                .exists()
        {
            ".fresh"
        } else {
            ""
        };
        let mut log_path = log_dir.join(format!("{}-{}{suffix}.log", task.id, task.runs));
        // Reset budgets and resumed attempts must never overwrite recorded history.
        if log_path.exists() {
            log_path = log_dir.join(format!(
                "{}-{}-{}.log",
                task.id,
                task.runs,
                uuid::Uuid::new_v4()
            ));
        }

        let session_id = resume.map(|s| s.session_id.clone()).or_else(|| {
            (session_mode == SessionMode::Preset).then(|| uuid::Uuid::new_v4().to_string())
        });
        let prompts = &self.cfg.prompts;
        // `{project}` in an older template: the task's first label.
        let first_label = task.labels.first().cloned().unwrap_or_default();
        let mut prompt = match resume {
            Some(_) => Prompts::render(&prompts.resume, task.id, &first_label),
            None => Prompts::render(&prompts.fresh, task.id, &first_label),
        };
        if interrupted {
            prompt = format!(
                "{prompt} {}",
                Prompts::render(&prompts.interrupted, task.id, &first_label)
            );
        }
        // Follows the log name: a refunded run number must not overwrite a prompt.
        let prompt_path = log_path.with_extension("prompt.md");
        std::fs::write(&prompt_path, &prompt)
            .with_context(|| format!("write prompt {}", prompt_path.display()))?;
        // The run folder's instructions as this run saw them, for the run
        // page: the folder is regenerated on every run. Best effort.
        let _ = std::fs::copy(cwd.join("AGENTS.md"), log_path.with_extension("system.md"));
        let vars: BTreeMap<&str, String> = BTreeMap::from([
            ("session_id", session_id.clone().unwrap_or_default()),
            ("prompt", prompt),
            ("cwd", cwd.display().to_string()),
            ("task_id", task.id.to_string()),
            // Deprecated: the task's first label.
            ("project", first_label.clone()),
        ]);
        let template = if resume.is_some() {
            agent.resume_cmd.as_ref().expect("resume template checked")
        } else {
            &agent.cmd
        };
        let with = with_profile(
            pick.with.as_ref().filter(|u| u.harness == rt.harness),
            pick.profile.as_ref(),
            &rt.harness,
            pick.task_use,
        );
        let with = with.as_ref();
        let template = match with {
            Some(u) => splice_bot_args(template, &u.args()),
            None => template.clone(),
        };
        let argv: Vec<String> = template.iter().map(|a| render(a, &vars)).collect();

        let log = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&log_path)
            .with_context(|| format!("create log {}", log_path.display()))?;
        let mode = if resume.is_some() { "resume" } else { "fresh" };
        let attrs = self.cfg.otel.attributes(&[
            ("task_id", &task.id.to_string()),
            ("labels", &task.labels.join(",")),
            ("agent", agent_name),
            ("mode", mode),
            ("run", claim),
        ]);
        let attrs: Vec<(&str, &str)> = attrs.iter().map(|(k, v)| (&**k, &**v)).collect();
        let otel = otel_resource_attributes(
            std::env::var("OTEL_RESOURCE_ATTRIBUTES").ok().as_deref(),
            &attrs,
        );
        let session_env = session_id.clone().unwrap_or_else(|| claim.to_string());
        let mut env = vec![
            ("AXE_ACTOR", "agent".to_string()),
            ("AXE_SESSION", session_env),
            ("AXE_TASK", task.id.to_string()),
            ("OTEL_RESOURCE_ATTRIBUTES", otel),
        ];
        if let Some(url) = &self.server_url {
            env.push(("AXE_SERVER", url.clone()));
        }
        env.push(("AXE_WORKTREE", cwd.display().to_string()));
        // The runtime's login: its directory variable, or none for the default.
        let started_at = now_unix();
        // A model the rule names is declared in the runtime's config first.
        if with.is_some_and(|u| u.model.is_some()) {
            if let Err(e) = rt.write_config_for(with) {
                axe_core::warn!("axe node: runtime {}: config: {e:#}", rt.name);
            }
        }
        let (login, unset) = rt.env();
        env.extend(login);
        env.extend(crate::runtime::tier_env(with));
        // Sealed form values for this task: the folder, and the env ones.
        let secrets = crate::sealed::secrets_dir(
            &self.cfg.run_root(),
            &crate::sealed::Target::Task { task: task.id },
        )
        .expect("a task has a secrets folder");
        env.push(("AXE_SECRETS_DIR", secrets.display().to_string()));
        let secret_env = crate::sealed::launch_env(&secrets);
        env.extend(secret_env.iter().map(|(k, v)| (k.as_str(), v.clone())));
        // The node it runs on (store doc
        // harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §4.3).
        env.push(("AXE_NODE", self.store.journal.lock().unwrap().id.clone()));
        // Its own temp folder, never the node's shared /tmp.
        let tmp = crate::run_workspace::scratch_dir(&cwd)?;
        env.extend(crate::run_workspace::scratch_env(&tmp));
        let mut remove = vec!["AXE_WORKTREE", "AXE_NODE_PREV"];
        remove.extend(unset);
        let mut command = agent_proc::command(&argv, &cwd, &remove, &env, log)?;
        let logged_cmd = agent_proc::logged_cmd(&argv, &prompt_path);
        let resume_count = resume.map_or(0, |s| s.resume_count + u64::from(!interrupted));
        let session = session_id.as_ref().map(|id| db::Session {
            agent: agent_name.into(),
            session_id: id.clone(),
            resume_count,
        });
        let mut body = json!({"mode":mode,"agent":agent_name,"rule":pick.rule,"session_id":session_id,"log":log_path,"prompt_file":prompt_path,"cmd":logged_cmd,"worktree":cwd,"tmpdir":tmp,"repos_cloned":repos_cloned});
        if let Some(u) = with {
            body["use"] = json!(u.to_string());
        }
        if let Some(p) = &pick.profile {
            body["routine"] = json!(p);
        }
        body["runtime"] = json!(rt.name);
        body["harness"] = json!(rt.harness);
        // The task carries the runtime it ran on as a `runtime:<name>` label.
        let label = format!("runtime:{agent_name}");
        let label = db::validate_name("label", &label).is_ok().then_some(label);
        // A pushed task's run event names its fence (`lease.rs`).
        let fence = self.store.fence(&format!("task:{}", task.id));
        if let Some(f) = fence {
            body["fence"] = json!(f);
        }
        let run_id=self.store.request::<i64>("prepare",json!({"task":task.id,"claim":claim,"agent":agent_name,"mode":mode,"session_id":session_id,"log":log_path,"session":session,"event":body,"label":label}))?;
        if let Some(f) = fence {
            self.store.set_fence(format!("run:{run_id}"), f)?;
        }
        self.store.log(run_id, log_path.clone(), false)?;
        // The run's own API token, its only one (`run_token`): none, no run.
        strip_node_token(&mut command);
        match run_token(&self.store, json!({"task":task.id,"run":run_id})) {
            Ok(token) => {
                command.env("AXE_TOKEN", token);
            }
            Err(e) => {
                axe_core::warn!("axe node: task {} run {run_id} not started: {e:#}", task.id);
                self.store.request::<bool>("finish",json!({"run":run_id,"code":null,"resumed":false,"note":format!("no run token: {e:#}; the run did not start"),"event":{}}))?;
                self.store.log(run_id, log_path.clone(), true)?;
                return Ok(());
            }
        }
        let mut child = match command.spawn() {
            Ok(child) => Worker::Spawned(child),
            Err(e) => {
                self.store.request::<bool>("finish",json!({"run":run_id,"code":null,"resumed":false,"note":format!("spawn {:?} failed: {e}",argv[0]),"event":{}}))?;
                self.store.log(run_id, log_path.clone(), true)?;
                return Ok(());
            }
        };

        if let Err(e) = self
            .store
            .request::<serde_json::Value>("started", json!({"run":run_id}))
        {
            kill_child(&mut child);
            return Err(e);
        }
        self.runs.push(Run {
            resume_count,
            resumed: resume.is_some(),
            task_id: task.id,
            owner: task.owner_key(),
            claim: claim.to_string(),
            session_mode,
            session_id,
            log_path,
            pick: pick.clone(),
            child,
            run_id,
            activity: None,
            log_len: 0,
            drain_aborting: false,
            started_at,
            harness: rt.harness.clone(),
            provider: run_provider(&rt, with),
            model: run_model(&rt, with),
            settle: Default::default(),
            settle_read: None,
        });
        Ok(())
    }

    fn reap(&mut self) -> Result<()> {
        self.reap_pre_checks()?;
        let mut i = 0;
        let aborts = std::mem::take(&mut *self.store.aborts.lock().unwrap());
        while i < self.runs.len() {
            if let Some(status) = self.runs[i].child.try_wait()? {
                self.reap_one(i, status)?;
                continue;
            }
            if aborts.contains(&self.runs[i].run_id) {
                if let Err(e) = kill_tree(&mut self.runs[i].child) {
                    axe_core::warn!(
                        "axe node: run {} abort unconfirmed: {e:#}",
                        self.runs[i].run_id
                    );
                    i += 1;
                    continue;
                }
                let run = self.runs.swap_remove(i);
                self.finish(run, None, "remote abort confirmed".into())?;
                continue;
            }
            if self.settled(i) {
                let run_id = self.runs[i].run_id;
                if let Err(e) = kill_tree(&mut self.runs[i].child) {
                    axe_core::warn!("axe node: run {run_id} stop after hand-back: {e:#}");
                    i += 1;
                    continue;
                }
                let run = self.runs.swap_remove(i);
                let note = settled_note(run_id);
                self.finish(run, None, note)?;
                continue;
            }
            match self.runs[i].child.try_wait()? {
                Some(status) => self.reap_one(i, status)?,
                None => i += 1,
            }
        }
        Ok(())
    }

    /// Whether live run `i` is over but its process lives on: its session
    /// wrote its final result ([`agent_proc::Settle`]) and handed its task
    /// back (out of `in_progress` under this run's claim), yet the process
    /// still waits on children it left behind. Its task's lease would hold
    /// until they exit, so the node stops it (`settled`). Only on a server
    /// that takes a `settled` end; a task read that fails waits for the next.
    fn settled(&mut self, i: usize) -> bool {
        if !self.store.server.lock().unwrap().run_settle {
            return false;
        }
        let now = Instant::now();
        let run = &mut self.runs[i];
        let log = LogFormat::of(&run.harness, &run.log_path);
        if run.drain_aborting
            || !run
                .settle
                .due(log, &run.log_path, agent_proc::settle_grace(), now)
            || run
                .settle_read
                .is_some_and(|t| now.duration_since(t) < SETTLE_READ)
        {
            return false;
        }
        run.settle_read = Some(now);
        let (task, claim) = (run.task_id, run.claim.clone());
        self.store
            .request::<Task>("task", json!({ "task": task }))
            .is_ok_and(|t| t.state != "in_progress" || t.claimed_by.as_deref() != Some(&claim))
    }

    fn reap_one(&mut self, i: usize, status: std::process::ExitStatus) -> Result<()> {
        let mut run = self.runs.swap_remove(i);
        kill_child(&mut run.child);
        let code = status.code();
        let code_str = code.map_or("signal".to_string(), |c| c.to_string());
        let note = if run.drain_aborting {
            DRAIN_ABORT_NOTE.to_string()
        } else {
            format!("session exited without updating task (exit {code_str})")
        };
        self.finish(run, code, note)
    }

    /// Refreshes `current_activity` of live runs whose log grew since the last tick.
    fn update_activity(&mut self) -> Result<()> {
        for run in &mut self.runs {
            refresh_activity(&self.store, run)?;
        }
        self.update_bot_activity()
    }

    fn finish(&mut self, mut run: Run, code: Option<i32>, block_note: String) -> Result<()> {
        refresh_activity(&self.store, &mut run)?;
        if let SessionMode::Jsonl(key) = &run.session_mode {
            if let Ok(text) = std::fs::read_to_string(&run.log_path) {
                run.session_id = parse_jsonl_session(&text, key).or(run.session_id);
            }
        }
        let session = run.session_id.as_ref().map(|id| db::Session {
            agent: run.pick.agent.clone(),
            session_id: id.clone(),
            resume_count: run.resume_count,
        });
        let log = LogFormat::of(&run.harness, &run.log_path);
        let usage = log
            .usage(
                &run.log_path,
                &crate::usage::transcript_logins(&self.runtimes.runtimes),
            )
            .with_model(run.model.as_deref());
        let usage = self.priced(usage, &run.pick.agent, run.provider);
        // Only a plain exit is classified (a zero one only for a CLI that
        // exits 0 on a failed model call); stops, drains and aborts keep their path.
        let failure = block_note
            .starts_with("session exited")
            .then(|| log.exit_failure(&run.log_path, code))
            .flatten();
        self.note_runtime(
            &run.pick.agent.clone(),
            run.provider,
            failure.as_ref(),
            &run.log_path,
            run.started_at,
        );
        let api_error = failure.map(|f| f.to_json());
        let subject = json!({"task": run.task_id});
        let quota_fallback = api_error
            .as_ref()
            .is_some_and(|error| error["class"] == crate::failure::QUOTA_EXHAUSTED)
            && self
                .store
                .request::<Task>("task", subject.clone())
                .and_then(|task| {
                    self.runtime_config(subject, self.limits(&task.labels, task.owner.as_deref()))
                })
                .ok()
                .and_then(|config| self.pick(&config, false).ok())
                .is_some_and(|pick| pick.agent != run.pick.agent);
        let retry = self.store.request::<bool>("finish", json!({
            "api_error": api_error, "quota_fallback": quota_fallback, "usage": usage,
            "run": run.run_id, "aborted": block_note == "remote abort confirmed",
            "drained": block_note == DRAIN_ABORT_NOTE, "resumed": run.resumed,
            "settled": block_note == settled_note(run.run_id),
            "code": code, "note": block_note, "session": session, "session_id": run.session_id,
            "event": {"exit_code": code, "log": run.log_path, "agent": run.pick.agent, "session_id": run.session_id}
        }))?;
        self.store.log(run.run_id, run.log_path.clone(), true)?;
        if !retry {
            self.store.drop_fence(&format!("task:{}", run.task_id))?;
        }
        if retry {
            let task = self
                .store
                .request::<Task>("task", json!({"task":run.task_id}))?;
            // The fresh fallback keeps the run's pick unless the task's pin changed.
            let pinned = |a: &String| self.runtimes.resolve(a).map(|r| r.name.clone());
            let pick = match &task.agent {
                Some(a) if pinned(a).as_ref() != Some(&run.pick.agent) => {
                    let picked = self
                        .runtime_config(
                            json!({"task":task.id}),
                            self.limits(&task.labels, task.owner.as_deref()),
                        )
                        .map(|c| self.pick(&c, false));
                    match picked? {
                        Ok(p) => Pick {
                            profile: run.pick.profile.clone(),
                            ..p
                        },
                        Err(e) => {
                            self.block_claimed(task.id, &run.claim, e.note())?;
                            return Ok(());
                        }
                    }
                }
                _ => run.pick.clone(),
            };
            // The fallback is a new process: it needs its own admission decision.
            if let Some(g) = &mut self.gate {
                if !g.check() {
                    let reason = admission::view(&g.handle())["reason"]
                        .as_str()
                        .unwrap_or("unknown")
                        .to_string();
                    self.store.request::<serde_json::Value>("note",json!({"task":run.task_id,"claim":run.claim,"note":format!("fresh session fallback deferred: resume exited non-zero without task changes; resource admission paused ({reason}); claim and slot kept, starts when pressure clears")}))?;
                    self.deferred.push(Deferred {
                        task_id: run.task_id,
                        claim: run.claim.clone(),
                        pick,
                    });
                    return Ok(());
                }
            }
            self.store.request::<serde_json::Value>("note",json!({"task":run.task_id,"claim":run.claim,"note":"fresh session fallback: resume exited non-zero without task changes (retry in same pass)"}))?;
            let task = self
                .store
                .request::<Task>("task", json!({"task":run.task_id}))?;
            if let Err(e) = self.spawn(&task, &pick, &run.claim, None, false) {
                self.block_claimed(task.id, &run.claim, format!("{e:#}"))?;
            }
        }
        Ok(())
    }

    fn stop_all(&mut self) -> Result<()> {
        self.stop_all_but(false)
    }

    /// [`Dispatcher::stop_all`], keeping task runs alive with `keep_runs`
    /// (handed to the next process across an upgrade re-exec).
    fn stop_all_but(&mut self, keep_runs: bool) -> Result<()> {
        // The link lives on for the last reports: no more work on it.
        if self.store.push.on() {
            let none = json!({"tasks": false, "bots": false});
            self.store.push.telemetry(none);
        }
        // Services first: SIGTERM, then SIGKILL to any still running after
        // `stop_grace_seconds`; a plain stop (not a drain) tells their bots.
        let stopping = self.services.alive_by_bot();
        if self.services_warned_until.is_none() && !stopping.is_empty() {
            for (bot, names) in &stopping {
                self.service_notices
                    .push(stop_notice(bot, names, 0, &self.generation_key()));
            }
        }
        self.services.terminate_all(Instant::now());
        self.stop_services_finish();
        self.stop_bots()?;
        self.stop_pre_checks("dispatcher stopped")?;
        let mut runs = match keep_runs {
            true => Vec::new(),
            false => std::mem::take(&mut self.runs),
        };
        for run in &mut runs {
            kill_child(&mut run.child);
        }
        let mut error = None;
        for mut run in runs {
            let code = run.child.reap().ok().and_then(|s| s.code());
            if let Err(e) = self.finish(run, code, "dispatcher stopped".into()) {
                error = Some(e);
                break;
            }
        }
        if let Some(e) = error {
            return Err(e);
        }
        // Deferred fallbacks hold claims without a process; release them the same way.
        for d in std::mem::take(&mut self.deferred) {
            let task = self
                .store
                .request::<Task>("task", json!({"task":d.task_id}))?;
            if task.state == "in_progress" && task.claimed_by.as_deref() == Some(&d.claim) {
                self.block_claimed(d.task_id, &d.claim, "dispatcher stopped".into())?;
            }
        }
        Ok(())
    }
}

impl Dispatcher {
    /// Moves the live task runs aside for the next process to adopt, and
    /// says what it needs of each.
    fn hand_over(&mut self) -> Vec<crate::self_upgrade::HandedRun> {
        self.handing = std::mem::take(&mut self.runs);
        let runs: Vec<_> = self.handing.iter().map(Run::handed).collect();
        for r in &runs {
            axe_core::info!(
                "axe node: run {} (task {}, pid {}) carries over the upgrade",
                r.run_id,
                r.task_id,
                r.pid
            );
        }
        runs
    }

    /// No exec worked after [`Dispatcher::hand_over`]: the handed runs end
    /// as a drain abort would end them (back to pending, in their session,
    /// budget kept). Best effort: the node is exiting.
    pub fn handoff_failed(&mut self) {
        for mut run in std::mem::take(&mut self.handing) {
            kill_child(&mut run.child);
            let id = run.run_id;
            if let Err(e) = self.finish(run, None, DRAIN_ABORT_NOTE.into()) {
                axe_core::warn!("axe node: run {id}: drain abort after a failed hand-off: {e:#}");
            }
        }
    }

    /// Adopts the task runs the previous process handed over across a
    /// self-upgrade re-exec (`axe node` start). Each must be this process's
    /// child: one that is not ends as a drain abort would (its process is
    /// not this node's to wait for); one that exited during the re-exec is
    /// finished with its exit status on the next tick.
    pub fn adopt(&mut self, runs: &[crate::self_upgrade::HandedRun]) -> Result<()> {
        for h in runs {
            let pid = h.pid;
            let unadopted = Worker::Adopted { pid, status: None };
            let parsed = Run::adopted(h.clone(), unadopted);
            let status = match agent_proc::waitpid(pid, true) {
                Ok(status) => status,
                Err(e) => {
                    axe_core::warn!(
                        "axe node: run {} (task {}, pid {pid}) not adopted ({e}); ending it as a drain abort",
                        h.run_id,
                        h.task_id
                    );
                    // Not this process's child (the build did not re-exec
                    // in place): end it if it is still the handed process.
                    if h.start_time.is_some() && agent_proc::start_time(pid) == h.start_time {
                        unsafe {
                            libc::kill(-(pid as i32), libc::SIGKILL);
                        }
                    }
                    self.abandon(h)?;
                    continue;
                }
            };
            let child = Worker::Adopted { pid, status };
            match parsed {
                Ok(mut run) => {
                    axe_core::info!(
                        "axe node: adopted run {} (task {}, pid {pid})",
                        h.run_id,
                        h.task_id
                    );
                    run.child = child;
                    self.runs.push(run);
                }
                Err(e) => {
                    axe_core::warn!(
                        "axe node: run {} (task {}) not adopted ({e:#}); ending it as a drain abort",
                        h.run_id,
                        h.task_id
                    );
                    let mut child = child;
                    kill_child(&mut child);
                    self.abandon(h)?;
                }
            }
        }
        Ok(())
    }

    /// Ends handed run `h`, whose process this node does not wait for, as a
    /// drain abort: its task goes back to pending in its session, budget kept.
    fn abandon(&mut self, h: &crate::self_upgrade::HandedRun) -> Result<()> {
        let session = h.session_id.as_ref().map(|id| db::Session {
            agent: h.agent.clone(),
            session_id: id.clone(),
            resume_count: h.resume_count,
        });
        self.store.request::<bool>("finish", json!({
            "run": h.run_id, "aborted": false, "drained": true, "resumed": h.resumed,
            "code": null, "note": DRAIN_ABORT_NOTE, "session": session, "session_id": h.session_id,
            "event": {"exit_code": null, "log": h.log_path, "agent": h.agent, "session_id": h.session_id}
        }))?;
        self.store.log(h.run_id, h.log_path.clone(), true)
    }
}

/// Why services stop, in a notice: the node drains to restart or upgrade.
const DRAIN_RESTART: &str =
    "The node is draining for a restart or upgrade; they start again when it is back.";
/// Why services stop, in a notice: the owner drained the node with them.
const DRAIN_STOP: &str = "The owner drained this node with its services (axe node drain --stop-services); they start again when it is undrained.";

/// The wake that tells bot `bot` its services `names` stop in `secs` seconds.
fn stop_notice(bot: &str, names: &[String], secs: u64, key: &str) -> crate::service::Notice {
    stop_notice_for(bot, names, secs, key, DRAIN_RESTART)
}

/// [`stop_notice`], saying `why` the node drains.
fn stop_notice_for(
    bot: &str,
    names: &[String],
    secs: u64,
    key: &str,
    why: &str,
) -> crate::service::Notice {
    let list = names.join(", ");
    let text = if secs > 0 {
        format!("Services stop in {secs} s: {list}. {why} Prepare now if they hold state.")
    } else {
        format!("Services stopped: {list}. The node is stopping; they start again when it is back.")
    };
    crate::service::Notice {
        bot: bot.to_string(),
        kind: "stopping".into(),
        services: names.to_vec(),
        text,
        key: format!("{bot}:stop:{key}"),
        ..Default::default()
    }
}

/// The `use` entry a run starts with: the rule's (or none), its model and
/// effort replaced by the routine profile's where it sets them — unless
/// `task_use` is true (the entry came from the task's own `--use` override,
/// which is more specific than the routine template). A profile applies only
/// to a harness axe knows how to pass them to.
fn with_profile(
    with: Option<&Use>,
    profile: Option<&crate::routine::Profile>,
    harness: &str,
    task_use: bool,
) -> Option<Use> {
    if task_use {
        return with.cloned();
    }
    let Some(p) = profile.filter(|p| p.model.is_some() || p.effort.is_some()) else {
        return with.cloned();
    };
    if !crate::harness::known(harness) {
        return with.cloned();
    }
    Some(Use {
        node: None,
        harness: harness.to_string(),
        model: p
            .model
            .clone()
            .or_else(|| with.and_then(|u| u.model.clone())),
        effort: p
            .effort
            .clone()
            .or_else(|| with.and_then(|u| u.effort.clone())),
    })
}

/// The node's own credentials, which no agent run inherits once it has its
/// run token.
pub(crate) const PARENT_TOKEN_ENV: [&str; 3] =
    ["AXE_TOKEN", "AXE_TOKEN_FILE", "AXE_OPS_TOKEN_FILE"];

/// A run's own API token (store doc harvis/docs/decisions/axe-chat-channel.md
/// §3.1): the server mints it for the run's principal (`agent` for a task
/// run, `bot:<name>` for a bot run) and it dies when the run finishes. It
/// fails closed: without one the run does not start, and it never inherits
/// the node's token (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.5).
pub(crate) fn run_token(store: &Store, body: serde_json::Value) -> Result<String> {
    let v = store
        .request::<serde_json::Value>("run_token", body)
        .context("mint the run token")?;
    v["token"]
        .as_str()
        .map(str::to_string)
        .context("the server minted no run token")
}

/// Mints an opted-in service's API token on the server as this node
/// (`POST /api/dispatcher/service-token`), for its services' `AXE_TOKEN`.
fn service_minter(store: &Store) -> services::Minter {
    let client = store.client.clone();
    let journal = store.journal.clone();
    Box::new(move |name: &str, fence: Option<i64>| {
        let (id, generation) = {
            let j = journal.lock().unwrap();
            (j.id.clone(), j.generation.clone())
        };
        let mut body = json!({"id": id, "generation": generation, "service": name});
        if let Some(f) = fence {
            body["fence"] = json!(f);
        }
        let v = client.send_timeout::<serde_json::Value>(
            "POST",
            "/api/dispatcher/service-token",
            body,
            Some(Duration::from_secs(10)),
        )?;
        v["token"]
            .as_str()
            .map(str::to_string)
            .context("the server minted no service token")
    })
}

/// Removes the node's own credentials ([`PARENT_TOKEN_ENV`] and any other
/// `AXE_TOKEN*` variable) from a child that must not act as the node.
pub(crate) fn strip_node_token(cmd: &mut std::process::Command) {
    for k in PARENT_TOKEN_ENV {
        cmd.env_remove(k);
    }
    for (k, _) in std::env::vars_os() {
        if k.to_str().is_some_and(|k| k.starts_with("AXE_TOKEN")) {
            cmd.env_remove(k);
        }
    }
}

/// The note of a run the node stopped after its session handed the task
/// back ([`Dispatcher::settled`]), as the task's log shows it.
fn settled_note(run: i64) -> String {
    format!(
        "run {run} stopped by the node: the session handed the task back and wrote its \
         final result, but its process was still running {}s later (background \
         processes it left); stopped to release the task",
        agent_proc::settle_grace().as_secs()
    )
}

fn refresh_activity(store: &Store, run: &mut Run) -> Result<()> {
    let len = std::fs::metadata(&run.log_path).map_or(0, |m| m.len());
    if len == run.log_len {
        return Ok(());
    }
    run.log_len = len;
    crate::run_log::note_growth(&run.log_path, len);
    let log = LogFormat::of(&run.harness, &run.log_path);
    if let Some(a) = activity::from_log(log, &run.log_path) {
        if run.activity.as_ref() != Some(&a) {
            store
                .request::<serde_json::Value>("activity", json!({"run":run.run_id,"activity":a}))?;
            run.activity = Some(a);
        }
    }
    Ok(())
}

impl Dispatcher {
    /// One key per dispatcher generation and second, for notice idempotency.
    fn generation_key(&self) -> String {
        let generation = self.store.journal.lock().unwrap().generation.clone();
        format!("{generation}:{}", now_unix())
    }

    /// Follows the services the server declares, supervises them, says what
    /// they do when it changes and sends their notices. The server being
    /// unreachable changes nothing that runs (the last declarations stay in
    /// force) except that services under a lease fence stop after the
    /// self-fence time.
    fn services_tick(&mut self) {
        let now = Instant::now();
        let full = self.store.push.full();
        if !full {
            self.poll_services(now);
        }
        self.fence_services();
        if full {
            self.follow_services(now);
        }
        // Every drain holds scheduled (cron) runs.
        let draining = self.draining();
        self.services.hold_runs(draining);
        self.drain_services(now);
        let notices = self.services.tick(now);
        *self.store.push.service_pids.lock().unwrap() = self.services.fenced_pids();
        if full {
            self.report_services();
        }
        self.service_notices.extend(notices);
        self.send_service_notices();
    }

    /// Applies the declarations: a new push at once, the last ones again
    /// every `TICK` (a drain that held them may be over).
    fn follow_services(&mut self, now: Instant) {
        let link = self.on_service_link();
        let new = {
            // One of a link that came up just now waits for the next tick.
            let mut slot = self.store.push.services.lock().unwrap();
            match self.store.push.link() == link {
                true => slot.take(),
                false => None,
            }
        };
        let due = new.is_some()
            || self
                .service_sync
                .is_none_or(|t| now.duration_since(t) >= TICK);
        if let Some(d) = new {
            self.service_seq = d.seq;
            self.declared = Some(d.services);
        }
        if due {
            self.service_sync = Some(now);
            self.apply_services(now);
        }
    }

    /// The link the services are followed on, the current one: on a new one
    /// nothing was pushed or reported yet.
    fn on_service_link(&mut self) -> u64 {
        let link = self.store.push.link();
        if link != self.service_link {
            self.service_link = link;
            self.service_seq = 0;
            self.service_told = None;
        }
        link
    }

    /// Follows the last declarations. A node draining to exit, or drained
    /// with its services stopped, starts no new service and restarts none
    /// for a changed definition.
    fn apply_services(&mut self, now: Instant) {
        if self.services_held() {
            return;
        }
        if let Some(d) = &self.declared {
            self.services.apply(d, now);
        }
    }

    /// Tells the server what the services do (`service_status`) when that
    /// changed, a push was applied or the link is new.
    fn report_services(&mut self) {
        let r = crate::service::Report {
            seq: self.service_seq,
            statuses: self.services.statuses(),
            fences: self.services.fences(),
        };
        if self.service_told.as_ref() == Some(&r) {
            return;
        }
        let mut frame = serde_json::to_value(&r).expect("report serializes");
        frame["kind"] = json!("service_status");
        if self.store.push.send_on(self.service_link, frame) {
            self.service_told = Some(r);
        }
    }

    /// ST-2 B: services running under a lease fence stop once the server
    /// has been out of reach for the self-fence time, before their leases
    /// lapse on the server and their nodes may run them.
    /// The watcher thread kills them even while this loop is blocked on the
    /// server; here they are forgotten, with their declarations, so nothing
    /// runs them again before the server declares them anew.
    fn fence_services(&mut self) {
        let push = Arc::clone(&self.store.push);
        let silent = push.services_synced.lock().unwrap().elapsed();
        let lost = silent >= crate::push::self_fence();
        let killed = !push.services_fenced.lock().unwrap().is_empty();
        if killed || (lost && !self.services_fenced) {
            if lost {
                // Pushed before the silence: it may name fenced ones.
                *push.services.lock().unwrap() = None;
            }
            let fenced = self.services.fence();
            if !fenced.is_empty() {
                axe_core::warn!(
                    "axe node: no word from the server for {}s: fenced (killed) {}",
                    crate::push::self_fence().as_secs(),
                    fenced.join(", ")
                );
            }
            if let Some(d) = &mut self.declared {
                d.retain(|s| s.fence.is_none());
            }
            // Its next report names no push: the server sends them again.
            self.service_seq = 0;
            self.service_told = None;
            push.service_pids.lock().unwrap().clear();
            push.services_fenced.lock().unwrap().clear();
        }
        self.services_fenced = lost;
    }

    /// A server that pushes no services: asks for them, and reports their
    /// state, at most every `TICK`.
    fn poll_services(&mut self, now: Instant) {
        if self
            .service_sync
            .is_none_or(|t| now.duration_since(t) >= TICK)
        {
            self.service_sync = Some(now);
            let (id, generation) = {
                let j = self.store.journal.lock().unwrap();
                (j.id.clone(), j.generation.clone())
            };
            let body = json!({"id":id,"generation":generation,"statuses":self.services.statuses(),
                "fences":self.services.fences(),"leases":true});
            match self
                .store
                .client
                .send_timeout::<Vec<crate::service::Service>>(
                    "POST",
                    "/api/dispatcher/services",
                    body,
                    Some(Duration::from_secs(10)),
                ) {
                Ok(decls) => {
                    if self.service_sync_failed {
                        axe_core::info!("axe node: services synced again");
                    }
                    self.service_sync_failed = false;
                    self.services_fenced = false;
                    *self.store.push.services_synced.lock().unwrap() = Instant::now();
                    self.store.push.services_fenced.lock().unwrap().clear();
                    self.declared = Some(decls);
                    self.apply_services(now);
                }
                Err(e) => {
                    if !self.service_sync_failed {
                        axe_core::warn!(
                            "axe node: services sync failed (services keep running): {e:#}"
                        );
                    }
                    self.service_sync_failed = true;
                }
            }
        }
    }

    /// A server drain with `--stop-services`: warns the owning bots, then
    /// stops every service after the warning window. Lifted (undrained, or
    /// a soft drain again), they start again at the next sync.
    fn drain_services(&mut self, now: Instant) {
        if self.exiting() {
            return;
        }
        let d = self.server_drain();
        if d.draining && d.stop_services {
            let until = self.warn_services_stop_for(now, DRAIN_STOP);
            if now >= until && !self.services_stopped_by_drain {
                axe_core::info!("axe node: drained with --stop-services: stopping its services");
                self.services.terminate_long_running(now);
                self.services_stopped_by_drain = true;
            }
        } else if self.services_stopped_by_drain || self.services_warned_until.is_some() {
            if self.services_stopped_by_drain {
                axe_core::info!("axe node: drain lifted: services start again");
            }
            self.services_stopped_by_drain = false;
            self.services_warned_until = None;
            // Now: the declarations start them again.
            self.service_sync = None;
        }
    }

    /// Sends queued notices, oldest first; a failure keeps the rest queued.
    fn send_service_notices(&mut self) {
        let id = self.store.journal.lock().unwrap().id.clone();
        let fences = self.services.fences();
        while let Some(n) = self.service_notices.first() {
            // It names this node and the fences its services run under
            // (store doc S2b).
            let mut sent = n.clone();
            sent.id = Some(id.clone());
            sent.fences = n
                .services
                .iter()
                .filter_map(|s| fences.get(s).map(|f| (s.clone(), *f)))
                .collect();
            match self.store.client.send_timeout::<Value>(
                "POST",
                "/api/dispatcher/service-notice",
                serde_json::to_value(&sent).expect("notice serializes"),
                Some(Duration::from_secs(10)),
            ) {
                Ok(v) => {
                    axe_core::info!(
                        "axe node: service notice {} to bot {} ({}): {v}",
                        n.kind,
                        n.bot,
                        n.services.join(", ")
                    );
                    self.service_notices.remove(0);
                }
                Err(e) => {
                    // An unknown bot (removed meanwhile) never accepts it.
                    if !crate::client::retryable(&e) {
                        axe_core::warn!("axe node: service notice dropped: {e:#}");
                        self.service_notices.remove(0);
                        continue;
                    }
                    axe_core::warn!("axe node: service notice not sent yet: {e:#}");
                    return;
                }
            }
        }
    }

    /// On the first drain tick with live services: wakes each owning bot
    /// ("services stop in N s"). Returns when the services may stop.
    fn warn_services_stop(&mut self, now: Instant) -> Instant {
        self.warn_services_stop_for(now, DRAIN_RESTART)
    }

    /// [`Dispatcher::warn_services_stop`], the notice saying `why` the node
    /// drains.
    fn warn_services_stop_for(&mut self, now: Instant, why: &str) -> Instant {
        if let Some(t) = self.services_warned_until {
            return t;
        }
        let alive = self.services.alive_by_bot();
        let secs = self.cfg.services.stop_warn_seconds;
        if alive.is_empty() || secs == 0 {
            self.services_warned_until = Some(now);
            return now;
        }
        let key = self.generation_key();
        for (bot, names) in &alive {
            self.service_notices
                .push(stop_notice_for(bot, names, secs, &key, why));
        }
        axe_core::info!(
            "axe node: draining; services stop in {secs}s ({} bots warned)",
            alive.len()
        );
        self.send_service_notices();
        let until = now + Duration::from_secs(secs);
        self.services_warned_until = Some(until);
        until
    }

    /// Waits for services to stop (SIGKILL after the grace period), then
    /// reports their final state and sends pending notices, best effort.
    fn stop_services_finish(&mut self) {
        if self.services.alive() > 0 {
            axe_core::warn!(
                "axe node: stopping {} services (SIGTERM, then SIGKILL after {}s)",
                self.services.alive(),
                self.cfg.services.stop_grace_seconds
            );
        }
        self.services.stop_all();
        if self.store.push.full() {
            self.on_service_link();
            self.report_services();
            self.send_service_notices();
            return;
        }
        let (id, generation) = {
            let j = self.store.journal.lock().unwrap();
            (j.id.clone(), j.generation.clone())
        };
        let statuses = self.services.statuses();
        if !statuses.is_empty() {
            let body = json!({"id":id,"generation":generation,"statuses":statuses,
                "fences":self.services.fences(),"leases":true});
            let _ = self.store.client.send_timeout::<Value>(
                "POST",
                "/api/dispatcher/services",
                body,
                Some(Duration::from_secs(5)),
            );
        }
        self.send_service_notices();
    }
}

/// Whether runtime `r` runs entry `u` at `now` ([`runtime::Runtime::runs`]);
/// an entry naming `r`'s agent template is `r`'s when healthy.
fn entry_runs(r: &runtime::Runtime, u: &Use, now: i64) -> bool {
    r.runs(u, now) || (u.names_runtime() && r.agent == u.harness && r.healthy(now))
}

/// `name state` of each runtime of `rts` that is unhealthy at `now` (`until`
/// a lapsing end), and, with `down` (runtime, entry), `name provider state`
/// of a healthy one whose login for the entry's provider failed its check.
fn down_states(
    rts: &[&runtime::Runtime],
    down: Option<&[(&runtime::Runtime, &Use)]>,
    now: i64,
) -> String {
    let s: Vec<String> = rts
        .iter()
        .filter_map(|r| {
            if !r.healthy(now) {
                return Some(match r.health.until {
                    Some(u) => format!("{} {} until {}", r.name, r.state(now), crate::bot::ts(u)),
                    None => format!("{} {}", r.name, r.state(now)),
                });
            }
            let (_, u) = down?.iter().find(|(d, _)| d.name == r.name)?;
            let p = u.provider()?;
            let state = r
                .health
                .providers
                .get(p.id)
                .map_or("unchecked", |s| s.as_str());
            Some(format!("{} {} {state}", r.name, p.id))
        })
        .collect();
    s.join(", ")
}

fn sleep_interruptible(d: Duration, stop: &AtomicBool) {
    let end = Instant::now() + d;
    while !stop.load(Ordering::SeqCst) {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return;
        }
        std::thread::sleep(left.min(Duration::from_millis(200)));
    }
}

impl Drop for Dispatcher {
    fn drop(&mut self) {
        self.services.kill_all();
        for run in &mut self.runs {
            kill_child(&mut run.child);
        }
        for run in &mut self.bots {
            kill_child(&mut run.child);
        }
    }
}

/// Where a task without repos ran before run workspaces:
/// `<workspace_root>/.worktrees/<folder>/task-<id>--work`, when a directory
/// is still there, under a folder named after its project of the time (an
/// agent session resumes by its directory). Task ids are unique, so any
/// folder holding the task's is it.
fn legacy_task_dir(cfg: &Config, task: &Task) -> Option<PathBuf> {
    let root = cfg.workspace_root().join(".worktrees");
    let name = format!("task-{}--work", task.id);
    let mut found: Vec<PathBuf> = std::fs::read_dir(&root)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path().join(&name))
        .filter(|d| d.is_dir())
        .collect();
    found.sort();
    found.into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routine::Profile;

    fn u(s: &str) -> Use {
        s.parse().unwrap()
    }

    /// The drain reason names the node's unit and since when it drains.
    #[test]
    fn drain_reason_names_the_unit_and_start() {
        let cg = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/axe-node.service\n";
        let unit = unit_of_cgroup(cg);
        assert_eq!(unit.as_deref(), Some("axe-node.service"));
        assert_eq!(
            drain_reason(unit.as_deref(), "2026-12-01T23:31:12Z"),
            "node draining for a restart (axe-node.service) since 2026-12-01T23:31:12Z"
        );
        // A shell or session scope is no unit name worth reporting.
        assert_eq!(unit_of_cgroup("0::/user.slice/session-3.scope\n"), None);
        assert_eq!(unit_of_cgroup("12:cpu:/x.service\n"), None);
        assert_eq!(
            drain_reason(None, "T"),
            "node draining for a restart since T"
        );
    }

    /// The argv a fresh, resumed and bot run of built-in agent `agent`
    /// renders, as `spawn` and `bots::spawn_bot` build it (no rule model).
    fn golden_argv(cfg: &Config, agent: &str) -> [Vec<String>; 4] {
        let a = &cfg.agents[agent];
        let vars: BTreeMap<&str, String> = BTreeMap::from([
            ("session_id", "SID".to_string()),
            ("prompt", "PROMPT".to_string()),
            ("cwd", "/run/cwd".to_string()),
            ("task_id", "7".to_string()),
            ("project", "p".to_string()),
            ("system_prompt_file", "/b/system.md".to_string()),
            ("settings_file", "/b/settings.json".to_string()),
            ("system_prompt_toml", "\"SYS\"".to_string()),
            ("hooks_toml", "{HOOKS}".to_string()),
        ]);
        let r = |t: &[String]| t.iter().map(|x| render(x, &vars)).collect::<Vec<_>>();
        let bot = runtime_config::bot_args(a.harness(), a).expect("bot args");
        let resume = a.resume_cmd.as_ref().expect("resume");
        [
            r(&a.cmd),
            r(resume),
            r(&bots::splice_bot_args(&a.cmd, &bot)),
            r(&bots::splice_bot_args(resume, &bot)),
        ]
    }

    fn words(s: &str) -> Vec<String> {
        s.split(' ').map(String::from).collect()
    }

    /// Golden command lines (task 2366): the harness rows' built-in agents
    /// launch, resume and run bots exactly as the former built-in `claude`
    /// template and hlab's `[agents.codex]` entry did.
    #[test]
    fn builtin_agents_render_todays_command_lines() {
        let cfg = Config::parse("").unwrap();
        let claude = "claude -p --output-format stream-json --verbose";
        let perm = "--permission-mode bypassPermissions";
        let cbot = "--system-prompt-snapshot off --append-system-prompt-file /b/system.md \
                    --settings /b/settings.json";
        assert_eq!(
            golden_argv(&cfg, "claude"),
            [
                words(&format!("{claude} --session-id SID {perm} PROMPT")),
                words(&format!("{claude} --resume SID {perm} PROMPT")),
                words(&format!("{claude} --session-id SID {perm} {cbot} PROMPT")),
                words(&format!("{claude} --resume SID {perm} {cbot} PROMPT")),
            ]
        );
        let xbot = "--dangerously-bypass-hook-trust -c developer_instructions=\"SYS\" \
                    -c hooks={HOOKS}";
        let fresh = "codex exec --json --skip-git-repo-check --sandbox danger-full-access \
                     -C /run/cwd";
        let resume = "codex exec resume --json --skip-git-repo-check \
                      -c sandbox_mode=\"danger-full-access\" SID";
        assert_eq!(
            golden_argv(&cfg, "codex"),
            [
                words(&format!("{fresh} PROMPT")),
                words(&format!("{resume} PROMPT")),
                words(&format!("{fresh} {xbot} PROMPT")),
                words(&format!("{resume} {xbot} PROMPT")),
            ]
        );
        for (agent, session) in [
            ("claude", SessionMode::Preset),
            ("codex", SessionMode::Jsonl("thread_id".into())),
        ] {
            let a = &cfg.agents[agent];
            assert!(a.builtin, "{agent}");
            assert_eq!(a.session_mode().unwrap(), session, "{agent}");
        }

        // hlab's node config before this change: the same command lines, so
        // dropping its `[agents.codex]` entry changes no run.
        let hlab = Config::parse(
            r#"
[agents.claude]
cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--session-id", "{session_id}", "--permission-mode", "bypassPermissions", "{prompt}"]
resume_cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--resume", "{session_id}", "--permission-mode", "bypassPermissions", "{prompt}"]
session = "preset"
bot_args = ["--system-prompt-snapshot", "off", "--append-system-prompt-file", "{system_prompt_file}", "--settings", "{settings_file}"]

[agents.codex]
cmd = ["codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "danger-full-access", "-C", "{cwd}", "{prompt}"]
resume_cmd = ["codex", "exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="danger-full-access"', "{session_id}", "{prompt}"]
session = "jsonl:thread_id"
"#,
        )
        .unwrap();
        for agent in ["claude", "codex"] {
            assert!(!hlab.agents[agent].builtin, "{agent}: the file's entry");
            assert_eq!(
                golden_argv(&hlab, agent),
                golden_argv(&cfg, agent),
                "{agent}"
            );
            assert_eq!(hlab.agents[agent].session, cfg.agents[agent].session);
        }
    }

    #[test]
    fn legacy_task_dir_is_found_under_a_former_project_name() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = Config {
            workspace_root: dir.path().to_str().unwrap().into(),
            ..Config::default()
        };
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": 7, "title": "t", "detail": "", "state": "pending",
            "claimed_by": null, "runs": 1, "created_at": "", "updated_at": "",
            "not_before": null, "status": "pending"
        }))
        .unwrap();
        assert_eq!(legacy_task_dir(&cfg, &task), None);
        let old = dir.path().join(".worktrees/old/task-7--work");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(dir.path().join(".worktrees/old/task-70--work")).unwrap();
        assert_eq!(legacy_task_dir(&cfg, &task), Some(old));
        let cur = dir.path().join(".worktrees/new/task-7--work");
        std::fs::create_dir_all(&cur).unwrap();
        assert_eq!(legacy_task_dir(&cfg, &task), Some(cur));
    }

    #[test]
    fn profile_model_and_effort_replace_the_rules_per_field() {
        let p = |m: Option<&str>, e: Option<&str>| Profile {
            routine: 1,
            model: m.map(String::from),
            effort: e.map(String::from),
            ..Profile::default()
        };
        let rule = u("claude-code:opus:high");
        // No profile, or one without model or effort: the rule's entry.
        assert_eq!(
            with_profile(Some(&rule), None, "claude-code", false),
            Some(rule.clone())
        );
        assert_eq!(
            with_profile(Some(&rule), Some(&p(None, None)), "claude-code", false),
            Some(rule.clone())
        );
        assert_eq!(
            with_profile(
                Some(&rule),
                Some(&p(None, Some("low"))),
                "claude-code",
                false
            ),
            Some(u("claude-code:opus:low"))
        );
        assert_eq!(
            with_profile(
                Some(&rule),
                Some(&p(Some("sonnet"), None)),
                "claude-code",
                false
            ),
            Some(u("claude-code:sonnet:high"))
        );
        // A pinned agent has no rule entry: the profile alone.
        assert_eq!(
            with_profile(None, Some(&p(Some("gpt-5"), Some("low"))), "codex", false),
            Some(u("codex:gpt-5:low"))
        );
        // A harness axe cannot pass them to: unchanged.
        assert_eq!(
            with_profile(None, Some(&p(Some("m"), None)), "", false),
            None
        );
        // An explicit task `--use` overrides the routine template's legacy
        // model and effort (including leaving effort unset when the task use
        // omitted it).
        let task_neon = u("antigravity:gemini-4-neon-medium");
        assert_eq!(
            with_profile(
                Some(&task_neon),
                Some(&p(Some("claude-sonnet-5-5"), Some("low"))),
                "antigravity",
                true,
            ),
            Some(task_neon)
        );
        let task_with_effort = u("antigravity:gemini-4-neon-medium:high");
        assert_eq!(
            with_profile(
                Some(&task_with_effort),
                Some(&p(Some("claude-sonnet-5-5"), Some("low"))),
                "antigravity",
                true,
            ),
            Some(task_with_effort)
        );
        // Harness-only task `--use` uses the harness default, not the
        // routine's legacy model/effort.
        let task_harness_only = u("antigravity");
        assert_eq!(
            with_profile(
                Some(&task_harness_only),
                Some(&p(Some("claude-sonnet-5-5"), Some("low"))),
                "antigravity",
                true,
            ),
            Some(task_harness_only)
        );
    }
}
