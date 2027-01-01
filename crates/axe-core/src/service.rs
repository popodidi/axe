//! Services: long-running processes declared on the server and run by the
//! node on its machine (`dispatch/services.rs`), the way routines are
//! crontab and services are systemd.
//!
//! A service has a name unique on the server and an owner, as tasks and
//! routines: an active bot (`bot:<name>`); it runs in the bot's run folder.
//!
//! The server holds each declaration (name, owner, command, cwd, env, restart
//! policy, enabled) and the state the node last reported for it. The
//! dispatcher syncs both ways ([`report`]) and raises the events a bot must
//! hear about ([`notify`]): a crash loop and an upcoming stop wake the owning
//! bot; a crash loop that persists alerts the owner as well. The change
//! between two reports is also a set of service events ([`events`]) for the
//! bots subscribed to them (`subscription.rs`); a new bot-owned service
//! subscribes its owning bot to its failures.
//!
//! A service with a [`Schedule`] is a scheduled service (the crontab of the
//! node, next to the long-running ones that are its systemd): the node runs
//! it at each cron time, one run at a time, kills a run past its timeout and
//! reports the last run's exit, end and the next run. Runs missed while the
//! node was down are not replayed: when the node starts and a run time passed
//! since the last run, it runs once at once (the catch-up, unless the
//! schedule turns it off), then follows the schedule.
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::bot;
use crate::db::{self, Actor};

/// The services table. `status` is the JSON object the dispatcher last
/// reported ([`Status`]).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS services (
 id INTEGER PRIMARY KEY, owner TEXT, name TEXT NOT NULL UNIQUE,
 command TEXT NOT NULL, cwd TEXT, env TEXT NOT NULL DEFAULT '{}',
 restart TEXT NOT NULL CHECK (restart IN ('always','on-failure','never')),
 enabled INTEGER NOT NULL, status TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, schedule TEXT, tunnel INTEGER, tunnel_id TEXT,
 labels TEXT NOT NULL DEFAULT '[]', api_token INTEGER NOT NULL DEFAULT 0,
 tunnel_public INTEGER NOT NULL DEFAULT 0, node TEXT NOT NULL
);";

/// Restart policies: after any exit, after a failure (non-zero exit or a
/// signal), or never.
pub const RESTARTS: [&str; 3] = ["always", "on-failure", "never"];
/// Most bytes in a command, a cwd or one env value.
pub const VALUE_MAX: usize = 4096;
/// Most env entries of one service.
pub const ENV_MAX: usize = 64;
/// Most services one bot declares.
pub const PER_BOT_MAX: usize = 16;
/// A scheduled run's timeout when the schedule sets none, and the longest.
pub const TIMEOUT_DEFAULT: u64 = 3600;
pub const TIMEOUT_MAX: u64 = 86_400;

/// When a scheduled service runs: a standard five-field cron in an IANA time
/// zone (as routines), with a timeout per run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ServiceSchedule"))]
#[serde(deny_unknown_fields)]
pub struct Schedule {
    pub cron: String,
    #[serde(default = "utc")]
    pub timezone: String,
    /// A run still going this long is stopped (SIGTERM, then SIGKILL after
    /// the node's stop grace) and counts as failed.
    #[serde(default = "timeout_default")]
    pub timeout_seconds: u64,
    /// One run at node start when a run time passed while it was down.
    #[serde(default = "yes")]
    pub catch_up: bool,
}

fn utc() -> String {
    "UTC".into()
}
fn timeout_default() -> u64 {
    TIMEOUT_DEFAULT
}
pub(crate) fn yes() -> bool {
    true
}

impl Schedule {
    pub fn validate(&self) -> Result<()> {
        crate::routine::parse_cron(&self.cron, &self.timezone)?;
        if !(1..=TIMEOUT_MAX).contains(&self.timeout_seconds) {
            bail!("timeout must be 1..={TIMEOUT_MAX} seconds");
        }
        Ok(())
    }

    /// The first run time after epoch `now`.
    pub fn next_after(&self, now: i64) -> Result<i64> {
        crate::routine::next_after(&self.cron, &self.timezone, now)
    }

    /// The last run time at or before epoch `now`.
    pub fn latest_at(&self, now: i64) -> Result<i64> {
        crate::routine::latest_at(&self.cron, &self.timezone, now)
    }
}

/// What a declaration sets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct NewService {
    /// A shell command (`sh -c`).
    pub command: String,
    /// Where it runs: absolute, or relative to its default folder (the
    /// owning bot's run folder).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<BTreeMap<String, String>>", optional))]
    pub env: BTreeMap<String, String>,
    /// `never` for a scheduled service.
    #[serde(default = "on_failure")]
    pub restart: String,
    /// Set: a scheduled service, run at these times instead of kept running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub schedule: Option<Schedule>,
    /// Set: a long-running service's tunnel to this port on the node's
    /// loopback, named `<bot>-<service>`, open while the service is on, with
    /// one id for the service's life; the service gets its address in
    /// `AXE_TUNNEL_URL`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub tunnel: Option<u16>,
    /// Opt-in API access: the node gives the process `AXE_TOKEN`, a token
    /// that acts as its owner bot (only a bot's service takes one), minted
    /// at each start and revoked when the service stops, is removed, opts
    /// out or changes owner. Off: no API token at all (store doc
    /// harvis/docs/decisions/axe-principal-isolation.md §3.5). Not sent
    /// when off, so a node from before it still reads the service.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub api_token: bool,
    /// Its tunnel is public: anyone with the address reaches it, with no
    /// axe sign-in (`crate::tunnel::PUBLIC`). Changing it gives the service
    /// a new tunnel, with a new address. Not sent when off (private), so a
    /// node from before it still reads the service.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub tunnel_public: bool,
}

fn on_failure() -> String {
    "on-failure".into()
}

impl NewService {
    pub fn validate(&self) -> Result<()> {
        if self.command.trim().is_empty() || self.command.len() > VALUE_MAX {
            bail!("command must be a non-empty shell command of at most {VALUE_MAX} bytes");
        }
        if self.command.contains('\0') {
            bail!("command must not contain NUL");
        }
        if let Some(c) = &self.cwd {
            if c.trim().is_empty() || c.len() > VALUE_MAX || c.contains('\0') {
                bail!("cwd must be a non-empty path of at most {VALUE_MAX} bytes");
            }
        }
        if !RESTARTS.contains(&self.restart.as_str()) {
            bail!(
                "restart {:?} must be one of {}",
                self.restart,
                RESTARTS.join(", ")
            );
        }
        if self.env.len() > ENV_MAX {
            bail!("at most {ENV_MAX} env entries");
        }
        for (k, v) in &self.env {
            let ok = k
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && k.len() <= 128;
            if !ok {
                bail!("env name {k:?} must be letters, digits and '_', not starting with a digit");
            }
            if k.starts_with("AXE_") {
                bail!("env name {k:?}: AXE_ variables are set by the node");
            }
            if v.len() > VALUE_MAX || v.contains('\0') {
                bail!("env {k}: the value must be at most {VALUE_MAX} bytes without NUL");
            }
        }
        if let Some(s) = &self.schedule {
            s.validate()?;
            if self.restart != "never" {
                bail!("a scheduled service has no restart policy (restart never)");
            }
            if self.tunnel.is_some() {
                bail!("a scheduled service cannot declare a tunnel: --tunnel is for long-running services");
            }
        }
        if self.tunnel_public && self.tunnel.is_none() {
            bail!("a public tunnel needs a tunnel: pass --tunnel PORT with --public");
        }
        if self.tunnel == Some(0) {
            bail!("tunnel port must be 1-65535");
        }
        Ok(())
    }
}

/// What the node reports for one service; stored as `services.status`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ServiceStatus"))]
pub struct Status {
    /// `starting`, `running`, `backoff` (waiting to restart), `stopping`,
    /// `stopped` or `exited` (done, not restarted by its policy); a scheduled
    /// service is `scheduled` between runs.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub pid: Option<u32>,
    /// When the current (or last) process started: a scheduled service's
    /// last run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub started_at: Option<String>,
    /// Restarts since the node started the service.
    #[serde(default)]
    pub restarts: u64,
    /// Failures since the node started the service: unsuccessful exits
    /// it did not ask for, and starts that failed.
    #[serde(default)]
    pub failures: u64,
    /// How the last process ended: `exit N` or `signal N`, or for a
    /// scheduled run past its timeout `timeout after Ns (signal N)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_exit: Option<String>,
    /// When the next restart is due, in `backoff`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub next_start_at: Option<String>,
    /// Since when it has been crash looping, if it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub crash_loop_since: Option<String>,
    /// Why it could not start, if it could not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<String>,
    /// A scheduled service: when its last run ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub finished_at: Option<String>,
    /// A scheduled service: when it runs next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub next_run_at: Option<String>,
    /// The log file on the node's machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub log: Option<String>,
    /// The node that reported it, and when.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub dispatcher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reported_at: Option<String>,
}

/// One declared service with its last reported status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Service {
    /// The owning bot; empty when no bot owns it.
    #[serde(default)]
    pub bot: String,
    /// The owning bot's folder key (`Bot::home`): where its run folder is;
    /// empty when no bot owns it.
    #[serde(default)]
    pub home: String,
    /// The owner of a service no bot owns (`human` or another person); not
    /// set when a bot owns it (see `bot`) or nobody does. [`Self::owner`]
    /// reads both. Not sent for a bot's service, so a node from before
    /// service owners still reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub owner: Option<String>,
    /// Unique on the server.
    pub name: String,
    #[serde(flatten)]
    pub spec: NewService,
    pub enabled: bool,
    /// Empty (`state` "") until a node reported it.
    #[serde(default)]
    pub status: Status,
    pub created_at: String,
    pub updated_at: String,
    /// The id of its tunnel ([`NewService::tunnel`]), kept while the tunnel
    /// is declared so its address stays the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub tunnel_id: Option<String>,
    /// Its tunnel's address, set by the server while tunnels are on: the
    /// node gives it to the process as `AXE_TUNNEL_URL`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub tunnel_url: Option<String>,
    /// What the service is about (`services.labels`, in order); `service
    /// set --label/--unlabel` changes them. Not sent when empty, so a node
    /// from before service labels still reads an unlabelled service.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub labels: Vec<String>,
    /// The node it runs on (`services.node`, v60, NOT NULL since v62;
    /// `service set --node`): one of its owner bot's allowed nodes, stamped
    /// when it is declared (the bot's first when it names none). Services
    /// never float between nodes ([`node_of`]). Never sent to a node
    /// ([`sync`]), so one from before v60 still reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub node: Option<String>,
    /// The fence of the lease the node runs it under (store doc ST-2 B),
    /// in a node's declarations only ([`sync`]): set for a node that runs
    /// services under leases and a bot allowed on several nodes. The node
    /// names it when it mints the service's token and reports it, and
    /// stops the service when it cannot reach the server for the self-fence
    /// time. Never sent to a node that did not ask for leases.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub fence: Option<i64>,
    /// Why its node does not start it yet: the node it was on may still run
    /// it. Never sent to a node ([`sync`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub waiting: Option<String>,
    /// The node that is not connected and may still run it: a move to another
    /// one is refused ([`MayStillRun`]). Never sent to a node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub may_still_run: Option<String>,
}

/// A move refused: node `node` is away and was never told that it is not the
/// only one that may run `services`, so it may run them on
/// ([`crate::lease::kept_away`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MayStillRun {
    pub node: String,
    pub services: Vec<String>,
}

impl std::fmt::Display for MayStillRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (node, one) = (&self.node, self.services.len() == 1);
        write!(
            f,
            "node {node} is not connected and may still run {} {}, so a second copy could start. \
             Connect {node}, remove it (`axe node rm {node}`), or confirm that {} there \
             (--old-node-stopped)",
            if one { "service" } else { "services" },
            self.services.join(", "),
            if one {
                "it no longer runs"
            } else {
                "they no longer run"
            },
        )
    }
}

impl std::error::Error for MayStillRun {}

/// Bot-owned service `name` is to run on `to` (`node:<id>`). Refused while
/// another node [may still run it](MayStillRun), unless the user says that it
/// does not (`stopped`).
fn check_move(tx: &Transaction, name: &str, to: &str, stopped: bool) -> Result<()> {
    let to = crate::node_bind::dispatcher_of(to);
    match crate::lease::kept_away(tx, name)? {
        Some(node) if to != Some(node.as_str()) => {
            if !stopped {
                let services = vec![name.to_string()];
                return Err(MayStillRun { node, services }.into());
            }
            crate::lease::disown(tx, name)
        }
        _ => Ok(()),
    }
}

/// Why enabled service `name` does not start on `node` yet, given the node
/// `holder` of its lease and the lease's `state`.
fn waits_for(node: Option<&str>, holder: &str, state: &str, connected: bool) -> Option<String> {
    use crate::lease::{LEFT, SHARED};
    let here = crate::node_bind::dispatcher_of(node?)?;
    if holder == here && state != LEFT {
        return None;
    }
    Some(match state {
        LEFT => format!("the removed node {holder} may still run it, for a minute at most"),
        _ if connected => format!("node {holder} has not stopped it yet"),
        SHARED => format!("node {holder} may still run it, for a minute at most"),
        _ => format!(
            "node {holder} is not connected and may still run it. Connect {holder}, remove it \
             (`axe node rm {holder}`), or declare the service here again and confirm that it no \
             longer runs there (`axe service set` with --old-node-stopped)"
        ),
    })
}

/// The node service `s` runs on: its own node (`services.node`, stamped
/// when it is declared: ST-1 A) while its owner bot allows it;
/// [`crate::node_bind::UNBOUND`] for one no bot owns or whose node the bot
/// no longer allows (G3): it stops until the owner moves it (`axe service
/// set <name> --node <N>`). It never floats to another allowed node.
pub fn node_of(conn: &Connection, s: &Service) -> Result<String> {
    let owner = (!s.bot.is_empty()).then(|| format!("bot:{}", s.bot));
    let allowed = crate::node_bind::owner_nodes(conn, owner.as_deref())?;
    Ok(crate::node_bind::narrow(&allowed, s.node.clone())
        .into_iter()
        .next()
        .unwrap_or_else(|| crate::node_bind::UNBOUND.to_string()))
}

impl Service {
    /// The key the node tracks it by: its name.
    pub fn key(&self) -> String {
        self.name.clone()
    }

    /// Its owner: `bot:<name>` for a bot's, else the stored one (`human`, a
    /// person), else none.
    pub fn owner(&self) -> Option<String> {
        if self.bot.is_empty() {
            self.owner.clone()
        } else {
            Some(format!("bot:{}", self.bot))
        }
    }

    /// `long-running`, or `scheduled` with a schedule. The web Services
    /// page (`web/lib/services.ts`) reads it the same way.
    pub fn kind(&self) -> &'static str {
        if self.spec.schedule.is_some() {
            "scheduled"
        } else {
            "long-running"
        }
    }

    /// The state a person reads: `crash-looping` while in a crash loop,
    /// `stopped` when it is off and nothing runs, `pending` when it is on
    /// and no node reported it yet, else the reported state
    /// (`starting`, `running`, `backoff`, `stopping`, `exited`, `stopped`).
    pub fn display_state(&self) -> &str {
        let st = &self.status;
        if st.crash_loop_since.is_some() && self.enabled {
            return "crash-looping";
        }
        match st.state.as_str() {
            "" if self.enabled => "pending",
            "" => "stopped",
            s => s,
        }
    }

    /// One line for `/status` and `axe bot show`: name, kind, state, uptime
    /// or the next restart, restarts, the last exit, and a stale report.
    /// `now` is epoch seconds.
    pub fn summary(&self, now: i64) -> String {
        let st = &self.status;
        let ago = |at: &Option<String>| {
            at.as_deref()
                .and_then(bot::epoch_of)
                .map(|t| crate::board::age(now - t))
        };
        let state = self.display_state();
        let kind = match &self.spec.schedule {
            Some(s) => format!("scheduled {} {}", s.cron, s.timezone),
            None => self.kind().to_string(),
        };
        let mut parts = vec![format!("{} ({kind}): {state}", self.name)];
        if !self.enabled && state != "stopped" {
            parts.push("turned off".into());
        }
        if self.spec.schedule.is_some() {
            if let Some(at) = ago(&st.started_at) {
                let run = if state == "running" {
                    format!("running {at}")
                } else {
                    format!(
                        "last run {at} ago: {}",
                        st.last_exit.as_deref().unwrap_or("no exit")
                    )
                };
                parts.push(run);
            }
            if let Some(at) = st.next_run_at.as_deref().and_then(bot::epoch_of) {
                if self.enabled {
                    parts.push(format!("next run in {}", crate::board::age(at - now)));
                }
            }
            self.flags(now, &mut parts);
            return parts.join(", ");
        }
        if state == "running" {
            if let Some(up) = ago(&st.started_at) {
                parts.push(format!("up {up}"));
            }
        }
        if let Some(at) = st.next_start_at.as_deref().and_then(bot::epoch_of) {
            if state == "backoff" || state == "crash-looping" {
                parts.push(format!("restart in {}", crate::board::age(at - now)));
            }
        }
        parts.push(match st.restarts {
            1 => "1 restart".into(),
            n => format!("{n} restarts"),
        });
        if let Some(e) = &st.last_exit {
            parts.push(format!("last {e}"));
        }
        self.flags(now, &mut parts);
        parts.join(", ")
    }

    /// What it waits for, the error and a stale report, ending
    /// [`Self::summary`].
    fn flags(&self, now: i64, parts: &mut Vec<String>) {
        let st = &self.status;
        if let Some(w) = &self.waiting {
            parts.push(format!("waiting: {w}"));
        }
        if let Some(e) = &st.error {
            parts.push(format!("error: {e}"));
        }
        if let Some(t) = st.reported_at.as_deref().and_then(bot::epoch_of) {
            if now - t >= STALE_SECONDS {
                parts.push(format!(
                    "no report from {} for {}",
                    st.dispatcher.as_deref().unwrap_or("its node"),
                    crate::board::age(now - t)
                ));
            }
        }
    }
}

/// A status is as fresh as its node's last heartbeat ([`seen_at`]); one
/// this old reads as stale (the node is down or cut off): when the server
/// announces a silent node, its lease (60 s) just ran out.
pub const STALE_SECONDS: i64 = 60;

/// `home` as [`bot::Bot::home`]: the name before the bot's first rename, else its name.
const SELECT: &str = "SELECT b.name, (SELECT json_extract(e.body,'$.from') FROM bot_events e
 WHERE e.bot_id=b.id AND e.kind='rename' ORDER BY e.id LIMIT 1), s.name, s.command, s.cwd, s.env, s.restart,
 s.enabled, s.status, s.created_at, s.updated_at, s.schedule, s.tunnel,
 s.tunnel_id, s.labels, s.owner, s.id, s.api_token, s.tunnel_public, s.node,
 d.id, d.generation, d.expires, l.node_id, l.state
 FROM services s LEFT JOIN bots b ON s.owner = 'bot:' || b.name
 LEFT JOIN dispatcher d ON d.id = json_extract(s.status,'$.dispatcher')
 LEFT JOIN work_leases l ON l.work_kind = 'service' AND l.work_id = s.name";

/// A [`SELECT`] row; `live` has the newer leases ([`crate::live`]).
fn row(r: &rusqlite::Row, live: Option<&crate::live::Live>) -> rusqlite::Result<Service> {
    let json_col = |i: usize, raw: String| -> rusqlite::Result<Value> {
        serde_json::from_str(&raw).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
        })
    };
    let bot: String = r.get::<_, Option<String>>(0)?.unwrap_or_default();
    let home: Option<String> = r.get(1)?;
    let env = json_col(5, r.get(5)?)?;
    let status = json_col(8, r.get(8)?)?;
    let schedule = match r.get::<_, Option<String>>(11)? {
        Some(raw) => serde_json::from_value(json_col(11, raw)?).ok(),
        None => None,
    };
    let owner: Option<String> = r.get(15)?;
    let node: Option<String> = r.get(19)?;
    let mut status: Status = serde_json::from_value(status).unwrap_or_default();
    let heard = match r.get::<_, Option<String>>(20)? {
        Some(id) => {
            let (generation, stored): (String, i64) = (r.get(21)?, r.get(22)?);
            let expires = live.map_or(stored, |l| l.expires(&id, &generation, stored));
            Some(expires - crate::live::LEASE_SECS)
        }
        None => None,
    };
    status.reported_at = seen_at(&status, node.as_deref(), heard);
    let enabled: bool = r.get(7)?;
    let (mut waiting, mut may_still_run) = (None, None);
    if let Some(holder) = r.get::<_, Option<String>>(23)? {
        let state: String = r.get(24)?;
        let connected = live.is_some_and(|l| l.linked(&holder));
        if enabled {
            waiting = waits_for(node.as_deref(), &holder, &state, connected);
        }
        may_still_run = (!connected && state == "running").then_some(holder);
    }
    Ok(Service {
        home: home.unwrap_or_else(|| bot.clone()),
        owner: if bot.is_empty() { owner } else { None },
        bot,
        name: r.get(2)?,
        spec: NewService {
            command: r.get(3)?,
            cwd: r.get(4)?,
            env: serde_json::from_value(env).unwrap_or_default(),
            restart: r.get(6)?,
            schedule,
            tunnel: r.get(12)?,
            api_token: r.get(17)?,
            tunnel_public: r.get(18)?,
        },
        enabled,
        status,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        tunnel_id: r.get(13)?,
        tunnel_url: None,
        labels: serde_json::from_str(&r.get::<_, String>(14)?).unwrap_or_default(),
        node,
        fence: None,
        waiting,
        may_still_run,
    })
}

/// When a service's status was last confirmed. A report that changes nothing
/// is not written ([`sync`]), so while the service stays on the node that
/// reported it, its status is as fresh as that node's last heartbeat
/// (`heard`, epoch seconds: `remote::heartbeat`).
fn seen_at(st: &Status, node: Option<&str>, heard: Option<i64>) -> Option<String> {
    let written = st.reported_at.as_deref().and_then(bot::epoch_of);
    let there =
        st.dispatcher.as_deref().zip(node).is_some_and(|(d, n)| {
            crate::node_bind::runs_on(n, &crate::node_bind::of_dispatcher(d))
        });
    match (written, heard) {
        (Some(w), Some(h)) if there && h > w => Some(bot::ts(h)),
        _ => st.reported_at.clone(),
    }
}

/// Every service, or one bot's, by name.
pub fn list(conn: &Connection, bot: Option<&str>) -> Result<Vec<Service>> {
    let live = crate::live::of(conn);
    let rows = match bot {
        Some(name) => {
            let b = bot::get(conn, name)?;
            conn.prepare(&format!("{SELECT} WHERE b.id=?1 ORDER BY s.name"))?
                .query_map([b.id], |r| row(r, live.as_deref()))?
                .collect::<rusqlite::Result<_>>()?
        }
        None => conn
            .prepare(&format!("{SELECT} ORDER BY s.name"))?
            .query_map([], |r| row(r, live.as_deref()))?
            .collect::<rusqlite::Result<_>>()?,
    };
    Ok(rows)
}

/// `service list --kind`: long-running (`daemon`) or scheduled (`cron`).
pub const KINDS: [&str; 2] = ["daemon", "cron"];

/// What `service list` keeps: every filter set must hold.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Filter {
    /// `bot:<name>`.
    pub owner: Option<String>,
    /// Every one of these labels (AND).
    pub labels: Vec<String>,
    /// One of [`KINDS`].
    pub kind: Option<String>,
}

/// [`list`], keeping only the services `f` matches.
pub fn list_filtered(conn: &Connection, f: &Filter) -> Result<Vec<Service>> {
    if let Some(k) = &f.kind {
        if !KINDS.contains(&k.as_str()) {
            bail!("kind {k:?} must be one of {}", KINDS.join(", "));
        }
    }
    let bot = match f.owner.as_deref() {
        Some(o) => match o.strip_prefix("bot:") {
            Some(b) => Some(b),
            None => bail!(
                "invalid owner filter {o:?}: services are owned by bots, pass --owner bot:<name>"
            ),
        },
        None => None,
    };
    let mut all = list(conn, bot)?;
    all.retain(|s| {
        let kind_ok = match f.kind.as_deref() {
            Some(k) => (k == "cron") == s.spec.schedule.is_some(),
            None => true,
        };
        kind_ok && db::has_labels(&s.labels, &f.labels)
    });
    Ok(all)
}

/// Each service tunnel's id with its service's name.
pub fn tunnel_services(conn: &Connection) -> Result<BTreeMap<String, String>> {
    let mut stmt =
        conn.prepare("SELECT tunnel_id, name FROM services WHERE tunnel_id IS NOT NULL")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn find(conn: &Connection, name: &str) -> Result<Option<Service>> {
    let live = crate::live::of(conn);
    Ok(conn
        .query_row(&format!("{SELECT} WHERE s.name=?1"), [name], |r| {
            row(r, live.as_deref())
        })
        .optional()?)
}

/// Service `name`'s id and its bot's id (none when no bot owns it).
fn ids(conn: &Connection, name: &str) -> Result<Option<(i64, Option<i64>)>> {
    Ok(conn
        .query_row(
            "SELECT s.id, b.id FROM services s LEFT JOIN bots b ON s.owner = 'bot:' || b.name
             WHERE s.name=?1",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Service `name` (names are unique on the server).
pub fn get(conn: &Connection, name: &str) -> Result<Service> {
    match find(conn, name)? {
        Some(s) => Ok(s),
        None => bail!("no service {name}"),
    }
}

/// Service `name` when bot `bot` owns it (the bot-scoped API routes).
pub fn get_owned(conn: &Connection, bot: &str, name: &str) -> Result<Service> {
    let b = bot::get(conn, bot)?;
    match find(conn, name)? {
        Some(s) if s.bot == b.name => Ok(s),
        _ => bail!("bot {bot} has no service {name}"),
    }
}

/// Who a declaration ([`declare`]) gives the service to, and its labels.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Declare {
    /// `bot:<name>` of an active bot: the owner, of a service already
    /// declared too. Not set: a declared service keeps its owner.
    pub owner: Option<String>,
    /// The caller's own bot when the server knows it from the credential
    /// (a bot's token); else the actor's ([`db::caller_bot`]). A
    /// new service's owner when `owner` is not set; a declared service of
    /// another owner is refused (a bot does not change another's service by
    /// accident).
    pub caller_bot: Option<String>,
    /// Labels to add (after the ones it has) and to remove.
    pub label: Vec<String>,
    pub unlabel: Vec<String>,
    /// The node it runs on (`--node`, one of the owner's allowed nodes);
    /// `None` keeps the one it has. Required for a new service of a bot
    /// allowed on several nodes (§1.3).
    pub node: Option<String>,
    /// The user says that the node it was on runs it no more, though that
    /// node is away ([`MayStillRun`]).
    pub old_node_stopped: bool,
}

/// Declares bot `bot`'s service `name`, or replaces its definition
/// ([`declare`] with owner `bot:<bot>`).
pub fn put(
    conn: &mut Connection,
    actor: &Actor,
    bot: &str,
    name: &str,
    new: &NewService,
    tunnels: Option<&Tunnels>,
) -> Result<Service> {
    let d = Declare {
        owner: Some(format!("bot:{bot}")),
        ..Declare::default()
    };
    declare(conn, actor, name, new, &d, tunnels)
}

/// Declares service `name`, or replaces its definition. A new service is
/// enabled; a replaced one keeps its enabled switch, and the dispatcher
/// restarts it with the new definition. Its owner, an active bot, is
/// `d.owner`, else the one it has, else the caller's own bot; a caller with
/// no bot names one ([`db::work_owner`]). A new service (or one given to a
/// bot) subscribes the bot to its failures. Labels follow
/// `d.label`/`d.unlabel` ([`Service::labels`]; a `labels` bot event when
/// they change); labels alone do not restart it.
pub fn declare(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    new: &NewService,
    d: &Declare,
    tunnels: Option<&Tunnels>,
) -> Result<Service> {
    db::validate_name("service", name)?;
    let mut new = new.clone();
    if new.schedule.is_some() {
        new.restart = "never".into();
    }
    new.validate()?;
    if new.tunnel.is_some() && tunnels.is_none() {
        bail!("{TUNNELS_OFF}");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let s = declare_in(&tx, actor, name, &new, d, tunnels)?;
    tx.commit()?;
    Ok(s)
}

/// [`declare`] inside `tx`, of a definition already checked.
pub(crate) fn declare_in(
    tx: &Transaction,
    actor: &Actor,
    name: &str,
    new: &NewService,
    d: &Declare,
    tunnels: Option<&Tunnels>,
) -> Result<Service> {
    let new = new.clone();
    let old = find(tx, name)?;
    let mine = match &d.caller_bot {
        Some(b) => Some(b.clone()),
        None => db::caller_bot(tx, actor)?,
    };
    let owner = match (&d.owner, &old) {
        (Some(o), _) => o.clone(),
        (None, Some(s)) => {
            // A bot's declaration does not change another owner's service
            // by accident: names are unique on the server.
            if let Some(me) = &mine {
                if Some(me) != s.owner().as_ref() {
                    bail!(
                        "service {name} is {}'s: names are unique on the server; pick another name, or pass --owner to take it over",
                        s.owner().unwrap_or_else(|| "nobody".into())
                    );
                }
            }
            match s.owner().filter(|o| o.starts_with("bot:")) {
                Some(o) => o,
                None => bail!(
                    "service {name} has no owning bot (owner {}): pass --owner bot:<name> to give it one",
                    s.owner().unwrap_or_else(|| "none".into())
                ),
            }
        }
        (None, None) => db::work_owner(tx, actor, mine.as_deref())?,
    };
    db::check_work_owner(tx, &owner)?;
    let b = bot::get(tx, owner.trim_start_matches("bot:"))?;
    let owner = Some(format!("bot:{}", b.name));
    let old_owner = old.as_ref().map(Service::owner);
    let moved = old_owner.as_ref().is_some_and(|o| *o != owner);
    // Giving a service to another principal is the owner's call: a bot or
    // run never takes over (or gives away) a service (store doc
    // harvis/docs/decisions/axe-principal-isolation.md §3.5).
    if moved && actor.is_machine() {
        return Err(db::Forbidden(format!(
            "{} may not move service {name} from {} to {}: only the owner changes a service's owner",
            actor.name,
            old_owner.flatten().unwrap_or_else(|| "nobody".into()),
            owner.clone().unwrap_or_else(|| "nobody".into())
        ))
        .into());
    }
    if old.is_none() || moved {
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM services WHERE owner=?1",
            [format!("bot:{}", b.name)],
            |r| r.get(0),
        )?;
        if count as usize >= PER_BOT_MAX {
            bail!(
                "bot {} already has {PER_BOT_MAX} services; remove one first",
                b.name
            );
        }
    }
    // Its node (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
    // §1.3): one of the owner's allowed nodes; required with several.
    let allowed = b.allowed_nodes();
    let node = match d.node.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => Some(crate::node_bind::check_allowed(&allowed, n)?),
        None => match old.as_ref().and_then(|o| o.node.clone()).filter(|_| !moved) {
            Some(n) => Some(n),
            None if allowed.len() > 1 => bail!(
                "bot {} is allowed on {} nodes ({}): name the one service {name} runs on with --node",
                b.name,
                allowed.len(),
                allowed.join(", ")
            ),
            // ST-1 A: stamped with the bot's only node, so it never floats.
            None => allowed.first().cloned(),
        },
    };
    let node = node.unwrap_or_else(|| crate::node_bind::UNBOUND.to_string());
    if d.old_node_stopped && actor.is_machine() {
        return Err(db::Forbidden(format!(
            "{} may not confirm that service {name} stopped on a node that is away: only the owner does",
            actor.name
        ))
        .into());
    }
    // Declared anew where it already is, it waits on: no second copy.
    let stays = old
        .as_ref()
        .is_some_and(|o| o.node.as_deref() == Some(&node));
    if !stays || d.old_node_stopped {
        check_move(tx, name, &node, d.old_node_stopped)?;
    }
    let now = db::now();
    let env = serde_json::to_string(&new.env)?;
    let schedule = new
        .schedule
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let old_node = old.as_ref().and_then(|o| o.node.clone());
    let node_moved = old.is_some() && old_node.as_deref() != Some(node.as_str());
    let changed = old
        .as_ref()
        .is_none_or(|o| o.spec != new || moved || node_moved);
    let updated_at = match &old {
        Some(o) if !changed => o.updated_at.as_str(),
        _ => now.as_str(),
    };
    tx.execute(
        "INSERT INTO services (owner, name, command, cwd, env, restart, enabled, created_at, updated_at, schedule, tunnel, api_token, tunnel_public, node)
         VALUES (?1,?2,?3,?4,?5,?6,1,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,
           command=excluded.command, cwd=excluded.cwd, env=excluded.env, restart=excluded.restart,
           updated_at=excluded.updated_at, schedule=excluded.schedule, tunnel=excluded.tunnel,
           api_token=excluded.api_token, tunnel_public=excluded.tunnel_public, node=excluded.node",
        params![owner, name, new.command, new.cwd, env, new.restart, now, updated_at, schedule, new.tunnel, new.api_token, new.tunnel_public, node],
    )?;
    // A token outlives no definition (opt-in), no owner and no node: the
    // node restarts the service for either and mints a fresh one. A label
    // change restarts nothing and keeps it.
    if old.is_some() && changed {
        crate::iam::revoke_service(tx, name, remote_now())?;
    }
    if old.is_none() || moved {
        crate::subscription::default_service(tx, actor, b.id, name)?;
    }
    let action = if old.is_some() { "update" } else { "add" };
    let body =
        json!({"service":name,"action":action,"owner":owner,"command":new.command,"cwd":new.cwd,
        "env":new.env.keys().collect::<Vec<_>>(),"restart":new.restart,
        "schedule":new.schedule,"tunnel":new.tunnel,"api_token":new.api_token,
        "tunnel_public":new.tunnel_public,"node":node})
        .to_string();
    bot::event(tx, b.id, actor, "service", &body)?;
    // The bot it was taken from hears of it too.
    if let Some(prev) = old.as_ref().filter(|o| moved && !o.bot.is_empty()) {
        let pb = bot::get(tx, &prev.bot)?;
        let body = json!({"service":name,"action":"owner","owner":owner}).to_string();
        bot::event(tx, pb.id, actor, "service", &body)?;
    }
    let old_labels = old.as_ref().map(|o| o.labels.clone()).unwrap_or_default();
    let labels = bot::relabel(&old_labels, &d.label, &d.unlabel)?;
    if labels != old_labels {
        tx.execute(
            "UPDATE services SET labels=?2 WHERE name=?1",
            params![name, serde_json::to_string(&labels)?],
        )?;
        bot::event(
            tx,
            b.id,
            actor,
            "labels",
            &json!({"service":name,"change":bot::list_change(&old_labels, &labels)}).to_string(),
        )?;
    }
    let s = find(tx, name)?.expect("service just written");
    sync_tunnel(tx, actor, &s, tunnels)?;
    Ok(find(tx, name)?.expect("service just written"))
}

/// Why `--tunnel` is refused on a server without tunnels.
pub const TUNNELS_OFF: &str =
    "tunnels are not enabled on this server, so a service cannot declare \
     --tunnel: tunnels need [server] domain (a wildcard host for t-<id> sites) and [tunnels] \
     enabled not set to false";

/// How the server opens service tunnels (`[tunnels]`); `None` where
/// tunnels are off.
#[derive(Debug, Clone)]
pub struct Tunnels {
    /// A service tunnel's life past its last renewal; the server renews it
    /// at every [`sync`] while the service is on.
    pub ttl: i64,
    pub caps: crate::tunnel::Caps,
    /// The default node (the only or primary one connected), which binds a
    /// new tunnel of a service no bot's node binds until the node running
    /// it reports.
    pub node: Option<String>,
}

/// Brings service `s`'s tunnel in line with its definition, inside the
/// caller's transaction: on, with a port and tunnels on, its tunnel is held
/// open (opened under its kept id, or a new one that is then kept);
/// otherwise it is closed, and its id forgotten once no port is declared.
/// It is bound to the service's node ([`node_of`], never the node that
/// last reported it: store doc S2a/T3a); a service whose node its bot no
/// longer allows (unbound) has its tunnel closed (T3b), kept under its id
/// for when the owner moves it. A bot's service's tunnel is the bot's,
/// named `<bot>-<service>`.
fn sync_tunnel(
    tx: &rusqlite::Transaction,
    actor: &Actor,
    s: &Service,
    tunnels: Option<&Tunnels>,
) -> Result<()> {
    let set_id = |id: Option<&str>| -> Result<()> {
        tx.execute(
            "UPDATE services SET tunnel_id=?2 WHERE name=?1",
            params![s.name, id],
        )?;
        Ok(())
    };
    let n = node_of(tx, s)?;
    let unbound = n == crate::node_bind::UNBOUND;
    match (s.spec.tunnel, tunnels) {
        // A service no bot owns (from before task 3390) does not run.
        (Some(port), Some(t)) if s.enabled && !s.bot.is_empty() && !unbound => {
            let (owner, name) = (format!("bot:{}", s.bot), format!("{}-{}", s.bot, s.name));
            // Its node; for a bot placed on no node yet (`node:default`:
            // any node runs it) the node holding its lease, else the
            // default node.
            let bound = match crate::node_bind::dispatcher_of(&n) {
                Some(d) => Some(d.to_string()),
                None => crate::lease::get(tx, crate::lease::SERVICE, &s.name)?.map(|l| l.node),
            };
            let held = crate::tunnel::Held {
                owner: &owner,
                name: &name,
                port,
                node: bound.as_deref().or(t.node.as_deref()),
                ttl: t.ttl,
                caps: t.caps,
                visibility: if s.spec.tunnel_public {
                    crate::tunnel::PUBLIC
                } else {
                    crate::tunnel::PRIVATE
                },
            };
            let id = crate::tunnel::hold_in(
                tx,
                actor,
                s.tunnel_id.as_deref(),
                &held,
                crate::remote::epoch(),
            )?;
            if s.tunnel_id.as_deref() != Some(&id) {
                set_id(Some(&id))?;
            }
        }
        (port, _) => {
            if let Some(id) = &s.tunnel_id {
                let why = if port.is_none() {
                    "service tunnel removed"
                } else if !s.enabled {
                    "service stopped"
                } else if unbound {
                    "service unbound: its node is not one of its bot's allowed nodes"
                } else {
                    "tunnels are off"
                };
                crate::tunnel::close_in_tx(tx, actor, id, why)?;
                if port.is_none() {
                    set_id(None)?;
                }
            }
        }
    }
    Ok(())
}

/// Turns service `name` on (`start`) or off (`stop`); the node follows. A
/// service of an archived bot does not start.
pub fn set_enabled(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    enabled: bool,
    tunnels: Option<&Tunnels>,
) -> Result<Service> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let s = get(&tx, name)?;
    if enabled && !s.bot.is_empty() && bot::get(&tx, &s.bot)?.archived {
        bail!("bot {} is archived; unarchive it first", s.bot);
    }
    let s = set_enabled_in(&tx, actor, name, enabled, tunnels)?;
    tx.commit()?;
    Ok(s)
}

/// [`set_enabled`] inside the caller's transaction.
pub(crate) fn set_enabled_in(
    tx: &rusqlite::Transaction,
    actor: &Actor,
    name: &str,
    enabled: bool,
    tunnels: Option<&Tunnels>,
) -> Result<Service> {
    let Some((_, bot_id)) = ids(tx, name)? else {
        bail!("no service {name}");
    };
    tx.execute(
        "UPDATE services SET enabled=?2, updated_at=?3 WHERE name=?1",
        params![name, enabled, db::now()],
    )?;
    if !enabled {
        crate::iam::revoke_service(tx, name, remote_now())?;
    }
    if let Some(bot_id) = bot_id {
        let action = if enabled { "start" } else { "stop" };
        bot::event(
            tx,
            bot_id,
            actor,
            "service",
            &json!({"service":name,"action":action}).to_string(),
        )?;
    }
    let s = find(tx, name)?.expect("service exists");
    sync_tunnel(tx, actor, &s, tunnels)?;
    Ok(find(tx, name)?.expect("service exists"))
}

/// Removes service `name`; the node stops it. Returns what it held.
pub fn remove(conn: &mut Connection, actor: &Actor, name: &str) -> Result<Service> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let s = get(&tx, name)?;
    let (id, bot_id) = ids(&tx, name)?.expect("service exists");
    crate::subscription::drop_source(&tx, actor, "service", &s.name, "service removed")?;
    if let Some(t) = &s.tunnel_id {
        crate::tunnel::close_in_tx(&tx, actor, t, "service removed")?;
    }
    tx.execute("DELETE FROM services WHERE id=?1", [id])?;
    crate::iam::revoke_service(&tx, name, remote_now())?;
    if let Some(bot_id) = bot_id {
        bot::event(
            &tx,
            bot_id,
            actor,
            "service",
            &json!({"service":name,"action":"remove"}).to_string(),
        )?;
    }
    tx.commit()?;
    Ok(s)
}

fn remote_now() -> i64 {
    crate::remote::epoch()
}

/// The API token of service `name` for node `dispatcher` (generation
/// `generation`, the registered one) to start it with
/// ([`NewService::api_token`]): it acts as the service's owner bot, with
/// that bot's permissions and nothing more. Refused unless the service is
/// on, opted in and a bot's (not archived), and unless the node holds the
/// service's lease (at `fence` when the node names one: a stale fence is
/// [`crate::lease::StaleFence`], HTTP 409). Each mint revokes the
/// service's earlier token, so one start leaves one live token; the token
/// records the node (`tokens.node`), so removing or disallowing the node
/// revokes it.
pub fn mint_token(
    conn: &mut Connection,
    dispatcher: &str,
    generation: &str,
    name: &str,
    fence: Option<i64>,
    scope: &crate::node_bind::Scope,
) -> Result<String> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM dispatcher WHERE id=?1 AND generation=?2)",
        params![dispatcher, generation],
        |r| r.get(0),
    )?;
    if !current {
        bail!("stale dispatcher ownership");
    }
    let s = get(&tx, name)?;
    if !s.spec.api_token {
        bail!("service {name} takes no API token (axe service set {name} --api-token opts in)");
    }
    if !s.enabled {
        bail!("service {name} is stopped");
    }
    if s.bot.is_empty() {
        bail!("service {name} is no bot's: only a bot's service takes an API token");
    }
    if bot::get(&tx, &s.bot)?.archived {
        bail!("bot {} is archived", s.bot);
    }
    let node = node_of(&tx, &s)?;
    if !scope.allows(
        &tx,
        std::slice::from_ref(&node),
        &format!("service:{name}"),
        "service_token",
    )? {
        tx.commit()?;
        bail!("service {name} runs on {node}, not {}", scope.node);
    }
    check_lease(&tx, name, dispatcher, fence)?;
    let on = crate::node_bind::of_dispatcher(dispatcher);
    let secret = crate::iam::mint_service(
        &tx,
        name,
        &format!("bot:{}", s.bot),
        Some(&on),
        remote_now(),
    )?;
    tx.commit()?;
    Ok(secret)
}

/// Refuses node `dispatcher` acting for service `name` unless it holds the
/// service's lease at `fence` ([`crate::lease::check`]); a node naming no
/// fence (the bot is allowed on this node only) only while no other node
/// holds it.
fn check_lease(conn: &Connection, name: &str, dispatcher: &str, fence: Option<i64>) -> Result<()> {
    use crate::lease::{self, SERVICE};
    match fence {
        Some(f) => lease::check(conn, SERVICE, name, dispatcher, f),
        None if lease::held_elsewhere(conn, SERVICE, name, dispatcher)? => Err(lease::StaleFence {
            kind: SERVICE.into(),
            work: name.into(),
            fence: 0,
        }
        .into()),
        None => Ok(()),
    }
}

/// The bot's allowed nodes changed from `before` to `after` (the owner's
/// `axe bot set`, or `axe node rm`): store doc ST-1 A. A one-node bot
/// moved to another single node (`axe bot set <bot> --node <N>`) takes its
/// services along, as before allowed lists (single-node parity). Otherwise
/// no service moves: each one whose node `after` no longer allows is
/// unbound ([`node_of`]) and stops on its node; its API token is revoked,
/// its tunnel closed, and the bot hears of it (a `service` `unbound` event
/// and a wake saying how the owner moves it). The move of a one-node bot is
/// refused while its old node [may still run](MayStillRun) a service, unless
/// the owner says that it does not (`stopped`). Returns the services left
/// unbound.
pub(crate) fn follow_nodes(
    tx: &Transaction,
    actor: &Actor,
    bot_name: &str,
    before: &[String],
    after: &[String],
    stopped: bool,
) -> Result<Vec<String>> {
    use crate::node_bind::{DEFAULT, UNBOUND};
    let owner = format!("bot:{bot_name}");
    let now = remote_now();
    let placed = |l: &[String]| l.len() == 1 && l[0] != UNBOUND && l[0] != DEFAULT;
    if before.len() == 1 && placed(after) {
        if let Some(held) = held_back(tx, bot_name, &before[0])?.filter(|_| before != after) {
            if !stopped {
                return Err(held.into());
            }
            for name in &held.services {
                crate::lease::disown(tx, name)?;
            }
        }
        let moved: Vec<String> = tx
            .prepare("SELECT name FROM services WHERE owner=?1 AND node IS NOT ?2 ORDER BY name")?
            .query_map(params![owner, after[0]], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for name in &moved {
            tx.execute(
                "UPDATE services SET node=?2 WHERE name=?1",
                params![name, after[0]],
            )?;
            crate::iam::revoke_service(tx, name, now)?;
        }
        return Ok(Vec::new());
    }
    let b = bot::get(tx, bot_name)?;
    let gone: Vec<&String> = before.iter().filter(|n| !after.contains(n)).collect();
    let mut stranded = Vec::new();
    for s in list(tx, Some(bot_name))? {
        let Some(node) = s.node.clone() else { continue };
        if !gone.contains(&&node) || node_of(tx, &s)? != UNBOUND {
            continue;
        }
        crate::iam::revoke_service(tx, &s.name, now)?;
        if let Some(t) = &s.tunnel_id {
            crate::tunnel::close_in_tx(
                tx,
                actor,
                t,
                "service unbound: its node is no longer allowed",
            )?;
        }
        let text = format!(
            "Service {} stopped: its node {node} is no longer one of your allowed nodes ({}). \
             It stays stopped until it is declared again on one of them: `axe service set {} --command <its command> --node <N>` (with its other flags).",
            s.name,
            after.join(", "),
            s.name
        );
        bot::event(
            tx,
            b.id,
            actor,
            "service",
            &json!({"service": s.name, "action": "unbound", "node": node, "text": text})
                .to_string(),
        )?;
        if !b.archived {
            let ts = bot::ts(now);
            // The event just written makes the key unique (two moves in a second).
            let key = format!(
                "service:{}:unbound:{node}:{}",
                s.name,
                tx.last_insert_rowid()
            );
            bot::insert_wake(tx, b.id, "wake", &key, None, &text, &ts, &ts, actor)?;
        }
        stranded.push(s.name);
    }
    // Any service token still minted on a node the bot left (S3).
    for n in &gone {
        tx.execute(
            &format!(
                "UPDATE tokens SET revoked_at=?3 WHERE kind='api_key' AND node=?1
                  AND principal_id=?2 AND revoked_at IS NULL AND {}",
                crate::iam::SERVICE_KEY
            ),
            params![n, owner, now],
        )?;
    }
    Ok(stranded)
}

/// The services that bot `bot`, leaving node `from` (`node:<id>`), would not
/// take along: `from` [may still run them](MayStillRun). One that waits for a
/// node from before goes on waiting for it, wherever the bot goes.
pub fn held_back(conn: &Connection, bot: &str, from: &str) -> Result<Option<MayStillRun>> {
    let Some(node) = crate::node_bind::dispatcher_of(from) else {
        return Ok(None);
    };
    let mut services = Vec::new();
    for s in list(conn, Some(bot))? {
        if crate::lease::kept_away(conn, &s.name)?.as_deref() == Some(node) {
            services.push(s.name);
        }
    }
    let node = node.to_string();
    Ok((!services.is_empty()).then_some(MayStillRun { node, services }))
}

/// v62 (store doc ST-1 A): `services.node` NOT NULL. Every service with no
/// node is stamped with its owner bot's first allowed node (the node it
/// ran on), [`crate::node_bind::UNBOUND`] for one no bot owns; then
/// `services` is rebuilt with the column NOT NULL, keeping rows, ids and
/// indexes. Idempotent. One-way: a v61 binary inserts services without a
/// node, so going back means restoring the backup taken before the upgrade.
/// After [`crate::node_bind::migrate_allowed`] (v60, which adds the
/// column). The caller turns foreign keys off around the transaction.
pub fn migrate_node_not_null(tx: &Transaction) -> Result<()> {
    let notnull: bool = tx.query_row(
        "SELECT \"notnull\" FROM pragma_table_info('services') WHERE name='node'",
        [],
        |r| r.get(0),
    )?;
    if notnull {
        return Ok(());
    }
    let unset: Vec<(i64, Option<String>)> = tx
        .prepare("SELECT id, owner FROM services WHERE node IS NULL")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, owner) in unset {
        let node = crate::node_bind::owner_nodes(tx, owner.as_deref())?
            .into_iter()
            .next()
            .unwrap_or_else(|| crate::node_bind::UNBOUND.to_string());
        tx.execute("UPDATE services SET node=?2 WHERE id=?1", params![id, node])?;
    }
    crate::db::rebuild_table(tx, SCHEMA, "services")
}

/// What a node's services report says beyond its statuses (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, ST-2 B).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Leases {
    /// The fence each service runs under on the node, by name (from the
    /// declarations it got).
    pub fences: BTreeMap<String, i64>,
    /// The node may still start a service these statuses do not show: it
    /// has not said it applied the last declarations pushed to it
    /// ([`Pushed`]). Its leases then go on whatever the statuses say.
    pub unsettled: bool,
    /// The services the last push told it to run, by name: one at rest
    /// (after a crash, between two runs) it may start at any moment, until
    /// it applied a push without it.
    pub told: BTreeSet<String>,
    /// Those of them it was told to run without a fence: no other node may
    /// get them, so it runs them on without the server.
    pub alone: BTreeSet<String>,
}

/// Whether a reported status says the service has no live process.
fn at_rest(st: Option<&Status>) -> bool {
    st.is_none_or(|s| {
        s.pid.is_none() && !matches!(s.state.as_str(), "starting" | "running" | "stopping")
    })
}

/// The node `dispatcher` (generation `generation`, the registered one; its
/// credential's [`crate::node_bind::Scope`] `scope`) reports the services it
/// runs, keyed by name (`<bot>/<name>` from a node before service owners),
/// and gets the declarations it runs. Under service leases (ST-2 B):
///
/// - a status counts only from the node holding the service's lease (at
///   the fence it names), or, while no node holds it, from the service's
///   node: a stale or other node's report changes nothing (S2a);
/// - the node's lease on each service it no longer runs (moved, stopped,
///   removed, unbound) lasts while its report shows the process and is
///   released once it shows none (and the node applied every declaration
///   pushed to it, [`Leases::unsettled`]);
/// - a lease runs out only once the node applied a list that does not leave
///   the service to it alone ([`crate::lease::SHARED`]): before that it may
///   run the service on for as long as it is away;
/// - each enabled service bound to the node ([`node_of`]) is leased to it,
///   renewed at every report; one another node still holds (it moved and
///   the old node has not stopped it) is withheld until that lease goes,
///   so a move never runs it on two nodes;
/// - service tunnels follow [`node_of`] ([`sync_tunnel`]).
///
/// - every report renews the node's own lease ([`crate::remote::heartbeat`])
///   and its service leases, but a status is written only when it changed.
///
/// Returns the node's declarations ([`Synced`]): its services, turned-off
/// ones included so it stops them, with their fences when the bot is allowed
/// on several nodes (the node fences itself when it cannot reach the server). Reports for services no longer
/// declared are ignored.
#[allow(clippy::too_many_arguments)]
pub fn sync(
    conn: &mut Connection,
    dispatcher: &str,
    generation: &str,
    statuses: &BTreeMap<String, Status>,
    leases: &Leases,
    scope: &crate::node_bind::Scope,
    tunnels: Option<&Tunnels>,
    now: i64,
) -> Result<Synced> {
    use crate::lease::{self, SERVICE};
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    crate::remote::heartbeat(&tx, dispatcher, generation)?;
    let mut changed = false;
    let tunnels_before = service_tunnel_rows(&tx)?;
    let me = crate::node_bind::of_dispatcher(dispatcher);
    // The services bound to this node: their node runs on it.
    let bound_here =
        |n: &str| crate::node_bind::runs_on(n, &me) || crate::node_bind::runs_on(n, &scope.node);
    let mut by_name: BTreeMap<String, (Service, String)> = BTreeMap::new();
    for s in list(&tx, None)? {
        let n = node_of(&tx, &s)?;
        by_name.insert(s.name.clone(), (s, n));
    }
    let at = db::now();
    for (key, status) in statuses {
        let name = key.rsplit('/').next().unwrap_or(key);
        let Some((_, n)) = by_name.get(name) else {
            continue;
        };
        let held = lease::get(&tx, SERVICE, name)?;
        let counts = match (&held, leases.fences.get(name)) {
            (Some(l), Some(f)) => l.node == dispatcher && l.fence == *f,
            (Some(l), None) => l.node == dispatcher,
            (None, _) => bound_here(n),
        };
        if !counts {
            crate::info!(
                "axe server: node {dispatcher} reported service {name}, which it does not hold: ignored"
            );
            continue;
        }
        let mut status = status.clone();
        status.dispatcher = Some(dispatcher.to_string());
        status.reported_at = None;
        let old: Option<(i64, Option<i64>, String)> = tx
            .query_row(
                "SELECT s.id, b.id, s.status FROM services s
                 LEFT JOIN bots b ON s.owner = 'bot:' || b.name WHERE s.name=?1",
                [name],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((id, bot_id, old)) = old else {
            continue;
        };
        let mut old: Status = serde_json::from_str(&old).unwrap_or_default();
        // A service deleted and redeclared on another node has no status yet:
        // do not stamp the old lease holder's late status onto the new row.
        if !bound_here(n) && old.state.is_empty() {
            continue;
        }
        old.reported_at = None;
        if old == status {
            continue;
        }
        changed = true;
        status.reported_at = Some(at.clone());
        tx.execute(
            "UPDATE services SET status=?2 WHERE id=?1",
            params![id, serde_json::to_string(&status)?],
        )?;
        for (event, detail, times) in events(&old, &status) {
            let line = if detail.is_empty() {
                name.to_string()
            } else {
                format!("{name}: {detail}")
            };
            crate::subscription::service_event(&tx, id, bot_id, event, &line, times)?;
        }
        if old.state != status.state {
            crate::notification::inbox::changed(&tx, &format!("service:{name}"))?;
        }
    }
    let runs_here = |s: &Service, n: &str| s.enabled && !s.bot.is_empty() && bound_here(n);
    // Leases this node holds on services it no longer runs go once it has
    // stopped them.
    let mine: Vec<String> = tx
        .prepare("SELECT work_id FROM work_leases WHERE work_kind=?1 AND node_id=?2 AND state<>?3")?
        .query_map(params![SERVICE, dispatcher, lease::LEFT], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for name in mine {
        let keep = by_name.get(&name).is_some_and(|(s, n)| runs_here(s, n));
        let stopped = at_rest(
            statuses
                .iter()
                .find(|(k, _)| k.rsplit('/').next() == Some(name.as_str()))
                .map(|(_, v)| v),
        );
        if !keep && stopped && !leases.unsettled && !leases.told.contains(&name) {
            lease::release(&tx, SERVICE, &name, dispatcher)?;
            crate::iam::revoke_service(&tx, &name, now)?;
            continue;
        }
        // The same that the node asks before it keeps a service without the
        // server (`Push::keeps` in axe-node).
        if !leases.unsettled && !leases.alone.contains(&name) {
            lease::share(&tx, &name, dispatcher)?;
        }
        if !keep {
            // Still stopping it, or not told to yet: the lease lasts while
            // the node reports.
            tx.execute(
                "UPDATE work_leases SET expires_at=?3 WHERE work_kind=?1 AND work_id=?2",
                params![SERVICE, name, now + lease::run_ttl()],
            )?;
        }
    }
    let mut out = Vec::new();
    for (name, (mut s, n)) in std::mem::take(&mut by_name) {
        if !bound_here(&n) {
            continue;
        }
        if runs_here(&s, &n) {
            let several = crate::node_bind::owner_nodes(&tx, s.owner().as_deref())?.len() > 1;
            let ttl = lease::run_ttl();
            let Some(fence) =
                lease::hold_service(&tx, &name, dispatcher, generation, now, ttl, several)?
            else {
                // Another node still runs it: it comes here once that stops.
                continue;
            };
            s.fence = several.then_some(fence);
            if !several {
                lease::unshare(&tx, &name, dispatcher)?;
            }
        }
        // Not sent: a node from before v60 refuses unknown fields.
        (s.node, s.waiting, s.may_still_run) = (None, None, None);
        out.push(s);
    }
    // Service tunnels follow their services: renewed while on, bound to
    // the node that runs them, closed when off, unbound or when tunnels
    // are off. A tunnel that cannot open (a cap) does not fail the report.
    let actor = Actor::new(crate::tunnel::EXPIRER);
    for s in list(&tx, None)? {
        if s.spec.tunnel.is_none() && s.tunnel_id.is_none() {
            continue;
        }
        tx.execute_batch("SAVEPOINT service_tunnel")?;
        match sync_tunnel(&tx, &actor, &s, tunnels) {
            Ok(()) => tx.execute_batch("RELEASE service_tunnel")?,
            Err(e) => {
                tx.execute_batch("ROLLBACK TO service_tunnel; RELEASE service_tunnel")?;
                crate::warn!("axe server: service {} tunnel: {e:#}", s.key());
            }
        }
    }
    // The tunnel ids the tunnel sync kept.
    let ids: BTreeMap<String, Option<String>> = tx
        .prepare("SELECT name, tunnel_id FROM services")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for s in &mut out {
        if let Some(id) = ids.get(&s.name) {
            s.tunnel_id = id.clone();
        }
    }
    let tunnels_changed = service_tunnel_rows(&tx)? != tunnels_before;
    tx.commit()?;
    Ok(Synced {
        services: out,
        changed,
        tunnels_changed,
    })
}

/// The removed node `dispatcher` (generation `generation`) reports `r`, and
/// knows that it has no service any more: those it does not run are free for
/// other nodes ([`crate::lease::LEFT`]). Returns how many that are, and
/// whether it still runs one.
pub fn left(
    conn: &Connection,
    dispatcher: &str,
    generation: &str,
    r: &Report,
) -> Result<(usize, bool)> {
    use crate::lease::{LEFT, SERVICE};
    let left: Vec<String> = conn
        .prepare(
            "SELECT work_id FROM work_leases
              WHERE work_kind=?1 AND node_id=?2 AND generation=?3 AND state=?4",
        )?
        .query_map(params![SERVICE, dispatcher, generation, LEFT], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut freed = 0;
    for name in left.iter().filter(|n| at_rest(r.statuses.get(*n))) {
        freed += usize::from(crate::lease::release(conn, SERVICE, name, dispatcher)?);
    }
    Ok((freed, r.statuses.values().any(|s| !at_rest(Some(s)))))
}

/// What a node says of its services over its link (a `service_status`
/// frame): on every (re)connect, whenever it changes, and after applying
/// each push.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Report {
    /// The last push the node applied on this link ([`Pushed::push`]); 0:
    /// none yet.
    pub seq: u64,
    pub statuses: BTreeMap<String, Status>,
    /// The fence each service runs under, by name.
    pub fences: BTreeMap<String, i64>,
}

/// What the server pushed a node on one link and what the node said back:
/// one per connection, so a reconnect starts with a full sync.
///
/// The lease rule of a move rests on `seq`: a service missing from a
/// report is only known not to run, and not to start, once the node
/// applied the last push on this link (an earlier one, still on its way,
/// may start it).
#[derive(Debug, Default)]
pub struct Pushed {
    report: Option<Report>,
    /// The last declarations pushed, their statuses left out.
    sent: Option<Vec<Service>>,
    seq: u64,
}

impl Pushed {
    /// The node said `r`. One that names no push after one went out has
    /// none to follow (it fenced itself, or the push crossed its report):
    /// it goes out again.
    pub fn told(&mut self, r: Report) {
        if r.seq == 0 {
            self.sent = None;
        }
        self.report = Some(r);
    }

    /// Whether the node said anything on this link yet.
    pub fn speaks(&self) -> bool {
        self.report.is_some()
    }

    /// The node's last statuses and what [`sync`] makes of them; `None`
    /// until it [speaks](Pushed::speaks).
    pub fn reported(&self) -> Option<(BTreeMap<String, Status>, Leases)> {
        let r = self.report.as_ref()?;
        let on = || self.sent.iter().flatten().filter(|s| s.enabled);
        let leases = Leases {
            fences: r.fences.clone(),
            unsettled: self.sent.is_none() || r.seq != self.seq,
            told: on().map(|s| s.name.clone()).collect(),
            alone: on()
                .filter(|s| s.fence.is_none())
                .map(|s| s.name.clone())
                .collect(),
        };
        Some((r.statuses.clone(), leases))
    }

    /// The number to push `services` under, when they differ from the last
    /// ones pushed on this link. They count as sent from here on, before the
    /// frame is queued: the node may answer it at once, and an answer that
    /// asks for them again ([`Pushed::told`]) must not be overwritten.
    /// [`Pushed::unsent`] when they could not be queued.
    pub fn push(&mut self, services: &[Service]) -> Option<u64> {
        let new = declared(services);
        if self.sent.as_ref() == Some(&new) {
            return None;
        }
        self.sent = Some(new);
        self.seq += 1;
        Some(self.seq)
    }

    /// The last [`Pushed::push`] did not go out: the next one sends again.
    pub fn unsent(&mut self) {
        self.sent = None;
    }
}

/// `services` without what their node reports of them.
fn declared(services: &[Service]) -> Vec<Service> {
    services
        .iter()
        .map(|s| Service {
            status: Status::default(),
            ..s.clone()
        })
        .collect()
}

/// Everything [`sync`] derives a node's declarations from, but for the
/// statuses nodes report: while it reads the same, no node has anything new
/// to be told.
pub fn placement_key(conn: &Connection) -> Result<String> {
    Ok(conn.query_row(
        "SELECT json_array(
          (SELECT json_group_array(json_array(name, owner, command, cwd, env, restart, enabled,
             schedule, tunnel, tunnel_id, tunnel_public, api_token, labels, node, updated_at)) FROM services),
          (SELECT json_group_array(json_array(work_id, node_id, fence_token)) FROM work_leases
             WHERE work_kind='service'),
          (SELECT json_group_array(json_array(bot_id, node, position)) FROM bot_nodes),
          (SELECT json_group_array(json_array(id, name, node)) FROM bots),
          (SELECT json_group_array(json_array(name, state)) FROM nodes),
          (SELECT json_group_array(json_array(t.id, t.state, t.node)) FROM tunnels t
             JOIN services s ON s.tunnel_id = t.id))",
        [],
        |r| r.get(0),
    )?)
}

/// What a node's services report did ([`sync`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Synced {
    /// The declarations the node runs.
    pub services: Vec<Service>,
    /// A service's status changed (anything but when it was reported).
    pub changed: bool,
    /// A service tunnel opened, closed or moved.
    pub tunnels_changed: bool,
}

/// Each service tunnel as lists show it (service, id, state, node, target),
/// without its expiry, which every report may renew.
type TunnelRow = (String, String, String, Option<String>, String);

fn service_tunnel_rows(conn: &Connection) -> Result<Vec<TunnelRow>> {
    Ok(conn
        .prepare(
            "SELECT s.name, t.id, t.state, t.node, t.target
             FROM services s JOIN tunnels t ON t.id = s.tunnel_id ORDER BY s.name",
        )?
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

/// [`sync`] for node `dispatcher` with an unbound scope and no lease
/// fences (tests); returns every declaration.
pub fn report(
    conn: &mut Connection,
    dispatcher: &str,
    generation: &str,
    statuses: &BTreeMap<String, Status>,
    tunnels: Option<&Tunnels>,
) -> Result<Vec<Service>> {
    let scope = crate::node_bind::Scope::unbound(dispatcher);
    sync(
        conn,
        dispatcher,
        generation,
        statuses,
        &Leases::default(),
        &scope,
        tunnels,
        remote_now(),
    )?;
    list(conn, None)
}

/// The service events between two reported statuses, oldest kind first, each
/// with a detail and how many times it happened: `failed` (counted by `failures`, which restarts at 0 with
/// the node), `crash_loop`, `run_finished` (it ended and is not
/// restarted, or a scheduled run ended: a new `finished_at`), `stopped` and
/// `started` (a new process, seen by its start time).
pub fn events(old: &Status, new: &Status) -> Vec<(&'static str, String, i64)> {
    let mut out = Vec::new();
    let failures = if new.failures >= old.failures {
        new.failures - old.failures
    } else {
        new.failures
    };
    if failures > 0 {
        let why = new
            .error
            .clone()
            .or_else(|| new.last_exit.clone())
            .unwrap_or_else(|| "failed".into());
        let times = if failures > 1 {
            format!(" ({failures} times)")
        } else {
            String::new()
        };
        out.push(("failed", format!("{why}{times}"), failures as i64));
    }
    if new.crash_loop_since.is_some() && new.crash_loop_since != old.crash_loop_since {
        out.push((
            "crash_loop",
            format!("crash looping, {} restarts", new.restarts),
            1,
        ));
    }
    let new_run = new.started_at != old.started_at;
    let scheduled_end = new.finished_at.is_some() && new.finished_at != old.finished_at;
    if (new.state == "exited" && (old.state != "exited" || new_run)) || scheduled_end {
        out.push((
            "run_finished",
            new.last_exit.clone().unwrap_or_else(|| "exited".into()),
            1,
        ));
    }
    if new.state == "stopped" && !matches!(old.state.as_str(), "stopped" | "") {
        out.push(("stopped", String::new(), 1));
    }
    if new.state == "running" && (old.state != "running" || new_run) {
        out.push((
            "started",
            new.pid.map_or(String::new(), |p| format!("pid {p}")),
            1,
        ));
    }
    out
}

/// An event the node raises for a service.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Notice {
    /// The owning bot; empty for a service no bot owns (nobody to wake: an
    /// `escalate` only alerts the owner).
    pub bot: String,
    /// `crash_loop` and `stopping` wake the bot; `escalate` also alerts the
    /// owner (the server sends it, [`Notified::owner_text`]).
    pub kind: String,
    /// The services it is about.
    pub services: Vec<String>,
    /// Wake text for the bot.
    pub text: String,
    /// Idempotency key: one wake per key and bot.
    pub key: String,
    /// The node raising it (its dispatcher id); not sent by a node from
    /// before service leases.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The fence each named service runs under on the node ([`Service::fence`]).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fences: BTreeMap<String, i64>,
}

/// Whether node `dispatcher` (its credential's scope `scope`) may raise
/// notice `n` (store doc S2b): it names services, each of them the notice
/// bot's (or no bot's, for a notice that names no bot), and the node holds
/// each one's lease (at the fence it names), or, while none is held, each
/// is bound to the node ([`crate::node_bind::Scope::allows`], recorded; refused
/// in enforce mode). A lease another node holds is
/// [`crate::lease::StaleFence`] (HTTP 409).
pub fn check_notice(
    conn: &Connection,
    n: &Notice,
    dispatcher: Option<&str>,
    scope: &crate::node_bind::Scope,
) -> Result<()> {
    use crate::lease::{self, SERVICE};
    if n.services.is_empty() {
        bail!("a service notice names the services it is about");
    }
    for name in &n.services {
        let Some(s) = find(conn, name)? else {
            bail!("no service {name}");
        };
        if s.bot != n.bot {
            return Err(db::Forbidden(format!(
                "service {name} is not bot {}'s: a notice wakes only the bot that owns it",
                if n.bot.is_empty() { "(none)" } else { &n.bot }
            ))
            .into());
        }
        let held = lease::get(conn, SERVICE, name)?;
        match (held, dispatcher) {
            (Some(l), Some(d)) => {
                let fence = n.fences.get(name).copied().unwrap_or(l.fence);
                if l.node != d || l.fence != fence || l.state == lease::LEFT {
                    return Err(lease::StaleFence {
                        kind: SERVICE.into(),
                        work: name.clone(),
                        fence,
                    }
                    .into());
                }
            }
            _ => {
                let node = node_of(conn, &s)?;
                if !scope.allows(
                    conn,
                    std::slice::from_ref(&node),
                    &format!("service:{name}"),
                    "service_notice",
                )? {
                    return Err(db::Forbidden(format!(
                        "service {name} runs on {node}, not {}",
                        scope.node
                    ))
                    .into());
                }
            }
        }
    }
    Ok(())
}

/// What [`notify`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Notified {
    pub wake: Option<i64>,
    /// For `escalate`: the text for the owner, when this notice is new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_text: Option<String>,
}

pub const NOTICES: [&str; 3] = ["crash_loop", "stopping", "escalate"];

/// Records `n` as a bot event and wakes the bot now with its text. A key
/// already used returns the stored wake and no owner text, so a retried
/// notice wakes and alerts once.
pub fn notify(conn: &mut Connection, n: &Notice) -> Result<Notified> {
    if !NOTICES.contains(&n.kind.as_str()) {
        bail!(
            "notice kind {:?} must be one of {}",
            n.kind,
            NOTICES.join(", ")
        );
    }
    if n.text.trim().is_empty() || n.text.len() > VALUE_MAX {
        bail!("notice text must be 1..{VALUE_MAX} bytes");
    }
    if n.key.is_empty() || n.key.len() > 200 {
        bail!("notice key must be 1..200 bytes");
    }
    if n.bot.is_empty() {
        return Ok(Notified {
            wake: None,
            owner_text: (n.kind == "escalate").then(|| {
                format!(
                    "Service {} keeps crashing. {}",
                    n.services.join(", "),
                    n.text
                )
            }),
        });
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let b = bot::get(&tx, &n.bot)?;
    let key = format!("service:{}", n.key);
    if let Some(id) = tx
        .query_row(
            "SELECT id FROM bot_wakes WHERE bot_id=?1 AND key=?2",
            params![b.id, key],
            |r| r.get(0),
        )
        .optional()?
    {
        return Ok(Notified {
            wake: Some(id),
            owner_text: None,
        });
    }
    let actor = Actor::new("dispatcher");
    let now = bot::ts(crate::remote::epoch());
    let wake = bot::insert_wake(&tx, b.id, "wake", &key, None, &n.text, &now, &now, &actor)?;
    bot::event(
        &tx,
        b.id,
        &actor,
        "service",
        &json!({"action":n.kind,"services":n.services,"wake":wake,"text":n.text}).to_string(),
    )?;
    tx.commit()?;
    let owner_text = (n.kind == "escalate").then(|| {
        format!(
            "Bot {}: service {} keeps crashing and the bot has not fixed it. {}",
            n.bot,
            n.services.join(", "),
            n.text
        )
    });
    Ok(Notified {
        wake: Some(wake),
        owner_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svc(enabled: bool, status: Status) -> Service {
        Service {
            node: None,
            fence: None,
            waiting: None,
            may_still_run: None,
            bot: "b".into(),
            home: "b".into(),
            owner: None,
            name: "feed".into(),
            spec: NewService {
                command: "run".into(),
                cwd: None,
                env: BTreeMap::new(),
                restart: "on-failure".into(),
                schedule: None,
                tunnel: None,
                api_token: false,
                tunnel_public: false,
            },
            enabled,
            status,
            created_at: bot::ts(0),
            updated_at: bot::ts(0),
            tunnel_id: None,
            tunnel_url: None,
            labels: Vec::new(),
        }
    }

    const NOW: i64 = 1_000_000;

    fn st(state: &str) -> Status {
        Status {
            state: state.into(),
            reported_at: Some(bot::ts(NOW - 2)),
            dispatcher: Some("vm".into()),
            ..Status::default()
        }
    }

    #[test]
    fn summary_reads_kind_state_uptime_and_restarts() {
        let mut s = st("running");
        s.started_at = Some(bot::ts(NOW - 7300));
        s.restarts = 1;
        s.last_exit = Some("exit 1".into());
        assert_eq!(
            svc(true, s).summary(NOW),
            "feed (long-running): running, up 2h, 1 restart, last exit 1"
        );
        assert_eq!(
            svc(true, Status::default()).summary(NOW),
            "feed (long-running): pending, 0 restarts"
        );
        assert_eq!(
            svc(false, Status::default()).summary(NOW),
            "feed (long-running): stopped, 0 restarts"
        );
    }

    #[test]
    fn summary_flags_crash_loops_turned_off_services_and_stale_reports() {
        let mut s = st("backoff");
        s.crash_loop_since = Some(bot::ts(NOW - 60));
        s.next_start_at = Some(bot::ts(NOW + 30));
        s.restarts = 5;
        s.last_exit = Some("exit 2".into());
        let looping = svc(true, s);
        assert_eq!(looping.display_state(), "crash-looping");
        assert_eq!(
            looping.summary(NOW),
            "feed (long-running): crash-looping, restart in 30s, 5 restarts, last exit 2"
        );
        let mut s = st("stopping");
        s.crash_loop_since = Some(bot::ts(NOW - 60));
        assert_eq!(
            svc(false, s).summary(NOW),
            "feed (long-running): stopping, turned off, 0 restarts"
        );
        let mut s = st("running");
        s.started_at = Some(bot::ts(NOW - 4000));
        s.reported_at = Some(bot::ts(NOW - 600));
        assert_eq!(
            svc(true, s).summary(NOW),
            "feed (long-running): running, up 1h, 0 restarts, no report from vm for 10m"
        );
    }

    fn sched(cron: &str) -> Option<Schedule> {
        Some(Schedule {
            cron: cron.into(),
            timezone: "Asia/Taipei".into(),
            timeout_seconds: 60,
            catch_up: true,
        })
    }

    #[test]
    fn a_scheduled_service_reads_its_last_run_exit_and_next_run() {
        let mut s = st("scheduled");
        s.started_at = Some(bot::ts(NOW - 180));
        s.finished_at = Some(bot::ts(NOW - 170));
        s.last_exit = Some("exit 0".into());
        s.next_run_at = Some(bot::ts(NOW + 120));
        let mut v = svc(true, s);
        v.spec.schedule = sched("*/5 * * * *");
        v.spec.restart = "never".into();
        assert_eq!(v.kind(), "scheduled");
        assert_eq!(
            v.summary(NOW),
            "feed (scheduled */5 * * * * Asia/Taipei): scheduled, last run 3m ago: exit 0, next run in 2m"
        );
        v.status.state = "running".into();
        v.status.started_at = Some(bot::ts(NOW - 5));
        assert!(v
            .summary(NOW)
            .contains(": running, running 5s, next run in 2m"));
        v.enabled = false;
        v.status.state = "stopped".into();
        assert_eq!(
            v.summary(NOW),
            "feed (scheduled */5 * * * * Asia/Taipei): stopped, last run 5s ago: exit 0"
        );
    }

    #[test]
    fn a_schedule_is_validated_and_needs_restart_never() {
        let mut n = NewService {
            command: "true".into(),
            cwd: None,
            env: BTreeMap::new(),
            restart: "never".into(),
            schedule: sched("0 9 * * 1-5"),
            tunnel: None,
            api_token: false,
            tunnel_public: false,
        };
        n.validate().unwrap();
        n.restart = "always".into();
        assert!(n
            .validate()
            .unwrap_err()
            .to_string()
            .contains("restart never"));
        n.restart = "never".into();
        n.schedule = sched("@daily");
        assert!(n.validate().is_err());
        n.schedule = sched("0 9 * * *");
        n.schedule.as_mut().unwrap().timezone = "Mars/Base".into();
        assert!(n.validate().is_err());
        n.schedule = sched("0 9 * * *");
        n.schedule.as_mut().unwrap().timeout_seconds = 0;
        assert!(n.validate().is_err());
        // Defaults: UTC, an hour, catch-up on.
        let d: Schedule = serde_json::from_value(json!({"cron":"* * * * *"})).unwrap();
        assert_eq!(
            (d.timezone.as_str(), d.timeout_seconds, d.catch_up),
            ("UTC", TIMEOUT_DEFAULT, true)
        );
    }

    #[test]
    fn a_node_that_asks_again_as_a_push_goes_out_gets_another() {
        let list = [svc(true, Status::default())];
        let mut p = Pushed::default();
        p.told(Report::default());
        assert_eq!(p.push(&list), Some(1));
        assert_eq!(p.push(&list), None, "it has these");
        // The frame is with the node, whose answer names no push.
        p.told(Report::default());
        assert_eq!(p.push(&list), Some(2), "it asked for them again");
        p.unsent();
        assert_eq!(p.push(&list), Some(3), "the last one did not go out");
    }

    #[test]
    fn a_scheduled_run_that_ended_is_a_run_finished_event_and_a_failure_a_failed_one() {
        let mut old = st("scheduled");
        old.started_at = Some(bot::ts(NOW - 60));
        old.finished_at = Some(bot::ts(NOW - 59));
        let mut new = old.clone();
        assert!(events(&old, &new).is_empty(), "the same run");
        new.started_at = Some(bot::ts(NOW - 2));
        new.finished_at = Some(bot::ts(NOW - 1));
        new.last_exit = Some("timeout after 60s (signal 15)".into());
        new.failures = 1;
        let e = events(&old, &new);
        assert_eq!(
            e,
            [
                ("failed", "timeout after 60s (signal 15)".to_string(), 1),
                (
                    "run_finished",
                    "timeout after 60s (signal 15)".to_string(),
                    1
                )
            ]
        );
    }

    #[test]
    fn an_unchanged_redeclaration_keeps_updated_at_and_a_change_or_toggle_bumps_it() {
        let mut conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let actor = Actor::new("human");
        bot::create(
            &mut conn,
            &actor,
            &serde_json::from_value(json!({"name": "alpha"})).unwrap(),
            NOW,
        )
        .unwrap();
        bot::create(
            &mut conn,
            &actor,
            &serde_json::from_value(json!({"name": "beta"})).unwrap(),
            NOW,
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        crate::node_bind::set_allowed(&tx, "alpha", &["node:n1".into(), "node:n2".into()]).unwrap();
        crate::node_bind::set_allowed(&tx, "beta", &["node:n2".into()]).unwrap();
        tx.commit().unwrap();

        let mut spec = NewService {
            command: "echo hi".into(),
            cwd: None,
            env: BTreeMap::new(),
            restart: "never".into(),
            schedule: None,
            tunnel: None,
            api_token: false,
            tunnel_public: false,
        };
        let d = Declare {
            owner: Some("bot:alpha".into()),
            node: Some("node:n1".into()),
            ..Declare::default()
        };
        declare(&mut conn, &actor, "once", &spec, &d, None).unwrap();

        let pin = "2024-06-01T00:00:00Z";
        let reset = |c: &Connection| {
            c.execute("UPDATE services SET updated_at=?1 WHERE name='once'", [pin])
                .unwrap();
        };

        // Identical re-declaration leaves updated_at alone.
        reset(&conn);
        let s = declare(&mut conn, &actor, "once", &spec, &d, None).unwrap();
        assert_eq!(s.updated_at, pin);

        // Label-only change leaves updated_at alone.
        let mut with_label = d.clone();
        with_label.label = vec!["ops".into()];
        let s = declare(&mut conn, &actor, "once", &spec, &with_label, None).unwrap();
        assert_eq!(s.updated_at, pin);

        // Spec change bumps updated_at.
        spec.command = "echo bye".into();
        let s = declare(&mut conn, &actor, "once", &spec, &d, None).unwrap();
        assert_ne!(s.updated_at, pin);

        // Stop and start each bump updated_at.
        reset(&conn);
        let s = set_enabled(&mut conn, &actor, "once", false, None).unwrap();
        assert_ne!(s.updated_at, pin);
        reset(&conn);
        let s = set_enabled(&mut conn, &actor, "once", true, None).unwrap();
        assert_ne!(s.updated_at, pin);

        // Node change bumps updated_at.
        reset(&conn);
        let moved_node = Declare {
            owner: Some("bot:alpha".into()),
            node: Some("node:n2".into()),
            ..Declare::default()
        };
        let s = declare(&mut conn, &actor, "once", &spec, &moved_node, None).unwrap();
        assert_ne!(s.updated_at, pin);

        // Owner change bumps updated_at.
        reset(&conn);
        let moved_owner = Declare {
            owner: Some("bot:beta".into()),
            node: Some("node:n2".into()),
            ..Declare::default()
        };
        let s = declare(&mut conn, &actor, "once", &spec, &moved_owner, None).unwrap();
        assert_ne!(s.updated_at, pin);
    }

    #[test]
    fn a_late_exited_report_from_an_old_node_does_not_overwrite_a_redeclared_service() {
        let mut conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let actor = Actor::new("human");
        bot::create(
            &mut conn,
            &actor,
            &serde_json::from_value(json!({"name": "alpha"})).unwrap(),
            NOW,
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        crate::node_bind::set_allowed(&tx, "alpha", &["node:n1".into(), "node:n2".into()]).unwrap();
        tx.commit().unwrap();
        crate::remote::register(&conn, &json!({"id": "n1", "generation": "g1"})).unwrap();
        crate::remote::register(&conn, &json!({"id": "n2", "generation": "g2"})).unwrap();

        let spec = NewService {
            command: "echo hi".into(),
            cwd: None,
            env: BTreeMap::new(),
            restart: "never".into(),
            schedule: None,
            tunnel: None,
            api_token: false,
            tunnel_public: false,
        };
        let on_n1 = Declare {
            owner: Some("bot:alpha".into()),
            node: Some("node:n1".into()),
            ..Declare::default()
        };
        declare(&mut conn, &actor, "once", &spec, &on_n1, None).unwrap();

        let scope1 = crate::node_bind::Scope::unbound("n1");
        let scope2 = crate::node_bind::Scope::unbound("n2");
        let synced = sync(
            &mut conn,
            "n1",
            "g1",
            &BTreeMap::new(),
            &Leases::default(),
            &scope1,
            None,
            NOW,
        )
        .unwrap();
        let fence = synced.services[0].fence.expect("multi-node fence");

        // Delete on n1 and redeclare on n2 while n1 still holds the old lease.
        remove(&mut conn, &actor, "once").unwrap();
        let on_n2 = Declare {
            owner: Some("bot:alpha".into()),
            node: Some("node:n2".into()),
            ..Declare::default()
        };
        declare(&mut conn, &actor, "once", &spec, &on_n2, None).unwrap();

        // n1 sends a late exited report under its old fence: must not stamp the new row.
        let late = BTreeMap::from([(
            "once".to_string(),
            Status {
                state: "exited".into(),
                started_at: Some(bot::ts(NOW + 60)),
                last_exit: Some("exit 0".into()),
                ..Status::default()
            },
        )]);
        let leases1 = Leases {
            fences: BTreeMap::from([("once".to_string(), fence)]),
            unsettled: true,
            ..Leases::default()
        };
        sync(&mut conn, "n1", "g1", &late, &leases1, &scope1, None, NOW).unwrap();
        let row = get(&conn, "once").unwrap();
        assert_eq!(row.status.state, "");

        // Once n1 settles without it, its lease releases and n2 gets the clean new row.
        sync(
            &mut conn,
            "n1",
            "g1",
            &BTreeMap::new(),
            &Leases::default(),
            &scope1,
            None,
            NOW,
        )
        .unwrap();
        let synced2 = sync(
            &mut conn,
            "n2",
            "g2",
            &BTreeMap::new(),
            &Leases::default(),
            &scope2,
            None,
            NOW,
        )
        .unwrap();
        assert_eq!(synced2.services.len(), 1);
        assert_eq!(synced2.services[0].status.state, "");
    }
}
