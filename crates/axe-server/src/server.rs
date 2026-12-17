//! `axe server`: the only process that opens the database. It serves a small
//! HTTP/1.1 JSON API (one request per connection) and runs the node loop
//! in the same process.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;

use crate::admission;
use crate::blob;
use crate::bot;
use crate::channel;
use crate::config::Config;
use crate::db::{self, Actor, Changes, Claim, Filter, NewTask, RunFilter};
use crate::doc;
use crate::doc_comment;
use crate::form;
use crate::goal;
use crate::hosts::{HostKind, Hosts, Links};
use crate::iam;
use crate::messaging;
use crate::node_bind;
use crate::node_metrics;
use crate::remote;
use crate::routine;
use crate::schedule;
use crate::subscription;
use crate::telegram;
use crate::telegram::Gateway;
use crate::topic::{Notifier, Topic, Topics};
use crate::tunnel;
use crate::url::pct_decode;
use crate::version::{self, UpgradeRequired, PROTOCOL, PROTOCOL_HEADER};

mod access;
mod channel_api;
mod chat_api;
mod chat_hub;
mod ingress;
mod node_link;
mod nodes_api;
mod notify_api;
mod tunnel_proxy;

pub const DEFAULT_LISTEN: &str = "127.0.0.1:8790";

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// `bot tg send-file` bodies carry the raw file (Telegram's 50 MB upload cap).
const MAX_UPLOAD_BYTES: usize = channel::UPLOAD_LIMIT as usize + 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const KEEPALIVE: Duration = Duration::from_secs(15);
const DEFAULT_RUNS_LIMIT: i64 = 50;
const MAX_RUNS_LIMIT: i64 = 1000;

pub struct Options {
    pub listen: String,
    pub config_path: PathBuf,
    pub db_path: PathBuf,
    /// `--no-auth`: no bearer or session check on the API and portal
    /// (`[server] no_auth` turns it on too).
    pub no_auth: bool,
    /// Gets the bound address once the server accepts connections
    /// (`axe mono` points its node at it).
    pub ready: Option<std::sync::mpsc::Sender<SocketAddr>>,
    /// With no `[server] domain`, use `localhost:<bound port>` (`axe mono`
    /// on loopback: `*.localhost` resolves to this machine, RFC 6761).
    pub localhost_domain: bool,
}

/// The change signal: a counter bumped on every committed change. The
/// Telegram board loops wait on [`Notifier`]'s `Condvar` from their threads
/// (`Axe::wait_changed`); event streams await a `watch` on the async
/// runtime, which keeps only the last value, so a slow client skips counters
/// instead of queueing them.
struct Signal {
    notifier: Notifier,
    watch: tokio::sync::watch::Sender<u64>,
    /// The chat hub; every change goes to its `changes` topic.
    hub: Arc<chat_hub::ChatHub>,
    /// The notification log's generation last told to the chat streams
    /// (`notification::GENERATION`).
    notified: std::sync::atomic::AtomicU64,
}

impl Default for Signal {
    fn default() -> Self {
        Signal {
            notifier: Notifier::default(),
            watch: tokio::sync::watch::Sender::new(0),
            hub: Arc::default(),
            notified: Default::default(),
        }
    }
}

impl Signal {
    /// Records a committed change on `topics` and wakes every waiter.
    fn bump(&self, topics: &Topics) {
        let seq = self.notifier.bump(topics);
        // Two bumps may send out of order: keep the highest, and publish
        // it to the chat hub under the same lock, so its clients see the
        // counter rise.
        self.watch.send_if_modified(|at| {
            let newer = seq > *at;
            if newer {
                *at = seq;
                self.hub
                    .publish(chat_hub::CHANGES, format!("{{\"seq\":{seq}}}").into());
            }
            newer
        });
        self.nudge_notifications();
    }
    /// Tells the chat streams to look for notification frames when the log
    /// moved since the last look ([`chat_hub::NOTIFICATIONS`]). After every
    /// write, and from the node watch loop for writes no request made.
    fn nudge_notifications(&self) {
        let g = crate::notification::GENERATION.load(Ordering::Relaxed);
        if self.notified.swap(g, Ordering::Relaxed) != g {
            self.hub
                .publish(chat_hub::CHATS, chat_hub::NOTIFICATIONS.into());
        }
    }
    fn current(&self) -> u64 {
        self.notifier.current()
    }
    fn wait(&self, seen: u64, topics: &Topics, timeout: Duration) -> u64 {
        self.notifier.wait(seen, topics, timeout)
    }
    /// A receiver of the counter, for an event stream.
    fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.watch.subscribe()
    }
}

struct State {
    metrics: crate::metrics::Metrics,
    cfg: Config,
    config_path: PathBuf,
    db_path: PathBuf,
    /// The database: one writer and a few read-only connections
    /// ([`db::Db`]); [`State::conn`] picks one.
    db: db::Db,
    /// The boot ops token (`$AXE_OPS_TOKEN_FILE`, else `ops.token` beside
    /// the database): the `ops` principal's bindings, login links unless the
    /// owner binds more (`access.rs` `ops_ctx`).
    ops_token: Option<String>,
    /// No auth (`--no-auth`, `[server] no_auth`): every request may. Else
    /// every request needs a credential (a `tokens` row, the ops token or a
    /// browser session): there is no instance token any more.
    no_auth: bool,
    /// The change signal: event streams and the Telegram board loops wait
    /// on it.
    changes: Signal,
    stop: Arc<AtomicBool>,
    connections: AtomicUsize,
    /// `[server] max_connections`: connections held at once.
    max_connections: usize,
    relay: node_link::Relay,
    /// Each node's last admission report and when it arrived, by node id.
    admission: Mutex<HashMap<String, (serde_json::Value, Instant)>>,
    /// Each node's current pause episode of task admission, by node id.
    pause: Mutex<HashMap<String, PauseEpisode>>,
    /// The Telegram gateway; its channels come from the database.
    telegram: Option<Arc<Gateway>>,
    blobs: blob::Store,
    /// `[server] domain`'s host model; `None`: every host is the portal.
    hosts: Option<Hosts>,
    /// The form page every form link opens (`[forms] page`, `page_url`).
    form_page: String,
    /// The doc store (startup fails when it cannot open, like the blob store).
    docs: doc::Store,
    /// Blob references for the store views, cached by doc commit and event.
    refs: crate::blob_refs::Cache,
    /// Sealed forms; open ones kept in `forms.json` next to the db (`form.rs`).
    forms: form::Forms,
    /// What the owner dismissed of the progressive setup (`setup.json` next
    /// to the db, `setup.rs`).
    setup: crate::setup::Dismissals,
    /// Tunnels are on: `[server] domain` is set and `[tunnels] enabled` is
    /// not `false` (`Config::tunnels_enabled`).
    tunnels_on: bool,
    /// Open tunnel hand-off codes, each bound to its tunnel id.
    tunnel_codes: crate::login::Codes,
    /// Reverse connections asked of the node and not dialled yet.
    tunnel_streams: tunnel_proxy::Streams,
    /// The oldest node or CLI protocol level served (`version::MIN_PROTOCOL`;
    /// `$AXE_MIN_PROTOCOL` overrides it for rehearsals and tests).
    min_protocol: u32,
    /// What each node said of itself on its last `register`, by node id:
    /// id, protocol level, build and when (`GET /api/node`, `/api/nodes`).
    node: Mutex<HashMap<String, serde_json::Value>>,
    /// Each node's last reported self-upgrade step (`POST
    /// /api/dispatcher/upgrade`), by node id, until it reports another or
    /// registers on the target build.
    upgrade: Mutex<HashMap<String, crate::node_watch::Upgrade>>,
    /// What the owner has been told about each node (`node_watch_loop`).
    watch: Mutex<HashMap<String, crate::node_watch::Watch>>,
    /// Node identity conflicts already told the owner (a second link while
    /// one answers, a stale reconnect epoch, a changed machine), by key:
    /// one alert each.
    conflicts: Mutex<std::collections::HashSet<String>>,
    /// Tunnelled connections in flight, per tunnel and in all.
    tunnel_slots: tunnel_proxy::Slots,
    /// Tunnel access lines queued for one group commit.
    tunnel_log: tunnel_proxy::AccessLog,
    /// Failed Desktop pairing-code redeems, for the rate limit
    /// (`access.rs` `tokens_route`).
    pair_attempts: crate::login::Attempts,
}

impl State {
    /// Checks an agent name against the config. A miss re-reads the config
    /// file, so an agent added since the server started is usable without a
    /// restart; the rest of the loaded config is unchanged.
    fn check_agent(&self, check: impl Fn(&Config) -> Result<()>) -> Result<()> {
        check(&self.cfg).or_else(|miss| match Config::load(&self.config_path) {
            Ok(fresh) => check(&fresh),
            Err(e) => Err(anyhow::anyhow!(
                "{miss:#} (re-reading {}: {e:#})",
                self.config_path.display()
            )),
        })
    }
}

impl crate::core::Axe for State {
    fn db(&self) -> MutexGuard<'_, Connection> {
        State::conn(self)
    }
    fn changed_on(&self, topics: &Topics) {
        self.changes.bump(topics);
    }
    fn seq(&self) -> u64 {
        self.changes.current()
    }
    fn wait_changed(&self, seen: u64, topics: &Topics, timeout: Duration) -> u64 {
        self.changes.wait(seen, topics, timeout)
    }
    fn board_passed(&self, bot: &str) {
        self.metrics.board_pass(bot);
    }
    fn stopping(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
    fn runtimes(&self) -> serde_json::Value {
        runtimes_view(self)
    }
    fn on_bot_node(&self, bot: &str, f: &mut dyn FnMut()) {
        let node = node_bind::bot_node(&self.conn(), bot)
            .ok()
            .and_then(|n| node_bind::dispatcher_of(&n).map(str::to_string));
        match node {
            Some(id) => node_link::with_target(Some(id), &mut *f),
            None => f(),
        }
    }
    fn node_restarting(&self) -> bool {
        self.admission()["draining"] == true
    }
    fn form_submit(&self, sealed: &str) -> Result<form::Form> {
        let f = self.forms.submit(sealed, remote::epoch())?;
        Ok(deliver_form(self, &f.spec.form).unwrap_or(f))
    }
    fn form_close(&self, form: &str, bot: &str, chat: i64) -> Option<Vec<(String, String)>> {
        let at = form::Prompt {
            bot: bot.into(),
            chat,
        };
        let open = self.forms.claim_close(form, &at)?;
        Some(form::buttons(&open, &self.form_page))
    }
    fn runtime_login(
        &self,
        bot: &str,
        runtime: &str,
        method: &str,
        provider: Option<&str>,
    ) -> Result<String> {
        // Telegram shows the returned text on the owner's own screen.
        let via = LoginVia::Telegram {
            bot,
            tell_owner: false,
        };
        runtime_login(self, via, runtime, method, provider).map(|l| l.text)
    }
    fn runtime_add(&self, actor: &db::Actor, harness: &str, bot: Option<&str>) -> Result<String> {
        let v = runtime_add(self, actor, harness, bot)?;
        Ok(v["runtime"].as_str().unwrap_or_default().to_string())
    }
    fn bot_runtime_ok(&self, node: &str, name: &str) -> Result<()> {
        bot_runtime_ok(self, node, name)
    }
    fn runtime_remove(&self, runtime: &str) -> Result<String> {
        runtime_remove(self, runtime, false)
    }
    fn runtime_cancel_add(&self, runtime: &str) -> Result<String> {
        runtime_remove(self, runtime, true)
    }
    fn runtime_install(&self, target: &str) -> Result<serde_json::Value> {
        runtime_install(self, target)
    }
    fn runtime_check(&self, runtime: &str) -> Result<()> {
        runtime_job(self, json!({"kind": "runtime_check", "runtime": runtime}))?;
        axe_core::info!("axe server: runtime {runtime}: check requested");
        Ok(())
    }
    fn runtime_retry(&self, runtime: &str) -> Result<(String, Vec<i64>)> {
        runtime_retry(self, runtime)
    }
    fn login_link(&self) -> Result<(String, i64)> {
        if !self.links().on() {
            bail!("no [server] domain: this install has no web portal links");
        }
        let by = iam::By {
            token_id: None,
            actor: "telegram".into(),
        };
        let (path, exp) = login_path(self, crate::login::DEFAULT_TTL, None, None, &by)?;
        let url = self.links().page(&path).context("no portal")?;
        Ok((url, exp))
    }
    fn blob_link(&self, sha: &str) -> Option<String> {
        // A stable expiry (one to two weeks out, on a week boundary), so a
        // board that links a blob is not re-rendered for a new signature.
        const WEEK: i64 = 7 * 86_400;
        let exp = (remote::epoch() / WEEK + 2) * WEEK;
        let path = self.blobs.link_path(sha, None, exp);
        self.links().blob(&path)
    }
}

/// Mints a one-time login link valid for `ttl` seconds (a `login_link`
/// token of the owner, narrowed to `role` when it names a role other than
/// `roles/owner`) and returns its portal path (landing on `next`, a checked
/// path) with its expiry. The mint is audited in `iam_events` (`by`).
fn login_path(
    st: &State,
    ttl: i64,
    next: Option<&str>,
    role: Option<&str>,
    by: &iam::By,
) -> Result<(String, i64)> {
    let now = remote::epoch();
    let new = iam::NewToken {
        principal: iam::OWNER.into(),
        kind: iam::LOGIN_LINK.into(),
        label: Some("login link".into()),
        role_override: role.filter(|r| *r != iam::ROLE_OWNER).map(str::to_string),
        ttl: Some(ttl),
        ..Default::default()
    };
    let (_, code) = iam::mint(&st.conn(), &new, by, now)?;
    let url = match next {
        Some(n) if n != "/" => format!("/login?code={code}&next={}", crate::channel::pct_encode(n)),
        _ => format!("/login?code={code}"),
    };
    Ok((url, now + ttl))
}

/// Adds a node runtime of `harness` (`runtime::Registry::create`): login
/// first, so no run goes to it before its login check passes. A bot with
/// no runtime yet (its agent resolves to none the node lists) gets it as
/// its primary. Returns `{"runtime", "primary_of"}`.
fn runtime_add(
    st: &State,
    actor: &db::Actor,
    harness: &str,
    bot: Option<&str>,
) -> Result<serde_json::Value> {
    if !crate::harness::known(harness) {
        bail!(
            "unknown harness {harness:?} (expected one of {})",
            crate::harness::names()
        );
    }
    // A bot's runtime is added on the node the bot lives on.
    if let Some(b) = bot {
        let node = node_bind::bot_node(&st.conn(), b)?;
        if let Some(id) = node_bind::dispatcher_of(&node) {
            if node_link::named().is_some_and(|n| n != id) {
                bail!("bot {b} lives on node {id}: its runtime is added there (--node {id})");
            }
            let id = id.to_string();
            return node_link::with_target(Some(id), || runtime_add_on(st, actor, harness, bot));
        }
    }
    runtime_add_on(st, actor, harness, bot)
}

/// [`runtime_add`] on the node the request targets (`node_link::target`).
fn runtime_add_on(
    st: &State,
    actor: &db::Actor,
    harness: &str,
    bot: Option<&str>,
) -> Result<serde_json::Value> {
    let before = crate::runtime::view(&st.admission());
    let v = runtime_job(st, json!({"kind": "runtime_add", "harness": harness}))?;
    let name = v["runtime"]
        .as_str()
        .context("the node named no runtime")?
        .to_string();
    axe_core::info!("axe server: runtime {name} ({harness}) added");
    let mut primary_of = None;
    if let Some(b) = bot {
        let me = bot::get(&st.conn(), b)?;
        let list = before["runtimes"].as_array().cloned().unwrap_or_default();
        if crate::runtime::resolve_listed(&list, &me.agent).is_none() {
            let e = bot::Edit {
                agent: Some(name.clone()),
                ..Default::default()
            };
            // The node just created it; its report may not list it yet.
            let check = |node: &str, n: &str| match n == name {
                true => Ok(()),
                false => bot_runtime_ok(st, node, n),
            };
            let why = "its first runtime, logged in from /runtimes";
            // The runtime exists either way; a refused primary is logged.
            match bot::edit(&mut st.conn(), actor, b, &e, why, &check) {
                Ok(_) => primary_of = Some(b.to_string()),
                Err(e) => axe_core::warn!("axe server: bot {b}: primary {name}: {e:#}"),
            }
            st.changes.bump(&Topics::all());
        }
    }
    Ok(json!({"runtime": name, "primary_of": primary_of}))
}

/// Removes node runtime `runtime` (`runtime::Registry::remove`, which
/// refuses one with live runs); returns what happened to its login files.
/// `pending`: only while it waits for its first login
/// (`runtime::Registry::cancel_add`).
fn runtime_remove(st: &State, runtime: &str, pending: bool) -> Result<String> {
    let job = json!({"kind": "runtime_remove", "runtime": runtime, "pending": pending});
    let v = runtime_job(st, job)?;
    axe_core::info!("axe server: runtime {runtime} removed");
    Ok(v["note"].as_str().unwrap_or("").to_string())
}

/// Has the node install `target`'s pinned CLI (a runtime or a harness).
fn runtime_install(st: &State, target: &str) -> Result<serde_json::Value> {
    let v = runtime_job(st, json!({"kind": "runtime_install", "target": target}))?;
    axe_core::info!("axe server: {target}: CLI install requested");
    Ok(v)
}

/// The node a node-wide change (runtimes, admission) goes to: the one the
/// request names (`--node`, `?node=`), else the only connected node. With
/// several connected, one must be named (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.3: `--node`
/// defaults only while one node is registered).
fn node_wide(st: &State) -> Result<Option<String>> {
    if let Some(n) = node_link::named() {
        return Ok(Some(n));
    }
    let ids = node_link::connected(st);
    if ids.len() > 1 {
        bail!(
            "{} nodes are connected ({}): name the node this changes with --node ID (`?node=` on the API)",
            ids.len(),
            ids.join(", ")
        );
    }
    Ok(ids.into_iter().next())
}

/// Has the node set or release its admission hold (a file on its host).
fn node_admission_job(st: &State, job: serde_json::Value) -> Result<serde_json::Value> {
    let node = node_wide(st)?;
    let v = relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT).map_err(anyhow::Error::msg)?;
    if let Some(e) = v["error"].as_str() {
        bail!("{e}");
    }
    if v.get("ok").is_some() {
        bail!("the node is too old to take an admission hold from the server");
    }
    Ok(v)
}

/// Has the node apply a registry change (`runtime_add`, `runtime_remove`)
/// or check a login (`runtime_check`).
fn runtime_job(st: &State, job: serde_json::Value) -> Result<serde_json::Value> {
    let node = node_wide(st)?;
    let v = relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT).map_err(anyhow::Error::msg)?;
    if let Some(e) = v["error"].as_str() {
        bail!("{e}");
    }
    if v.get("ok").is_some() {
        bail!("the node is too old to change its runtimes");
    }
    Ok(v)
}

/// Clears runtime `name`'s limited or degraded state on the node, then wakes
/// the tasks it held "for a healthy runtime" so they are claimed now. The
/// node answers first: a refused retry (unknown runtime, needs a login)
/// wakes nothing.
fn runtime_retry(st: &State, name: &str) -> Result<(String, Vec<i64>)> {
    let v = runtime_job(st, json!({"kind": "runtime_retry", "runtime": name}))?;
    let note = v["note"].as_str().unwrap_or_default().to_string();
    let woken = db::wake_held(&mut st.conn(), &Actor::new("server"))?;
    axe_core::warn!(
        "axe server: runtime {name}: retry: {note}; woke {} held task(s)",
        woken.len()
    );
    Ok((note, woken))
}

/// Bot `b`'s wake hold (`runtime::wake_hold`) on the runtimes its own
/// node reports, for the portal: `null` when nothing holds its wakes.
fn wake_hold(st: &State, b: &bot::Bot) -> serde_json::Value {
    let node = b.node.as_deref().unwrap_or(node_bind::DEFAULT);
    let runtimes = crate::runtime::view(&st.node_admission(node));
    let list = runtimes["runtimes"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    crate::runtime::wake_hold(list, &b.agent, b.backup.as_deref(), remote::epoch())
        .map_or(json!(null), |h| h.to_json())
}

/// The node's runtimes ([`crate::runtime::view`]) with each one's uses:
/// the bots on that node it is primary or backup of, and `tasks` when
/// selection rules pick its harness for tasks (no rule: claude-code).
fn runtimes_view(st: &State) -> serde_json::Value {
    let mut v = crate::runtime::view(&st.admission());
    let (bots, rules) = {
        let conn = st.conn();
        (
            crate::bot::list(&conn).unwrap_or_default(),
            crate::rule::list(&conn).unwrap_or_default(),
        )
    };
    // Each bot's primary and backup, and the harnesses tasks may run on,
    // as the resolver gives them (`runtime_config`).
    use crate::runtime_config::{BotLayer, Layers, Limits, RuntimeConfig};
    let limits = Limits::of(&st.cfg, &[], None);
    // A runtime serves only the bots on its own node.
    let here = st.report_node().map(|id| node_bind::of_dispatcher(&id));
    let bots: Vec<(String, String, Option<String>)> = bots
        .into_iter()
        .filter(|b| match (b.node.as_deref(), here.as_deref()) {
            (Some(n), Some(h)) => n == h || n == node_bind::DEFAULT,
            _ => true,
        })
        .map(|b| {
            let l = Layers {
                bot: Some(BotLayer {
                    name: b.name.clone(),
                    primary: b.agent,
                    backup: b.backup,
                }),
                ..Default::default()
            };
            let c = RuntimeConfig::resolve(&l, limits);
            (b.name, c.runtime.unwrap_or_default(), c.backup)
        })
        .collect();
    let task_rules: Vec<Layers> = match rules.is_empty() {
        true => vec![Layers::default()],
        false => rules
            .into_iter()
            .filter(|r| r.matcher.bot.is_none())
            .map(|r| Layers {
                rule: Some(r),
                ..Default::default()
            })
            .collect(),
    };
    let tasks: Vec<crate::rule::Use> = task_rules
        .iter()
        .flat_map(|l| RuntimeConfig::resolve(l, limits).uses)
        .collect();
    crate::runtime::with_uses(&mut v, &bots, &tasks);
    with_spend(st, &mut v);
    with_logins(&mut v);
    v
}

/// `GET /api/setup`: the progressive-setup checklist (`setup::readiness`)
/// from the node's link and last report, the bots and their channels.
fn setup_view(st: &State) -> Result<crate::setup::Setup> {
    let admission = st.admission();
    let report_age = admission["report_age_seconds"].as_u64();
    let fresh = report_age.is_some_and(|a| a <= crate::admission::REPORT_STALE.as_secs());
    let connected = !node_link::connected(st).is_empty();
    let (ever, bots, channels, unowned) = {
        let conn = st.conn();
        let ever = crate::remote::lease(&conn)?.is_some();
        let bots = crate::bot::list(&conn)?;
        let channels = crate::channels::list(&conn)?;
        let unowned = crate::setup::unowned_work(&conn)?;
        (ever, bots, channels, unowned)
    };
    // Online once it has reported (its runtimes come with the report); a
    // node that connected and has not reported yet is still starting.
    let inputs = crate::setup::Inputs {
        node: crate::setup::NodeSeen {
            online: fresh,
            ever: ever || connected || report_age.is_some(),
            report_age,
            starting: connected && !fresh,
        },
        runtimes: crate::runtime::view(&admission)["runtimes"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        bots: bots
            .into_iter()
            .filter(|b| !b.archived)
            .map(|b| b.name)
            .collect(),
        channels: channels
            .into_iter()
            .map(|c| (c.bot, c.state, c.username, c.last_error))
            .collect(),
        unowned,
    };
    Ok(crate::setup::readiness(&inputs, st.setup.list()))
}

/// Adds what a view's logins can be: `harnesses`, every harness
/// `POST /api/runtimes` adds (`{harness, display}`, the harness table, as
/// `axe runtimes add` takes them), and to each runtime `logins`, the
/// methods `POST /api/runtimes/<name>/login` takes for it (`{method,
/// label}`), none for a harness that logs in per provider, and
/// `login_providers`, the providers whose API key it takes with
/// `"method": "api_key", "provider": <id>` (`{id, label, custom,
/// console}`, `Other…` last as on Telegram).
fn with_logins(view: &mut serde_json::Value) {
    view["harnesses"] = json!(crate::harness::HARNESSES
        .iter()
        .map(|h| json!({"harness": h.name, "display": h.display}))
        .collect::<Vec<_>>());
    let Some(list) = view["runtimes"].as_array_mut() else {
        return;
    };
    for r in list.iter_mut() {
        let harness = r["harness"].as_str().unwrap_or_default().to_string();
        let h = crate::harness::get(&harness);
        let per_provider = h.is_some_and(|h| h.accumulates());
        let logins: Vec<serde_json::Value> = match per_provider {
            true => vec![],
            false => crate::runtime::login_methods(&harness)
                .iter()
                .map(|(m, _, label)| json!({"method": m, "label": label}))
                .collect(),
        };
        let mut providers: Vec<&crate::provider::Provider> = crate::provider::of_harness(&harness)
            .filter(|p| h.is_some_and(|h| h.takes_provider(p)))
            .collect();
        providers.sort_by_key(|p| p.custom);
        let providers: Vec<serde_json::Value> = providers
            .into_iter()
            .map(
                |p| json!({"id": p.id, "label": p.label, "custom": p.custom, "console": p.console}),
            )
            .collect();
        r["logins"] = json!(logins);
        r["login_providers"] = json!(providers);
    }
}

/// Adds `spend_7d` (USD, last 7 days, axe's own cost records) to each
/// runtime of a view whose meter is spend ([`crate::harness::Meter`]).
fn with_spend(st: &State, view: &mut serde_json::Value) {
    let Some(list) = view["runtimes"].as_array_mut() else {
        return;
    };
    if !list.iter().any(|r| r["meter"] == "spend") {
        return;
    }
    let since = remote::epoch() - 7 * 86_400;
    let spend = match crate::usage::runtime_spend(&st.conn(), since) {
        Ok(s) => s,
        Err(e) => {
            axe_core::warn!("axe server: runtime spend: {e:#}");
            return;
        }
    };
    for r in list.iter_mut().filter(|r| r["meter"] == "spend") {
        let name = r["name"].as_str().unwrap_or_default();
        r["spend_7d"] = json!(spend.get(name).copied().unwrap_or(0.0));
    }
}

/// Whether bot `owner`'s rule may use `rule`'s entries: each needs a
/// runtime in the node's last report that serves it (its harness, and the
/// provider login a `provider/model` entry names), is no pending add and is
/// not disabled. Runtimes and their logins stay the owner's: a bot routes
/// its work only onto what exists (task 3422). 403 otherwise.
fn bot_rule_runtimes_ok(st: &State, owner: &str, rule: &crate::rule::NewRule) -> Result<()> {
    let node = node_bind::owner_node(&st.conn(), Some(owner))?;
    let view = crate::runtime::view(&st.node_admission(&node));
    let shown = node_shown(&node);
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    let usable = |r: &serde_json::Value| r["pending"] != true && r["state"] != "disabled";
    for u in &rule.uses {
        let fits = |r: &serde_json::Value| {
            let providers: Vec<&str> = r["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p["id"].as_str())
                .collect();
            u.fits(r["harness"].as_str().unwrap_or_default(), &providers)
        };
        if list.iter().any(|r| fits(r) && usable(r)) {
            continue;
        }
        let why = match list.iter().find(|r| fits(r)) {
            Some(r) => format!(
                "runtime {} for {u} is {}",
                r["name"].as_str().unwrap_or("?"),
                if r["pending"] == true {
                    "still being added"
                } else {
                    "disabled"
                }
            ),
            None if view["report_age_seconds"].is_null() => format!(
                "{shown} has not reported its runtimes since the server started, so no \
                 runtime is known for {u}"
            ),
            None => format!(
                "no runtime of {shown} serves {u}; it has {}",
                runtime_names(&list)
            ),
        };
        return Err(HttpError(
            403,
            format!(
                "{owner} may not add this rule: {why}; a bot's rule uses only runtimes its \
                 node has and are enabled (`axe runtimes list --node ID`), and adding or \
                 enabling one is the owner's: ask the owner"
            ),
        )
        .into());
    }
    Ok(())
}

/// A bot on node `node` may run on `name`: a runtime that node reports,
/// or an `[agents.*]` entry the server config can check
/// ([`Config::validate_bot_agent`]). The server never reads a node's
/// registry files: without its report it can only check agents, and says
/// so. The error names the node and what it has.
fn bot_runtime_ok(st: &State, node: &str, name: &str) -> Result<()> {
    let view = crate::runtime::view(&st.node_admission(node));
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    if crate::runtime::resolve_listed(&list, name).is_some() {
        return Ok(());
    }
    let shown = node_shown(node);
    st.check_agent(|c| match c.agents.contains_key(name) {
        true => c.validate_bot_agent(name),
        false if view["report_age_seconds"].is_null() => {
            let who = match node_bind::dispatcher_of(node) {
                Some(_) => format!("{shown} has not"),
                None => "no node has".to_string(),
            };
            Err(node_bind::NoReport(format!(
                "unknown runtime {name:?}: {who} reported its runtimes since the server \
                 started, so only [agents.*] entries can be checked; start the node and retry"
            ))
            .into())
        }
        false => bail!(
            "unknown runtime {name:?}: {shown} has {} (a bot uses only its own node's \
             runtimes; add one there with `axe runtimes add HARNESS --node ID`)",
            runtime_names(&list)
        ),
    })
}

/// What node `node` has of resolved `config` (`axe rule explain`):
/// `runtimes`, the names it reports (`null` without a report), and
/// `missing`, each pinned runtime or `use` entry it cannot serve, the same
/// checks as [`bot_runtime_ok`] and [`bot_rule_runtimes_ok`].
fn runtimes_on_node(
    st: &State,
    node: &str,
    config: &crate::runtime_config::RuntimeConfig,
) -> serde_json::Value {
    let view = crate::runtime::view(&st.node_admission(node));
    if view["report_age_seconds"].is_null() {
        return json!({"runtimes": null, "missing": []});
    }
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    let mut missing: Vec<String> = config
        .runtime
        .iter()
        .chain(config.backup.iter())
        .filter(|n| crate::runtime::resolve_listed(&list, n).is_none())
        .cloned()
        .collect();
    if config.runtime.is_none() {
        for u in &config.uses {
            let fits = list.iter().any(|r| {
                let providers: Vec<&str> = r["providers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["id"].as_str())
                    .collect();
                r["pending"] != true
                    && r["state"] != "disabled"
                    && u.fits(r["harness"].as_str().unwrap_or_default(), &providers)
            });
            if !fits {
                missing.push(u.to_string());
            }
        }
    }
    let names: Vec<&str> = list.iter().filter_map(|r| r["name"].as_str()).collect();
    json!({"runtimes": names, "missing": missing})
}

/// A task's or bot's resolved runtime config, before runtime health
/// (`runtime_config`; the node config's limits as this server reads them),
/// and what its node has of it: `axe rule explain` (`rule.explain`).
fn runtime_config_view(
    st: &State,
    task: Option<i64>,
    bot: Option<&str>,
) -> Result<serde_json::Value> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    let (layers, limits, node) = {
        let conn = st.conn();
        match (task, bot) {
            (Some(id), None) => {
                let task = db::get_task(&conn, id)?;
                (
                    Layers::of_task(&conn, id)?,
                    Limits::of(&st.cfg, &task.labels, task.owner.as_deref()),
                    node_bind::task_node(&conn, id)?,
                )
            }
            (None, Some(b)) => (
                Layers::of_bot(&conn, b)?,
                Limits::of(&st.cfg, &[], None),
                node_bind::bot_node(&conn, b)?,
            ),
            _ => bail!("give exactly one of task or bot"),
        }
    };
    let config = RuntimeConfig::resolve(&layers, limits);
    let on_node = runtimes_on_node(st, &node, &config);
    Ok(json!({"layers": layers, "config": config, "node": node, "on_node": on_node}))
}

/// The service layer's view of this server ([`axe_service::Host`]).
impl axe_service::Host for State {
    fn conn(&self, read: bool) -> MutexGuard<'_, Connection> {
        if read {
            reading(|| State::conn(self))
        } else {
            State::conn(self)
        }
    }

    fn owned_work_enforced(&self) -> bool {
        self.cfg.server.owned_work == crate::config::OwnedWork::Enforce
    }

    fn rule_runtimes_ok(
        &self,
        owner: &str,
        rule: &crate::rule::NewRule,
    ) -> Result<(), axe_service::ServiceError> {
        bot_rule_runtimes_ok(self, owner, rule).map_err(service_error)
    }

    fn runtime_config(
        &self,
        task: Option<i64>,
        bot: Option<&str>,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        runtime_config_view(self, task, bot).map_err(service_error)
    }

    fn node_stt(&self, node: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        nodes_api::node_stt(self, node).map_err(service_error)
    }

    fn node_stt_supports(&self, node: &str, model: &str) -> Result<(), axe_service::ServiceError> {
        nodes_api::node_stt_supports(self, node, model).map_err(service_error)
    }

    fn node_connected(&self, node: &str) -> bool {
        node_link::is_connected(self, node)
    }

    fn node_relay(
        &self,
        node: &str,
        job: serde_json::Value,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        nodes_api::stt_relay(self, node, job).map_err(service_error)
    }

    fn changed(&self) {
        self.changes.bump(&Topics::all());
    }
}

/// A server error as the service layer carries it: its status as
/// [`error_response`] would answer it.
fn service_error(e: anyhow::Error) -> axe_service::ServiceError {
    let r = error_response(&e);
    axe_service::ServiceError::new(r.status, format!("{e:#}"))
}

/// Serves an operation of the service layer ([`axe_service::OPS`]): who
/// calls, what it sent, then [`axe_service::Service::dispatch`], which runs
/// the operation's access checks and its handler.
fn service_call(
    st: &State,
    req: &Request,
    op: &axe_service::Op,
    params: Vec<(&str, &str)>,
) -> Result<Response> {
    let body = if req.body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&req.body)
            .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?
    };
    let call = axe_service::Request {
        method: req.method.clone(),
        path: req.path.clone(),
        params: params
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        query: req
            .query
            .iter()
            .filter(|(_, v)| !v.is_empty())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        body,
    };
    let caller = access::caller_of(st, req);
    match axe_service::Service::new(st).dispatch(op, &caller, &call) {
        Ok(v) => ok(200, &v),
        Err(e) => Ok(Response {
            status: e.status,
            body: serde_json::to_vec(&e.body())?,
        }),
    }
}

/// Node `node` (`node:<id>`) as errors name it.
fn node_shown(node: &str) -> String {
    match node_bind::dispatcher_of(node) {
        Some(id) => format!("node {id}"),
        None => "the node".to_string(),
    }
}

/// The runtimes of a node's report, as errors list them: `a (claude-code),
/// b (codex)`, or `no runtimes`.
fn runtime_names(list: &[serde_json::Value]) -> String {
    let names: Vec<String> = list
        .iter()
        .filter_map(|r| {
            let n = r["name"].as_str()?;
            Some(match r["harness"].as_str() {
                Some(h) => format!("{n} ({h})"),
                None => n.to_string(),
            })
        })
        .collect();
    match names.is_empty() {
        true => "no runtimes".to_string(),
        false => format!("only {}", names.join(", ")),
    }
}

thread_local! {
    /// This thread serves a read ([`reading`]): [`State::conn`] hands out
    /// a read-only connection.
    static READING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f` with [`State::conn`] on the read-only connections. A write
/// inside fails ([`db::is_read_only_error`]) and never commits.
fn reading<T>(f: impl FnOnce() -> T) -> T {
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            READING.set(self.0);
        }
    }
    let _reset = Reset(READING.replace(true));
    f()
}

impl State {
    /// A database connection: the writer, or a read-only one inside
    /// [`reading`].
    fn conn(&self) -> MutexGuard<'_, Connection> {
        let (kind, (conn, waited)) = if READING.get() {
            ("read", self.db.read())
        } else {
            ("write", self.db.write())
        };
        self.metrics.db_lock_on(kind, waited);
        conn
    }

    /// Where `messaging` tells committed chat events: the chat hub
    /// (`/api/chat/ws?chat=`).
    fn chat_sink(&self) -> chat_hub::HubSink {
        chat_hub::HubSink(Arc::clone(&self.changes.hub))
    }

    /// Every external link this server hands out ([`Links`]): none
    /// without `[server] domain`.
    fn links(&self) -> Links<'_> {
        Links::new(self.hosts.as_ref())
    }

    /// The admission report of the node a request names (`?node=`), else
    /// of the only node that reported, else of the primary one
    /// (`node_link::primary`).
    fn admission(&self) -> serde_json::Value {
        let node = self.report_node();
        let report = self.admission.lock().unwrap_or_else(|e| e.into_inner());
        admission::reported(node.and_then(|n| report.get(&n)))
    }

    /// The admission report of the node bot work bound to `node` runs on
    /// (`node:<id>`); for a bot no node holds yet ([`node_bind::DEFAULT`]),
    /// [`State::admission`].
    fn node_admission(&self, node: &str) -> serde_json::Value {
        match node_bind::dispatcher_of(node) {
            Some(id) => {
                let report = self.admission.lock().unwrap_or_else(|e| e.into_inner());
                admission::reported(report.get(id))
            }
            None => self.admission(),
        }
    }

    /// The node whose admission report and registration views show
    /// ([`State::admission`]).
    fn report_node(&self) -> Option<String> {
        if let Some(n) = node_link::named() {
            return Some(n);
        }
        let mut ids: Vec<String> = self
            .admission
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        if ids.is_empty() {
            ids = self
                .node
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .keys()
                .cloned()
                .collect();
        }
        ids.sort();
        if ids.len() <= 1 {
            return ids.pop();
        }
        node_link::primary(self, &ids)
    }
}

/// Binds the API, then runs the node on the calling thread until `stop`
/// (or, with `once`, until the single pass and its sessions finish).
pub fn run(opts: Options, mut cfg: Config, stop: Arc<AtomicBool>) -> Result<()> {
    crate::metrics::limit_malloc_arenas();
    let addrs: Vec<SocketAddr> = opts
        .listen
        .to_socket_addrs()
        .with_context(|| format!("resolve listen address {}", opts.listen))?
        .collect();
    if addrs.is_empty() {
        bail!("listen address {} resolved to nothing", opts.listen);
    }
    let no_auth = opts.no_auth || cfg.server.no_auth;
    let loopback = addrs.iter().all(|a| a.ip().is_loopback());
    let (writer_kib, reader_kib) = cfg.server.db_cache_kib();
    let mut api_conn = db::open_cached(&opts.db_path, writer_kib)?;
    // A failed conversion is retried at the next start; it never blocks this one.
    match crate::board::convert(&mut api_conn, crate::remote::epoch()) {
        Ok(0) => {}
        Ok(n) => axe_core::info!("axe server: {n} bot boards are bot-kept now (board::convert)"),
        Err(e) => {
            axe_core::warn!("axe server: board conversion failed, retried at the next start: {e:#}")
        }
    }
    let blobs = blob::Store::open(&cfg.blobs, &opts.db_path).context("open the blob store")?;
    let docs = doc::Store::open(&cfg.docs, &opts.db_path)
        .context("open the doc store (is git installed?)")?;
    for w in cfg.deprecation_warnings() {
        axe_core::info!("axe server: {w}");
    }
    let ops_path = std::env::var_os("AXE_OPS_TOKEN_FILE")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            opts.db_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("ops.token")
        });
    let ops_token = Some(iam::ops_token(&ops_path).context("the ops token")?);
    axe_core::info!(
        "axe server: ops token (login links only) at {}",
        ops_path.display()
    );
    let listener =
        TcpListener::bind(&addrs[..]).with_context(|| format!("bind {}", opts.listen))?;
    let local = listener.local_addr()?;
    if opts.localhost_domain && cfg.server.domain.is_none() {
        cfg.server.domain = Some(format!("localhost:{}", local.port()));
    }
    let hosts = cfg.server.hosts()?;
    let form_page = cfg.forms.page_for(hosts.as_ref())?;
    axe_core::info!("axe server: form links open {form_page}");
    if let Some(w) = cfg
        .server
        .domain
        .as_deref()
        .and_then(axe_core::hosts::ip_domain_warning)
    {
        axe_core::warn!("axe server: {w}");
    }
    println!("axe server listening on http://{local}");
    std::io::stdout().flush()?;
    if no_auth && !loopback {
        axe_core::warn!("{}", no_auth_warning(&local.to_string()));
    } else if no_auth {
        axe_core::info!(
            "axe server: no auth (--no-auth or [server] no_auth): every request may read and write"
        );
    }

    let forms_path = opts
        .db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("forms.json");
    let setup_path = crate::setup::Dismissals::path_for(&opts.db_path);
    let db = db::Db::with_writer(api_conn, &opts.db_path, db::READERS, reader_kib)?;
    let state = Arc::new(State {
        metrics: crate::metrics::Metrics::new(&cfg.metrics.owners, &cfg.metrics.labels),
        cfg: cfg.clone(),
        config_path: opts.config_path,
        db_path: opts.db_path,
        db,
        ops_token,
        no_auth,
        changes: Signal::default(),
        stop: Arc::clone(&stop),
        connections: AtomicUsize::new(0),
        max_connections: cfg.server.max_connections,
        relay: Mutex::default(),
        admission: Mutex::default(),
        pause: Mutex::default(),
        telegram: Some(Arc::new(Gateway::new(
            &channel_api::api_base(),
            channel_api::poll_timeout(),
            Links::new(hosts.as_ref()).portal(),
        ))),
        blobs,
        hosts,
        form_page,
        docs,
        refs: crate::blob_refs::Cache::default(),
        forms: form::Forms::open(forms_path, remote::epoch()),
        setup: crate::setup::Dismissals::open(setup_path),
        tunnels_on: cfg.tunnels_enabled(),
        tunnel_codes: crate::login::Codes::default(),
        tunnel_streams: tunnel_proxy::Streams::default(),
        tunnel_slots: tunnel_proxy::Slots::default(),
        tunnel_log: tunnel_proxy::AccessLog::default(),
        min_protocol: min_protocol()?,
        node: Mutex::default(),
        upgrade: Mutex::default(),
        watch: Mutex::default(),
        conflicts: Mutex::default(),
        pair_attempts: crate::login::Attempts::default(),
    });
    {
        let st = Arc::clone(&state);
        spawn_named("forms", move || form_loop(&st));
    }
    channel_api::startup(&state);
    state.metrics.refresh(&state.conn())?;
    {
        let st = Arc::clone(&state);
        spawn_named("housekeeping", move || housekeeping_loop(&st));
    }
    {
        let st = Arc::clone(&state);
        spawn_named("doc-maintain", move || doc_maintain_loop(&st));
    }
    {
        let st = Arc::clone(&state);
        std::thread::spawn(move || node_watch_loop(&st));
    }
    ingress::run(state, listener, opts.ready, cfg.server.workers)
}

/// Starts a long-lived thread named `name` (one of
/// [`crate::metrics::THREADS`]: `/metrics` reports CPU by thread name).
fn spawn_named(name: &str, f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(f)
        .expect("spawn thread");
}

struct Request {
    method: String,
    /// The request target as sent (path and query).
    target: String,
    path: Vec<String>,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    /// Every header line in order, names as sent: what a tunnel forwards.
    raw_headers: Vec<(String, String)>,
    body: Vec<u8>,
    /// Length of a body left unread for streaming (blob uploads).
    streamed: Option<u64>,
    /// The bearer credential, resolved on first use ([`Request::auth`]).
    auth: std::sync::OnceLock<access::Auth>,
}

impl Request {
    /// The request's bearer credential (`access::resolve`), resolved once.
    fn auth(&self, st: &State) -> &access::Auth {
        self.auth.get_or_init(|| access::resolve(st, self))
    }

    fn query(&self, key: &str) -> Option<&str> {
        self.query
            .get(key)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }

    fn flag(&self, key: &str) -> bool {
        matches!(self.query(key), Some("1" | "true" | "yes"))
    }

    fn json<T: DeserializeOwned>(&self) -> Result<T> {
        let body: &[u8] = if self.body.is_empty() {
            b"{}"
        } else {
            &self.body
        };
        serde_json::from_slice(body)
            .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")).into())
    }

    /// [`json`](Self::json) for a body a client before v35 may send: its
    /// `project` (in the object at key `at`, else at the top) joins its
    /// labels ([`db::fold_project`]).
    fn json_folded<T: DeserializeOwned>(&self, at: Option<&str>) -> Result<T> {
        let mut v: serde_json::Value = self.json()?;
        match at {
            Some(k) => {
                if let Some(inner) = v.get_mut(k) {
                    db::fold_project(inner);
                }
            }
            None => db::fold_project(&mut v),
        }
        serde_json::from_value(v)
            .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")).into())
    }
}

struct Response {
    status: u16,
    body: Vec<u8>,
}

/// An error carrying its HTTP status.
#[derive(Debug)]
struct HttpError(u16, String);

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}

impl std::error::Error for HttpError {}

fn ok(status: u16, v: &impl serde::Serialize) -> Result<Response> {
    Ok(Response {
        status,
        body: serde_json::to_vec(v)?,
    })
}

fn error(status: u16, msg: &str) -> Response {
    Response {
        status,
        body: serde_json::to_vec(&json!({ "error": msg })).unwrap_or_default(),
    }
}

/// HTTP 426: the client is below the level this request needs.
fn upgrade_required(u: &UpgradeRequired) -> Response {
    Response {
        status: 426,
        body: serde_json::to_vec(&u.body()).unwrap_or_default(),
    }
}

/// `$AXE_MIN_PROTOCOL`, else `version::MIN_PROTOCOL`: the oldest node or CLI
/// level served. The override is for rehearsals and tests of a contract
/// release; a release raises the constant.
fn min_protocol() -> Result<u32> {
    match std::env::var("AXE_MIN_PROTOCOL") {
        Ok(v) if !v.trim().is_empty() => v
            .trim()
            .parse()
            .with_context(|| format!("AXE_MIN_PROTOCOL={v}: want a non-negative integer")),
        _ => Ok(version::MIN_PROTOCOL),
    }
}

/// Whether a request is node or CLI work that the protocol gate applies
/// to. Not: anything outside `/api/`; the portal (a browser sends
/// `Sec-Fetch-Site`; the portal ships with the server, so it is never
/// older); `/api/version` (how a client learns what to upgrade to); and the
/// liveness operations that let an old node finish what it runs: register,
/// heartbeats and admission reports, run log catalog and adoption, recovery
/// and reconcile, self-upgrade reports, and the run and bot-run operations
/// of `remote::liveness`.
fn protocol_gated(req: &Request) -> bool {
    if req.path.first().is_none_or(|p| p != "api") || req.headers.contains_key("sec-fetch-site") {
        return false;
    }
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["api", "version"] => false,
        ["api", "dispatcher", "register" | "admission" | "log-catalog" | "adopt-logs" | "recovery" | "reconcile"
        | "connect" | "upgrade"] => false,
        ["api", "dispatcher", "tunnel", _] => false,
        ["api", "dispatcher", "operation"] => !req
            .json::<serde_json::Value>()
            .ok()
            .and_then(|v| v["op"].as_str().map(remote::liveness))
            .unwrap_or(false),
        _ => true,
    }
}

/// The 426 for a node or CLI request below `min_protocol`, or 400 for a
/// protocol header that is not a level.
fn protocol_gate(min_protocol: u32, req: &Request) -> Option<Response> {
    if !protocol_gated(req) {
        return None;
    }
    let Some(level) =
        version::client_protocol(req.headers.get(PROTOCOL_HEADER).map(String::as_str))
    else {
        return Some(error(
            400,
            "invalid x-axe-protocol header: want a non-negative integer",
        ));
    };
    (level < min_protocol).then(|| {
        upgrade_required(&UpgradeRequired {
            client: level,
            min_protocol,
        })
    })
}

fn error_response(e: &anyhow::Error) -> Response {
    if let Some(u) = e.downcast_ref::<UpgradeRequired>() {
        return upgrade_required(u);
    }
    if let Some(n) = e.downcast_ref::<crate::messaging::NoReach>() {
        // Structured as an IAM denial (`access::Denial::body`).
        let body = json!({"error": n.to_string(), "principal": n.principal,
            "missing_perm": "bot.reach", "blocked_by": n.resource, "policy": "owner_only"});
        return Response {
            status: 403,
            body: serde_json::to_vec(&body).unwrap_or_default(),
        };
    }
    if let Some(r) = e.downcast_ref::<crate::messaging::RateLimited>() {
        // `write_response` turns `retry_after` into `Retry-After`.
        let body = json!({"error": r.to_string(), "retry_after": r.retry_after});
        return Response {
            status: 429,
            body: serde_json::to_vec(&body).unwrap_or_default(),
        };
    }
    let msg = format!("{e:#}");
    let status = if e.to_string() == "dispatcher lease expired" {
        503
    } else if let Some(h) = e.downcast_ref::<HttpError>() {
        h.0
    } else if e.downcast_ref::<db::Forbidden>().is_some() {
        403
    } else if e.downcast_ref::<doc::Conflict>().is_some()
        || e.downcast_ref::<bot::NotesConflict>().is_some()
        || e.downcast_ref::<doc::StillAttached>().is_some()
        || e.downcast_ref::<remote::OperationExpired>().is_some()
    {
        409
    } else if e.downcast_ref::<doc::Invalid>().is_some() {
        400
    } else if db::is_sql_error(e) {
        500
    } else if e.to_string().ends_with("not found") {
        404
    } else {
        400
    };
    error(status, &msg)
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        302 => "Found",
        303 => "See Other",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        426 => "Upgrade Required",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

/// A request target's path segments and query parameters, decoded.
fn parse_target(target: &str) -> (Vec<String>, HashMap<String, String>) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let query = query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (pct_decode(k, true), pct_decode(v, true))
        })
        .collect();
    let path = path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| pct_decode(s, false))
        .collect();
    (path, query)
}

/// Body size limit of a request: only authorized uploads may be large.
fn body_limit(method: &str, path: &[String], authorized: bool) -> usize {
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    match (method, p.as_slice()) {
        ("POST", ["api", "bots", _, "tg", "send-file"]) if authorized => MAX_UPLOAD_BYTES,
        _ => MAX_BODY_BYTES,
    }
}

/// GETs of message content (`/api/bots/<name>/tg/...`, asks, which quote
/// cards), blobs and docs need the token, unlike other reads.
fn private_read(path: &[String]) -> bool {
    (path.len() >= 4 && path[0] == "api" && path[1] == "bots" && path[3] == "tg")
        || is_wake_voice(path)
        // A service's log is its program's own output.
        || (path.len() == 6
            && path[0] == "api"
            && path[1] == "bots"
            && path[3] == "services"
            && path[5] == "logs")
        || (path.len() == 4 && path[0] == "api" && path[1] == "services" && path[3] == "logs")
        || (path.len() >= 2
            && path[0] == "api"
            && matches!(
                path[1].as_str(),
                "blobs" | "docs" | "store" | "asks" | "forms"
            ))
}

/// Private reads a dashboard read session (`/api/session`) may make without
/// the token: blob and doc GETs, signing a link to a blob, and a service's
/// recent log (the Services page).
fn store_read(req: &Request) -> bool {
    let p: Vec<&str> = req.path.iter().map(String::as_str).collect();
    match (req.method.as_str(), p.as_slice()) {
        ("GET", ["api", "blobs" | "docs" | "store", ..]) => true,
        ("GET", ["api", "bots", _, "services", _, "logs"]) => true,
        ("GET", ["api", "services", _, "logs"]) => true,
        ("POST", ["api", "blobs", sha, "link"]) => blob::check_sha(sha).is_ok(),
        _ => false,
    }
}

/// The control-plane owner writes a portal session may make, only from this
/// server's own pages ([`same_origin`]; single owner, so no roles): the
/// board presses (tick or reopen an item, park a decision, as the Telegram
/// pin's buttons do; task 2044) and runtime management (add, install, log
/// in, check, retry, remove, and the sealed reply to a login form; task
/// 2993), bot creation and edits, each bot's channels (connect, change,
/// re-pair, disconnect), the owner identity reset (task 2995) and the
/// setup dismissals (the start panel, task 2996), and from a doc page its
/// comments (create, reply, resolve, reopen, remove; never a doc write) and Ask a
/// bot's wake (task 3489). A bot edit may change
/// only its runtime (task 3046, owner msg #8490): labels, identity and
/// conduct change with the token. API keys and sessions are minted and
/// revoked from Settings (task 3275). Nothing else a session sends writes.
fn portal_write(req: &Request) -> bool {
    let p: Vec<&str> = req.path.iter().map(String::as_str).collect();
    if let ("PATCH", ["api", "bots", _]) = (req.method.as_str(), p.as_slice()) {
        return runtime_only_edit(&req.body) || move_only_edit(&req.body);
    }
    // The Nodes view's one per-node setting, the speech-to-text model (store
    // doc harvis/docs/decisions/axe-stt-model-choice.md §2.3, owner msgs
    // #359, #369): pick it, and download, cancel or remove a model.
    if axe_service::route(&req.method, &p).is_some_and(|(op, _)| op.id.starts_with("stt.")) {
        return true;
    }
    matches!(
        (req.method.as_str(), p.as_slice()),
        (
            "POST",
            ["api", "bots", _, "board", "items", _, "done" | "reopen"]
                | ["api", "bots", _, "board", "park"]
                | ["api", "runtimes"]
                | [
                    "api",
                    "runtimes",
                    _,
                    "login" | "install" | "check" | "retry"
                ]
                | ["api", "runtimes", "upgrade"]
                // The Nodes view (multi-node phase 3, task 3644): a join
                // code, drain, undrain, re-key and reconcile.
                | ["api", "nodes", "join-codes"]
                | [
                    "api",
                    "nodes",
                    _,
                    "drain" | "undrain" | "rotate-key" | "reconcile"
                ]
                | ["api", "forms", _, "submit"]
                | ["api", "bots"]
                | ["api", "bots", _, "archive" | "unarchive"]
                | ["api", "bots", _, "channels", _, "pair"]
                | ["api", "setup", "dismissals"]
                | ["api", "tokens"]
                // Connect Axe Desktop (task 3715): a pairing code.
                | ["api", "tokens", "pairing"]
                | ["api", "docs", "comments"]
                | [
                    "api",
                    "docs",
                    "comments",
                    _,
                    "reply" | "resolve" | "reopen" | "rm"
                ]
                | ["api", "bots", _, "wakes"]
        ) | ("PATCH", ["api", "bots", _, "channels", _])
            | ("PUT", ["api", "bots", _, "channels", _])
            | (
                "DELETE",
                ["api", "runtimes", _]
                    | ["api", "bots", _, "channels", _]
                    | ["api", "owner", "identities", _]
                    | ["api", "setup", "dismissals", _]
                    | ["api", "tokens", _]
                    | ["api", "nodes", _]
            )
    )
}

/// A bot edit body that names the runtime (`agent`) and nothing else but
/// its `why`.
fn runtime_only_edit(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(body).is_ok_and(|m| {
        m.contains_key("agent") && m.keys().all(|k| matches!(k.as_str(), "agent" | "why"))
    })
}

/// A bot edit body that moves it to another node (`node`, with `stop` to
/// stop its live runs first) and nothing else but its `why`: Bot settings'
/// Placement (task 3644).
fn move_only_edit(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(body).is_ok_and(|m| {
        m.contains_key("node")
            && m.keys()
                .all(|k| matches!(k.as_str(), "node" | "stop" | "why"))
    })
}

/// The request comes from a page of this server: its `Origin` names the
/// host it was sent to (with `[server] scheme`, over that scheme, so an
/// `http://` page cannot write to an `https` portal). Browsers send `Origin`
/// on every POST, so a session write from another site (or with no
/// `Origin`) is refused on top of the cookie's `SameSite=Lax`.
fn same_origin(st: &State, req: &Request) -> bool {
    let (Some(origin), Some(host)) = (req.headers.get("origin"), req.headers.get("host")) else {
        return false;
    };
    origin_matches(origin, host, st.hosts.as_ref().map(Hosts::scheme))
}

/// `Origin` is `<scheme>://<Host>`, over `scheme` when the server has one.
fn origin_matches(origin: &str, host: &str, scheme: Option<&str>) -> bool {
    origin.split_once("://").is_some_and(|(s, authority)| {
        let scheme_ok = match scheme {
            Some(want) => s == want,
            None => matches!(s, "http" | "https"),
        };
        scheme_ok && authority == host
    })
}

/// Longest sealed message link a Telegram button carries.
const SEALED_LINK_MAX: usize = 4096;

/// The dashboard's read-session cookie name and attributes. Over `https`
/// (`[server] scheme`) it is `__Host-axe_read` and `Secure`: browsers keep a
/// `__Host-` cookie only when it has no `Domain`, so no sibling host can set
/// one for the portal, and a plain `axe_read` is never read there.
fn session_cookie_name(st: &State) -> (&'static str, &'static str) {
    if st.hosts.as_ref().is_some_and(Hosts::https) {
        ("__Host-axe_read", "; Secure")
    } else {
        ("axe_read", "")
    }
}

/// A browser's read session: a `session` token's (`iam`), or a signed
/// cookie from before them (the owner's, kept until it expires).
struct Session {
    expires: Option<i64>,
    token: Option<iam::Resolved>,
}

impl Session {
    /// Who the session is, for authorization.
    fn ctx(&self) -> iam::Ctx {
        match &self.token {
            Some(t) => t.ctx(),
            None => iam::Ctx {
                principal: iam::OWNER.into(),
                ..iam::Ctx::default()
            },
        }
    }
}

/// The request's session cookie value, if any.
fn session_cookie_value<'a>(st: &State, req: &'a Request) -> Option<&'a str> {
    let cookies = req.headers.get("cookie")?;
    let (name, _) = session_cookie_name(st);
    cookies
        .split(';')
        .filter_map(|c| c.trim().split_once('='))
        .filter(|(k, _)| *k == name)
        .map(|(_, v)| v)
        .find(|v| !v.is_empty())
}

/// The request's valid read session.
fn session(st: &State, req: &Request) -> Option<Session> {
    let v = session_cookie_value(st, req)?;
    if iam::looks_like_token(v) {
        let t = access::resolve_token(st, v).filter(|t| t.kind == iam::SESSION)?;
        return Some(Session {
            expires: t.expires_at,
            token: Some(t),
        });
    }
    st.blobs
        .verify_session(v, remote::epoch())
        .map(|exp| Session {
            expires: Some(exp),
            token: None,
        })
}

/// The request's session token, when its cookie is one.
fn session_token(st: &State, req: &Request) -> Option<iam::Resolved> {
    session(st, req).and_then(|s| s.token)
}

/// The `Set-Cookie` value for session `secret`, `SameSite=Lax`, so a
/// sign-in link opened from another app lands signed in. The cookie reads;
/// its only writes are the owner's control-plane writes from this server's
/// own pages ([`portal_write`], [`same_origin`]), so it carries no
/// cross-site write.
fn session_set_cookie(st: &State, secret: &str) -> String {
    let (name, secure) = session_cookie_name(st);
    format!(
        "{name}={secret}; Path=/; Max-Age={}; HttpOnly; SameSite=Lax{secure}",
        blob::SESSION_SECS
    )
}

/// A new session for `principal` (narrowed to `role`), as a cookie, and
/// its expiry.
fn session_cookie(
    st: &State,
    principal: &str,
    role: Option<String>,
    by: &iam::By,
) -> Result<(String, i64)> {
    let now = remote::epoch();
    let new = iam::NewToken {
        principal: principal.into(),
        kind: iam::SESSION.into(),
        label: Some("browser".into()),
        role_override: role,
        ttl: Some(blob::SESSION_SECS),
        ..Default::default()
    };
    let (t, secret) = iam::mint(&st.conn(), &new, by, now)?;
    let exp = t
        .expires_at
        .as_deref()
        .and_then(|e| crate::sealed::parse_time(e).ok())
        .unwrap_or(now + blob::SESSION_SECS);
    Ok((session_set_cookie(st, &secret), exp))
}

/// The owner a bearer credential signs a browser in as, with its role: an
/// open server or an owner API key. Run, node and ops credentials never get
/// a browser session.
fn bearer_owner(st: &State, req: &Request) -> Option<Option<String>> {
    match &req.auth(st).cred {
        access::Cred::Open => Some(None),
        access::Cred::Token { t, .. } if t.principal == iam::OWNER => Some(t.role_override.clone()),
        _ => None,
    }
}

/// The IAM audit's "who" for this request: its bearer, else its session.
fn request_by(st: &State, req: &Request) -> iam::By {
    match &req.auth(st).cred {
        access::Cred::None => iam::By {
            token_id: session_token(st, req).map(|t| t.id),
            actor: iam::OWNER.into(),
        },
        _ => req.auth(st).by(),
    }
}

/// `/api/session` and `/api/session-end`: the browser's read session. A
/// `POST /api/session` with an owner credential (or a redeemed login link,
/// `/login`) sets an HttpOnly cookie that lets the browser make reads (and
/// the owner's control-plane writes, [`allowed`])
/// for [`blob::SESSION_SECS`], so the page keeps no token. `GET` reports it;
/// `POST /api/session-end` clears it and revokes its session token.
/// Returns the response and the `Set-Cookie` value, if any.
fn session_route(st: &State, req: &Request) -> (Response, Option<String>) {
    let at = |exp: i64| {
        time::OffsetDateTime::from_unix_timestamp(exp)
            .ok()
            .and_then(|t| {
                t.format(&time::format_description::well_known::Rfc3339)
                    .ok()
            })
    };
    let open = |exp: Option<i64>| json!({"read": exp.is_some(), "expires_at": exp.and_then(at)});
    let reply = |status: u16, v: serde_json::Value| Response {
        status,
        body: serde_json::to_vec(&v).unwrap_or_default(),
    };
    let ending = req.path[1] == "session-end";
    match (req.method.as_str(), ending) {
        // With no auth to pass, the browser reads as if signed in.
        ("GET", false) if st.no_auth => {
            (reply(200, json!({"read": true, "expires_at": null})), None)
        }
        ("GET", false) => match session(st, req) {
            Some(s) => {
                let mut v = open(Some(s.expires.unwrap_or(i64::MAX / 2)));
                if s.expires.is_none() {
                    v["expires_at"] = serde_json::Value::Null;
                }
                v["role"] = json!(s.ctx().role_override);
                (reply(200, v), None)
            }
            None => (reply(200, open(None)), None),
        },
        ("POST", false) => match bearer_owner(st, req) {
            Some(role) => match session_cookie(st, iam::OWNER, role, &req.auth(st).by()) {
                Ok((cookie, exp)) => (reply(200, open(Some(exp))), Some(cookie)),
                Err(e) => (error_response(&e), None),
            },
            None if matches!(req.auth(st).cred, access::Cred::None) => {
                (error(401, "unauthorized"), None)
            }
            None => (
                error(403, "only an owner credential signs a browser in"),
                None,
            ),
        },
        ("POST", true) => {
            if let Some(t) = session_token(st, req) {
                let by = iam::By {
                    token_id: Some(t.id),
                    actor: t.principal.clone(),
                };
                if let Err(e) =
                    iam::revoke(&st.conn(), t.id, &by, Some("signed out"), remote::epoch())
                {
                    axe_core::warn!("axe server: sign-out: {e:#}");
                }
            }
            let (name, secure) = session_cookie_name(st);
            (
                reply(200, open(None)),
                Some(format!(
                    "{name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax{secure}"
                )),
            )
        }
        _ => (error(405, "use GET or POST"), None),
    }
}

fn write_head(
    w: &mut dyn Write,
    status: u16,
    content_type: &str,
    length: Option<usize>,
    cors: Option<&str>,
    extra: &str,
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nConnection: close\r\nCache-Control: no-store\r\n",
        reason(status)
    );
    if let Some(len) = length {
        head.push_str(&format!("Content-Length: {len}\r\n"));
    }
    // API JSON is never sniffed as anything else (blob responses set their own).
    if content_type == "application/json" && !extra.contains("X-Content-Type-Options") {
        head.push_str("X-Content-Type-Options: nosniff\r\n");
    }
    if let Some(origin) = cors {
        head.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        ));
    }
    head.push_str(extra);
    head.push_str("\r\n");
    w.write_all(head.as_bytes())
}

fn write_response(w: &mut dyn Write, r: &Response, cors: Option<&str>) -> std::io::Result<()> {
    // A 429 says when to retry (`retry_after` in its body).
    let extra = match r.status {
        429 => serde_json::from_slice::<serde_json::Value>(&r.body)
            .ok()
            .and_then(|v| v["retry_after"].as_i64())
            .map(|s| format!("Retry-After: {s}\r\n"))
            .unwrap_or_default(),
        _ => String::new(),
    };
    write_head(
        w,
        r.status,
        "application/json",
        Some(r.body.len()),
        cors,
        &extra,
    )?;
    w.write_all(&r.body)?;
    w.flush()
}

/// The request's bearer credential may make it (`access::bearer_gate`):
/// a full API credential, not a browser session.
fn authorized(st: &State, req: &Request) -> bool {
    access::bearer_gate(st, req) == access::Gate::Ok
}

/// Whether a request's bearer is a credential, before its body is read
/// (the body size limit): none needed (an open server), or a live
/// `tokens` secret.
fn bearer_credential(st: &State, headers: &HashMap<String, String>) -> bool {
    if st.no_auth {
        return true;
    }
    headers
        .get("authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(str::trim)
        .and_then(|s| access::resolve_token(st, s))
        .is_some()
}

/// The startup warning for no auth on an address other hosts can reach.
pub fn no_auth_warning(listen: &str) -> String {
    let bar = "!".repeat(72);
    format!(
        "{bar}\n\
         axe server: WARNING: NO AUTH on {listen}, which is not a loopback address.\n\
         Anyone who can reach it can read everything and run tasks as you.\n\
         Drop --no-auth (and [server] no_auth) unless this network is yours alone.\n\
         {bar}"
    )
}

/// A node read (`remote::read_only`, e.g. `pending`, `bot_ready`) sent as
/// `POST /api/dispatcher/operation`. It changes nothing, so it must not bump
/// the change counter: the node polls these every tick, and each bump makes
/// every open dashboard reload (task 2301).
/// What a successful write request changed, for the change signal
/// (`topic.rs`): a node operation by its op (`remote::topics`); node
/// heartbeats, admission and service reports `node` (an admission report
/// that changes the runtimes also bumps `runtimes` itself); a task, goal or
/// bot route its task, goal or bot. Everything else touches every topic.
fn write_topics(st: &State, req: &Request) -> Topics {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["api", "dispatcher", "operation"] => match req.json::<serde_json::Value>() {
            Ok(v) => remote::topics(&st.conn(), &v),
            Err(_) => Topics::all(),
        },
        ["api", "dispatcher", "admission" | "log-catalog" | "adopt-logs" | "services"] => {
            Topics::of([Topic::Node])
        }
        ["api", "tasks", ..] => Topics::of([Topic::Tasks]),
        ["api", "goals", ..] => Topics::of([Topic::Goals]),
        ["api", "bots", name, ..] => match bot::id_of(&st.conn(), name) {
            Ok(Some(id)) => Topics::bot(id),
            _ => Topics::all(),
        },
        _ => Topics::all(),
    }
}

fn read_only_operation(req: &Request) -> bool {
    req.path == ["api", "dispatcher", "operation"]
        && req
            .json::<serde_json::Value>()
            .ok()
            .and_then(|v| v["op"].as_str().map(remote::read_only))
            .unwrap_or(false)
}

/// Whether a request may go on past the sign-in gate: with the token,
/// anything; with a read session (`/api/session`, `/login`), every GET but
/// message content ([`private_read`]), the store reads ([`store_read`]) and,
/// from this server's own pages, the owner's control-plane writes
/// ([`portal_write`]).
/// `/healthz` and `/metrics` (counters for the scraper, with `[metrics]
/// enabled`) need neither. With no token configured (loopback only),
/// everything may.
fn allowed(st: &State, req: &Request) -> bool {
    gate(st, req) == access::Gate::Ok
}

/// [`allowed`] with why not: 401 with no credential, 403 with one that
/// lacks the route's permission (`access.rs`). A session's role, when its
/// login link named one, narrows what it may do on top of the session
/// rules.
/// `POST /api/tokens/pairing`: the owner mints a Desktop pairing code.
const PAIR_MINT: [&str; 3] = ["api", "tokens", "pairing"];
/// `POST /api/tokens/pairing/redeem`: no credential, the code is one.
const PAIR_REDEEM: [&str; 4] = ["api", "tokens", "pairing", "redeem"];

fn gate(st: &State, req: &Request) -> access::Gate {
    let read = req.method == "GET";
    if read && probe_path(st, &req.path) {
        return access::Gate::Ok;
    }
    // A node joining has no credential yet: its join code is one
    // (`nodes_api.rs`). Nor has a Desktop pairing: its code is one
    // (`access.rs` `tokens_route`).
    if req.method == "POST" && (req.path == ["api", "nodes", "join"] || req.path == PAIR_REDEEM) {
        return access::Gate::Ok;
    }
    match access::bearer_gate(st, req) {
        access::Gate::Unauthorized => {}
        g => return g,
    }
    let Some(s) = session(st, req) else {
        return access::Gate::Unauthorized;
    };
    let session_may = (read && !private_read(&req.path))
        || store_read(req)
        || (portal_write(req) && same_origin(st, req));
    if !session_may {
        return access::Gate::Unauthorized;
    }
    let ctx = s.ctx();
    if ctx.role_override.is_none() && ctx.principal == iam::OWNER {
        return access::Gate::Ok;
    }
    access::permits(st, &ctx, &req.method, &req.path)
}

/// Who a portal write ([`portal_write`]) is from: the body's actor with the
/// token; the owner from a read session, which cannot name anyone else.
fn writer(st: &State, req: &Request, who: Who) -> Actor {
    if matches!(req.auth(st).cred, access::Cred::None) {
        Actor::new("owner")
    } else {
        who.actor()
    }
}

/// `/healthz`, and `/metrics` while `[metrics] enabled`: what probes and
/// scrapers fetch with no credentials and on any `Host`.
fn probe_path(st: &State, path: &[String]) -> bool {
    match path {
        [p] if p == "healthz" => true,
        [p] if p == "metrics" => st.cfg.metrics.enabled,
        _ => false,
    }
}

/// A browser page (the dashboard) rather than an API route.
fn is_page(path: &[String]) -> bool {
    !matches!(
        path.first().map(String::as_str),
        Some("api" | "healthz" | "metrics" | "b")
    )
}

/// Where an old doc link (`/doc?path=P&...`) goes: the doc's page `/d/P`,
/// with the other query parameters kept as sent.
fn doc_redirect(target: &str) -> String {
    let query = target.split_once('?').map_or("", |(_, q)| q);
    let (path, rest): (Vec<&str>, Vec<&str>) = query
        .split('&')
        .filter(|kv| !kv.is_empty())
        .partition(|kv| kv.split_once('=').map_or(*kv, |(k, _)| k) == "path");
    let path = path
        .first()
        .and_then(|kv| kv.split_once('='))
        .map(|(_, v)| pct_decode(v, true))
        .unwrap_or_default();
    let mut to = doc::page_path(&path);
    if !rest.is_empty() {
        to.push('?');
        to.push_str(&rest.join("&"));
    }
    to
}

/// `/login`: the sign-in page. `GET ?code=` redeems a one-time login code
/// (`POST /api/login-links`) and `POST` a form with the token; both set the
/// read-session cookie and go to `next` (a page of this server, else `/`),
/// so a link to a page that asked for a sign-in lands on that page after
/// it. Returns the status, page and extra header lines.
fn login_route(st: &State, req: &Request) -> (u16, String, String) {
    let body = String::from_utf8_lossy(&req.body);
    let field = |name: &str| -> Option<String> {
        body.split('&')
            .filter_map(|kv| kv.split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| pct_decode(v, true))
    };
    let next = match req.method.as_str() {
        "POST" => field("next"),
        _ => req.query("next").map(str::to_string),
    };
    let next = crate::login::next_or_root(next.as_deref()).to_string();
    let go = |cookie: Option<String>| {
        let set = cookie
            .map(|c| format!("Set-Cookie: {c}\r\n"))
            .unwrap_or_default();
        (303, String::new(), format!("{set}Location: {next}\r\n"))
    };
    let refused = |note: &str| (401, crate::login::page(note, &next), String::new());
    match req.method.as_str() {
        "GET" => match req
            .query("code")
            .map(|code| iam::redeem_login(&st.conn(), code, blob::SESSION_SECS, remote::epoch()))
        {
            Some(Ok(Some((_, secret)))) => go(Some(session_set_cookie(st, &secret))),
            Some(Err(e)) => {
                axe_core::warn!("axe server: login link: {e:#}");
                refused("This sign-in link could not be checked; try again.")
            }
            // A used link in a browser that is signed in already goes on.
            Some(_) if session(st, req).is_some() => go(None),
            Some(_) => refused("This sign-in link was already used or has expired."),
            None if session(st, req).is_some() || st.no_auth => go(None),
            None => (200, crate::login::page("", &next), String::new()),
        },
        "POST" => {
            // An owner API key (anything on an open server).
            let given = field("token").unwrap_or_default();
            let given = given.trim();
            let role = if st.no_auth {
                Some(None)
            } else {
                access::resolve_token(st, given)
                    .filter(|t| t.kind == iam::API_KEY && t.principal == iam::OWNER)
                    .map(|t| t.role_override)
            };
            let by = iam::By {
                token_id: None,
                actor: iam::OWNER.into(),
            };
            match role.map(|r| session_cookie(st, iam::OWNER, r, &by)) {
                Some(Ok((cookie, _))) => go(Some(cookie)),
                Some(Err(e)) => {
                    axe_core::warn!("axe server: sign-in: {e:#}");
                    refused("Could not sign in; try again.")
                }
                None => refused("Wrong token."),
            }
        }
        _ => (405, crate::login::page("", &next), String::new()),
    }
}

fn write_page(w: &mut dyn Write, status: u16, html: &str, extra: &str) -> std::io::Result<()> {
    write_head(
        w,
        status,
        "text/html; charset=utf-8",
        Some(html.len()),
        None,
        extra,
    )?;
    w.write_all(html.as_bytes())?;
    w.flush()
}

/// Writes the form page's answer (`form_page.rs`): a file under the page's
/// policy, or the redirect from `/form` to `/form/`.
fn form_page(
    w: &mut dyn Write,
    req: &Request,
    a: crate::form_page::Answer,
    observe: &dyn Fn(u16),
) -> Result<()> {
    use crate::form_page::{Answer, CSP};
    match a {
        Answer::Slash => {
            observe(308);
            write_head(
                w,
                308,
                "text/plain",
                Some(0),
                None,
                &format!("Location: {}\r\n", axe_core::config::FORM_PATH),
            )?;
        }
        Answer::File(mime, body) => {
            observe(200);
            write_head(
                w,
                200,
                mime,
                Some(body.len()),
                None,
                &format!(
                    "Content-Security-Policy: {CSP}\r\nX-Content-Type-Options: nosniff\r\n\
                     Referrer-Policy: no-referrer\r\n"
                ),
            )?;
            if req.method == "GET" {
                w.write_all(body)?;
            }
        }
    }
    Ok(w.flush()?)
}

/// Where [`serve`] writes a response: its head and small bodies as
/// bytes; a file-sized body as a [`Tail`] and an accepted upload as a
/// [`blob::Upload`], both carried on by the ingress after [`serve`]
/// returns, so no thread waits on a client that reads or sends slowly.
trait Out: Write {
    /// Ends the response with `tail`, after the head written so far.
    fn tail(&mut self, tail: Tail);
    /// Hands over an accepted upload: the ingress stores the request body
    /// in it and answers with [`blob_stored`].
    fn upload(&mut self, up: blob::Upload);
}

/// The rest of a response: `len` bytes of `body` after its first `skip`.
struct Tail {
    body: Box<dyn Read + Send>,
    skip: u64,
    len: u64,
}

impl Tail {
    fn new(body: Box<dyn Read + Send>, skip: u64, len: u64) -> Tail {
        Tail { body, skip, len }
    }
}

/// Answers one request read by [`ingress`]: the response goes to `w`, and
/// a streamed upload's body comes from `body`.
fn serve(st: &State, req: &Request, w: &mut dyn Out, start: Instant) -> Result<()> {
    let metric_route = crate::metrics::route(&req.path);
    // `serve` runs on one thread start to end: its CPU is this thread's
    // since here.
    let cpu = crate::metrics::thread_cpu_seconds();
    let observe = |status| {
        let used = (crate::metrics::thread_cpu_seconds() - cpu).max(0.0);
        st.metrics
            .observe(&req.method, metric_route, status, start, used)
    };
    // HEAD answers a link with GET's headers (media players probe with it).
    let is_link =
        matches!(req.method.as_str(), "GET" | "HEAD") && req.path.first().is_some_and(|p| p == "b");
    // With `[server] domain`, the `Host` picks the site: the portal, the
    // blob site, or 404. Probes and scrapers (`/healthz`, `/metrics` while
    // enabled) reach the pod by IP, so those answer on any host. Without
    // it every host is the portal.
    let host = req.headers.get("host").map(String::as_str);
    let blob_site = match &st.hosts {
        None => false,
        Some(h) => match h.classify(host) {
            HostKind::Portal => false,
            HostKind::Blob => true,
            // A tunnel host is a site of its own ([`tunnel_proxy`]: the
            // hand-off and the tunnelled app), never served here. Tunnels
            // off: an unknown host.
            HostKind::Tunnel(_) if st.tunnels_on => {
                observe(421);
                return Ok(write_response(
                    w,
                    &error(421, "a tunnel's host is served by the tunnel service"),
                    None,
                )?);
            }
            HostKind::Tunnel(_) | HostKind::Unknown
                if matches!(req.method.as_str(), "GET" | "HEAD") && probe_path(st, &req.path) =>
            {
                false
            }
            HostKind::Tunnel(_) | HostKind::Unknown => {
                observe(404);
                return Ok(write_response(w, &error(404, "unknown host"), None)?);
            }
        },
    };
    // The blob site (`b{sep}D`) serves signed links
    // and nothing else: no API, no sign-in, and it never reads or sets a
    // cookie.
    if blob_site {
        if is_link {
            return blob_link_get(st, w, req, &observe);
        }
        observe(404);
        return Ok(write_response(
            w,
            &error(404, "this host serves only signed blob links"),
            None,
        )?);
    }
    // `[metrics] enabled = false`: no such route, with or without auth.
    if req.path == ["metrics"] && !st.cfg.metrics.enabled {
        observe(404);
        return Ok(write_response(
            w,
            &error(404, "metrics are off ([metrics] enabled = false)"),
            None,
        )?);
    }
    let cors = req
        .headers
        .get("origin")
        .filter(|o| st.cfg.server.cors_origins.contains(o))
        .map(String::as_str);
    if req.method == "OPTIONS" {
        observe(204);
        // CORS is GET-only: preflights never allow writes from browsers.
        write_head(
            w,
            204,
            "text/plain",
            Some(0),
            cors,
            if cors.is_some() {
                "Access-Control-Allow-Methods: GET\r\nAccess-Control-Max-Age: 600\r\n"
            } else {
                ""
            },
        )?;
        return Ok(w.flush()?);
    }
    if is_link {
        // Links made before the blob site existed keep working there.
        if let Some(mut site) = st.hosts.as_ref().map(Hosts::blob_url) {
            // A page loaded over HTTPS (TLS ended at an ingress) keeps
            // HTTPS: a redirect to `http://` is mixed content there, so
            // browsers refuse the portal's preview fetch ("Load failed").
            if forwarded_https(&req.headers) {
                if let Some(rest) = site.strip_prefix("http://") {
                    site = format!("https://{rest}");
                }
            }
            observe(302);
            write_head(
                w,
                302,
                "text/plain",
                Some(0),
                None,
                &format!("Location: {site}{}\r\n", req.target),
            )?;
            return Ok(w.flush()?);
        }
        return blob_link_get(st, w, req, &observe);
    }
    if req.path == ["api", "backup"] && req.method == "POST" {
        match access::bearer_gate(st, req) {
            access::Gate::Ok => {}
            access::Gate::Forbidden(d) => {
                observe(403);
                return Ok(write_response(w, &access::denied(st, req, &d), None)?);
            }
            access::Gate::Unauthorized => {
                observe(401);
                return Ok(write_response(w, &error(401, "unauthorized"), None)?);
            }
        }
        // Staged next to the database, never in the temp dir: that is often a
        // small tmpfs or under a per-user quota, and a write refused there
        // failed every backup of a healthy database. The database's own
        // directory already has to hold a file this size.
        let dir = st
            .db_path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let path = dir.join(format!(".axe-backup-{}.db", uuid::Uuid::new_v4()));
        let snapshot = db::backup_file(&st.db_path, &path).and_then(|()| {
            let file = std::fs::File::open(&path)?;
            let len = file.metadata()?.len();
            Ok((file, len))
        });
        // The open file keeps its bytes once the name is gone.
        let _ = std::fs::remove_file(&path);
        return match snapshot {
            Ok((file, len)) => {
                observe(200);
                let sent = write_head(
                    w,
                    200,
                    "application/octet-stream",
                    Some(len as usize),
                    None,
                    "",
                )
                .and_then(|()| {
                    w.tail(Tail::new(Box::new(file), 0, len));
                    w.flush()
                });
                if let Err(e) = &sent {
                    axe_core::warn!("axe server: backup: sending the snapshot: {e}");
                }
                sent.map_err(Into::into)
            }
            Err(e) => {
                axe_core::warn!("axe server: backup failed: {e:#}");
                observe(500);
                let r = error(500, &format!("backup failed: {e:#}"));
                Ok(write_response(w, &r, None)?)
            }
        };
    }
    if req.path.first().is_some_and(|p| p == "api")
        && matches!(
            req.path.get(1).map(String::as_str),
            Some("session" | "session-end")
        )
        && req.path.len() == 2
    {
        let (r, cookie) = session_route(st, req);
        observe(r.status);
        write_head(
            w,
            r.status,
            "application/json",
            Some(r.body.len()),
            None,
            &cookie
                .map(|c| format!("Set-Cookie: {c}\r\n"))
                .unwrap_or_default(),
        )?;
        w.write_all(&r.body)?;
        return Ok(w.flush()?);
    }
    if req.path == ["login"] {
        let (status, page, extra) = login_route(st, req);
        observe(status);
        return Ok(write_page(w, status, &page, &extra)?);
    }
    if req.path == ["tunnel", "auth"] {
        let (status, extra) = tunnel_auth_route(st, req);
        observe(status);
        let body = if status >= 400 {
            error(
                status,
                match status {
                    404 if !st.tunnels_on => TUNNELS_OFF,
                    404 => "unknown tunnel: it is closed, expired or was never added",
                    _ => "use GET",
                },
            )
            .body
        } else {
            Vec::new()
        };
        write_head(
            w,
            status,
            "application/json",
            Some(body.len()),
            None,
            &extra,
        )?;
        w.write_all(&body)?;
        return Ok(w.flush()?);
    }
    // The sealed form page: public (the owner opens it from Telegram, signed
    // out), static, and under its own policy (`form_page.rs`).
    if matches!(req.method.as_str(), "GET" | "HEAD") {
        let target = req.target.split('?').next().unwrap_or("");
        if let Some(a) = crate::form_page::answer(target) {
            return form_page(w, req, a, &observe);
        }
    }
    if req.path == ["doc"] && matches!(req.method.as_str(), "GET" | "HEAD") {
        // The old doc link, `/doc?path=P&...`, is `/d/P?...` forever.
        observe(308);
        let to = doc_redirect(&req.target);
        write_head(
            w,
            308,
            "text/plain",
            Some(0),
            None,
            &format!("Location: {to}\r\n"),
        )?;
        return Ok(w.flush()?);
    }
    let read = req.method == "GET";
    let gated = gate(st, req);
    // A wake naming another bot is refused with the chat hint, before (and instead of) any permission denial.
    if !matches!(gated, access::Gate::Unauthorized) {
        if let Some(r) = access::wake_gate(st, req) {
            observe(r.status);
            return Ok(write_response(w, &r, None)?);
        }
    }
    match gated {
        access::Gate::Ok => {}
        access::Gate::Forbidden(d) => {
            observe(403);
            return Ok(write_response(w, &access::denied(st, req, &d), None)?);
        }
        access::Gate::Unauthorized => {
            observe(401);
            if read && is_page(&req.path) {
                // Signing in from here comes back to this page.
                return Ok(write_page(
                    w,
                    401,
                    &crate::login::page("", &req.target),
                    "",
                )?);
            }
            return Ok(write_response(w, &error(401, "unauthorized"), None)?);
        }
    }
    // A `tokens` credential is its principal: a write naming another
    // actor is refused, and an omitted one is filled in (`access.rs`).
    if let Some(why) = access::actor_mismatch(req.auth(st), req) {
        observe(400);
        return Ok(write_response(w, &error(400, &why), None)?);
    }
    // An owner decision a bot or task run cites must cite the owner.
    if let Some(why) = access::cite_mismatch(st, req.auth(st), req) {
        observe(403);
        return Ok(write_response(w, &error(403, &why), None)?);
    }
    // Owned work: a bot or task run changes only its own (or audits it).
    if let Some(r) = access::work_gate(st, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    // Security config: a bot's executable settings and channels, and forms
    // beyond its own bot, are the human's.
    if let Some(r) = access::security_gate(st, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    // Node identity: a node key speaks only for its own node (or audits it).
    if let Some(r) = access::node_gate(st, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    let _bound = access::bind(req.auth(st).expect());
    if let Some(r) = protocol_gate(st.min_protocol, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    if req.path.first().is_some_and(|p| p == "api") && req.path.get(1).is_some_and(|p| p == "blobs")
    {
        return blob_api(st, w, req, &observe);
    }
    if read && req.path.len() >= 6 && private_read(&req.path) && req.path[4] == "file" {
        return tg_file(st, w, req, &observe);
    }
    if read && is_wake_voice(&req.path) {
        return wake_voice(st, w, req, &observe);
    }
    if read && req.path == ["api", "docs", "file"] && req.query("download").is_some() {
        return doc_download(st, w, req, &observe);
    }
    if read && req.path == ["metrics"] {
        let mut body = st.metrics.render(
            st.connections.load(Ordering::SeqCst),
            st.tunnel_slots.in_flight(),
        );
        body.push_str(&crate::metrics::Metrics::render_threads());
        body.push_str(&st.changes.hub.render());
        observe(200);
        write_head(
            w,
            200,
            "text/plain; version=0.0.4; charset=utf-8",
            Some(body.len()),
            cors,
            "",
        )?;
        w.write_all(body.as_bytes())?;
        return Ok(w.flush()?);
    }
    if read && crate::web::is_ui_path(&req.path) {
        if let Some((mime, body)) = crate::web::asset(&req.path) {
            observe(200);
            write_head(w, 200, mime, Some(body.len()), None, "")?;
            w.write_all(&body)?;
            return Ok(w.flush()?);
        }
        if req.path.is_empty() && !crate::web::built() {
            let body = crate::web::NOT_BUILT;
            observe(404);
            write_head(
                w,
                404,
                "text/plain; charset=utf-8",
                Some(body.len()),
                None,
                "",
            )?;
            w.write_all(body.as_bytes())?;
            return Ok(w.flush()?);
        }
    }
    // A login code is never stored: a retried mint just mints another one.
    // Nor is a pairing code or the key it becomes.
    let request_id = req.headers.get(REQUEST_ID_HEADER).filter(|_| {
        !read
            && req.path != ["api", "login-links"]
            && req.path != PAIR_MINT
            && req.path != PAIR_REDEEM
    });
    let resp = match request_id {
        Some(id) => replayable(st, req, id),
        None if read => read_route(st, req),
        None => route(st, req).unwrap_or_else(|e| error_response(&e)),
    };
    observe(resp.status);
    if !read && resp.status < 300 && !read_only_operation(req) {
        st.changes.bump(&write_topics(st, req));
    }
    Ok(write_response(w, &resp, if read { cors } else { None })?)
}

/// A GET's [`route`] on a read-only connection ([`reading`]), so it never
/// waits for a write. One that turns out to write fails there before
/// anything commits, and runs again on the writer.
fn read_route(st: &State, req: &Request) -> Response {
    match reading(|| route(st, req)) {
        Ok(r) => r,
        Err(e) if db::is_read_only_error(&e) => {
            axe_core::warn!(
                "axe server: GET {} wrote to the database; served on the writer",
                crate::metrics::route(&req.path)
            );
            route(st, req).unwrap_or_else(|e| error_response(&e))
        }
        Err(e) => error_response(&e),
    }
}

/// Header a retrying client sets on writes; the same id on every attempt.
const REQUEST_ID_HEADER: &str = "x-axe-request-id";

/// FNV-1a: a hash that stays stable across server builds, so a retry that
/// spans a server upgrade still matches its original request.
fn fnv1a(parts: &[&[u8]]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for b in part.iter().chain(&[0xff]) {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    format!("{h:016x}")
}

/// Runs a write at most once per client request id. The id is reserved in
/// `dispatch_ops` (the node's replay table, rows keyed `cli:<id>`) before
/// the write runs and the response is stored after it, so a retry after a lost
/// reply returns the original response instead of applying the write again.
/// A retry while the reservation has no response (still running, or the server
/// stopped mid-write) gets a 503 and never re-runs the write.
fn replayable(st: &State, req: &Request, id: &str) -> Response {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return error(400, "invalid request id");
    }
    let key = format!("cli:{id}");
    let mut query: Vec<_> = req.query.iter().collect();
    query.sort();
    let query = serde_json::to_vec(&query).unwrap_or_default();
    let path = req.path.join("/");
    let fingerprint = fnv1a(&[req.method.as_bytes(), path.as_bytes(), &query, &req.body]);
    let reserved = (|| -> Result<Option<Response>> {
        let request = json!({"at": remote::epoch(), "fingerprint": fingerprint}).to_string();
        let prior = remote::cli_reserve(&st.conn(), &key, &request)?;
        let Some((request, response)) = prior else {
            return Ok(None);
        };
        let request: serde_json::Value = serde_json::from_str(&request)?;
        if request["fingerprint"] != fingerprint.as_str() {
            return Ok(Some(error(
                409,
                "request id reused with a different request",
            )));
        }
        if response.is_empty() {
            return Ok(Some(error(
                503,
                &format!(
                    "request {id} is still running or was interrupted by a server restart; \
                     its outcome is unknown"
                ),
            )));
        }
        let stored: serde_json::Value = serde_json::from_str(&response)?;
        let status = stored["status"].as_u64().unwrap_or(500) as u16;
        let body = stored["body"].as_str().unwrap_or_default();
        if status >= 500 {
            // A replayed server error is final: re-running it could repeat a
            // side effect, and retrying the replay would only wait out the bound.
            let msg = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v["error"].as_str().map(String::from))
                .unwrap_or_else(|| format!("HTTP {status}"));
            return Ok(Some(error(
                409,
                &format!("request {id} already failed: {msg}"),
            )));
        }
        Ok(Some(Response {
            status,
            body: body.as_bytes().to_vec(),
        }))
    })();
    match reserved {
        Ok(Some(replay)) => return replay,
        Ok(None) => {}
        Err(e) => return error_response(&e),
    }
    let resp = route(st, req).unwrap_or_else(|e| error_response(&e));
    let stored = json!({
        "status": resp.status,
        "body": String::from_utf8_lossy(&resp.body),
    });
    if let Err(e) = remote::cli_record(&st.conn(), &key, &stored.to_string()) {
        axe_core::warn!("axe server: cannot record response of request {id}: {e:#}");
    }
    resp
}

/// A request's `Range` against a body of `size` bytes.
#[derive(Debug, PartialEq)]
enum ByteRange {
    /// No usable range: the whole body, 200.
    Full,
    /// Inclusive first and last byte, 206.
    Part(u64, u64),
    /// 416.
    Unsatisfiable,
}

/// One `bytes=` range (`a-b`, `a-`, `-n`). A multi-range or malformed
/// header is ignored (the whole body), as RFC 9110 allows.
fn byte_range(header: Option<&str>, size: u64) -> ByteRange {
    let Some(h) = header.map(str::trim) else {
        return ByteRange::Full;
    };
    let Some(spec) = h
        .get(..6)
        .filter(|u| u.eq_ignore_ascii_case("bytes="))
        .map(|_| h[6..].trim())
    else {
        return ByteRange::Full;
    };
    let Some((a, b)) = spec.split_once('-').filter(|_| !spec.contains(',')) else {
        return ByteRange::Full;
    };
    let num = |s: &str| {
        (!s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    let (a, b) = (a.trim(), b.trim());
    match (a.is_empty(), num(a), num(b)) {
        // `-n`: the last n bytes.
        (true, _, Some(n)) => match size.min(n) {
            0 => ByteRange::Unsatisfiable,
            n => ByteRange::Part(size - n, size - 1),
        },
        (false, Some(first), last) if b.is_empty() || last.is_some_and(|l| l >= first) => {
            if first >= size {
                ByteRange::Unsatisfiable
            } else {
                ByteRange::Part(first, last.map_or(size - 1, |l| l.min(size - 1)))
            }
        }
        _ => ByteRange::Full,
    }
}

/// Writes a blob after a head with `extra` headers: the requested byte
/// range (206, or 416 past the end) or the whole body (200), and only the
/// head for HEAD. Returns the status.
fn send_blob(
    w: &mut dyn Out,
    req: &Request,
    meta: &blob::Meta,
    body: Box<dyn Read + Send>,
    extra: &str,
) -> Result<u16> {
    let extra = format!(
        "X-Axe-Sha256: {}\r\nAccept-Ranges: bytes\r\n{extra}",
        meta.sha256
    );
    let (status, first, len, range) =
        match byte_range(req.headers.get("range").map(String::as_str), meta.size) {
            ByteRange::Full => (200, 0, meta.size, String::new()),
            ByteRange::Part(a, b) => (
                206,
                a,
                b - a + 1,
                format!("Content-Range: bytes {a}-{b}/{}\r\n", meta.size),
            ),
            ByteRange::Unsatisfiable => {
                write_head(
                    w,
                    416,
                    "text/plain",
                    Some(0),
                    None,
                    &format!("Content-Range: bytes */{}\r\n{extra}", meta.size),
                )?;
                w.flush()?;
                return Ok(416);
            }
        };
    write_head(
        w,
        status,
        &meta.content_type,
        Some(len as usize),
        None,
        &format!("{range}{extra}"),
    )?;
    if req.method != "HEAD" {
        // Both backends stream from the start: the tail skips to the range.
        w.tail(Tail::new(body, first, len));
    }
    w.flush()?;
    Ok(status)
}

/// The answer to an upload [`blob_api`] accepted, once its body is stored.
fn blob_stored(stored: Result<(blob::Meta, bool)>) -> Response {
    stored
        .and_then(|(meta, created)| {
            let mut v = serde_json::to_value(&meta)?;
            v["created"] = created.into();
            ok(if created { 201 } else { 200 }, &v)
        })
        .unwrap_or_else(|e| blob_error(&e))
}

/// `/api/blobs` routes (the caller checked the token): upload, list, download
/// and link signing.
fn blob_api(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    // `None`: the response was streamed already.
    let result = (|| -> Result<Option<Response>> {
        if let Some(sha) = path.get(2).filter(|p| **p != "resolve") {
            blob::check_sha(sha).map_err(|e| HttpError(400, e.to_string()))?;
        }
        match (req.method.as_str(), path.as_slice()) {
            ("POST", ["api", "blobs"]) => {
                let len = req
                    .streamed
                    .ok_or_else(|| HttpError(411, "content-length required".into()))?;
                if len > st.blobs.max_bytes {
                    return Err(HttpError(
                        413,
                        format!("blob is over the {} byte limit", st.blobs.max_bytes),
                    )
                    .into());
                }
                let ct = req
                    .headers
                    .get("content-type")
                    .map_or(blob::OCTET_STREAM, String::as_str);
                // The caller spools the body and answers ([`blob_stored`]).
                w.upload(st.blobs.upload(len, ct)?);
                Ok(None)
            }
            ("GET", ["api", "blobs"]) if req.flag("refs") => {
                let refs = st.refs.index(Some(&st.docs), || st.conn())?;
                let mut out = Vec::new();
                for meta in st.blobs.list()? {
                    let mut v = serde_json::to_value(&meta)?;
                    let r = refs.get(&meta.sha256).cloned().unwrap_or_default();
                    v["names"] = json!(r.names);
                    v["tasks"] = json!(r.tasks);
                    out.push(v);
                }
                ok(200, &out).map(Some)
            }
            ("GET", ["api", "blobs"]) => ok(200, &st.blobs.list()?).map(Some),
            ("GET", ["api", "blobs", "resolve"]) => {
                let url = req
                    .query("url")
                    .ok_or_else(|| HttpError(400, "url is required".into()))?;
                let (sha, name) = match crate::blob_refs::signed_links(url).into_iter().next() {
                    Some(hit) => hit,
                    None => {
                        let maps = st.refs.link_maps(Some(&st.docs))?;
                        let m = maps
                            .get(&crate::blob_refs::url_key(url))
                            .ok_or_else(|| HttpError(404, "no stored blob for this url".into()))?;
                        let name = m
                            .name
                            .clone()
                            .or_else(|| crate::blob_refs::last_segment(url));
                        (m.sha256.clone(), name)
                    }
                };
                let meta = st
                    .blobs
                    .stat(&sha)?
                    .ok_or_else(|| HttpError(404, format!("blob {sha} not found")))?;
                let mut v = serde_json::to_value(&meta)?;
                v["name"] = json!(name);
                ok(200, &v).map(Some)
            }
            ("GET", ["api", "blobs", sha]) => {
                let Some((meta, body)) = st.blobs.open_blob(sha)? else {
                    return Err(HttpError(404, format!("blob {sha} not found")).into());
                };
                // A browser may open this with a read session: never as
                // active content on the server's origin.
                observe(send_blob(
                    w,
                    req,
                    &meta,
                    body,
                    "X-Content-Type-Options: nosniff\r\nContent-Security-Policy: sandbox\r\n",
                )?);
                Ok(None)
            }
            ("POST", ["api", "blobs", sha, "link"]) => {
                #[derive(Deserialize)]
                struct Link {
                    /// Lifetime in seconds.
                    ttl: i64,
                    name: Option<String>,
                }
                let b: Link = req.json()?;
                if b.ttl <= 0 || b.ttl > blob::MAX_LINK_SECS {
                    return Err(HttpError(
                        400,
                        format!("ttl must be 1..={} seconds", blob::MAX_LINK_SECS),
                    )
                    .into());
                }
                let name = b.name.filter(|n| !n.is_empty());
                if name
                    .as_deref()
                    .is_some_and(|n| n.contains('/') || n.chars().any(char::is_control))
                {
                    return Err(HttpError(400, "name must be a file name".into()).into());
                }
                if st.blobs.stat(sha)?.is_none() {
                    return Err(HttpError(404, format!("blob {sha} not found")).into());
                }
                let exp = remote::epoch() + b.ttl;
                let path = st.blobs.link_path(sha, name.as_deref(), exp);
                let url = st.links().blob(&path);
                let expires_at = time::OffsetDateTime::from_unix_timestamp(exp)?
                    .format(&time::format_description::well_known::Rfc3339)?;
                ok(
                    201,
                    &json!({"path": path, "url": url, "expires_at": expires_at}),
                )
                .map(Some)
            }
            _ => Err(HttpError(404, "no such blob route".into()).into()),
        }
    })();
    let r = match result {
        Ok(None) => return Ok(()),
        Ok(Some(r)) => r,
        Err(e) => blob_error(&e),
    };
    observe(r.status);
    Ok(write_response(w, &r, None)?)
}

/// A `Content-Disposition` file name: `; filename="ascii"; filename*=UTF-8''..`.
fn file_name_param(n: &str) -> String {
    let ascii: String = n
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!(
        "; filename=\"{ascii}\"; filename*=UTF-8''{}",
        channel::pct_encode(n)
    )
}

/// `GET /api/docs/file?path=P[&version=V]&download=1`: the doc's stored
/// bytes as a file named after its last path segment (the portal's Export,
/// task 2853), with the same read rights as the JSON read. A folder has no
/// single file to export.
fn doc_download(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let result = (|| -> Result<doc::Got> {
        let docs = &st.docs;
        let path = req
            .query("path")
            .ok_or_else(|| HttpError(400, "path is required".into()))?;
        let got = docs.get(path, req.query("version"))?;
        if got.content.is_none() {
            return Err(HttpError(
                400,
                format!("{} is a folder; export one of its files", got.path),
            )
            .into());
        }
        Ok(got)
    })();
    let got = match result {
        Ok(got) => got,
        Err(e) => {
            let r = error_response(&e);
            observe(r.status);
            return Ok(write_response(w, &r, None)?);
        }
    };
    let body = got.content.unwrap_or_default();
    let name = got.path.rsplit('/').next().unwrap_or(&got.path);
    let mime = if name.to_ascii_lowercase().ends_with(".md") {
        "text/markdown; charset=utf-8"
    } else {
        "application/octet-stream"
    };
    observe(200);
    write_head(
        w,
        200,
        mime,
        Some(body.len()),
        None,
        &format!(
            "Content-Disposition: attachment{}\r\nX-Content-Type-Options: nosniff\r\n\
             Content-Security-Policy: sandbox\r\n",
            file_name_param(name)
        ),
    )?;
    let len = body.len() as u64;
    w.tail(Tail::new(Box::new(std::io::Cursor::new(body)), 0, len));
    Ok(w.flush()?)
}

/// `GET /b/<sha>[/<name>]?exp=..&sig=..`: a signed link, readable without the
/// token until it expires. The blob renders inline in a sandbox, so HTML
/// cannot act on this server's origin. On a separate blob site
/// (`b{sep}D`) the sandbox also lets scripts run, with an opaque
/// origin, https subresources but no requests of their own (see
/// [`LINK_SITE_CSP`]); any page may read the bytes (CORS),
/// as anyone holding the link can.
fn blob_link_get(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let result = (|| -> Result<(blob::Meta, Box<dyn Read + Send>, Option<&str>)> {
        let (sha, name) = match req.path.as_slice() {
            [_, sha] => (sha.as_str(), None),
            [_, sha, name] => (sha.as_str(), Some(name.as_str())),
            _ => return Err(HttpError(404, "no such link".into()).into()),
        };
        blob::check_sha(sha).map_err(|e| HttpError(404, e.to_string()))?;
        let (exp, sig) = (
            req.query("exp").unwrap_or(""),
            req.query("sig").unwrap_or(""),
        );
        match st.blobs.verify_link(sha, name, exp, sig, remote::epoch()) {
            Ok(()) => {}
            Err(blob::LinkError::Invalid) => {
                return Err(HttpError(403, "invalid link signature".into()).into())
            }
            Err(blob::LinkError::Expired) => {
                return Err(HttpError(403, "link expired".into()).into())
            }
        }
        match st.blobs.open_blob(sha)? {
            Some((meta, body)) => Ok((meta, body, name)),
            None => Err(HttpError(404, format!("blob {sha} not found")).into()),
        }
    })();
    match result {
        Ok((meta, body, name)) => {
            let file = name.map(file_name_param).unwrap_or_default();
            let status = send_blob(
                w,
                req,
                &meta,
                body,
                &format!(
                    "Content-Disposition: inline{file}\r\nX-Content-Type-Options: nosniff\r\n\
                     Content-Security-Policy: {}\r\n",
                    if st.hosts.is_some() {
                        // The dashboard reads previews through a redirect,
                        // so with an opaque `Origin: null`.
                        format!("{LINK_SITE_CSP}\r\nAccess-Control-Allow-Origin: *")
                    } else {
                        "sandbox".to_string()
                    }
                ),
            )?;
            observe(status);
            Ok(())
        }
        Err(e) => {
            let r = blob_error(&e);
            observe(r.status);
            if req.method == "HEAD" {
                write_head(
                    w,
                    r.status,
                    "application/json",
                    Some(r.body.len()),
                    None,
                    "",
                )?;
                return Ok(w.flush()?);
            }
            Ok(write_response(w, &r, None)?)
        }
    }
}

/// The blob site's policy: scripts run in an opaque-origin sandbox (no
/// `allow-same-origin`). The page may load scripts, styles, fonts and images
/// over https (CDNs, web fonts) and audio or video from the blob site itself
/// (`media-src 'self'`: a video link opens as a media document that loads its
/// own URL), but may not make requests of its own (fetch, XHR, WebSocket,
/// form posts).
const LINK_SITE_CSP: &str = "sandbox allow-scripts; default-src 'none'; \
     script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; \
     font-src https: data:; img-src https: data:; media-src 'self'; \
     connect-src 'none'; form-action 'none'";

/// Request problems carry an [`HttpError`]; any other blob error is the
/// store's (disk, S3), so a 500.
fn blob_error(e: &anyhow::Error) -> Response {
    let mut r = error_response(e);
    if e.downcast_ref::<HttpError>().is_none() {
        r.status = 500;
    }
    r
}

/// `GET /api/bots/<name>/tg/file/<msg>[/<n>]`: streams an inbound attachment
/// through the server (nothing is stored). The file name is in
/// `X-Axe-File-Name`, percent-encoded.
fn tg_file(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let result = (|| -> Result<(String, String, Vec<u8>)> {
        let gw = st
            .telegram
            .as_ref()
            .ok_or_else(|| HttpError(409, "telegram is not configured".into()))?;
        if req.path.len() > 7 {
            return Err(HttpError(404, "no such file route".into()).into());
        }
        let msg = task_id(&req.path[5])?;
        let n = req
            .path
            .get(6)
            .map(|n| n.parse::<usize>())
            .transpose()
            .map_err(|_| HttpError(400, "invalid attachment index".into()))?;
        gw.file(st, &req.path[2], msg, n)
    })();
    match result {
        Ok((name, mime, bytes)) => {
            observe(200);
            let mime = if mime
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "/+.-".contains(c))
            {
                mime
            } else {
                "application/octet-stream".into()
            };
            write_head(
                w,
                200,
                &mime,
                Some(bytes.len()),
                None,
                &format!("X-Axe-File-Name: {}\r\n", channel::pct_encode(&name)),
            )?;
            let len = bytes.len() as u64;
            w.tail(Tail::new(Box::new(std::io::Cursor::new(bytes)), 0, len));
            Ok(w.flush()?)
        }
        Err(e) => {
            let r = error_response(&e);
            observe(r.status);
            Ok(write_response(w, &r, None)?)
        }
    }
}

/// `GET /api/bots/<bot>/wakes/<wake>/voice`.
fn is_wake_voice(path: &[String]) -> bool {
    path.len() == 6
        && path[0] == "api"
        && path[1] == "bots"
        && path[3] == "wakes"
        && path[5] == "voice"
}

/// `GET /api/bots/<bot>/wakes/<wake>/voice`: streams a voice input's audio
/// whatever its channel (`voice::audio`): a Telegram voice note through the
/// gateway (as `tg/file`), an `axe_chat` audio attachment from the blob
/// store. Nothing is stored.
fn wake_voice(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let result = (|| -> Result<(String, Vec<u8>)> {
        let wake = task_id(&req.path[4])?;
        let audio = reading(|| axe_core::voice::audio(&st.conn(), &req.path[2], wake))
            .map_err(|e| HttpError(404, format!("{e:#}")))?;
        match audio {
            axe_core::voice::Audio::Telegram { message } => {
                let gw = st
                    .telegram
                    .as_ref()
                    .ok_or_else(|| HttpError(409, "telegram is not configured".into()))?;
                let (_, mime, bytes) = gw.file(st, &req.path[2], message, None)?;
                Ok((mime, bytes))
            }
            axe_core::voice::Audio::Blob { sha256, mime } => {
                let (_, mut r) = st
                    .blobs
                    .open_blob(&sha256)?
                    .ok_or_else(|| HttpError(404, format!("blob {sha256} is gone")))?;
                let mut bytes = Vec::new();
                std::io::Read::take(&mut r, axe_core::transcribe::MAX_AUDIO_BYTES as u64 + 1)
                    .read_to_end(&mut bytes)?;
                if bytes.len() > axe_core::transcribe::MAX_AUDIO_BYTES {
                    return Err(HttpError(413, "the audio is too large".into()).into());
                }
                Ok((mime, bytes))
            }
        }
    })();
    match result {
        Ok((mime, bytes)) => {
            observe(200);
            let mime = if mime
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "/+.-".contains(c))
            {
                mime
            } else {
                "application/octet-stream".into()
            };
            write_head(w, 200, &mime, Some(bytes.len()), None, "")?;
            let len = bytes.len() as u64;
            w.tail(Tail::new(Box::new(std::io::Cursor::new(bytes)), 0, len));
            Ok(w.flush()?)
        }
        Err(e) => {
            let r = error_response(&e);
            observe(r.status);
            Ok(write_response(w, &r, None)?)
        }
    }
}

/// Days `GET /api/store/stats` counts as recent.
const STORE_RECENT_DAYS: i64 = 7;
/// Content types `GET /api/store/stats` names; the rest are summed.
const STORE_TOP_TYPES: usize = 4;

/// `GET /api/store/stats`: blob totals, recent and by content type, blobs no
/// task links, and the doc count (`docs` is null when the doc store is off).
fn store_stats(st: &State) -> Result<Response> {
    let refs = st.refs.index(Some(&st.docs), || st.conn())?;
    let since = time::OffsetDateTime::now_utc() - time::Duration::days(STORE_RECENT_DAYS);
    let stats = blob::stats(&st.blobs.list()?, since, STORE_TOP_TYPES, |sha| {
        refs.contains_key(sha)
    })?;
    let mut v = serde_json::to_value(&stats)?;
    v["recent_days"] = STORE_RECENT_DAYS.into();
    let mut t = blob::Tally::default();
    for d in st.docs.list(None)? {
        t.add(d.size);
    }
    v["docs"] = serde_json::to_value(t)?;
    ok(200, &v)
}

/// A doc reply with its share link (`url`, the full page,
/// [`Links::doc`]) when the control plane is on (`[server] domain`).
fn doc_url(st: &State, mut v: serde_json::Value, path: &str) -> serde_json::Value {
    if let Some(url) = st.links().doc(path) {
        v["url"] = url.into();
    }
    v
}

/// `/api/docs` routes (the token was checked: doc reads are private too).
fn doc_route(st: &State, req: &Request, path: &[&str]) -> Result<Response> {
    if path.get(2) == Some(&"comments") {
        return doc_comment_route(st, req, path);
    }
    let docs = &st.docs;
    let need = |k: &str| {
        req.query(k)
            .ok_or_else(|| anyhow::Error::from(HttpError(400, format!("{k} is required"))))
    };
    match (req.method.as_str(), path) {
        ("GET", ["api", "docs"]) => ok(200, &docs.list(req.query("prefix"))?),
        ("GET", ["api", "docs", "file"]) => {
            let got = docs.get(need("path")?, req.query("version"))?;
            ok(200, &doc_url(st, serde_json::to_value(&got)?, &got.path))
        }
        ("GET", ["api", "docs", "log"]) => ok(200, &docs.log(need("path")?)?),
        ("GET", ["api", "docs", "diff"]) => ok(
            200,
            &docs.diff(need("path")?, req.query("from"), req.query("to"))?,
        ),
        ("GET", ["api", "docs", "attachments"]) => {
            let scope = req.query("scope").map(doc::Scope::parse).transpose()?;
            ok(200, &docs.attachments(scope.as_ref())?)
        }
        ("POST", ["api", "docs"]) => {
            #[derive(Deserialize)]
            struct Put {
                path: String,
                content: Option<String>,
                files: Option<Vec<doc::File>>,
                /// The version this write edits; "" creates only.
                base: Option<String>,
                #[serde(default)]
                message: String,
                #[serde(flatten)]
                who: Who,
            }
            let b: Put = req.json()?;
            let body = match (b.content, b.files) {
                (Some(c), None) => doc::Body::Doc(c),
                (None, Some(f)) => doc::Body::Folder(f),
                _ => {
                    return Err(
                        HttpError(400, "give exactly one of content or files".into()).into(),
                    )
                }
            };
            let actor = b.who.actor().name;
            let w = docs.put(&b.path, &body, b.base.as_deref(), &actor, &b.message)?;
            if w.changed {
                reconcile_comments(st, &w.path);
            }
            ok(
                if w.changed { 201 } else { 200 },
                &doc_url(st, serde_json::to_value(&w)?, &w.path),
            )
        }
        ("POST", ["api", "docs", verb @ ("attach" | "detach")]) => {
            #[derive(Deserialize)]
            struct Attach {
                path: String,
                scope: String,
                #[serde(flatten)]
                who: Who,
            }
            let b: Attach = req.json()?;
            let scope = doc::Scope::parse(&b.scope)?;
            let actor = b.who.actor().name;
            ok(
                200,
                &docs.attach(&b.path, &scope, *verb == "attach", &actor)?,
            )
        }
        ("POST", ["api", "docs", "rm"]) => {
            #[derive(Deserialize)]
            struct Rm {
                path: String,
                /// Also detach it (and paths under it) from every scope.
                #[serde(default)]
                detach: bool,
                #[serde(flatten)]
                who: Who,
            }
            let b: Rm = req.json()?;
            let actor = b.who.actor().name;
            ok(200, &docs.remove(&b.path, b.detach, &actor)?)
        }
        _ => Err(HttpError(404, "no such doc route".into()).into()),
    }
}

/// A Markdown doc's text at `version` (default current) for placing
/// comments, with the version it is. `None`: not Markdown (its comments are
/// general and need no text), a folder, or a removed doc (when no version
/// is asked for: its comments still list, unplaced).
fn comment_text(
    st: &State,
    path: &str,
    version: Option<&str>,
) -> Result<Option<(String, doc_comment::DocText)>> {
    let got = match st.docs.get(path, version) {
        Ok(g) => g,
        Err(_) if version.is_none() => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(got.content.map(|c| {
        let text = if doc_comment::is_markdown(path) {
            doc_comment::doc_text(&c)
        } else {
            doc_comment::DocText::default()
        };
        (got.version.clone(), text)
    }))
}

/// After a doc write: comments whose anchor is gone become stale (and open
/// again when it returns). A failure is logged; it never fails the write.
fn reconcile_comments(st: &State, path: &str) {
    if !doc_comment::is_markdown(path) {
        return;
    }
    let r = comment_text(st, path, None).and_then(|t| match t {
        Some((v, text)) => doc_comment::reconcile(&st.conn(), path, &v, &text).map(|_| ()),
        None => Ok(()),
    });
    if let Err(e) = r {
        axe_core::warn!("axe server: doc comments of {path}: {e:#}");
    }
}

/// The principal a comment write or a portal wake records: the owner for
/// a portal session (no credential, a session cookie), else the body's
/// actor under the request's credential ([`Who::actor`]).
fn author(st: &State, req: &Request, who: Who) -> Actor {
    if matches!(req.auth(st).cred, access::Cred::None) && session(st, req).is_some() {
        Actor::new(iam::OWNER)
    } else {
        who.actor()
    }
}

/// `/api/docs/comments` routes (store doc
/// harvis/docs/decisions/axe-doc-comments.md): list a doc's comments, each
/// placed in the version asked for (default current), show one, create one
/// (line and section on Markdown only), reply, resolve, reopen and remove
/// (`rm`: a comment with its thread, or one reply). The doc permission
/// covers them all (`doc.rw`); each entry records its author, and only its
/// author or the owner removes it. Reads never write.
fn doc_comment_route(st: &State, req: &Request, path: &[&str]) -> Result<Response> {
    #[derive(Deserialize)]
    struct Note {
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let id_of = |s: &str| -> Result<i64> {
        s.parse()
            .map_err(|_| HttpError(400, format!("invalid comment id {s:?}")).into())
    };
    let place = |c: &mut doc_comment::Comment, at: &Option<(String, doc_comment::DocText)>| {
        if let Some((v, text)) = at {
            let mut p = doc_comment::locate(c.kind, &c.anchor, text);
            p.version = v.clone();
            c.placement = Some(p);
        }
    };
    match (req.method.as_str(), path) {
        ("GET", ["api", "docs", "comments"]) => {
            let doc_path = req
                .query("path")
                .ok_or_else(|| anyhow::Error::from(HttpError(400, "path is required".into())))?;
            let doc_path = doc::check_path(doc_path)?;
            let filter = doc_comment::Filter::parse(req.query("state").unwrap_or("all"))?;
            let version = req.query("version").filter(|v| !v.is_empty());
            let at = comment_text(st, &doc_path, version)?;
            let mut list = doc_comment::list(&st.conn(), &doc_path, filter)?;
            list.iter_mut().for_each(|c| place(c, &at));
            // An older version asked for: each comment's place in the
            // latest too, for the old page's links to it.
            let mut latest = None;
            if version.is_some() {
                let now = comment_text(st, &doc_path, None)?;
                if let (Some((v, text)), Some((shown, _))) = (&now, &at) {
                    if v != shown {
                        for c in &mut list {
                            let mut p = doc_comment::locate(c.kind, &c.anchor, text);
                            p.version = v.clone();
                            c.latest = Some(p);
                        }
                        latest = Some(v.clone());
                    }
                }
            }
            ok(
                200,
                &json!({
                    "path": doc_path,
                    "version": at.as_ref().map(|(v, _)| v.clone()),
                    "latest": latest,
                    "comments": list,
                }),
            )
        }
        ("GET", ["api", "docs", "comments", id]) => {
            let mut c = doc_comment::get(&st.conn(), id_of(id)?)?;
            let at = comment_text(st, &c.path, None)?;
            place(&mut c, &at);
            ok(200, &c)
        }
        ("POST", ["api", "docs", "comments"]) => {
            #[derive(Deserialize)]
            struct Create {
                path: String,
                /// The version the comment is left on (default current).
                version: Option<String>,
                kind: doc_comment::Kind,
                #[serde(default)]
                anchor: doc_comment::Anchor,
                body: String,
                #[serde(flatten)]
                who: Who,
            }
            let b: Create = req.json()?;
            let actor = author(st, req, b.who);
            let doc_path = doc::check_path(&b.path)?;
            let got = st.docs.get(&doc_path, b.version.as_deref())?;
            if got.kind != "doc" {
                return Err(
                    HttpError(400, "comments are on a single doc, not a folder".into()).into(),
                );
            }
            let new = doc_comment::New {
                path: doc_path,
                version: got.version,
                kind: b.kind,
                anchor: b.anchor,
                body: b.body,
            };
            let mut c = doc_comment::create(&st.conn(), &actor, &new)?;
            let at = comment_text(st, &c.path, None)?;
            place(&mut c, &at);
            ok(201, &c)
        }
        ("POST", ["api", "docs", "comments", id, verb @ ("reply" | "resolve" | "reopen")]) => {
            let id = id_of(id)?;
            let b: Note = req.json()?;
            let text = b.body.or(b.note);
            let actor = author(st, req, b.who);
            let mut c = {
                let conn = st.conn();
                match *verb {
                    "reply" => {
                        doc_comment::reply(&conn, &actor, id, text.as_deref().unwrap_or(""))?
                    }
                    "resolve" => doc_comment::resolve(&conn, &actor, id, text.as_deref())?,
                    _ => doc_comment::reopen(&conn, &actor, id, text.as_deref())?,
                }
            };
            let at = comment_text(st, &c.path, None)?;
            place(&mut c, &at);
            ok(200, &c)
        }
        ("POST", ["api", "docs", "comments", id, "rm"]) => {
            #[derive(Deserialize)]
            struct Rm {
                /// Remove only this reply of the thread.
                reply: Option<i64>,
                #[serde(flatten)]
                who: Who,
            }
            let id = id_of(id)?;
            let b: Rm = req.json()?;
            let actor = author(st, req, b.who);
            let owner = comment_owner(st, req);
            let conn = st.conn();
            let c = doc_comment::get(&conn, id)?;
            let deny = |what: &str| -> anyhow::Error {
                HttpError(
                    403,
                    format!(
                        "{} may not remove {what}: only its author or the owner",
                        actor.name
                    ),
                )
                .into()
            };
            match b.reply {
                Some(r) => {
                    let entry = c.replies.iter().find(|x| x.id == r);
                    if !owner && entry.is_some_and(|x| x.author != actor.name) {
                        return Err(deny(&format!("reply {r} of doc comment {id}")));
                    }
                    let mut c = doc_comment::remove_reply(&conn, id, r)?;
                    drop(conn);
                    let at = comment_text(st, &c.path, None)?;
                    place(&mut c, &at);
                    ok(200, &c)
                }
                None => {
                    // The thread goes with its root: an author who is not
                    // the owner removes only a thread nobody else wrote in.
                    if !owner
                        && (c.author != actor.name
                            || c.replies.iter().any(|x| {
                                x.author != actor.name
                                    && !matches!(x.kind.as_str(), "stale" | "unstale")
                            }))
                    {
                        return Err(deny(&format!("doc comment {id}")));
                    }
                    let c = doc_comment::remove(&conn, id)?;
                    ok(
                        200,
                        &json!({"removed": c.id, "path": c.path, "replies": c.replies.len()}),
                    )
                }
            }
        }
        _ => Err(HttpError(404, "no such doc comment route".into()).into()),
    }
}

/// Whether a comment removal is the owner's: a portal session, an owner
/// API key, or an open server (which lets everything through).
fn comment_owner(st: &State, req: &Request) -> bool {
    bearer_owner(st, req).is_some()
        || (matches!(req.auth(st).cred, access::Cred::None) && session(st, req).is_some())
}

/// Actor fields every write carries.
#[derive(Deserialize)]
struct Who {
    actor: Option<String>,
    session: Option<String>,
}

impl Who {
    /// The writer: the body's actor under the request's credential
    /// (`access::actor_name`: a `tokens` credential's principal).
    fn actor(self) -> Actor {
        Actor {
            name: access::actor_name(self.actor),
            session: self.session.filter(|s| !s.is_empty()),
        }
    }
}

/// A body's `use` entries, parsed as `--use` takes them and checked to save.
fn uses_of(entries: Option<&[String]>) -> Result<Option<Vec<crate::rule::Use>>> {
    entries.map(crate::rule::checked_uses).transpose()
}

#[derive(Deserialize)]
struct AddBody {
    agent: Option<String>,
    title: String,
    #[serde(default)]
    detail: String,
    state: Option<String>,
    /// Prerequisite task ids, created atomically with the task.
    #[serde(default)]
    blocked_by: Vec<i64>,
    workload: Option<String>,
    /// Goal name to link the task to.
    goal: Option<String>,
    owner: Option<String>,
    /// The run workspace's repos; omitted, null or empty: none.
    repos: Option<Vec<String>>,
    #[serde(default)]
    labels: Vec<String>,
    /// The task's `use` list (`HARNESS[:MODEL[:EFFORT]]` entries), the most
    /// specific input of the rule resolver.
    #[serde(rename = "use")]
    uses: Option<Vec<String>>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct RuntimeAddBody {
    harness: String,
    /// A bot with no runtime yet gets this one as its primary.
    bot: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct RuntimeLoginBody {
    method: String,
    /// A provider-table row (`provider.rs`): the login is its API key.
    #[serde(default)]
    provider: Option<String>,
    /// The bot that sends the owner the sealed form or the device code
    /// (`via` telegram, the default).
    #[serde(default)]
    bot: Option<String>,
    /// `web`: the response carries the form link and the device link and
    /// code, and nothing goes to Telegram (the portal, task 2993).
    #[serde(default)]
    via: Option<String>,
}

#[derive(Deserialize)]
struct HoldBody {
    until: String,
    reason: Option<String>,
    /// Allows a hold past `admission::HOLD_MAX` (needs a reason).
    #[serde(default)]
    long: bool,
    /// The task whose session sets the hold; told when it lapses.
    #[serde(default)]
    task: Option<i64>,
    #[serde(flatten)]
    who: Who,
}

/// A stretch of time task admission has been paused or held, as the server
/// sees the node's reports.
struct PauseEpisode {
    since: Instant,
    /// RFC3339 start; keys the episode's bot wakes.
    since_at: String,
    /// When owning bots were last looked up (at most every `PAUSE_RECHECK`).
    checked: Option<Instant>,
}

/// How often a long pause looks for newly ready bot-owned tasks.
const PAUSE_RECHECK: std::time::Duration = std::time::Duration::from_secs(30);

/// Why node `view`'s runtimes hold its work: it has runtimes and none is
/// healthy (each limited by its quota, needing a login, degraded or not
/// installed). `None`: one can run.
fn runtimes_down(view: &serde_json::Value) -> Option<String> {
    let rts = view["runtimes"].as_array()?;
    let live: Vec<&serde_json::Value> = rts.iter().filter(|r| r["state"] != "disabled").collect();
    if live.is_empty() || live.iter().any(|r| r["healthy"] == true) {
        return None;
    }
    let states: Vec<String> = live
        .iter()
        .map(|r| {
            format!(
                "{} {}",
                r["name"].as_str().unwrap_or("?"),
                r["state"].as_str().unwrap_or("unhealthy")
            )
        })
        .collect();
    Some(format!("no healthy runtime ({})", states.join(", ")))
}

/// Tracks node `node`'s pause episode from its latest admission report
/// (admission paused, or no healthy runtime); once it has lasted
/// `pause_wake_seconds`, wakes the owning bot of each ready pending task
/// bound to that node once for the episode (a keyed wake), naming the
/// node and the cause.
fn watch_pause(st: &State, node: &str) -> Result<()> {
    let view = {
        let report = st.admission.lock().unwrap_or_else(|e| e.into_inner());
        admission::reported(report.get(node))
    };
    // A node that just started has no CPU window yet ("node restarting"): it
    // is not a pressure pause, so it neither starts nor continues an episode
    // (a drain's episode ends there instead of waking with the warm-up text).
    let admission_paused = view["admitting"] == false && view["restarting"] != true;
    let runtimes = runtimes_down(&view);
    let paused = admission_paused || runtimes.is_some();
    let due = {
        let mut p = st.pause.lock().unwrap_or_else(|e| e.into_inner());
        if !paused {
            p.remove(node);
            return Ok(());
        }
        let e = p.entry(node.to_string()).or_insert_with(|| PauseEpisode {
            since: Instant::now(),
            since_at: db::now(),
            checked: None,
        });
        let after = std::time::Duration::from_secs(st.cfg.server.pause_wake_seconds);
        let fresh = e.checked.is_none_or(|c| c.elapsed() >= PAUSE_RECHECK);
        if e.since.elapsed() < after || !fresh {
            return Ok(());
        }
        e.checked = Some(Instant::now());
        (e.since_at.clone(), e.since.elapsed().as_secs())
    };
    let (since_at, secs) = due;
    let cause = match (admission_paused, runtimes) {
        (true, Some(r)) => format!("{}; {r}", view["reason"].as_str().unwrap_or("unknown")),
        (true, None) => view["reason"].as_str().unwrap_or("unknown").to_string(),
        (false, Some(r)) => r,
        (false, None) => "unknown".into(),
    };
    let principal = node_bind::of_dispatcher(node);
    let mut by_bot: std::collections::BTreeMap<String, Vec<i64>> = Default::default();
    {
        let conn = st.conn();
        for (bot, id) in db::ready_bot_owned(&conn)? {
            if node_bind::bot_node(&conn, &bot)? == principal {
                by_bot.entry(bot).or_default().push(id);
            }
        }
    }
    if by_bot.is_empty() {
        return Ok(());
    }
    let key = format!("admission-pause:{node}:{since_at}");
    let mut woke = false;
    for (bot, ids) in by_bot {
        let mut conn = st.conn();
        if bot::has_wake(&conn, &bot, &key).unwrap_or(true) {
            continue;
        }
        let note = format!(
            "Task admission paused for {} min on node {node} (since {since_at}): {cause}. Your ready tasks are not starting: {}. They start by themselves when it clears; act only if one cannot wait. One wake per pause.",
            secs / 60,
            db::ids(&ids)
        );
        let now = remote::epoch();
        match bot::add_wake(
            &mut conn,
            &Actor::new("server"),
            &bot,
            now,
            &note,
            Some(&key),
            now,
        ) {
            Ok(_) => woke = true,
            Err(e) => axe_core::warn!("axe server: pause wake for {bot}: {e:#}"),
        }
    }
    if woke {
        st.changes.bump(&Topics::all());
    }
    Ok(())
}

#[derive(Deserialize)]
struct LapsedBody {
    hold: admission::Hold,
    #[serde(default)]
    live_tasks: u64,
}

/// Tells a lapsed hold's holder: a note on its task (a waiting task is woken
/// to read it) and a wake for its bot (keyed by the hold's start and end, so
/// a repeated report wakes it once). The node reports each lapse once.
fn hold_lapsed(st: &State, b: LapsedBody) -> Result<serde_json::Value> {
    let h = &b.hold;
    let note = admission::lapse_note(h, b.live_tasks);
    axe_core::info!("axe server: {note}");
    let key = format!(
        "admission-lapsed:{}:{}",
        h.set_at.as_deref().unwrap_or(""),
        h.until
    );
    let actor = Actor::new("dispatcher");
    let mut told = Vec::new();
    // A holder that is gone is logged, never an error: the node reports once.
    if let Some(id) = h.task {
        let tell = || -> Result<()> {
            let mut conn = st.conn();
            let t = db::get_task(&conn, id)?;
            if t.state == "pending" && t.not_before.is_some() {
                // A timed wait (the holder waiting for its drain) wakes now.
                let c = Changes {
                    state: Some("pending".into()),
                    note: Some(note.clone()),
                    not_before: Some("2000-01-01T00:00:00Z".into()),
                    ..Default::default()
                };
                db::set_task(&mut conn, &actor, id, &c)?;
            } else {
                db::append(&mut conn, &actor, id, "note", &note)?;
            }
            Ok(())
        };
        match tell() {
            Ok(()) => told.push(format!("task {id}")),
            Err(e) => axe_core::warn!("axe server: lapsed hold: task {id}: {e:#}"),
        }
    }
    if let Some(bot) = h.set_by.as_deref().and_then(|a| a.strip_prefix("bot:")) {
        let now = remote::epoch();
        match bot::add_wake(&mut st.conn(), &actor, bot, now, &note, Some(&key), now) {
            Ok(_) => told.push(format!("bot:{bot}")),
            Err(e) => axe_core::warn!("axe server: lapsed hold: bot {bot}: {e:#}"),
        }
    }
    st.changes.bump(&Topics::all());
    Ok(json!({"ok": true, "told": told}))
}

#[derive(Deserialize)]
struct WaitBody {
    #[serde(default)]
    on: Vec<i64>,
    until: Option<String>,
    #[serde(default)]
    note: String,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct EscalateBody {
    blocked: String,
    resolver: String,
    resume: String,
    class: String,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct DepsBody {
    #[serde(default)]
    add: Vec<i64>,
    #[serde(default)]
    remove: Vec<i64>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct PatchBody {
    #[serde(default)]
    reset_runs: bool,
    state: Option<String>,
    title: Option<String>,
    detail: Option<String>,
    note: Option<String>,
    not_before: Option<String>,
    escalation_class: Option<String>,
    goal: Option<String>,
    /// New owner, or "none" to clear it.
    owner: Option<String>,
    /// Replaces the repo list.
    repos: Option<Vec<String>>,
    #[serde(default)]
    add_labels: Vec<String>,
    #[serde(default)]
    remove_labels: Vec<String>,
    /// Replaces the task's `use` list (`HARNESS[:MODEL[:EFFORT]]` entries);
    /// `[]` clears it.
    #[serde(rename = "use")]
    uses: Option<Vec<String>>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ClassifyBody {
    escalation: Option<String>,
    episode: Option<i64>,
    workload: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ProtectBody {
    #[serde(default)]
    clear: bool,
    note: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct NoteBody {
    body: String,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ArtifactBody {
    value: String,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ApproveBody {
    sha: String,
    scope: String,
    note: Option<String>,
    approval_ref: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct ClaimBody {
    by: String,
    #[serde(flatten)]
    who: Who,
}

fn task_id(s: &str) -> Result<i64> {
    s.parse()
        .map_err(|_| HttpError(400, format!("invalid task id {s:?}")).into())
}

fn route(st: &State, req: &Request) -> Result<Response> {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    // Node-wide jobs and reports (runtimes, admission, the node's own
    // views) go to the node `?node=` names (`--node`), else the default.
    let node = match path.as_slice() {
        ["api", "runtimes" | "runtime-config" | "admission" | "node" | "setup", ..]
        | ["api", "forms"] => req
            .query("node")
            .filter(|n| !n.is_empty())
            .map(node_bind::name)
            .transpose()
            .map_err(|e| HttpError(400, format!("{e:#}")))?,
        _ => None,
    };
    node_link::with_target(node, || route_in(st, req, &path))
}

fn route_in(st: &State, req: &Request, path: &[&str]) -> Result<Response> {
    let path = path.to_vec();
    if matches!(
        path.as_slice(),
        ["api", "nodes", ..] | ["api", "node", "identity"]
    ) {
        if let Some(r) = nodes_api::route(st, req, &path)? {
            return Ok(r);
        }
    }
    // The nouns the service layer serves (`axe_service::OPS`).
    if let Some((op, params)) = axe_service::route(&req.method, &path) {
        return service_call(st, req, op, params);
    }
    if let Some(r) = service_route(st, req, &path)? {
        return Ok(r);
    }
    if let Some(r) = tunnel_route(st, req, &path)? {
        return Ok(r);
    }
    if let Some(r) = channel_api::route(st, req, &path)? {
        return Ok(r);
    }
    if let Some(r) = chat_api::route(st, req, &path)? {
        return Ok(r);
    }
    if let Some(r) = notify_api::route(st, req, &path)? {
        return Ok(r);
    }
    if path.get(1) == Some(&"tokens") && path[0] == "api" {
        if let Some(r) = access::tokens_route(st, req, &path)? {
            return Ok(r);
        }
    }
    if let Some(r) = access::iam_route(st, req, &path)? {
        return Ok(r);
    }
    if matches!(path.get(1), Some(&("bots" | "bot-runs" | "bot-wakes"))) && path[0] == "api" {
        if let Some(r) = bot_route(st, req, &path)? {
            return Ok(r);
        }
    }
    if path.get(1) == Some(&"docs") && path[0] == "api" {
        return doc_route(st, req, &path);
    }
    if req.method == "GET" && path == ["api", "store", "stats"] {
        return store_stats(st);
    }
    if path.get(1) == Some(&"goals") && path[0] == "api" {
        if let Some(r) = goal_route(st, req, &path)? {
            return Ok(r);
        }
    }
    if path.get(1) == Some(&"forms") && path[0] == "api" {
        return form_route(st, req, &path);
    }
    match (req.method.as_str(), path.as_slice()) {
        ("GET", ["api", "refs"]) => refs_route(st, req),
        ("GET", ["api", "routines"]) => {
            let labels = db::label_filter(req.query("label"))?;
            let mut list = routine::list(&st.conn())?;
            list.retain(|r| r.matches(req.query("owner"), &labels, req.query("repo")));
            ok(200, &list)
        }
        ("GET", ["api", "routines", id]) => ok(200, &routine::get(&st.conn(), task_id(id)?)?),
        ("GET", ["api", "routines", id, kind @ ("history" | "events")]) => {
            let before = req
                .query("before")
                .map(str::parse)
                .transpose()?
                .unwrap_or(i64::MAX);
            let conn = st.conn();
            let rows = if *kind == "history" {
                routine::history(&conn, task_id(id)?, before)?
            } else {
                routine::events(&conn, task_id(id)?, before)?
            };
            ok(200, &rows)
        }
        ("GET", ["api", "tasks", id, "routine"]) => {
            ok(200, &routine::backlink(&st.conn(), task_id(id)?)?)
        }
        ("POST", ["api", "routines"]) | ("PUT", ["api", "routines", _]) => {
            #[derive(Deserialize)]
            struct Save {
                template: serde_json::Value,
                #[serde(flatten)]
                who: Who,
            }
            let b: Save = req.json()?;
            let template = routine::parse_template(b.template)?;
            st.check_agent(|c| c.validate_agent(template.agent.as_deref()))?;
            let id = path.get(2).map(|id| task_id(id)).transpose()?;
            let mut conn = st.conn();
            let id = routine::save(&mut conn, &b.who.actor(), id, &template, routine::now())?;
            ok(200, &routine::get(&conn, id)?)
        }
        (
            "POST",
            ["api", "routines", id, action @ ("pause" | "resume" | "archive" | "trigger")],
        ) => {
            #[derive(Deserialize)]
            struct Action {
                key: Option<String>,
                #[serde(flatten)]
                who: Who,
            }
            let b: Action = req.json()?;
            let mut conn = st.conn();
            let id = task_id(id)?;
            if *action == "trigger" {
                let key = b.key.context("manual trigger requires a retry key")?;
                ok(
                    200,
                    &json!({"task_id":routine::trigger(&mut conn,&b.who.actor(),id,&key)?}),
                )
            } else {
                routine::change(&mut conn, &b.who.actor(), id, action, routine::now())?;
                ok(200, &routine::get(&conn, id)?)
            }
        }
        ("GET", ["healthz"]) => ok(200, &json!({ "ok": true })),
        ("GET", ["api", "version"]) => ok(
            200,
            &version::server_version(st.min_protocol, st.blobs.max_bytes),
        ),
        // The node a request names (`?node=`), else the only or primary one.
        ("GET", ["api", "node"]) => {
            let id = st.report_node();
            let nodes = st.node.lock().unwrap_or_else(|e| e.into_inner());
            ok(200, &id.and_then(|i| nodes.get(&i).cloned()))
        }
        ("POST", ["api", "login-links"]) => {
            #[derive(Deserialize)]
            struct B {
                ttl: Option<i64>,
                /// The page the link lands on after signing in (a path on
                /// this server, e.g. `/bots/cos?tab=board`); `/` without.
                next: Option<String>,
                /// The session's role (`roles/owner` when omitted): a
                /// narrower built-in role scopes what the browser may do.
                role: Option<String>,
            }
            let b: B = req.json()?;
            let next = match b.next.as_deref() {
                None => None,
                Some(n) if crate::login::next_or_root(Some(n)) == n => Some(n),
                Some(_) => {
                    return Err(HttpError(400, "next must be a path on this server".into()).into())
                }
            };
            let ttl = b.ttl.unwrap_or(crate::login::DEFAULT_TTL);
            if !(crate::login::MIN_TTL..=crate::login::MAX_TTL).contains(&ttl) {
                return Err(HttpError(400, "a login link lives 1m to 1h".into()).into());
            }
            // Without `[server] domain` there is no portal address to
            // name: only the path (`url` null), for whoever reaches the
            // server some other way.
            if let Some(r) = b.role.as_deref() {
                if iam::role_perms(r).is_none() {
                    return Err(HttpError(400, format!("unknown role {r:?}")).into());
                }
            }
            let by = request_by(st, req);
            let (path, expires) = login_path(st, ttl, next, b.role.as_deref(), &by)?;
            ok(
                201,
                &json!({"url": st.links().page(&path), "path": path,
                    "expires_at": crate::sealed::format_time(expires)}),
            )
        }
        ("GET", ["api", "tasks"]) => {
            let state = req.query("state");
            if let Some(s) = state {
                db::validate_state(s)?;
            }
            let mut labels = db::label_filter(req.query("label"))?;
            // `project` is the deprecated name of `label`.
            labels.extend(db::label_filter(req.query("project"))?);
            let filter = Filter {
                state,
                include_done: req.flag("all"),
                labels: &labels,
                owner: req.query("owner"),
                repo: req.query("repo"),
            };
            // `fields` picks the portal's shapes (task 3549); without it the
            // full array the CLI and scripts read.
            let fields = req.query("fields");
            let q = req.query("q").filter(|q| !q.is_empty());
            if q.is_some() && fields != Some("id") {
                return Err(HttpError(400, "q needs fields=id".into()).into());
            }
            let since = match req.query("since") {
                None => None,
                Some(s) => {
                    let whole = filter.include_done
                        && state.is_none()
                        && labels.is_empty()
                        && filter.owner.is_none()
                        && filter.repo.is_none();
                    if fields != Some("list") || !whole {
                        return Err(HttpError(
                            400,
                            "since needs fields=list and all=1 with no other filter".into(),
                        )
                        .into());
                    }
                    Some(
                        s.parse::<i64>()
                            .ok()
                            .filter(|n| *n >= 0)
                            .ok_or_else(|| HttpError(400, format!("invalid since: {s}")))?,
                    )
                }
            };
            let shape = match fields {
                None => db::ListShape::Full,
                Some("list") => db::ListShape::Summary,
                Some("id") => {
                    let ids = db::search_task_ids(&st.conn(), &filter, q.unwrap_or(""))?;
                    return ok(200, &ids);
                }
                Some(f) => {
                    return Err(HttpError(400, format!("invalid fields: {f} (list or id)")).into())
                }
            };
            let mut body = Vec::new();
            db::write_task_list(&st.conn(), &filter, shape, since, &mut body)?;
            Ok(Response { status: 200, body })
        }
        ("GET", ["api", "tasks", id]) => ok(200, &db::get_task(&st.conn(), task_id(id)?)?),
        ("GET", ["api", "tasks", id, "events"]) => {
            let conn = st.conn();
            let id = task_id(id)?;
            db::get_task(&conn, id)?;
            ok(200, &db::events(&conn, id)?)
        }
        ("GET", ["api", "stats", "history"]) => ok(200, &db::stats_history(&st.conn())?),
        ("GET", ["api", "stats", "cost"]) => {
            let now = crate::routine::now();
            let bound = |name, default: &str| {
                let s = req.query(name).unwrap_or(default);
                crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))
            };
            let (since, until) = (bound("since", "30d")?, bound("until", "0s")?);
            let step_days = match req.query("step_days") {
                None => None,
                Some(s) => {
                    let days = s
                        .parse::<i64>()
                        .ok()
                        .filter(|d| {
                            *d > 0
                                && (until - since).max(0) / (d * 86_400)
                                    < crate::usage::MAX_SERIES_BUCKETS
                        })
                        .ok_or_else(|| HttpError(400, format!("invalid step_days: {s}")))?;
                    Some(days)
                }
            };
            // Calendar days of the series and the day/week keys; UTC by default.
            let tz = match req.query("tz") {
                None => None,
                Some(s) => Some(
                    s.parse::<chrono_tz::Tz>()
                        .map_err(|_| HttpError(400, format!("invalid tz: {s}")))?,
                ),
            };
            let breakdown = req.query("breakdown");
            if let Some(b) = breakdown.filter(|b| !crate::usage::BREAKDOWNS.contains(b)) {
                return Err(HttpError(400, format!("invalid breakdown: {b}")).into());
            }
            let query = crate::usage::CostQuery {
                // `project` is the deprecated name of `label`.
                label: req.query("label").or_else(|| req.query("project")),
                owner: req.query("owner"),
                source: req.query("source"),
                bot: req.query("bot"),
                routine: req.query("routine"),
                agent: req.query("agent"),
                workload: req.query("workload"),
                goal: req.query("goal"),
                model: req.query("model"),
                breakdown,
                options: req.flag("options"),
                tz,
            };
            ok(
                200,
                &crate::usage::cost_stats(&st.conn(), since, until, step_days, &query)?,
            )
        }
        ("GET", ["api", "stats", "attention"]) => {
            let now = crate::routine::now();
            let bound = |name, default: &str| {
                let s = req.query(name).unwrap_or(default);
                crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))
            };
            let (since, until) = (bound("since", "30d")?, bound("until", "0s")?);
            if since >= until {
                return Err(HttpError(400, "since must be before until".into()).into());
            }
            let step_days = match req.query("step_days") {
                None => None,
                Some(s) => Some(
                    s.parse::<i64>()
                        .ok()
                        .filter(|d| {
                            *d > 0
                                && (until - since) / (d * 86_400) < crate::usage::MAX_SERIES_BUCKETS
                        })
                        .ok_or_else(|| HttpError(400, format!("invalid step_days: {s}")))?,
                ),
            };
            let tz = match req.query("tz") {
                None => None,
                Some(s) => Some(
                    s.parse::<chrono_tz::Tz>()
                        .map_err(|_| HttpError(400, format!("invalid tz: {s}")))?,
                ),
            };
            let query = crate::attention::Query {
                since,
                until,
                step_days,
                tz,
                owner: crate::channels::telegram_owner(&st.conn())?,
                bot: req.query("bot").filter(|b| !b.is_empty()),
                now,
                heatmap_days: match req.query("heatmap_days") {
                    None => None,
                    Some(s) => Some(
                        s.parse::<i64>()
                            .ok()
                            .filter(|d| (1..=crate::attention::MAX_HEATMAP_DAYS).contains(d))
                            .ok_or_else(|| HttpError(400, format!("invalid heatmap_days: {s}")))?,
                    ),
                },
            };
            ok(200, &crate::attention::stats(&st.conn(), &query)?)
        }
        ("GET", ["api", "usage", "catalog"]) => ok(200, &crate::usage::catalog(&st.conn())?),
        ("POST", ["api", "usage", "ingest"]) => {
            #[derive(serde::Deserialize)]
            struct Batch {
                items: Vec<crate::usage::IngestItem>,
            }
            let batch: Batch = req.json()?;
            let changed = crate::usage::ingest(&mut st.conn(), &batch.items)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &serde_json::json!({ "changed": changed }))
        }
        ("GET", ["api", "asks"]) => {
            let now = crate::routine::now();
            let bound = |name, default: &str| {
                let s = req.query(name).unwrap_or(default);
                crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))
            };
            let f = crate::ask::Filter {
                since: bound("since", "7d")?,
                until: asks_until(req, now)?,
                // `project` is the deprecated name of `label`.
                label: req.query("label").or_else(|| req.query("project")),
                bot: req.query("bot"),
                kind: req.query("kind"),
                unrated: req
                    .query("unrated")
                    .is_some_and(|v| v == "true" || v == "1"),
            };
            ok(200, &crate::ask::list(&st.conn(), &f)?)
        }
        ("GET", ["api", "asks", "stats"]) => {
            let now = crate::routine::now();
            let bound = |name, default: &str| {
                let s = req.query(name).unwrap_or(default);
                crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))
            };
            let (since, until) = (bound("since", "28d")?, asks_until(req, now)?);
            if since >= until {
                return Err(HttpError(400, "since must be before until".into()).into());
            }
            ok(
                200,
                &crate::ask::stats(
                    &st.conn(),
                    req.query("label").or_else(|| req.query("project")),
                    since,
                    until,
                )?,
            )
        }
        ("GET", ["api", "asks", "retro"]) => {
            let limit = retro_limit(req.query("limit"))?;
            ok(200, &retro_preview(st, req.query("bot"), limit)?)
        }
        ("GET", ["api", "asks", id]) => ok(
            200,
            &crate::ask::find(&st.conn(), id).map_err(|e| HttpError(404, format!("{e:#}")))?,
        ),
        ("POST", ["api", "asks", id, "rate"]) => {
            #[derive(Deserialize)]
            struct Rate {
                rating: String,
                #[serde(flatten)]
                who: Who,
            }
            let b: Rate = req.json()?;
            let mut conn = st.conn();
            let a = crate::ask::rate(&mut conn, &b.who.actor(), id, &b.rating)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &a)
        }
        ("POST", ["api", "asks", id, "rec"]) => {
            #[derive(Deserialize)]
            struct One {
                rating: String,
                why: Option<String>,
                #[serde(flatten)]
                who: Who,
            }
            let b: One = req.json()?;
            let rec = crate::ask::Rec {
                ask: id.to_string(),
                rating: b.rating,
                why: b.why,
            };
            let mut conn = st.conn();
            let mut a = crate::ask::recommend(&mut conn, &b.who.actor(), &[rec])
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &a.pop())
        }
        ("POST", ["api", "asks", "recs"]) => {
            #[derive(Deserialize)]
            struct Many {
                recs: Vec<crate::ask::Rec>,
                #[serde(flatten)]
                who: Who,
            }
            let b: Many = req.json()?;
            let mut conn = st.conn();
            let a = crate::ask::recommend(&mut conn, &b.who.actor(), &b.recs)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &a)
        }
        // The retro card's accept button: the owner takes the current
        // recommendation of each unrated ask named (`Axe::accept_recs`).
        ("POST", ["api", "asks", "accept"]) => {
            #[derive(Deserialize)]
            struct Accept {
                asks: Vec<String>,
                #[serde(flatten)]
                who: Who,
            }
            let b: Accept = req.json()?;
            let items = crate::ask::recs_of(&st.conn(), &b.asks)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            let n = crate::core::Axe::accept_recs(st, &b.who.actor(), &items)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &serde_json::json!({ "accepted": n }))
        }
        ("GET", ["api", "stats", "flow"]) => {
            let now = crate::routine::now();
            let label = req
                .query("label")
                .or_else(|| req.query("project"))
                .ok_or_else(|| HttpError(400, "label is required".into()))?;
            let bound = |name, default: &str| {
                let s = req.query(name).unwrap_or(default);
                crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))
            };
            let q = crate::flow::Query {
                label,
                since: bound("since", "14d")?,
                until: bound("until", "0s")?,
                workload: req.query("workload"),
                origin: req.query("origin"),
            };
            if let Some(o) = q.origin.filter(|o| !crate::flow::ORIGINS.contains(o)) {
                return Err(HttpError(400, format!("invalid origin: {o}")).into());
            }
            ok(200, &crate::flow::stats(&st.conn(), &q)?)
        }
        ("GET", ["api", "runs"]) => {
            let task = req.query("task").map(task_id).transpose()?;
            let limit = match req.query("limit") {
                Some(l) => l
                    .parse::<i64>()
                    .map_err(|_| HttpError(400, format!("invalid limit {l:?}")))?,
                None => DEFAULT_RUNS_LIMIT,
            };
            let f = RunFilter {
                task,
                live: req.flag("live"),
                limit: limit.clamp(1, MAX_RUNS_LIMIT),
            };
            ok(200, &db::list_runs(&st.conn(), &f)?)
        }
        ("GET", ["api", "runs", id, "log"]) => {
            log_cursor(req)?;
            let (run, reused) = {
                let conn = st.conn();
                let run = db::get_run(&conn, task_id(id)?)?;
                let reused = db::run_log_reused(&conn, &run)?;
                (run, reused)
            };
            if reused {
                return ok(
                    200,
                    &json!({"run": run, "unavailable": "Historical log path was reused by another attempt"}),
                );
            }
            let owner = db::run_owner(&st.conn(), run.id)?;
            relay_log(
                st,
                req,
                owner,
                json!({"kind":"log","run":run.id}),
                serde_json::to_value(run)?,
            )
        }

        ("GET", ["api", "runs", id, "meta"]) => {
            let (mut meta, owner, reused) = {
                let conn = st.conn();
                let id = task_id(id)?;
                let run = db::get_run(&conn, id)?;
                let reused = db::run_log_reused(&conn, &run)?;
                let owner = db::run_owner(&conn, id)?;
                (crate::run_meta::task_run(&conn, id)?, owner, reused)
            };
            meta["files"] = if reused {
                json!({"unavailable":"Historical log path was reused by another attempt"})
            } else {
                relay(
                    st,
                    owner,
                    json!({"kind":"log_meta","run":meta["run"]["id"]}),
                )
            };
            ok(200, &meta)
        }

        ("POST", ["api", "tasks", id, "abort"]) => {
            let b: serde_json::Value = req.json()?;
            let who: Who = req.json()?;
            let run = b["run"].as_i64().context("missing run")?;
            let result = remote::abort(&st.conn(), id.parse()?, run, &who.actor())?;
            ok(
                if result["status"] == "confirmed" {
                    200
                } else {
                    202
                },
                &result,
            )
        }

        ("POST", ["api", "dispatcher", "recovery"]) => {
            let b: serde_json::Value = req.json()?;
            let unresolved = remote::unresolved(&st.conn(), remote::field(&b, "id")?)?;
            ok(200, &json!({"unresolved":unresolved}))
        }
        ("GET", ["api", "dispatcher"]) => {
            let leases = remote::leases(&st.conn())?;
            let connected = node_link::connected(st);
            ok(
                200,
                &json!({"owner": leases.first(), "connected": !connected.is_empty(),
                    "leases": leases, "connected_nodes": connected}),
            )
        }
        ("POST", ["api", "dispatcher", "log-catalog"]) => {
            let b: serde_json::Value = req.json()?;
            let conn = st.conn();
            remote::heartbeat(
                &conn,
                remote::field(&b, "id")?,
                remote::field(&b, "generation")?,
            )?;
            let runs = db::list_runs(
                &conn,
                &RunFilter {
                    limit: i64::MAX,
                    ..Default::default()
                },
            )?;
            let mut result = Vec::new();
            for run in runs {
                let owner = db::run_owner(&conn, run.id)?;
                if run.ended_at.is_some()
                    && owner
                        .as_deref()
                        .is_none_or(|id| Some(id) == b["id"].as_str())
                {
                    result.push(run);
                }
            }
            ok(200, &result)
        }
        ("POST", ["api", "dispatcher", "admission"]) => {
            let b: serde_json::Value = req.json()?;
            remote::heartbeat(
                &st.conn(),
                remote::field(&b, "id")?,
                remote::field(&b, "generation")?,
            )?;
            let runtimes_changed = {
                let id = remote::field(&b, "id")?.to_string();
                let mut a = st.admission.lock().unwrap_or_else(|e| e.into_inner());
                let changed = a
                    .get(&id)
                    .is_none_or(|(old, _)| old["runtimes"] != b["admission"]["runtimes"]);
                a.insert(id, (b["admission"].clone(), Instant::now()));
                changed
            };
            // The report itself is `node` (`write_topics`); runtime cards
            // close on a change of the listed runtimes.
            if runtimes_changed {
                st.changes.bump(&Topics::of([Topic::Runtimes]));
            }
            if let Err(e) = watch_pause(st, remote::field(&b, "id")?) {
                axe_core::warn!("axe server: pause watch: {e:#}");
            }
            // A node sample (`node_metrics.rs`); a bad one never fails the report.
            if b["sample"].is_object() {
                let stored = serde_json::from_value(b["sample"].clone())
                    .map_err(anyhow::Error::from)
                    .and_then(|s| {
                        node_metrics::record(
                            &st.conn(),
                            remote::field(&b, "id")?,
                            remote::epoch(),
                            s,
                            &st.cfg.node_metrics,
                        )
                    });
                if let Err(e) = stored {
                    axe_core::warn!("axe server: node sample: {e:#}");
                }
            }
            // The node's drain rides on the reply (`node_bind::drain_of`),
            // and its speech model (`nodes.stt_model`; null: the default).
            let id = remote::field(&b, "id")?;
            let drain = node_bind::drain_of(&st.conn(), id)?;
            let stt_model = node_bind::stt_model(&st.conn(), id)?;
            ok(
                200,
                &json!({"ok":true, "drain": drain, "stt_model": stt_model}),
            )
        }
        ("POST", ["api", "dispatcher", "adopt-logs"]) => {
            let b: serde_json::Value = req.json()?;
            let conn = st.conn();
            let id = remote::field(&b, "id")?;
            let generation = remote::field(&b, "generation")?;
            remote::heartbeat(&conn, id, generation)?;
            let ids: Vec<i64> = serde_json::from_value(b["runs"].clone())?;
            remote::adopt_logs(&conn, id, generation, &ids)?;
            ok(200, &json!({"ok":true}))
        }
        // A self-upgrade step (`node_watch::Upgrade`): `upgrading`, `failed`
        // (the owner is told once) or `done`. Liveness: a node below
        // `min_protocol` must be able to say it is upgrading.
        ("POST", ["api", "dispatcher", "upgrade"]) => {
            let u: crate::node_watch::Upgrade = req.json()?;
            if !matches!(u.state.as_str(), "upgrading" | "failed" | "done") {
                return Err(HttpError(
                    400,
                    format!(
                        "upgrade state {:?}: want upgrading, failed or done",
                        u.state
                    ),
                )
                .into());
            }
            // The node it is: its body's id (nodes since multi-node
            // phase 1), else its key's, else the default node.
            let id = match req.json::<serde_json::Value>()?["id"].as_str() {
                Some(id) => Some(id.to_string()),
                None => match &req.auth(st).cred {
                    access::Cred::Token { t, .. } => {
                        reading(|| node_bind::key_node(&st.conn(), t.id))?
                            .as_deref()
                            .and_then(node_bind::dispatcher_of)
                            .map(str::to_string)
                    }
                    _ => None,
                }
                .or_else(|| st.report_node()),
            };
            let Some(id) = id else {
                return Err(HttpError(409, "no node to record the upgrade of".into()).into());
            };
            {
                let mut up = st.upgrade.lock().unwrap_or_else(|e| e.into_inner());
                if u.state == "done" {
                    up.remove(&id);
                } else {
                    up.insert(id.clone(), u);
                }
            }
            // The gauge at once; any message goes out on the watch's next
            // tick, never on the node's request.
            let now = remote::epoch() as u64;
            let seen = node_seen(st, &id, now);
            let after = st.cfg.server.node_silent_seconds;
            st.metrics
                .set_node_state(&id, crate::node_watch::state(&seen, now, after));
            ok(200, &json!({"ok": true}))
        }
        ("POST", ["api", "dispatcher", "reconcile"]) => ok(
            200,
            &remote::reconcile_to(
                &st.conn(),
                &req.json::<serde_json::Value>()?,
                &st.chat_sink(),
            )?,
        ),
        ("POST", ["api", "dispatcher", "register"]) => {
            let b: serde_json::Value = req.json()?;
            nodes_api::check_register(st, req, &b)?;
            let mut v = remote::register(&st.conn(), &b)?;
            // The level the node speaks: its body's, else its header's (missing: 0).
            let protocol = b["protocol"].as_u64().unwrap_or_else(|| {
                version::client_protocol(req.headers.get(PROTOCOL_HEADER).map(String::as_str))
                    .unwrap_or(0)
                    .into()
            });
            let id = remote::field(&b, "id")?.to_string();
            // What it says of itself outlives a server restart (`nodes`).
            {
                let said = node_bind::Said {
                    build: Some(b["build"].clone()),
                    protocol: Some(protocol as i64),
                    os: b["os"].as_str().map(String::from),
                    arch: b["arch"].as_str().map(String::from),
                };
                node_bind::record_said(&st.conn(), &id, &said)?;
            }
            v["drain"] = node_bind::drain_of(&st.conn(), &id)?;
            st.node.lock().unwrap_or_else(|e| e.into_inner()).insert(
                id.clone(),
                json!({
                    "id": b["id"],
                    "protocol": protocol,
                    "build": b["build"],
                    "auto_upgrade": b["auto_upgrade"],
                    // It echoes relay request ids: its link is multiplexed.
                    "relay_ids": b["relay_ids"] == true,
                    // Its host name (an older node sends none).
                    "host": b["host"].as_str().filter(|h| !h.is_empty()),
                    "registered_at": db::now(),
                    // Its speech-to-text models (an older node sends none).
                    "stt": b["stt"],
                }),
            );
            // The speech model the server set for it (`nodes.stt_model`).
            v["stt_model"] = json!(node_bind::stt_model(&st.conn(), &id)?);
            // On the build it was upgrading to: that upgrade is over.
            let mut up = st.upgrade.lock().unwrap_or_else(|e| e.into_inner());
            if up.get(&id).is_some_and(|u| {
                u.to.is_some() && u.to.as_deref() == b["build"]["artifact"].as_str()
            }) {
                up.remove(&id);
            }
            drop(up);
            // What the node gates its prompts on, and the build and levels it
            // checks itself against (`bot::ServerInfo`).
            v["server"] = json!({
                "portal_url": st.links().portal(),
                "tunnels": st.tunnels_on,
                "build": version::build(),
                "protocol": PROTOCOL,
                "min_protocol": st.min_protocol,
                "relay_ids": true,
                // Always on; nodes one release older still read it
                // (store doc harvis/docs/decisions/axe-chat-model.md §4.2,
                // step 5). Drop it in the release after.
                "axe_chat": true,
            });
            ok(200, &v)
        }
        ("POST", ["api", "dispatcher", "operation"]) => {
            let start = Instant::now();
            let v = req.json::<serde_json::Value>()?;
            let scope = access::node_scope(st, req, remote::field(&v, "dispatcher")?)?;
            let (result, used) = crate::metrics::with_thread_cpu(|| {
                remote::operation_to(&st.conn(), &v, &scope, &st.chat_sink())
            });
            let op = v["op"].as_str().unwrap_or("");
            st.metrics.observe_op(op, start, used);
            let result = result?;
            // A transcript stored on a chat message shows to its readers.
            if op == "bot_transcript" {
                if let Some(wake) = v["wake"].as_i64() {
                    if let Ok(Some((chat, id))) = axe_core::voice::chat_message_of(&st.conn(), wake)
                    {
                        crate::messaging::EventSink::emit(
                            &st.chat_sink(),
                            crate::messaging::CoreEvent::MessageUpdated { chat, id },
                        );
                    }
                }
            }
            ok(200, &result)
        }
        ("GET", ["api", "overview"]) => {
            let mut v = serde_json::to_value(db::overview(&st.conn())?)?;
            v["admission"] = st.admission();
            v["bots"] = json!(bot::list(&st.conn())?
                .iter()
                .map(bot::summary)
                .collect::<Vec<_>>());
            ok(200, &v)
        }
        ("GET", ["api", "admission"]) => ok(200, &st.admission()),
        // The owner views Telegram's /status, /tasks, ... show (HTML).
        ("GET", ["api", "views", view]) => {
            let text = crate::core::Axe::view(
                st,
                view,
                req.query("bot").unwrap_or(""),
                req.query("arg").unwrap_or(""),
                st.links().portal().as_deref(),
            )?;
            ok(200, &json!({"view": view, "text": text}))
        }
        ("POST", ["api", "admission", "hold"]) => {
            let b: HoldBody = req.json()?;
            let until = db::parse_wake(&b.until)?;
            let at = time::OffsetDateTime::parse(
                &until,
                &time::format_description::well_known::Rfc3339,
            )?;
            let reason = b.reason.filter(|r| !r.trim().is_empty());
            admission::check_window(
                time::OffsetDateTime::now_utc(),
                at,
                b.long,
                reason.as_deref(),
            )?;
            let hold = admission::Hold {
                until,
                reason,
                set_at: Some(db::now()),
                set_by: Some(b.who.actor().name),
                task: b.task,
            };
            ok(
                200,
                &node_admission_job(st, json!({"kind": "admission_hold", "hold": hold}))?,
            )
        }
        ("POST", ["api", "admission", "lapsed"]) => ok(200, &hold_lapsed(st, req.json()?)?),
        ("DELETE", ["api", "admission", "hold"]) => ok(
            200,
            &node_admission_job(st, json!({"kind": "admission_release"}))?,
        ),
        // One node's series: `?node=`, else the primary node.
        ("GET", ["api", "node", "metrics"]) => {
            let node = st.report_node().unwrap_or_default();
            ok(
                200,
                &node_metrics::query(
                    &st.conn(),
                    &node,
                    req.query("range").unwrap_or("1h"),
                    remote::epoch(),
                    &st.cfg.node_metrics,
                )
                .map_err(|e| HttpError(400, format!("{e:#}")))?,
            )
        }
        // The Node view's tunnel charts, on its time grid; 404 like every
        // tunnel route when tunnels are off.
        ("GET", ["api", "node", "tunnels"]) => {
            if st.hosts.is_none() || !st.tunnels_on {
                return Err(HttpError(404, TUNNELS_OFF.into()).into());
            }
            let now = remote::epoch();
            let grid = node_metrics::grid(
                req.query("range").unwrap_or("1h"),
                now,
                &st.cfg.node_metrics,
            )
            .map_err(|e| HttpError(400, format!("{e:#}")))?;
            tunnel_proxy::settle(st);
            // One node's tunnels with `?node=`; all of them without.
            let node = node_link::named();
            ok(
                200,
                &tunnel::stats(&st.conn(), &grid, now, node.as_deref())?,
            )
        }
        ("GET", ["api", "runtimes"]) => ok(200, &runtimes_view(st)),
        ("GET", ["api", "setup"]) => ok(200, &setup_view(st)?),
        ("POST", ["api", "setup", "dismissals"]) => {
            let b: serde_json::Value = req.json()?;
            let id = b["id"]
                .as_str()
                .ok_or_else(|| HttpError(400, "id is required".into()))?;
            st.setup
                .set(id, true)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &setup_view(st)?)
        }
        ("DELETE", ["api", "setup", "dismissals", id]) => {
            st.setup
                .set(id, false)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &setup_view(st)?)
        }
        // What runs where (`routing::Routing`), the data of Telegram's
        // read-only Routing view.
        ("GET", ["api", "routing"]) => {
            use crate::core::Axe as _;
            ok(200, &st.routing()?)
        }
        ("POST", ["api", "runtimes"]) => {
            let b: RuntimeAddBody = req.json()?;
            let actor = writer(st, req, b.who);
            ok(201, &runtime_add(st, &actor, &b.harness, b.bot.as_deref())?)
        }
        ("POST", ["api", "runtimes", name, "login"]) => {
            let b: RuntimeLoginBody = req.json()?;
            let via = match (b.via.as_deref(), b.bot.as_deref()) {
                (Some("web"), _) => LoginVia::Web,
                // From the CLI: the owner gets the sign-in link from the bot.
                (None | Some("telegram"), Some(bot)) => LoginVia::Telegram {
                    bot,
                    tell_owner: true,
                },
                (None | Some("telegram"), None) => return Err(HttpError(
                    400,
                    "name the bot that sends the owner the login (bot), or use \"via\": \"web\""
                        .into(),
                )
                .into()),
                (Some(v), _) => {
                    return Err(HttpError(
                        400,
                        format!("unknown via {v:?} (expected web or telegram)"),
                    )
                    .into())
                }
            };
            let l = runtime_login(st, via, name, &b.method, b.provider.as_deref())?;
            let page = &st.form_page;
            let mut out = json!({"runtime": name, "text": l.text});
            if let LoginVia::Web = via {
                out["via"] = json!("web");
                // The form page link (the spec signed by the node, in its
                // fragment) and the id the sealed reply goes back to.
                out["form"] = l.form.map_or(json!(null), |f| f.view(page));
                out["device"] = l.device.unwrap_or(json!(null));
            }
            ok(200, &out)
        }
        // Checks a runtime's login now (Check on an out-of-credit card).
        ("POST", ["api", "runtimes", name, "check"]) => {
            runtime_job(st, json!({"kind": "runtime_check", "runtime": name}))?;
            ok(200, &json!({"runtime": name, "checking": true}))
        }
        // Clears a limited or degraded runtime now and wakes the tasks held
        // for a healthy runtime (`axe runtimes retry`, /runtimes Retry).
        ("POST", ["api", "runtimes", name, "retry"]) => {
            let (note, woken) = runtime_retry(st, name)?;
            ok(200, &json!({"runtime": name, "note": note, "woken": woken}))
        }
        // The node installs a runtime's (or a harness's) pinned CLI, or
        // upgrades CLIs within their line, in the background (task 2735);
        // `GET /api/runtimes` `clis` shows the outcome.
        ("POST", ["api", "runtimes", target, "install"]) => ok(200, &runtime_install(st, target)?),
        ("POST", ["api", "runtimes", "upgrade"]) => {
            let b: serde_json::Value = req.json()?;
            ok(
                200,
                &runtime_job(
                    st,
                    json!({"kind": "runtime_upgrade", "runtime": b["runtime"].as_str()}),
                )?,
            )
        }
        // `?pending=1`: the portal's Cancel of an add; refused once the
        // runtime's first login passed, so a finished login is kept.
        ("DELETE", ["api", "runtimes", name]) => {
            let note = runtime_remove(st, name, req.query("pending").is_some())?;
            ok(200, &json!({"runtime": name, "note": note}))
        }
        // A runtime turned needs_login or limited: one card to the owner.
        ("POST", ["api", "dispatcher", "runtime-alert"]) => {
            let b: serde_json::Value = req.json()?;
            ok(200, &runtime_alert(st, &b)?)
        }
        ("GET", ["api", "sessions"]) => {
            let (resumable, known) = db::retention_sessions(&st.conn())?;
            ok(200, &json!({"resumable": resumable, "known": known}))
        }
        ("GET", ["api", "sessions", sid]) => match db::find_session(&st.conn(), sid)? {
            Some(s) => ok(200, &s),
            None => Err(HttpError(404, format!("session {sid} not found")).into()),
        },
        ("GET", ["api", "config"]) => {
            let config = serde_json::to_value(&st.cfg)?;
            ok(
                200,
                &json!({
                    "config_path": st.config_path.display().to_string(),
                    "db_path": st.db_path.display().to_string(),
                    "auth": !st.no_auth,
                    "config": config,
                }),
            )
        }
        ("POST", ["api", "labels", name, "rename"]) => {
            #[derive(Deserialize)]
            struct Body {
                to: String,
                why: String,
                owner_ref: Option<String>,
                #[serde(default)]
                dry_run: bool,
                #[serde(flatten)]
                who: Who,
            }
            let b: Body = req.json()?;
            let actor = b.who.actor();
            let renamed = crate::label::rename(
                &mut st.conn(),
                &actor,
                &crate::label::Request {
                    from: name,
                    to: &b.to,
                    why: &b.why,
                    owner_ref: b.owner_ref.as_deref(),
                    dry_run: b.dry_run,
                },
                Some(&st.docs),
            )?;
            // The server config is not the database's: name what still
            // carries the old name for the owner to edit.
            let mut warnings = Vec::new();
            if st.cfg.metrics.labels.iter().any(|p| p == name) {
                warnings.push(format!(
                    "server config [metrics] labels names {name}: change it to {} and restart the server",
                    renamed.to
                ));
            }
            if st
                .cfg
                .rules
                .iter()
                .any(|r| r.matcher.label.as_deref() == Some(name))
            {
                warnings.push(format!(
                    "a server config [[rule]] matches label {name}: change it to {} (and on each node's config)",
                    renamed.to
                ));
            }
            ok(200, &json!({"renamed": renamed, "warnings": warnings}))
        }
        ("POST", ["api", "tasks"]) => {
            let b: AddBody = req.json_folded(None)?;
            st.check_agent(|c| c.validate_agent(b.agent.as_deref()))?;
            let mut conn = st.conn();
            let id = db::add_task_full(
                &mut conn,
                &b.who.actor(),
                &NewTask {
                    agent: b.agent.as_deref(),
                    title: &b.title,
                    detail: &b.detail,
                    state: b.state.as_deref().unwrap_or("pending"),
                },
                &b.blocked_by,
                b.workload.as_deref(),
                b.goal.as_deref(),
                &db::Fields {
                    owner: b.owner,
                    repos: b.repos,
                    labels: b.labels,
                    uses: uses_of(b.uses.as_deref())?,
                },
            )?;
            ok(201, &json!({ "id": id, "task": db::get_task(&conn, id)? }))
        }
        ("PATCH", ["api", "tasks", id]) => {
            let id = task_id(id)?;
            let b: PatchBody = req.json()?;
            let c = Changes {
                reset_runs: b.reset_runs,
                state: b.state,
                title: b.title,
                detail: b.detail,
                note: b.note,
                not_before: b.not_before,
                escalation_class: b.escalation_class,
                goal: b.goal,
                owner: b.owner,
                repos: b.repos,
                add_labels: b.add_labels,
                remove_labels: b.remove_labels,
                uses: match b.uses.as_deref() {
                    Some([]) => Some(Vec::new()),
                    u => uses_of(u)?,
                },
            };
            let mut conn = st.conn();
            let changed = db::set_task(&mut conn, &b.who.actor(), id, &c)?;
            ok(
                200,
                &json!({ "changed": changed, "task": db::get_task(&conn, id)? }),
            )
        }
        ("POST", ["api", "tasks", id, kind @ ("notes" | "artifacts")]) => {
            let id = task_id(id)?;
            let (kind, body, who) = if *kind == "notes" {
                let b: NoteBody = req.json()?;
                ("note", b.body, b.who)
            } else {
                let b: ArtifactBody = req.json()?;
                ("artifact", b.value, b.who)
            };
            let mut conn = st.conn();
            db::append(&mut conn, &who.actor(), id, kind, &body)?;
            ok(201, &json!({ "task": db::get_task(&conn, id)? }))
        }
        ("POST", ["api", "tasks", id, "classify"]) => {
            let id = task_id(id)?;
            let b: ClassifyBody = req.json()?;
            let mut conn = st.conn();
            db::classify(
                &mut conn,
                &b.who.actor(),
                id,
                b.escalation.as_deref(),
                b.workload.as_deref(),
                b.episode,
            )?;
            ok(200, &json!({ "task": db::get_task(&conn, id)? }))
        }
        ("POST", ["api", "tasks", id, "protect"]) => {
            let id = task_id(id)?;
            let b: ProtectBody = req.json()?;
            let result =
                remote::protect(&st.conn(), id, b.clear, b.note.as_deref(), &b.who.actor())?;
            ok(200, &result)
        }
        ("POST", ["api", "tasks", id, "wait"]) => {
            let id = task_id(id)?;
            let b: WaitBody = req.json()?;
            let mut conn = st.conn();
            db::wait(
                &mut conn,
                &b.who.actor(),
                id,
                &b.on,
                b.until.as_deref(),
                &b.note,
            )?;
            ok(200, &json!({ "task": db::get_task(&conn, id)? }))
        }
        ("POST", ["api", "tasks", id, "escalate"]) => {
            let id = task_id(id)?;
            let b: EscalateBody = req.json()?;
            let mut conn = st.conn();
            let changed = db::escalate(
                &mut conn,
                &b.who.actor(),
                id,
                &b.blocked,
                &b.resolver,
                &b.resume,
                &b.class,
            )?;
            ok(
                200,
                &json!({ "changed": changed, "task": db::get_task(&conn, id)? }),
            )
        }
        ("POST", ["api", "tasks", id, "deps"]) => {
            let id = task_id(id)?;
            let b: DepsBody = req.json()?;
            let mut conn = st.conn();
            let changed = db::edit_deps(&mut conn, &b.who.actor(), id, &b.add, &b.remove)?;
            ok(
                200,
                &json!({ "changed": changed, "task": db::get_task(&conn, id)? }),
            )
        }
        ("POST", ["api", "tasks", id, "approve"]) => {
            let id = task_id(id)?;
            // Who may change the task is the owned-work gate's; the node
            // only runs work and never approves it.
            if access::node_caller(req, st) {
                return Err(HttpError(403, "the node cannot approve a task".into()).into());
            }
            let b: ApproveBody = req.json()?;
            let mut conn = st.conn();
            db::approve(
                &mut conn,
                &b.who.actor(),
                id,
                &b.sha,
                &b.scope,
                b.note.as_deref(),
                b.approval_ref.as_deref(),
            )?;
            ok(200, &json!({ "task": db::get_task(&conn, id)? }))
        }
        ("POST", ["api", "claim"]) => {
            let b: ClaimBody = req.json()?;
            // A node's credential takes only work bound to its node.
            let claimed = if access::node_caller(req, st) {
                let scope = access::node_scope(st, req, "default")?;
                node_bind::claim(&mut st.conn(), &b.who.actor(), &b.by, &scope)?
            } else {
                db::claim(&mut st.conn(), &b.who.actor(), &b.by, None)?
            };
            let task = match claimed {
                Claim::Claimed(t) => Some(t),
                _ => None,
            };
            ok(200, &json!({ "task": task }))
        }
        _ => Err(HttpError(
            404,
            format!("no route for {} /{}", req.method, path.join("/")),
        )
        .into()),
    }
}

/// Log cursor parameters of a run log request: (after, before).
fn log_cursor(req: &Request) -> Result<(Option<u64>, Option<u64>)> {
    if req
        .query
        .keys()
        .any(|k| !["after", "before", "generation"].contains(&k.as_str()))
    {
        return Err(HttpError(400, "unsupported log parameter".into()).into());
    }
    let offset = |key| -> Result<Option<u64>> {
        req.query(key)
            .map(|v| {
                v.parse()
                    .map_err(|_| HttpError(400, "invalid log cursor".into()).into())
            })
            .transpose()
    };
    let after = offset("after")?;
    let before = offset("before")?;
    if after.is_some() && before.is_some() {
        return Err(HttpError(400, "choose after or before".into()).into());
    }
    Ok((after, before))
}

/// Asks the owning dispatcher for a page of a run log; `query` names the log
/// (`{"kind":"log"|"bot_log","run":id}`), `run` is echoed in the response.
fn relay_log(
    st: &State,
    req: &Request,
    owner: Option<String>,
    mut query: serde_json::Value,
    run: serde_json::Value,
) -> Result<Response> {
    let (after, before) = log_cursor(req)?;
    query["after"] = json!(after);
    query["before"] = json!(before);
    query["generation"] = json!(req.query("generation"));
    let mut response = relay(st, owner, query);
    response["run"] = run;
    ok(200, &response)
}

/// Asks dispatcher `owner` over its control socket; an unavailable or busy
/// dispatcher answers `{"unavailable", "retryable": true}`.
fn relay(st: &State, owner: Option<String>, query: serde_json::Value) -> serde_json::Value {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let queued = node_link::submit(st, owner.as_deref(), query, move |v| {
        let _ = tx.try_send(v);
    });
    match queued {
        Err(node_link::Refused::Unavailable) => {
            return json!({"unavailable":"Node unavailable","retryable":true})
        }
        Err(node_link::Refused::Busy) => return json!({"unavailable":"Node busy","retryable":true}),
        Ok(()) => {}
    }
    rx.recv_timeout(Duration::from_secs(5))
        .unwrap_or_else(|_| json!({"unavailable":"Node unavailable","retryable":true}))
}

/// Why every tunnel route answers 404 on this server.
const TUNNELS_OFF: &str = "tunnels are not enabled on this server: they need [server] domain \
     (a wildcard host for t-<id> sites) and [tunnels] enabled not set to false";

/// A hand-off code's life: the portal's 302 to the tunnel host follows at once.
const TUNNEL_CODE_TTL: i64 = 60;

/// Access log lines `GET /api/tunnels/<id>` returns unless `?limit=`.
const TUNNEL_REQUESTS_SHOWN: i64 = 20;

/// A tunnel with its URL, as the API returns it.
#[derive(serde::Serialize)]
struct TunnelView {
    #[serde(flatten)]
    tunnel: tunnel::Tunnel,
    url: String,
    /// `<bot>/<service>` for a service's tunnel (`axe service set --tunnel`).
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<String>,
    /// Its use over the last day (lists only).
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<tunnel::Access>,
}

fn tunnel_view(h: &Hosts, t: tunnel::Tunnel) -> TunnelView {
    TunnelView {
        url: format!("{}/", h.tunnel_url(&t.id)),
        tunnel: t,
        service: None,
        access: None,
    }
}

/// The window a tunnel list's access summary covers.
const TUNNEL_ACCESS_WINDOW: i64 = 86_400;

/// Tunnels (`tunnel.rs`): `axe tunnel` verbs. With tunnels off every route
/// is a 404 that says so. `None`: not a tunnel route.
fn tunnel_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    #[derive(Deserialize)]
    struct Add {
        #[serde(flatten)]
        tunnel: tunnel::NewTunnel,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct Extend {
        ttl_seconds: i64,
        #[serde(flatten)]
        who: Who,
    }
    if path.first() != Some(&"api") || path.get(1) != Some(&"tunnels") {
        return Ok(None);
    }
    let Some(h) = st.hosts.as_ref().filter(|_| st.tunnels_on) else {
        return Err(HttpError(404, TUNNELS_OFF.into()).into());
    };
    let now = remote::epoch();
    // Access lines queued by finished requests, before any read of them.
    tunnel_proxy::settle(st);
    tunnel::expire_due(&mut st.conn(), now)?;
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "tunnels"]) => {
            let conn = st.conn();
            let all = tunnel::list(&conn, req.flag("all"))?;
            let services = crate::service::tunnel_services(&conn)?;
            let since = tunnel::at(now - TUNNEL_ACCESS_WINDOW);
            let mut views = Vec::with_capacity(all.len());
            for t in all {
                let mut v = tunnel_view(h, t);
                v.access = Some(tunnel::access(&conn, &v.tunnel.id, &since)?);
                v.service = services.get(&v.tunnel.id).cloned();
                views.push(v);
            }
            ok(200, &views)
        }
        ("POST", ["api", "tunnels"]) => {
            let b: Add = req.json()?;
            // The node that binds the target: its owner's (a bot's, or a
            // task's owner bot's).
            let owner = b.tunnel.owner.as_str();
            let work = {
                let conn = st.conn();
                match owner.strip_prefix("task:").map(str::parse::<i64>) {
                    Some(Ok(t)) => crate::node_bind::task_node(&conn, t)?,
                    _ => crate::node_bind::owner_node(&conn, Some(owner))?,
                }
            };
            let node = node_link::for_work(st, &work);
            let t = tunnel::add(
                &mut st.conn(),
                &b.who.actor(),
                &b.tunnel,
                node.as_deref(),
                i64::try_from(st.cfg.tunnels.default_ttl_seconds).unwrap_or(i64::MAX),
                tunnel::Caps {
                    per_owner: st.cfg.tunnels.max_per_owner,
                    open: st.cfg.tunnels.max_open,
                },
                now,
            )?;
            ok(201, &tunnel_view(h, t))
        }
        ("GET", ["api", "tunnels", id]) => {
            let t = tunnel::get(&st.conn(), id)?;
            let events = tunnel::events(&st.conn(), id)?;
            let requests = tunnel::requests(&st.conn(), id, limit(req, TUNNEL_REQUESTS_SHOWN)?)?;
            let mut view = tunnel_view(h, t);
            view.service = crate::service::tunnel_services(&st.conn())?.remove(*id);
            let mut v = serde_json::to_value(view)?;
            v["events"] = serde_json::to_value(events)?;
            v["requests"] = serde_json::to_value(requests)?;
            ok(200, &v)
        }
        ("POST", ["api", "tunnels", id, "extend"]) => {
            let b: Extend = req.json()?;
            let t = tunnel::extend(&mut st.conn(), &b.who.actor(), id, b.ttl_seconds, now)?;
            ok(200, &tunnel_view(h, t))
        }
        ("DELETE", ["api", "tunnels", id]) => {
            let b: Who = req.json()?;
            let t = tunnel::close(&mut st.conn(), &b.actor(), id, now)?;
            ok(200, &tunnel_view(h, t))
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

/// The tunnel auth cookie's name and attributes: `__Host-` and `Secure`
/// over https, so no sibling host can plant one.
fn tunnel_cookie_name(h: &Hosts) -> (&'static str, &'static str) {
    if h.https() {
        ("__Host-axe_tunnel", "; Secure")
    } else {
        ("axe_tunnel", "")
    }
}

/// A browser opening a page (a top-level navigation), not a script's fetch,
/// XHR or WebSocket: `Sec-Fetch-Mode: navigate`, else (older browsers) a
/// GET or HEAD that accepts HTML.
fn navigation(req: &Request) -> bool {
    if !matches!(req.method.as_str(), "GET" | "HEAD") || req.headers.contains_key("upgrade") {
        return false;
    }
    match req.headers.get("sec-fetch-mode") {
        Some(mode) => mode == "navigate",
        None => {
            !req.headers.contains_key("x-requested-with")
                && req
                    .headers
                    .get("accept")
                    .is_some_and(|a| a.contains("text/html"))
        }
    }
}

/// `t-<id>{sep}D`: an open tunnel's own site. A public tunnel goes to its
/// app with no sign-in (its reserved `/__axe*` paths answer 404). Without a valid tunnel
/// cookie a navigation goes to the portal's hand-off (`/tunnel/auth`) and
/// anything else gets 401; the reserved `/__axe_tunnel_auth` redeems the
/// portal's one-time code for the cookie. With the cookie: the open tunnel,
/// for [`tunnel_proxy`] to forward the request to its app; else the answer
/// is written to `w`. It never reads or sets the portal's cookie.
fn tunnel_site(
    st: &State,
    w: &mut dyn Write,
    req: &Request,
    id: &str,
    observe: &dyn Fn(u16),
) -> Result<Option<tunnel::Tunnel>> {
    let Some(h) = st.hosts.as_ref() else {
        observe(404);
        write_response(w, &error(404, TUNNELS_OFF), None)?;
        return Ok(None);
    };
    let now = remote::epoch();
    let Some(t) = tunnel::open(&st.conn(), id, now)? else {
        observe(404);
        write_response(
            w,
            &error(
                404,
                "unknown tunnel: it is closed, expired or was never added",
            ),
            None,
        )?;
        return Ok(None);
    };
    // A public tunnel: no sign-in, so its app gets every request but the
    // reserved `/__axe*` paths, which answer 404 here (never forwarded, and
    // no axe cookie is ever minted on its host; `tunnel_wire` strips any
    // `axe*` cookie both ways, as for a private one).
    if t.is_public() {
        if req.path.first().is_some_and(|p| p.starts_with("__axe")) {
            observe(404);
            write_response(
                w,
                &error(404, "a public tunnel has no sign-in: open its address"),
                None,
            )?;
            return Ok(None);
        }
        return Ok(Some(t));
    }
    let (name, secure) = tunnel_cookie_name(h);
    if req.path == ["__axe_tunnel_auth"] {
        if req.method != "GET" {
            observe(405);
            write_response(w, &error(405, "use GET"), None)?;
            return Ok(None);
        }
        let next = crate::login::next_or_root(req.query("next")).to_string();
        let redeemed = req
            .query("code")
            .is_some_and(|code| st.tunnel_codes.redeem_for(id, code, now));
        if !redeemed {
            observe(401);
            write_response(
                w,
                &error(
                    401,
                    "this tunnel sign-in link was already used or has expired: open the tunnel again",
                ),
                None,
            )?;
            return Ok(None);
        }
        let exp = tunnel::epoch_of(&t.expires_at)?;
        let cookie = format!(
            "{name}={}; Path=/; Max-Age={}; HttpOnly; SameSite=Lax{secure}",
            st.blobs.tunnel_value(id, exp),
            exp - now
        );
        observe(303);
        write_head(
            w,
            303,
            "text/plain",
            Some(0),
            None,
            &format!("Set-Cookie: {cookie}\r\nLocation: {next}\r\n"),
        )?;
        return Ok(None);
    }
    let signed_in = req.headers.get("cookie").is_some_and(|cookies| {
        cookies
            .split(';')
            .filter_map(|c| c.trim().split_once('='))
            .filter(|(k, _)| *k == name)
            .any(|(_, v)| st.blobs.verify_tunnel(id, v, now))
    });
    if signed_in {
        return Ok(Some(t));
    }
    if navigation(req) {
        let next = crate::login::next_or_root(Some(&req.target));
        let to = format!(
            "{}/tunnel/auth?tunnel={id}&next={}",
            h.portal_url(),
            channel::pct_encode(next)
        );
        observe(302);
        write_head(
            w,
            302,
            "text/plain",
            Some(0),
            None,
            &format!("Location: {to}\r\n"),
        )?;
        return Ok(None);
    }
    observe(401);
    write_response(
        w,
        &error(
            401,
            "tunnel sign-in needed: open the tunnel's address in a browser",
        ),
        None,
    )?;
    Ok(None)
}

/// `GET /tunnel/auth?tunnel=<id>&next=<path>` on the portal: the owner's
/// hand-off to a tunnel host. Signed in (the read session or the token), it
/// mints a one-time code bound to the tunnel and sends the browser to the
/// tunnel's `/__axe_tunnel_auth`; signed out, through `/login` and back.
/// Returns the status and extra header lines; 404 with tunnels off.
fn tunnel_auth_route(st: &State, req: &Request) -> (u16, String) {
    let Some(h) = st.hosts.as_ref().filter(|_| st.tunnels_on) else {
        return (404, String::new());
    };
    if req.method != "GET" {
        return (405, String::new());
    }
    let now = remote::epoch();
    let id = req.query("tunnel").unwrap_or("");
    let open = tunnel::open(&st.conn(), id, now).ok().flatten();
    let Some(open) = open else {
        return (404, String::new());
    };
    let next = crate::login::next_or_root(req.query("next"));
    // A public tunnel needs no sign-in: straight to it, with no code.
    if open.is_public() {
        return (302, format!("Location: {}{next}\r\n", h.tunnel_url(id)));
    }
    if !authorized(st, req) && session(st, req).is_none() {
        let back = format!(
            "/tunnel/auth?tunnel={id}&next={}",
            channel::pct_encode(next)
        );
        return (
            302,
            format!("Location: /login?next={}\r\n", channel::pct_encode(&back)),
        );
    }
    let code = st.tunnel_codes.mint_for(id, TUNNEL_CODE_TTL, now);
    (
        302,
        format!(
            "Location: {}/__axe_tunnel_auth?code={}&next={}\r\n",
            h.tunnel_url(id),
            channel::pct_encode(&code),
            channel::pct_encode(next)
        ),
    )
}

/// How long the node has to dial back after `tunnel_open`.
const TUNNEL_DIAL_BACK: Duration = Duration::from_secs(10);
/// How long `tunnel_open` waits for a place on the busy relay.
const TUNNEL_RELAY_WAIT: Duration = Duration::from_secs(5);

/// The browser's address: the peer, or, when the peer is a private or
/// loopback address (an ingress in front of the server), the last
/// `X-Forwarded-For` entry it added.
fn tunnel_client(peer: Option<SocketAddr>, headers: &[(String, String)]) -> std::net::IpAddr {
    use std::net::IpAddr;
    let Some(ip) = peer.map(|p| tunnel::canonical(p.ip())) else {
        return IpAddr::from([0, 0, 0, 0]);
    };
    let proxy = match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    };
    if !proxy {
        return ip;
    }
    crate::tunnel_wire::get(headers, "x-forwarded-for")
        .and_then(|v| v.rsplit(',').next())
        .and_then(|v| v.trim().parse::<IpAddr>().ok())
        .map_or(ip, tunnel::canonical)
}

/// Whether the browser reached the server over HTTPS through an ingress
/// (`X-Forwarded-Proto`, its first entry).
fn forwarded_https(headers: &HashMap<String, String>) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.split(',').next())
        .is_some_and(|p| p.trim().eq_ignore_ascii_case("https"))
}

/// Most log lines `GET .../services/<name>/logs` returns.
const SERVICE_LOG_LINES_MAX: u64 = 2000;

/// How service tunnels open on this server; `None` with tunnels off.
fn service_tunnels(st: &State) -> Option<crate::service::Tunnels> {
    st.tunnels_on.then(|| crate::service::Tunnels {
        ttl: i64::try_from(st.cfg.tunnels.default_ttl_seconds).unwrap_or(i64::MAX),
        caps: tunnel::Caps {
            per_owner: st.cfg.tunnels.max_per_owner,
            open: st.cfg.tunnels.max_open,
        },
        node: node_link::target(st),
    })
}

/// A service as the API returns it: with its tunnel's address while
/// tunnels are on (the node passes it on as `AXE_TUNNEL_URL`).
fn service_view(st: &State, mut s: crate::service::Service) -> crate::service::Service {
    s.tunnel_url = match (&st.hosts, &s.tunnel_id) {
        (Some(h), Some(id)) if st.tunnels_on && s.spec.tunnel.is_some() => {
            Some(format!("{}/", h.tunnel_url(id)))
        }
        _ => None,
    };
    s
}

/// Services (`service.rs`): declarations by their server-unique name
/// (`/api/services/<name>`; `/api/bots/<bot>/services/<name>`, the routes
/// from before service owners, for a bot's own), and the node's sync and
/// notices. `None`: not a service route.
fn service_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    use crate::service;
    #[derive(Deserialize)]
    struct Put {
        service: service::NewService,
        /// `bot:<name>` (`service set --owner`).
        #[serde(default)]
        owner: Option<String>,
        /// Labels to add and to remove (`service set --label/--unlabel`).
        #[serde(default)]
        label: Vec<String>,
        #[serde(default)]
        unlabel: Vec<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct Report {
        id: String,
        generation: String,
        #[serde(default)]
        statuses: std::collections::BTreeMap<String, service::Status>,
    }
    let view = |s| service_view(st, s);
    let views = |all: Vec<service::Service>| all.into_iter().map(view).collect::<Vec<_>>();
    // The service a route names: by name, or a bot's own by bot and name.
    let named = |bot: Option<&str>, name: &str| match bot {
        Some(b) => service::get_owned(&st.conn(), b, name),
        None => service::get(&st.conn(), name),
    };
    let put = |bot: Option<&str>, name: &str| -> Result<Response> {
        let b: Put = req.json()?;
        let tunnels = service_tunnels(st);
        // A bot's route declares the bot's own: never another's.
        let d = service::Declare {
            owner: if bot.is_some() { None } else { b.owner },
            // Unnamed: a bot's or task run's own (owned work); anyone
            // else names one.
            caller_bot: bot
                .map(|b| format!("bot:{b}"))
                .or_else(|| access::own_work_owner(st, req)),
            label: b.label,
            unlabel: b.unlabel,
        };
        let s = service::declare(
            &mut st.conn(),
            &b.who.actor(),
            name,
            &b.service,
            &d,
            tunnels.as_ref(),
        )?;
        ok(200, &view(s))
    };
    let switch = |bot: Option<&str>, name: &str, action: &str| -> Result<Response> {
        let b: Who = req.json()?;
        named(bot, name)?;
        let on = action == "start";
        let tunnels = service_tunnels(st);
        let s = service::set_enabled(&mut st.conn(), &b.actor(), name, on, tunnels.as_ref())?;
        ok(200, &view(s))
    };
    let remove = |bot: Option<&str>, name: &str| -> Result<Response> {
        let b: Who = req.json()?;
        named(bot, name)?;
        ok(200, &service::remove(&mut st.conn(), &b.actor(), name)?)
    };
    let logs = |bot: Option<&str>, name: &str| -> Result<Response> {
        let lines = match req.query("lines") {
            Some(l) => l
                .parse::<u64>()
                .ok()
                .filter(|n| (1..=SERVICE_LOG_LINES_MAX).contains(n))
                .ok_or_else(|| {
                    HttpError(400, format!("lines must be 1..{SERVICE_LOG_LINES_MAX}"))
                })?,
            None => 100,
        };
        let s = view(named(bot, name)?);
        let query = json!({"kind":"service_log","home":s.home,"service":s.name,"lines":lines});
        let mut response = relay(st, s.status.dispatcher.clone(), query);
        response["service"] = serde_json::to_value(&s)?;
        ok(200, &response)
    };
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "services"]) => {
            let f = service::Filter {
                owner: req.query("owner").map(String::from),
                labels: db::label_filter(req.query("label"))?,
                kind: req.query("kind").map(String::from),
            };
            ok(200, &views(service::list_filtered(&st.conn(), &f)?))
        }
        ("GET", ["api", "services", name]) => ok(200, &view(named(None, name)?)),
        ("PUT", ["api", "services", name]) => put(None, name),
        ("POST", ["api", "services", name, action @ ("start" | "stop")]) => {
            switch(None, name, action)
        }
        ("DELETE", ["api", "services", name]) => remove(None, name),
        ("GET", ["api", "services", name, "logs"]) => logs(None, name),
        ("GET", ["api", "bots", bot, "services"]) => {
            let f = service::Filter {
                owner: Some(format!("bot:{bot}")),
                labels: db::label_filter(req.query("label"))?,
                kind: req.query("kind").map(String::from),
            };
            ok(200, &views(service::list_filtered(&st.conn(), &f)?))
        }
        ("GET", ["api", "bots", bot, "services", name]) => ok(200, &view(named(Some(bot), name)?)),
        ("PUT", ["api", "bots", bot, "services", name]) => put(Some(bot), name),
        ("POST", ["api", "bots", bot, "services", name, action @ ("start" | "stop")]) => {
            switch(Some(bot), name, action)
        }
        ("DELETE", ["api", "bots", bot, "services", name]) => remove(Some(bot), name),
        ("GET", ["api", "bots", bot, "services", name, "logs"]) => logs(Some(bot), name),
        ("POST", ["api", "dispatcher", "services"]) => {
            let b: Report = req.json()?;
            let tunnels = service_tunnels(st);
            let scope = access::node_scope(st, req, &b.id)?;
            let all = service::report(
                &mut st.conn(),
                &b.id,
                &b.generation,
                &b.statuses,
                tunnels.as_ref(),
            )?;
            // Only the services bound to the node (their owner bot's).
            let all = service::on_node(&st.conn(), all, &scope)?;
            ok(200, &views(all))
        }
        // An opted-in service's API token, minted as the node starts it
        // (`service::mint_token`). Not journaled: a resend mints a fresh
        // one and revokes the one a lost reply carried.
        ("POST", ["api", "dispatcher", "service-token"]) => {
            #[derive(Deserialize)]
            struct Mint {
                id: String,
                generation: String,
                service: String,
            }
            let b: Mint = req.json()?;
            let scope = access::node_scope(st, req, &b.id)?;
            let token =
                service::mint_token(&mut st.conn(), &b.id, &b.generation, &b.service, &scope)
                    .map_err(|e| HttpError(409, format!("{e:#}")))?;
            ok(200, &json!({ "token": token }))
        }
        ("POST", ["api", "dispatcher", "service-notice"]) => {
            let n: service::Notice = req.json()?;
            let mut done = serde_json::to_value(service::notify(&mut st.conn(), &n)?)?;
            if let Some(text) = done["owner_text"].as_str().map(String::from) {
                done["owner"] = owner_alert(st, &n.bot, &text);
            }
            ok(200, &done)
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

/// Sends `text` to the owner from bot `bot` (else the ops bot), when the
/// Telegram gateway is configured. Best effort: the result says what happened.
fn owner_alert(st: &State, bot: &str, text: &str) -> serde_json::Value {
    match &st.telegram {
        Some(gw) => gw
            .owner_alert(st, bot, text)
            .unwrap_or_else(|e| json!({"sent": false, "reason": format!("{e:#}")})),
        None => json!({"sent": false, "reason": "telegram is not configured on this server"}),
    }
}

/// The `client` the portal's own wakes name (`web/lib/doc-comments.ts`).
const PORTAL_CLIENT: &str = "axe_control_plane";

/// Public wake view: message text, attachments and owner wake notes (from
/// the retired Telegram `/wake`) need the token. Kept: an owner wake made in
/// the portal (`client` `axe_control_plane`, e.g. a doc comment's Ask a
/// bot, which the portal shows anyway) and a button press's data (the
/// callback the bot put on its own button, not the owner's words).
fn redact(mut wakes: Vec<bot::Wake>) -> Vec<bot::Wake> {
    for w in &mut wakes {
        if w.actor == "owner" && w.client.as_deref() != Some(PORTAL_CLIENT) {
            w.body = String::new();
        }
        if let Some(m) = &mut w.message {
            if m.kind != "button" {
                m.text = String::new();
            }
            m.attachments = json!([]);
            // A voice message's transcript is its text.
            if let Some(f) = m.flags.as_object_mut() {
                f.remove("transcript");
            }
        }
    }
    wakes
}

fn limit(req: &Request, default: i64) -> Result<i64> {
    Ok(match req.query("limit") {
        Some(l) => l
            .parse::<i64>()
            .map_err(|_| HttpError(400, format!("invalid limit {l:?}")))?,
        None => default,
    }
    .clamp(1, MAX_RUNS_LIMIT))
}

/// `/api/goals` routes (`goal.rs`); `None` when the path is not a goal route.
fn goal_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    #[derive(Deserialize)]
    struct Propose {
        goal: goal::NewGoal,
        owner_ref: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct EditBody {
        #[serde(flatten)]
        edit: goal::Edit,
        why: String,
        owner_ref: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct ChangeBody {
        why: String,
        owner_ref: Option<String>,
        /// The bot to attach or detach (`join`, `leave`).
        bot: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct RenameBody {
        to: String,
        why: String,
        owner_ref: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct RecordBody {
        kind: String,
        task_id: Option<i64>,
        body: String,
        #[serde(flatten)]
        who: Who,
    }
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "goals"]) => {
            let labels = db::label_filter(req.query("label"))?;
            ok(
                200,
                &goal::list_labeled(&st.conn(), req.query("bot"), req.query("state"), &labels)?,
            )
        }
        ("GET", ["api", "goals", name]) => ok(200, &goal::detail(&st.conn(), name)?),
        ("GET", ["api", "goals", name, "events"]) => ok(
            200,
            &goal::events(
                &st.conn(),
                name,
                limit(req, DEFAULT_RUNS_LIMIT)?,
                req.flag("trajectory"),
            )?,
        ),
        ("POST", ["api", "goals"]) => {
            let b: Propose = req.json_folded(Some("goal"))?;
            ok(
                201,
                &goal::propose(
                    &mut st.conn(),
                    &b.who.actor(),
                    &b.goal,
                    b.owner_ref.as_deref(),
                    remote::epoch(),
                )?,
            )
        }
        ("PATCH", ["api", "goals", name]) => {
            let b: EditBody = req.json()?;
            ok(
                200,
                &goal::edit(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    &b.edit,
                    &b.why,
                    b.owner_ref.as_deref(),
                )?,
            )
        }
        (
            "POST",
            ["api", "goals", name, action @ ("activate" | "pause" | "resume" | "done" | "drop")],
        ) => {
            let b: ChangeBody = req.json()?;
            ok(
                200,
                &goal::change(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    action,
                    &b.why,
                    b.owner_ref.as_deref(),
                )?,
            )
        }
        ("POST", ["api", "goals", name, action @ ("join" | "leave")]) => {
            let b: ChangeBody = req.json()?;
            let bot = b.bot.as_deref().context("bot is required")?;
            ok(
                200,
                &goal::membership(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    action,
                    bot,
                    &b.why,
                    b.owner_ref.as_deref(),
                )?,
            )
        }
        ("POST", ["api", "goals", name, "rename"]) => {
            let b: RenameBody = req.json()?;
            ok(
                200,
                &goal::rename(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    b.to.trim(),
                    &b.why,
                    b.owner_ref.as_deref(),
                )?,
            )
        }
        ("POST", ["api", "goals", name, "events"]) => {
            let b: RecordBody = req.json()?;
            let id = goal::record(
                &mut st.conn(),
                &b.who.actor(),
                name,
                &b.kind,
                b.task_id,
                &b.body,
            )?;
            ok(201, &json!({"event": id}))
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

/// `/api/bots` and `/api/bot-runs` routes; `None` when the path is not a bot route.
/// After a bot rename is stored: moves the docs attached to `owner:bot:<old>`
/// and re-binds the Telegram gateway. Neither is part of the database
/// transaction; a failure is reported in `warnings`, the rename stands.
fn bot_renamed(st: &State, actor: &Actor, b: bot::Bot, moved: bot::Renamed) -> serde_json::Value {
    let mut warnings = Vec::new();
    let mut docs = Vec::new();
    let (from, to) = (
        doc::Scope::Owner(format!("bot:{}", moved.from)),
        doc::Scope::Owner(format!("bot:{}", moved.to)),
    );
    match st.docs.move_scope(&from, &to, &actor.name) {
        Ok(paths) => docs = paths,
        Err(e) => warnings.push(format!(
            "docs attached to {from} were not moved ({e:#}); attach them to {to} by hand"
        )),
    }
    let telegram = st
        .telegram
        .as_ref()
        .and_then(|gw| gw.renamed(&moved.from, &moved.to));
    json!({"bot": b, "moved": moved, "docs": docs, "telegram": telegram, "warnings": warnings})
}

/// Appends `text` to the bot's notes archive doc
/// ([`bot::notes_archive_path`]) as one dated entry, creating the doc on the
/// first append. A concurrent write to the doc is retried.
fn archive_notes(st: &State, b: &bot::Bot, actor: &str, text: &str) -> Result<serde_json::Value> {
    if text.trim().is_empty() {
        return Err(HttpError(400, "nothing to archive: the text is empty".into()).into());
    }
    let docs = &st.docs;
    let path = bot::notes_archive_path(b);
    let entry = bot::notes_archive_entry(&bot::ts(crate::remote::epoch()), actor, text);
    let mut tries = 0;
    loop {
        let base = docs.version(&path)?;
        let old = match &base {
            Some(v) => docs.get(&path, Some(v))?.content.unwrap_or_default(),
            None => format!(
                "# Notes archive: bot {}\n\nDone history moved out of the bot's notes \
                 (`axe bot notes archive`), oldest first.\n",
                b.name
            ),
        };
        let content = format!("{}\n\n{entry}", old.trim_end());
        let message = format!("notes archive: {} ({actor})", b.name);
        match docs.put(
            &path,
            &doc::Body::Doc(content),
            Some(base.as_deref().unwrap_or("")),
            actor,
            &message,
        ) {
            Ok(w) => return Ok(doc_url(st, serde_json::to_value(&w)?, &w.path)),
            Err(e) if tries < 3 && e.downcast_ref::<doc::Conflict>().is_some() => tries += 1,
            Err(e) => return Err(e),
        }
    }
}

fn bot_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    use crate::core::Axe as _;
    #[derive(Deserialize)]
    struct Create {
        bot: bot::NewBot,
        /// Leave the bot owner-only: no `group:local_bots` reach binding.
        #[serde(default)]
        owner_only: bool,
        /// The node it lives on from birth (`axe bot add --node`).
        #[serde(default)]
        node: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct EditBody {
        #[serde(flatten)]
        edit: bot::Edit,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct NotesBody {
        notes: String,
        why: String,
        /// The revision the writer read: refused (409) when the notes moved.
        notes_rev: Option<i64>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct ArchiveBody {
        text: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct WakeBody {
        #[serde(flatten)]
        wake: bot::WakeRequest,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct WakeEditBody {
        #[serde(flatten)]
        edit: bot::WakeEdit,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct InboxBody {
        run: Option<i64>,
        #[serde(default)]
        take: bool,
        hook: Option<String>,
        stop_hook_active: Option<bool>,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct SubscribeBody {
        #[serde(flatten)]
        change: subscription::Change,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct UnsubscribeBody {
        /// `project` is its deprecated name.
        #[serde(alias = "project")]
        label: Option<String>,
        #[serde(default)]
        all: bool,
        task: Option<i64>,
        service: Option<String>,
        routine: Option<String>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct ScheduleAdd {
        #[serde(flatten)]
        schedule: schedule::NewSchedule,
        goal: Option<String>,
        context: Option<String>,
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct ScheduleChange {
        why: String,
        #[serde(flatten)]
        who: Who,
    }
    #[derive(Deserialize)]
    struct RenameBody {
        to: String,
        why: String,
        owner_ref: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let now = remote::epoch();
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "bots", name, "schedules"]) => ok(200, &schedule::list(&st.conn(), name)?),
        ("POST", ["api", "bots", name, "schedules"]) => {
            let b: ScheduleAdd = req.json()?;
            ok(
                201,
                &schedule::add_in(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    &b.schedule,
                    b.goal.as_deref(),
                    b.context.as_deref(),
                    &b.why,
                    now,
                )?,
            )
        }
        ("PATCH", ["api", "bots", name, "schedules", sched]) => {
            #[derive(Deserialize)]
            struct ScheduleEdit {
                goal: Option<String>,
                /// Replaces the `use` list; `[]` clears it.
                #[serde(rename = "use")]
                uses: Option<Vec<String>>,
                why: String,
                #[serde(flatten)]
                who: Who,
            }
            let b: ScheduleEdit = req.json()?;
            let actor = b.who.actor();
            if b.goal.is_none() && b.uses.is_none() {
                bail!("nothing to change: give goal or use");
            }
            let mut s = None;
            if let Some(goal) = &b.goal {
                s = Some(schedule::set_goal(
                    &mut st.conn(),
                    &actor,
                    name,
                    sched,
                    goal,
                    &b.why,
                    now,
                )?);
            }
            if let Some(uses) = &b.uses {
                s = Some(schedule::set_uses(
                    &mut st.conn(),
                    &actor,
                    name,
                    sched,
                    uses,
                    &b.why,
                    now,
                )?);
            }
            ok(200, &s)
        }
        (
            "POST",
            ["api", "bots", name, "schedules", sched, action @ ("pause" | "resume" | "remove")],
        ) => {
            let b: ScheduleChange = req.json()?;
            schedule::change(
                &mut st.conn(),
                &b.who.actor(),
                name,
                sched,
                action,
                &b.why,
                now,
            )?;
            ok(200, &json!({"schedule": sched, "action": action}))
        }
        ("GET", ["api", "bots", name, "subscriptions"]) => {
            ok(200, &subscription::list(&st.conn(), name)?)
        }
        ("POST", ["api", "bots", name, "subscriptions"]) => {
            let b: SubscribeBody = req.json()?;
            ok(
                200,
                &subscription::subscribe(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    &b.change,
                    &b.why,
                    now,
                )?,
            )
        }
        ("POST", ["api", "bots", name, "subscriptions", "remove"]) => {
            let b: UnsubscribeBody = req.json()?;
            let target = match (&b.service, &b.routine) {
                (Some(s), _) => subscription::Target::Service(s),
                (_, Some(r)) => subscription::Target::Routine(r),
                _ if b.all => subscription::Target::All,
                _ => subscription::Target::Label(b.label.as_deref()),
            };
            match b.task {
                Some(task) => {
                    subscription::unwatch(&mut st.conn(), &b.who.actor(), name, task, &b.why)?
                }
                None => subscription::unsubscribe_from(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    &target,
                    &b.why,
                )?,
            }
            ok(200, &json!({"removed": true}))
        }
        ("GET", ["api", "bots"]) => {
            let labels = db::label_filter(req.query("label"))?;
            let (mut list, channels) = {
                let conn = st.conn();
                (bot::list(&conn)?, crate::channels::list(&conn)?)
            };
            list.retain(|b| bot::matches(b, &labels, req.query("repo")));
            // Each bot's Telegram channel for the list's badge (task 2995).
            let bots: Vec<_> = list
                .iter()
                .map(|b| {
                    let mut v = bot::summary(b);
                    v["wake_hold"] = wake_hold(st, b);
                    v["telegram"] = channels
                        .iter()
                        .find(|c| c.bot == b.name && c.kind == crate::channels::TELEGRAM)
                        .map_or(
                            json!(null),
                            |c| json!({"state": c.state, "username": c.username, "ops": c.ops}),
                        );
                    v
                })
                .collect();
            ok(200, &bots)
        }
        ("GET", ["api", "bots", name]) => {
            let b = bot::get(&st.conn(), name)?;
            let mut v = serde_json::to_value(&b)?;
            v["wake_hold"] = wake_hold(st, &b);
            ok(200, &v)
        }
        ("GET", ["api", "bots", name, "wakes"]) => ok(
            200,
            &redact(bot::wakes_in(
                &st.conn(),
                name,
                req.flag("undelivered"),
                req.query("context").filter(|c| !c.is_empty()),
                limit(req, DEFAULT_RUNS_LIMIT)?,
            )?),
        ),
        ("GET", ["api", "bots", name, "events"]) => ok(
            200,
            &bot::events(&st.conn(), name, limit(req, DEFAULT_RUNS_LIMIT)?)?,
        ),
        ("GET", ["api", "bots", name, "activity"]) => ok(
            200,
            &bot::activity(&st.conn(), name, limit(req, MAX_RUNS_LIMIT)?)?,
        ),
        ("GET", ["api", "bot-runs"]) => ok(
            200,
            &bot::runs_in(
                &st.conn(),
                req.query("bot"),
                req.flag("live"),
                req.query("context").filter(|c| !c.is_empty()),
                limit(req, DEFAULT_RUNS_LIMIT)?,
            )?,
        ),
        ("GET", ["api", "bot-runs", id]) => ok(200, &bot::get_run(&st.conn(), task_id(id)?)?),
        ("DELETE", ["api", "bot-wakes", id]) => {
            let b: Who = req.json()?;
            ok(
                200,
                &bot::cancel_wake(&mut st.conn(), &b.actor(), task_id(id)?)?,
            )
        }
        ("PATCH", ["api", "bot-wakes", id]) => {
            let b: WakeEditBody = req.json()?;
            ok(
                200,
                &bot::edit_wake(&mut st.conn(), &b.who.actor(), task_id(id)?, &b.edit, now)?,
            )
        }
        ("GET", ["api", "bot-runs", id, "log"]) => {
            log_cursor(req)?;
            let run = bot::get_run(&st.conn(), task_id(id)?)?;
            let owner = Some(run.dispatcher.clone());
            relay_log(
                st,
                req,
                owner,
                json!({"kind":"bot_log","run":run.id}),
                serde_json::to_value(run)?,
            )
        }
        ("GET", ["api", "bot-runs", id, "meta"]) => {
            let mut meta = crate::run_meta::bot_run(&st.conn(), task_id(id)?)?;
            let owner = meta["run"]["dispatcher"].as_str().map(String::from);
            meta["files"] = relay(
                st,
                owner,
                json!({"kind":"bot_log_meta","run":meta["run"]["id"]}),
            );
            ok(200, &meta)
        }
        ("POST", ["api", "bots"]) => {
            let b: Create = req.json_folded(Some("bot"))?;
            // Its node first: the named one, else the only one
            // (`node_bind::place`); its runtime must be one that node has.
            let node = node_bind::place(&st.conn(), b.node.as_deref())?;
            let agent = b
                .bot
                .agent
                .as_deref()
                .unwrap_or(crate::harness::DEFAULT_AGENT);
            bot_runtime_ok(st, &node, agent)
                .map_err(|e| anyhow::anyhow!("bot {}: {e:#}", b.bot.name))?;
            let actor = writer(st, req, b.who);
            let created = bot::create_on(&mut st.conn(), &actor, &b.bot, b.node.as_deref(), now)?;
            // Bots reach each other by default (store doc
            // harvis/docs/decisions/axe-principal-isolation.md §3.1): a
            // per-bot binding, so `--owner-only` or a later `axe bot access
            // deny <bot> local_bots` still locks one bot down.
            if !b.owner_only {
                access::open_to_local_bots(st, req, &created.name, now)?;
            }
            ok(201, &created)
        }
        ("PATCH", ["api", "bots", name]) => {
            let b: EditBody = req.json()?;
            let actor = writer(st, req, b.who);
            ok(
                200,
                &crate::core::Axe::bot_edit(st, &actor, name, &b.edit, &b.why)?,
            )
        }
        ("PUT", ["api", "bots", name, "notes"]) => {
            let b: NotesBody = req.json()?;
            ok(
                200,
                &bot::set_notes_at(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    &b.notes,
                    &b.why,
                    b.notes_rev,
                )?,
            )
        }
        ("POST", ["api", "bots", name, "notes", "append"]) => {
            let b: ArchiveBody = req.json()?;
            ok(
                200,
                &bot::append_notes(&mut st.conn(), &b.who.actor(), name, &b.text)?,
            )
        }
        ("GET", ["api", "bots", name, "contexts"]) => {
            ok(200, &crate::bot_context::list(&st.conn(), name)?)
        }
        ("POST", ["api", "bots", name, "notes", "archive"]) => {
            let b: ArchiveBody = req.json()?;
            let bot = bot::get(&st.conn(), name)?;
            ok(201, &archive_notes(st, &bot, &b.who.actor().name, &b.text)?)
        }
        ("POST", ["api", "bots", name, "wakes"]) => {
            let b: WakeBody = req.json()?;
            // A portal session (the doc page's Ask a bot) wakes as the owner.
            let actor = author(st, req, b.who);
            let (id, due_at) = bot::request_wake(&mut st.conn(), &actor, name, &b.wake, now)?;
            ok(201, &json!({"wake":id,"due_at":due_at}))
        }
        ("POST", ["api", "bots", name, "inbox"]) => {
            let b: InboxBody = req.json()?;
            if let Some(h) = &b.hook {
                if !bot::HOOKS.contains(&h.as_str()) {
                    bail!("hook must be pre-tool, post-tool or stop");
                }
            }
            let take = b.take || b.hook.is_some();
            if take {
                access::take_ok(req.auth(st), name, b.run).map_err(|why| HttpError(403, why))?;
            }
            ok(
                200,
                &bot::inbox(
                    &mut st.conn(),
                    &b.who.actor(),
                    name,
                    b.run,
                    take,
                    b.hook.as_deref(),
                    b.stop_hook_active,
                    now,
                )?,
            )
        }
        ("POST", ["api", "bots", name, "rename"]) => {
            let b: RenameBody = req.json()?;
            let actor = b.who.actor();
            let (renamed, moved) = bot::rename(
                &mut st.conn(),
                &actor,
                name,
                b.to.trim(),
                &b.why,
                b.owner_ref.as_deref(),
            )?;
            ok(200, &bot_renamed(st, &actor, renamed, moved))
        }
        ("POST", ["api", "bots", name, action @ ("archive" | "unarchive")]) => {
            #[derive(Deserialize)]
            struct Archive {
                /// `bot:<other>`: who takes the bot's open work (archive).
                #[serde(default)]
                transfer_to: Option<String>,
                #[serde(flatten)]
                who: Who,
            }
            let b: Archive = req.json()?;
            let tunnels = service_tunnels(st);
            let actor = b.who.actor();
            let change = if *action == "archive" {
                crate::bot_archive::archive(
                    &mut st.conn(),
                    &actor,
                    name,
                    b.transfer_to.as_deref(),
                    tunnels.as_ref(),
                )?
            } else {
                if b.transfer_to.is_some() {
                    return Err(HttpError(400, "transfer_to is for archive only".into()).into());
                }
                crate::bot_archive::unarchive(&mut st.conn(), &actor, name, tunnels.as_ref())?
            };
            channel_api::bot_archived(st, &change.bot);
            crate::core::Axe::changed(st);
            ok(200, &change)
        }
        ("POST", ["api", "bots", name, action @ ("pause" | "resume" | "stop" | "reset")]) => {
            #[derive(Deserialize)]
            struct Change {
                /// `stop` and `reset` on one context (a key); none: all.
                context: Option<String>,
                #[serde(flatten)]
                who: Who,
            }
            let b: Change = req.json()?;
            ok(
                200,
                &crate::core::Axe::bot_change_in(
                    st,
                    &b.who.actor(),
                    name,
                    action,
                    b.context.as_deref(),
                )?,
            )
        }
        ("GET", ["api", "bots", name, "tg", "history"]) => {
            let before = req.query("before").map(task_id).transpose()?;
            ok(
                200,
                &channel::history(
                    &st.conn(),
                    name,
                    limit(req, DEFAULT_RUNS_LIMIT)?,
                    before,
                    req.query("search"),
                )?,
            )
        }
        ("GET", ["api", "bots", name, "board"]) => {
            let since = req.query("since").map(task_id).transpose()?;
            let b = st.board(name, since, st.links().portal().as_deref())?;
            ok(200, &b)
        }
        ("GET", ["api", "bots", name, "board", "items"]) => ok(200, &st.board_items(name)?),
        ("POST", ["api", "bots", name, "board", "items"]) => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(flatten)]
                who: Who,
                #[serde(flatten)]
                item: crate::board::NewItem,
            }
            let b: Body = req.json()?;
            ok(201, &st.board_add(&b.who.actor(), name, &b.item)?)
        }
        ("PATCH", ["api", "bots", name, "board", "items", id]) => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(flatten)]
                who: Who,
                #[serde(flatten)]
                edit: crate::board::ItemEdit,
            }
            let b: Body = req.json()?;
            ok(
                200,
                &st.board_edit(&b.who.actor(), name, task_id(id)?, &b.edit)?,
            )
        }
        (
            "POST",
            ["api", "bots", name, "board", "items", id, action @ ("done" | "drop" | "reopen")],
        ) => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(flatten)]
                who: Who,
                #[serde(default)]
                why: String,
            }
            let b: Body = req.json()?;
            let actor = writer(st, req, b.who);
            ok(
                200,
                &st.board_state(&actor, name, task_id(id)?, action, &b.why)?,
            )
        }
        ("POST", ["api", "bots", name, "board", "park"]) => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(flatten)]
                who: Who,
                #[serde(flatten)]
                park: crate::board::Park,
                /// Ask the bot for the doc (the owner parked it).
                #[serde(default)]
                wake: bool,
            }
            let b: Body = req.json()?;
            // The owner parking from the web asks the bot for its doc.
            let wake = b.wake || !authorized(st, req);
            let actor = writer(st, req, b.who);
            ok(201, &st.board_park(&actor, name, &b.park, wake)?)
        }
        ("GET", ["api", "bots", name, "board", "views"]) => ok(200, &st.board_views(name)?),
        ("PUT", ["api", "bots", name, "board", "views", channel, chat]) => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(flatten)]
                who: Who,
                #[serde(default)]
                thread: i64,
                #[serde(flatten)]
                edit: crate::board::ViewEdit,
            }
            let b: Body = req.json()?;
            let chat: i64 = chat
                .parse()
                .map_err(|_| HttpError(400, format!("chat {chat:?} is not a chat id")))?;
            let actor = b.who.actor();
            ok(
                200,
                &st.board_view_set(&actor, name, channel, chat, b.thread, &b.edit)?,
            )
        }
        ("POST", ["api", "bots", name, "tg", action]) => tg_route(st, req, name, action),
        _ => return Ok(None),
    };
    r.map(Some)
}

/// The `until` bound of an asks read; without one, through the current
/// second (asks made this second included).
fn asks_until(req: &Request, now: i64) -> Result<i64> {
    match req.query("until") {
        Some(s) => {
            Ok(crate::flow::parse_bound(s, now).map_err(|e| HttpError(400, format!("{e:#}")))?)
        }
        None => Ok(now + 1),
    }
}

/// A retro card's `limit` (query or body): a positive count, at most
/// `ask::RETRO_ITEMS`; none is the default.
fn retro_limit(s: Option<&str>) -> Result<Option<usize>> {
    let Some(s) = s else {
        return Ok(None);
    };
    match s.trim().parse::<usize>() {
        Ok(n) if (1..=crate::ask::RETRO_ITEMS).contains(&n) => Ok(Some(n)),
        _ => Err(HttpError(
            400,
            format!(
                "limit {s:?}: expected 1 to {} asks",
                crate::ask::RETRO_ITEMS
            ),
        )
        .into()),
    }
}

/// `GET /api/asks/retro[?bot=&limit=]`: the retro card bot `bot` would send
/// now (its own asks of its interval, its size unless `limit`), or every
/// unrated ask of the last 7 days.
fn retro_preview(st: &State, bot: Option<&str>, limit: Option<usize>) -> Result<crate::ask::Retro> {
    let now = crate::routine::now();
    if let Some(b) = bot {
        return crate::ask::bot_retro(&st.conn(), now, b, limit);
    }
    let scope = crate::ask::RetroScope {
        limit,
        ..Default::default()
    };
    crate::ask::retro(&st.conn(), now, &scope)
}

/// Sends a runtime card through the gateway, when one is configured.
fn runtime_alert(st: &State, b: &serde_json::Value) -> Result<serde_json::Value> {
    match &st.telegram {
        Some(gw) => gw.runtime_alert(st, b),
        None => Ok(json!({"sent": false, "reason": "telegram is not configured on this server"})),
    }
}

/// `GET /api/refs?ids=task:3089,doc:PATH,...`: typed refs resolved in one
/// batch for preview cards (`refs::resolve`; store doc
/// harvis/docs/decisions/axe-chat-channel.md §8). `ids` is comma-separated;
/// a chat resolves only for a caller that may see it.
fn refs_route(st: &State, req: &Request) -> Result<Response> {
    let ids: Vec<String> = req
        .query("ids")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if ids.is_empty() {
        return Err(HttpError(400, "ids: one or more KIND:ID, comma-separated".into()).into());
    }
    if ids.len() > crate::refs::RESOLVE_CAP {
        return Err(HttpError(
            400,
            format!("ids: at most {} refs per request", crate::refs::RESOLVE_CAP),
        )
        .into());
    }
    // A caller with no chat principal (a task run of no bot) sees no chat.
    let who = chat_api::principal(st, req, None).unwrap_or_default();
    let conn = st.conn();
    let src = crate::refs::Sources {
        conn: &conn,
        docs: Some(&st.docs),
        blobs: Some(&st.blobs),
        links: st.links(),
        who: &who,
        now: crate::remote::epoch(),
    };
    ok(200, &json!({"refs": crate::refs::resolve(&src, &ids)?}))
}

/// `POST /api/bots/<name>/tg/<action>`: outbound Telegram calls.
fn tg_route(st: &State, req: &Request, name: &str, action: &str) -> Result<Response> {
    #[derive(Deserialize)]
    struct Send {
        text: String,
        #[serde(flatten)]
        opts: telegram::SendOpts,
    }
    #[derive(Deserialize)]
    struct Msg {
        msg: i64,
        #[serde(default)]
        emoji: String,
    }
    #[derive(Deserialize)]
    struct Edit {
        msg: i64,
        text: Option<String>,
        #[serde(default)]
        html: bool,
        /// Replaces the keyboard; `[]` removes it; absent keeps the old
        /// behavior (no `reply_markup` sent).
        buttons: Option<Vec<(String, String)>>,
        /// Buttons per row; absent or `[]` is one row.
        #[serde(default)]
        rows: Vec<usize>,
    }
    #[derive(Deserialize)]
    struct Pin {
        msg: i64,
        #[serde(default)]
        silent: bool,
    }
    #[derive(Deserialize)]
    struct Typing {
        chat: Option<i64>,
    }
    let gw = st
        .telegram
        .as_ref()
        .ok_or_else(|| HttpError(409, "telegram is not configured on this server".into()))?;
    // Sends, edits, reactions and deletes enter the core, which delivers
    // through the gateway (`messaging::ChannelSink`, §7.2).
    let sink = telegram::TgSink {
        gateway: gw,
        store: st,
    };
    match action {
        "send" => {
            let b: Send = req.json()?;
            let refs = crate::refs::collect("", &b.opts.refs)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            let text = crate::refs::with_links(
                &st.conn(),
                &st.links(),
                Some(&st.blobs),
                &b.text,
                &refs,
                b.opts.html,
                crate::remote::epoch(),
            );
            ok(
                200,
                &crate::messaging::send_tg_message(&sink, name, &text, &b.opts)?,
            )
        }
        "send-sealed" => {
            #[derive(Deserialize)]
            struct Sealed {
                text: String,
                message: String,
            }
            let b: Sealed = req.json()?;
            // The button opens only the form page's message mode, and the
            // link carries only the ciphertext (`sealed::seal_message`).
            let link = crate::sealed::message_link(&st.form_page, &b.message);
            let sealed_chars = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.');
            if b.message.is_empty()
                || !b.message.bytes().all(sealed_chars)
                || link.len() > SEALED_LINK_MAX
            {
                return Err(HttpError(
                    400,
                    format!(
                        "message: a sealed message (base64url and '.'), its link at most {SEALED_LINK_MAX} bytes"
                    ),
                )
                .into());
            }
            ok(200, &gw.send_sealed(st, name, &b.text, &link)?)
        }
        "send-file" => {
            let num = |k: &str| -> Result<Option<i64>> {
                req.query(k)
                    .map(|v| {
                        v.parse()
                            .map_err(|_| HttpError(400, format!("invalid {k} {v:?}")).into())
                    })
                    .transpose()
            };
            let opts = telegram::SendOpts {
                chat: num("chat")?,
                reply_to: num("reply_to")?,
                thread: num("thread")?,
                ..Default::default()
            };
            let kind = req.query("as").unwrap_or("document");
            telegram::check_upload(kind, req.body.len() as u64)
                .map_err(|e| HttpError(413, format!("{e:#}")))?;
            ok(
                200,
                &gw.send_file(
                    st,
                    name,
                    kind,
                    req.query("name").unwrap_or("file"),
                    &req.body,
                    req.query("caption"),
                    &opts,
                )?,
            )
        }
        "edit" => {
            let b: Edit = req.json()?;
            let e = crate::messaging::TgEdit {
                text: b.text,
                html: b.html,
                buttons: b.buttons,
                rows: b.rows,
            };
            ok(
                200,
                &crate::messaging::ChannelSink::tg_edit(&sink, name, b.msg, &e)?,
            )
        }
        "retro" => {
            let v: serde_json::Value = req.json()?;
            let limit = match &v["limit"] {
                serde_json::Value::Null => None,
                l => retro_limit(Some(&l.to_string()))?,
            };
            let o: telegram::SendOpts = serde_json::from_value(v)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            ok(200, &gw.send_retro(st, name, &o, limit)?)
        }
        "pin" | "unpin" => {
            let b: Pin = req.json()?;
            ok(200, &gw.pin(st, name, b.msg, action == "pin", b.silent)?)
        }
        "react" => {
            let b: Msg = req.json()?;
            ok(
                200,
                &crate::messaging::ChannelSink::tg_react(&sink, name, b.msg, &b.emoji)?,
            )
        }
        "delete" => {
            let b: Msg = req.json()?;
            ok(
                200,
                &crate::messaging::ChannelSink::tg_rm(&sink, name, b.msg)?,
            )
        }
        "typing" => {
            let b: Typing = req.json()?;
            ok(200, &gw.typing(st, name, b.chat)?)
        }
        _ => Err(HttpError(404, format!("no telegram action {action:?}")).into()),
    }
}

/// Sends one job to node `dispatcher` (`None`: the node a request names,
/// else the only or primary one, `node_link::target`) and waits up to
/// `timeout` for its answer. `Err` means no node answered.
fn relay_job(
    st: &State,
    query: serde_json::Value,
    dispatcher: Option<&str>,
    timeout: Duration,
) -> std::result::Result<serde_json::Value, String> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let node = match dispatcher {
        Some(d) => Some(d.to_string()),
        None => node_link::target(st),
    };
    node_link::submit(st, node.as_deref(), query, move |v| {
        let _ = tx.try_send(v);
    })
    .map_err(|e| match e {
        node_link::Refused::Unavailable => "the node is not connected".to_string(),
        node_link::Refused::Busy => "the node is busy".to_string(),
    })?;
    rx.recv_timeout(timeout)
        .map_err(|_| "the node did not answer".to_string())
}

/// How long the server waits for the node to sign or deliver a form.
const FORM_RELAY_TIMEOUT: Duration = Duration::from_secs(8);
/// Longest `GET /api/forms/<id>?wait=` hold.
const FORM_WAIT_MAX: u64 = 60;

/// Delivers a submitted form through the node and records the outcome
/// (a task event for a task target). `None` when it is not submitted.
fn deliver_form(st: &State, id: &str) -> Option<form::Form> {
    let job = st.forms.job(id)?;
    let dispatcher = st.forms.get(id, remote::epoch())?.spec.dispatcher;
    let d = match relay_job(st, job, Some(&dispatcher), FORM_RELAY_TIMEOUT) {
        Ok(v) => match v["error"].as_str() {
            Some(e) => form::Delivery::Refused(e.to_string()),
            None => form::Delivery::Done(v["delivered"].clone()),
        },
        Err(e) => form::Delivery::Unavailable(e),
    };
    let f = st.forms.finish(id, &d, remote::epoch())?;
    match &d {
        form::Delivery::Done(_) => {
            axe_core::info!(
                "axe server: form {id}: delivered to {}",
                f.spec.target.describe()
            );
            form_event(st, &f, &form::outcome_text(&f));
        }
        form::Delivery::Refused(e) => axe_core::warn!("axe server: form {id}: refused: {e}"),
        form::Delivery::Unavailable(e) => axe_core::warn!("axe server: form {id}: held: {e}"),
    }
    form_chat_sync(st);
    st.changes.bump(&Topics::all());
    Some(f)
}

/// A `form` event on the form's task (names and outcome only, never a value).
fn form_event(st: &State, f: &form::Form, body: &str) {
    let crate::sealed::Target::Task { task } = f.spec.target else {
        return;
    };
    let body = format!("{body} (form {})", f.spec.form);
    let actor = Actor::new("forms");
    let r = db::event_if_task(&st.conn(), &actor, task, "form", Some(f.state), &body);
    if let Err(e) = r {
        axe_core::warn!("axe server: form {}: event: {e:#}", f.spec.form);
    }
}

/// How often the housekeeping loop looks for idle goals (`goal::idle_tick`).
const GOAL_IDLE_EVERY: Duration = Duration::from_secs(60);

/// Expires forms, retries deliveries held for an offline dispatcher and
/// closes finished forms' prompts (their outcome, with a keyboard of the
/// forms still open in that chat, or none).
/// The once-a-second routine and bot-schedule ticks and the 15 s metrics
/// snapshot. They take the shared DB connection, so they run here and not on
/// the accept loop: a slow commit must never delay `accept()` (and with it
/// `/healthz`, which needs no DB).
/// What the server knows of node `id` now (`node_watch::Seen`): the last
/// report this process received, else its lease's last heartbeat (a node
/// silent since before a server restart).
fn node_seen(st: &State, id: &str, now: u64) -> crate::node_watch::Seen {
    let in_memory = st
        .admission
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .map(|(_, at)| now.saturating_sub(at.elapsed().as_secs()));
    let last_report = in_memory.or_else(|| {
        let leases = remote::leases(&st.conn()).unwrap_or_default();
        // The lease runs 60 s from the node's last heartbeat (`remote::heartbeat`).
        leases
            .into_iter()
            .find(|(l, _)| l == id)
            .map(|(_, expires)| (expires.max(60) - 60) as u64)
    });
    let node = st
        .node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .cloned()
        .unwrap_or_default();
    crate::node_watch::Seen {
        node: id.to_string(),
        last_report,
        protocol: node["protocol"].as_u64().map(|p| p as u32),
        min_protocol: st.min_protocol,
        self_upgrades: matches!(node["auto_upgrade"].as_str(), Some("breaking" | "match")),
        upgrade: st
            .upgrade
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned(),
    }
}

/// One pass of the node watch over every active node: its
/// `axe_node_state{node=...}` gauge, and each owner message due sent by
/// the gateway (unless `[server] node_alerts = false`). A draining or
/// removed node is not watched: it may go away on purpose.
fn node_watch_tick(st: &State) {
    let now = remote::epoch() as u64;
    let active: Vec<String> = reading(|| node_bind::list(&st.conn(), false))
        .unwrap_or_default()
        .into_iter()
        .filter(|n| n.state == "active")
        .map(|n| n.name)
        .collect();
    st.metrics.retain_node_states(&active);
    st.watch
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|n, _| active.contains(n));
    let after = st.cfg.server.node_silent_seconds;
    for id in &active {
        let seen = node_seen(st, id, now);
        st.metrics
            .set_node_state(id, crate::node_watch::state(&seen, now, after));
        let due = st
            .watch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.clone())
            .or_default()
            .step(&seen, now, after);
        for text in due {
            if !st.cfg.server.node_alerts {
                axe_core::info!("axe server: node alert (off by [server] node_alerts): {text}");
                continue;
            }
            let told = owner_alert(st, "", &text);
            axe_core::info!("axe server: node alert: {text} ({told})");
        }
    }
}

/// Runs [`node_watch_tick`] every few seconds (at most a quarter of
/// `node_silent_seconds`, so a short test threshold is kept to the second).
fn node_watch_loop(st: &State) {
    let every = Duration::from_secs((st.cfg.server.node_silent_seconds / 4).clamp(1, 5));
    while !st.stop.load(Ordering::SeqCst) {
        node_watch_tick(st);
        st.changes.nudge_notifications();
        std::thread::sleep(every);
    }
}

/// Whether conflict `key` is new (then it is remembered): an identity
/// conflict alerts the owner once.
fn first_conflict(st: &State, key: &str) -> bool {
    st.conflicts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.to_string())
}

/// Expires the replay cache (`remote::expire_replays`) in batches, taking
/// the DB lock per batch so other writers run in between. The first pass
/// after an upgrade deletes every row kept before the cache expired.
fn expire_replays(st: &State) {
    const BATCH: i64 = 5000;
    let now = remote::epoch();
    let mut total = 0;
    loop {
        match remote::expire_replays(&st.conn(), now, BATCH) {
            Ok(n) => {
                total += n;
                if (n as i64) < BATCH || st.stop.load(Ordering::SeqCst) {
                    break;
                }
            }
            Err(e) => {
                axe_core::warn!("replay cache expiry: {e:#}");
                break;
            }
        }
    }
    if total >= BATCH as usize {
        axe_core::info!("axe server: expired {total} replay cache rows");
    }
}

fn housekeeping_loop(st: &State) {
    let mut last_metrics = Instant::now();
    let mut last_idle: Option<Instant> = None;
    let mut last_prune: Option<Instant> = None;
    // Not at start: rows from before the upgrade carry no time, and a node
    // resend in flight across the restart (backoff up to 10 s) needs its row.
    let mut next_replays = Instant::now() + Duration::from_secs(300);
    while !st.stop.load(Ordering::SeqCst) {
        let started = Instant::now();
        match routine::tick(&mut st.conn(), routine::now()) {
            Ok(n) if n > 0 => st.changes.bump(&Topics::of([Topic::Tasks])),
            Err(e) => axe_core::warn!("routine scheduler: {e:#}"),
            _ => {}
        }
        match schedule::tick(&mut st.conn(), routine::now()) {
            Ok(n) if n > 0 => st.changes.bump(&Topics::all()),
            Err(e) => axe_core::warn!("bot schedule tick: {e:#}"),
            _ => {}
        }
        if last_idle.is_none_or(|t| t.elapsed() >= GOAL_IDLE_EVERY) {
            match goal::idle_tick(&mut st.conn(), routine::now()) {
                Ok(n) if n > 0 => st.changes.bump(&Topics::of([Topic::Goals])),
                Err(e) => axe_core::warn!("goal idle tick: {e:#}"),
                _ => {}
            }
            last_idle = Some(Instant::now());
        }
        if st.tunnels_on {
            match tunnel::expire_due(&mut st.conn(), remote::epoch()) {
                Ok(n) if n > 0 => st.changes.bump(&Topics::all()),
                Err(e) => axe_core::warn!("tunnel expiry: {e:#}"),
                _ => {}
            }
        }
        if last_metrics.elapsed() >= Duration::from_secs(15) {
            if let Err(e) = st.metrics.refresh(&st.conn()) {
                axe_core::warn!("metrics snapshot: {e:#}");
            }
            last_metrics = Instant::now();
        }
        if Instant::now() >= next_replays {
            expire_replays(st);
            next_replays = Instant::now() + Duration::from_secs(60);
        }
        let prune_every = Duration::from_secs(st.cfg.node_metrics.prune_seconds);
        if last_prune.is_none_or(|t| t.elapsed() >= prune_every) {
            match node_metrics::prune(&st.conn(), remote::epoch(), &st.cfg.node_metrics) {
                Ok((0, 0)) => {}
                Ok((raw, rolled)) => {
                    axe_core::info!("axe server: pruned {raw} node samples and {rolled} rollups")
                }
                Err(e) => axe_core::warn!("node metrics prune: {e:#}"),
            }
            last_prune = Some(Instant::now());
        }
        std::thread::sleep(Duration::from_secs(1).saturating_sub(started.elapsed()));
    }
}

/// Packs the doc store hourly ([`doc::Store::maintain`]), first soon after
/// start. Its own thread, not `housekeeping_loop`: a repack takes seconds and
/// must not delay the once-a-second ticks.
fn doc_maintain_loop(st: &State) {
    let docs = &st.docs;
    while !st.stop.load(Ordering::SeqCst) {
        let started = Instant::now();
        match docs.maintain(false) {
            Ok(true) => axe_core::info!(
                "axe server: packed the doc store in {} ms",
                started.elapsed().as_millis()
            ),
            Ok(false) => {}
            Err(e) => axe_core::warn!("doc store maintenance: {e:#}"),
        }
        for _ in 0..60 {
            if st.stop.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}

fn form_loop(st: &State) {
    while !st.stop.load(Ordering::SeqCst) {
        st.forms.sweep(remote::epoch());
        for id in st.forms.undelivered() {
            if let Some(f) = deliver_form(st, &id) {
                // Refused but still open; a finished form closes below.
                if f.state == form::OPEN {
                    form_notify(st, &f, None);
                }
            }
        }
        for (f, open) in st.forms.take_closing(remote::epoch()) {
            let buttons = form::buttons(&open, &st.form_page);
            form_notify(st, &f, Some(&buttons));
        }
        form_chat_sync(st);
        for _ in 0..50 {
            if st.stop.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Tells the owner a form's outcome where its prompt went; `open` (the open
/// forms' buttons there) replaces the prompt's keyboard (none: removes it).
fn form_notify(st: &State, f: &form::Form, open: Option<&[(String, String)]>) {
    if let (Some(gw), Some(p)) = (&st.telegram, &f.prompt) {
        gw.form_outcome(st, &p.bot, p.chat, f, open);
    }
}

/// `/api/forms` routes (the token was checked: forms are private reads).
fn form_route(st: &State, req: &Request, path: &[&str]) -> Result<Response> {
    #[derive(Deserialize)]
    struct Ask {
        request: crate::sealed::Request,
        /// Where the owner answers: `chat` (a card in an axe chat) or `tg`
        /// (a Telegram prompt). Clients before `channel` send `telegram`.
        channel: Option<String>,
        /// Before `channel`: send a Telegram prompt (default true).
        telegram: Option<bool>,
        /// With `tg`: the Telegram bot that sends the prompt.
        bot: Option<String>,
        /// With `chat`: the chat that gets the card.
        chat: Option<i64>,
        /// The body actor (an open server's chat sender).
        actor: Option<String>,
    }
    enum Channel {
        Chat(i64, String),
        Tg(String),
        /// An older client's `telegram: false`: only the link.
        Link,
    }
    #[derive(Deserialize)]
    struct Submit {
        sealed: String,
    }
    let now = remote::epoch();
    let page = &st.form_page;
    match (req.method.as_str(), path) {
        ("POST", ["api", "forms"]) => {
            let b: Ask = req.json()?;
            if matches!(b.request.target, crate::sealed::Target::Runtime { .. }) {
                return Err(HttpError(
                    400,
                    "runtime logins go through POST /api/runtimes/<name>/login (axe runtimes login)"
                        .into(),
                )
                .into());
            }
            let tg = |bot: Option<String>| -> Result<Channel> {
                let bot = bot.ok_or_else(|| {
                    HttpError(
                        400,
                        "name the Telegram bot that sends the prompt (bot)".into(),
                    )
                })?;
                form_sender(st, &bot).map_err(|e| HttpError(400, format!("{e:#}")))?;
                Ok(Channel::Tg(bot))
            };
            let channel = match (b.channel.as_deref(), b.telegram) {
                (Some("chat"), _) => {
                    let chat = b.chat.ok_or_else(|| {
                        HttpError(400, "name the chat that gets the form (chat)".into())
                    })?;
                    let who = chat_api::principal(st, req, b.actor.as_deref())?;
                    // Refused before the node signs: the sender must be able
                    // to post there.
                    let c = messaging::get(&st.conn(), &who, chat)?;
                    if !c.members.iter().any(|m| m.principal == who) {
                        return Err(HttpError(
                            403,
                            format!("{who} is not a member of chat {chat}: a form goes only to a chat its sender is in"),
                        )
                        .into());
                    }
                    Channel::Chat(chat, who)
                }
                (Some("tg"), _) => tg(b.bot)?,
                (Some(c), _) => {
                    return Err(HttpError(400, format!("channel {c:?}: use chat or tg")).into())
                }
                (None, Some(false)) => Channel::Link,
                (None, _) => tg(b.bot)?,
            };
            let f = sign_form(st, &b.request, now)?;
            let mut out = f.view(page);
            out["telegram"] = match &channel {
                Channel::Tg(bot) => form_prompt(st, &f, bot),
                _ => json!({"sent": false, "reason": "not asked"}),
            };
            if let Channel::Chat(chat, who) = &channel {
                out["chat"] = form_post(st, req, &f, *chat, who)?;
            }
            let fields: Vec<String> = f
                .spec
                .fields
                .iter()
                .map(|x| format!("{} ({})", x.name, x.kind.as_str()))
                .collect();
            form_event(
                st,
                &f,
                &format!(
                    "asked: {}; fields {}; expires {}",
                    f.spec.purpose,
                    fields.join(", "),
                    f.spec.expires
                ),
            );
            axe_core::info!(
                "axe server: form {}: asked for {}",
                f.spec.form,
                f.spec.target.describe()
            );
            ok(201, &out)
        }
        ("GET", ["api", "forms"]) => ok(
            200,
            &st.forms
                .list(now)
                .iter()
                .map(|f| f.view(page))
                .collect::<Vec<_>>(),
        ),
        ("GET", ["api", "forms", id]) => {
            let wait = match req.query("wait") {
                Some(w) => w
                    .parse::<u64>()
                    .map_err(|_| HttpError(400, format!("invalid wait {w:?}")))?
                    .min(FORM_WAIT_MAX),
                None => 0,
            };
            let f = if wait > 0 {
                st.forms.wait(id, Duration::from_secs(wait), remote::epoch)
            } else {
                st.forms.get(id, now)
            };
            match f {
                Some(f) => ok(200, &f.view(page)),
                None => Err(HttpError(
                    404,
                    format!("no form {id} (unknown, or finished over an hour ago)"),
                )
                .into()),
            }
        }
        ("POST", ["api", "forms", id, "submit"]) => {
            let b: Submit = req.json()?;
            let parsed = crate::sealed::Sealed::parse(&b.sealed)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            if parsed.form != *id {
                return Err(HttpError(400, "the sealed reply is for another form".into()).into());
            }
            let f = crate::core::Axe::form_submit(st, &b.sealed)
                .map_err(|e| HttpError(409, format!("{e:#}")))?;
            ok(200, &f.view(page))
        }
        _ => Err(HttpError(
            404,
            format!("no route for {} /{}", req.method, path.join("/")),
        )
        .into()),
    }
}

/// Validates `req`, has the node sign it and keeps the form.
fn sign_form(st: &State, req: &crate::sealed::Request, now: i64) -> Result<form::Form> {
    req.validate()
        .map_err(|e| HttpError(400, format!("{e:#}")))?;
    let job = json!({"kind": "form_sign", "request": req});
    // Signed (and later delivered) by the node its target lives on.
    let node = {
        use crate::sealed::Target;
        let conn = st.conn();
        match &req.target {
            Target::Task { task } => node_link::for_work(st, &node_bind::task_node(&conn, *task)?),
            Target::Bot { bot } => node_link::for_work(st, &node_bind::bot_node(&conn, bot)?),
            // A git credential lands on one node's clones: the one the
            // request names (`form ask --git --node`, `?node=`), never a
            // guess among several connected.
            Target::Git { .. } => {
                if let Some(n) = node_link::named() {
                    node_bind::get(&conn, &n).map_err(|e| HttpError(404, format!("{e:#}")))?;
                }
                node_wide(st).map_err(|e| HttpError(400, format!("{e:#}")))?
            }
            _ => node_link::target(st),
        }
    };
    let v = relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT)
        .map_err(|e| HttpError(503, format!("cannot sign the form: {e}")))?;
    if let Some(e) = v["error"].as_str() {
        return Err(HttpError(400, format!("the node refused the form: {e}")).into());
    }
    let signed: crate::sealed::Signed = serde_json::from_value(v["signed"].clone())
        .map_err(|e| HttpError(502, format!("invalid signed form: {e}")))?;
    Ok(st
        .forms
        .add(req, signed, now)
        .map_err(|e| HttpError(502, format!("{e:#}")))?)
}

/// Where a runtime login's sealed form and device link go.
#[derive(Clone, Copy)]
enum LoginVia<'a> {
    /// The owner's Telegram chat with `bot`. Started from the owner's
    /// Telegram, the returned text is shown there; started elsewhere
    /// (`tell_owner`, the CLI), `bot` also sends the owner a device login's
    /// link and instructions, since the caller is not the one who signs in.
    Telegram { bot: &'a str, tell_owner: bool },
    /// The HTTP response (the portal, `"via": "web"`): nothing is sent; the
    /// caller is the owner and opens the form link or the device link
    /// itself. The form is still sealed to the node's key.
    Web,
}

/// A started runtime login: what to tell the owner, the sealed form it
/// opened (if any) and, for a device login, what the CLI printed.
struct LoginStarted {
    text: String,
    form: Option<form::Form>,
    device: Option<serde_json::Value>,
}

/// A login of a node runtime: a sealed form for a credential, or the
/// device code the CLI printed. With `provider`, the form asks for that
/// provider's API key. `via` says where the form and link go.
fn runtime_login(
    st: &State,
    via: LoginVia,
    runtime: &str,
    method: &str,
    provider: Option<&str>,
) -> Result<LoginStarted> {
    let web = matches!(via, LoginVia::Web);
    // On Telegram the form is a button; in the portal, a link.
    let open = if web {
        "open the sealed form"
    } else {
        "tap \"Open sealed form\""
    };
    let started = |text: String, form: Option<form::Form>| LoginStarted {
        text,
        form,
        device: None,
    };
    let view = crate::runtime::view(&st.admission());
    let harness = view["runtimes"]
        .as_array()
        .and_then(|l| l.iter().find(|r| r["name"] == runtime))
        .and_then(|r| r["harness"].as_str())
        .with_context(|| format!("the node reports no runtime {runtime}"))?
        .to_string();
    if let Some(id) = provider {
        let p = crate::runtime::login_provider(&harness, id)
            .with_context(|| format!("runtime {runtime}"))?;
        if method != "api_key" {
            bail!("a {id} login is an API key (--method api_key), not {method}");
        }
        let label = format!("{} API key", p.label);
        let f = login_form(st, via, runtime, &harness, method, Some(p), &label)?;
        if p.custom {
            let api = match crate::harness::get(&harness).is_some_and(|h| h.accumulates()) {
                true => "OpenAI-compatible",
                false => "Anthropic-compatible",
            };
            return Ok(started(
                format!(
                    "Sealed form {} for runtime {runtime}: {open}, then give the server's {api} \
                     base URL and its API key.",
                    if web { "ready" } else { "sent" }
                ),
                f,
            ));
        }
        return Ok(started(
            format!(
                "Sealed form {} for runtime {runtime}: {open} and paste your {} API key (get one \
                 at {}).",
                if web { "ready" } else { "sent" },
                p.label,
                p.console
            ),
            f,
        ));
    }
    if crate::harness::get(&harness).is_some_and(|h| h.accumulates()) {
        bail!(
            "runtime {runtime} ({harness}) logs in per provider: name one with --provider ({})",
            crate::provider::of_harness(&harness)
                .map(|p| p.id)
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    let Some((_, _, label)) = crate::runtime::login_methods(&harness)
        .iter()
        .find(|(m, _, _)| *m == method)
    else {
        bail!("runtime {runtime} ({harness}) has no {method} login");
    };
    if method == "device" {
        let job = json!({"kind": "runtime_login", "runtime": runtime, "method": method});
        let node = node_wide(st)?;
        let v =
            relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT).map_err(anyhow::Error::msg)?;
        if let Some(e) = v["error"].as_str() {
            bail!("{e}");
        }
        axe_core::info!("axe server: runtime {runtime}: device login started");
        let output = v["output"].as_str().unwrap_or("");
        let device = Some(device_view(output));
        let (text, form) = if v["code"] != true {
            (
                format!(
                    "Log in runtime {runtime} ({harness}) with a device code: open the link below \
                     and enter the code. The runtime is ok again at its next login check.\n\n\
                     {output}"
                ),
                None,
            )
        } else {
            // The CLI waits for the code the page shows: a sealed form takes it.
            let f = login_form(
                st,
                via,
                runtime,
                &harness,
                "code",
                None,
                "code from the sign-in page",
            )?;
            (
                format!(
                    "Log in runtime {runtime} ({harness}): open the link below and sign in, then \
                     paste the code the page shows into the sealed form ({open}).\n\n{output}"
                ),
                f,
            )
        };
        let LoginVia::Telegram {
            bot,
            tell_owner: true,
        } = via
        else {
            return Ok(LoginStarted { text, form, device });
        };
        let told = owner_alert(st, bot, &text);
        let text = match told["sent"].as_bool() {
            Some(true) => format!(
                "Sent the owner the sign-in link from {}.\n\n{text}",
                told["bot"].as_str().unwrap_or(bot)
            ),
            _ => format!(
                "The sign-in link could not be sent to the owner ({}): pass it on yourself.\n\n\
                 {text}",
                told["reason"].as_str().unwrap_or("unknown")
            ),
        };
        return Ok(LoginStarted { text, form, device });
    }
    let f = login_form(st, via, runtime, &harness, method, None, label)?;
    Ok(started(
        format!(
            "Sealed form {} for runtime {runtime}: {open}.",
            if web { "ready" } else { "sent" }
        ),
        f,
    ))
}

/// A device login's sign-in link and one-time code as the CLI printed them
/// (`codex login --device-auth`: a URL and a code; `claude auth login`: a
/// URL only, its code comes from the page), with the whole output.
fn device_view(output: &str) -> serde_json::Value {
    let url = output
        .split_whitespace()
        .find(|w| w.starts_with("https://"))
        .map(|w| w.trim_end_matches(['.', ',', ')', '"', '\'']));
    // A one-time code: capitals and digits in dash-joined groups (ABCD-1234).
    let code = output
        .split(|c: char| c.is_whitespace() || c == ':')
        .find(|w| {
            let groups: Vec<&str> = w.split('-').collect();
            groups.len() >= 2
                && groups.iter().all(|g| {
                    g.len() >= 4
                        && g.chars()
                            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                })
        });
    json!({"url": url, "code": code, "output": output})
}

/// Opens a sealed form for runtime `runtime`'s `login` value (with
/// `provider`, that provider's API key): sent to the owner on Telegram, or
/// returned for the portal ([`LoginVia::Web`]). `None` only when Telegram
/// takes it and there is nothing for the caller to open.
fn login_form(
    st: &State,
    via: LoginVia,
    runtime: &str,
    harness: &str,
    login: &str,
    provider: Option<&crate::provider::Provider>,
    label: &str,
) -> Result<Option<form::Form>> {
    let check = match provider {
        Some(p) => Some(p.check()),
        None => crate::runtime::login_check(harness, login),
    };
    let article = if provider.is_some() { "your" } else { "a" };
    let req = crate::sealed::Request {
        purpose: format!("Log in runtime {runtime} ({harness}) with {article} {label}"),
        target: crate::sealed::Target::Runtime {
            runtime: runtime.into(),
            login: login.into(),
            provider: provider.map(|p| p.id.to_string()),
        },
        fields: {
            let mut f = vec![crate::sealed::Field {
                name: "secret".into(),
                label: label.to_string(),
                kind: crate::sealed::Kind::Secret,
                required: true,
                max: None,
                choices: vec![],
                env: None,
                check,
            }];
            // `Other…`: the server's base URL first (checked again by the
            // node, `provider::check_base_url`).
            if provider.is_some_and(|p| p.custom) {
                f.insert(
                    0,
                    crate::sealed::Field {
                        name: "base_url".into(),
                        label: "Base URL (https://…)".into(),
                        kind: crate::sealed::Kind::Text,
                        required: true,
                        max: Some(512),
                        choices: vec![],
                        env: None,
                        check: None,
                    },
                );
            }
            f
        },
        ttl: None,
        from: match via {
            LoginVia::Telegram { .. } => "/runtimes".into(),
            LoginVia::Web => "portal".into(),
        },
    };
    let now = remote::epoch();
    let f = sign_form(st, &req, now)?;
    // One open form per runtime login: this one replaces an earlier one.
    let bot = match via {
        LoginVia::Telegram { bot, .. } => bot,
        LoginVia::Web => "",
    };
    for old in st.forms.supersede(&f.spec.form, bot, now) {
        axe_core::info!("axe server: form {old}: replaced by form {}", f.spec.form);
    }
    axe_core::info!(
        "axe server: form {}: asked for {}{}",
        f.spec.form,
        f.spec.target.describe(),
        if bot.is_empty() { " (portal)" } else { "" }
    );
    if bot.is_empty() {
        return Ok(Some(f));
    }
    let sent = form_prompt(st, &f, bot);
    match sent["sent"].as_bool() {
        Some(true) => Ok(None),
        _ => bail!(
            "the form could not be sent: {}",
            sent["reason"].as_str().unwrap_or("unknown")
        ),
    }
}

/// Posts form `f`'s card to chat `chat` as `who` and records it; the
/// chat message, as `{chat, message}`.
fn form_post(
    st: &State,
    req: &Request,
    f: &form::Form,
    chat: i64,
    who: &str,
) -> Result<serde_json::Value> {
    let n = f.spec.fields.len();
    let p = messaging::Post {
        text: format!(
            "Sealed form: {} ({n} field{}; open it in axe Desktop)",
            f.spec.purpose.trim(),
            if n == 1 { "" } else { "s" }
        ),
        client: "axe_forms".into(),
        ..Default::default()
    };
    let m = messaging::post_form(
        &mut st.conn(),
        &st.chat_sink(),
        who,
        chat,
        &p,
        remote::epoch_ms(),
        chat_api::chain(&req.auth(st).cred),
        f.card(&st.form_page),
    )?;
    let at = form::ChatPost {
        chat,
        message: m.id,
    };
    st.forms.post_at(&f.spec.form, at);
    crate::core::Axe::changed(st);
    Ok(json!(at))
}

/// Writes each form card whose form changed state since (delivered,
/// expired, held, refused) to its chat message.
fn form_chat_sync(st: &State) {
    let sink = st.chat_sink();
    for (at, state) in st.forms.take_chat_updates() {
        if let Err(e) = messaging::set_form_state(&st.conn(), &sink, at.chat, at.message, state) {
            axe_core::warn!(
                "axe server: form card in chat {} message {}: {e:#}",
                at.chat,
                at.message
            );
        }
    }
}

/// Checks that bot `name` can send a form's Telegram prompt.
fn form_sender(st: &State, name: &str) -> Result<()> {
    let gw = st
        .telegram
        .as_ref()
        .context("telegram is not configured on this server")?;
    gw.form_sender(name).map(|_| ())
}

/// Sends the form's Telegram prompt from bot `name`; returns what happened.
fn form_prompt(st: &State, f: &form::Form, name: &str) -> serde_json::Value {
    let Some(gw) = &st.telegram else {
        return json!({"sent": false, "reason": "telegram is not configured on this server"});
    };
    let page = &st.form_page;
    // The prompt is recorded before it is sent, so a form closing meanwhile
    // keeps this one's button in the keyboard it re-sends.
    let open = |at: &form::Prompt| form::buttons(&st.forms.prompt_at(&f.spec.form, at), page);
    match gw.form_prompt(st, name, f, &crate::sealed::link(page, &f.signed), open) {
        Ok(v) => v,
        Err(e) => {
            st.forms.clear_prompt(&f.spec.form);
            json!({"sent": false, "reason": format!("{e:#}")})
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        byte_range, device_view, doc_redirect, origin_matches, portal_write, protocol_gate, reason,
        ByteRange::*, Request,
    };

    fn req(method: &str, path: &str) -> Request {
        Request {
            method: method.into(),
            target: path.into(),
            path: path
                .trim_start_matches('/')
                .split('/')
                .map(String::from)
                .collect(),
            query: Default::default(),
            headers: Default::default(),
            raw_headers: vec![],
            body: vec![],
            streamed: None,
            auth: Default::default(),
        }
    }

    /// Below `min_protocol`, work gets 426 `upgrade_required`; liveness,
    /// `/api/version`, the portal and non-API paths are never gated; a
    /// missing level is 0.
    #[test]
    fn protocol_gate_spares_liveness() {
        let op = |op: &str| {
            let mut r = req("POST", "/api/dispatcher/operation");
            r.body = serde_json::to_vec(&serde_json::json!({"op": op})).unwrap();
            r
        };
        let status = |min: u32, r: &Request| protocol_gate(min, r).map(|r| r.status);
        for r in [
            req("GET", "/api/tasks"),
            req("POST", "/api/tasks"),
            req("GET", "/api/bots/cos"),
            req("POST", "/api/blobs"),
            op("ready"),
            op("claim"),
            op("prepare"),
            op("bot_claim"),
            op("pending"),
        ] {
            assert_eq!(status(1, &r), Some(426), "{:?}", r.path);
            assert_eq!(status(0, &r), None, "min 0 serves level 0: {:?}", r.path);
            let body: serde_json::Value =
                serde_json::from_slice(&protocol_gate(1, &r).unwrap().body).unwrap();
            assert_eq!(body["code"], "upgrade_required");
            assert_eq!(body["min_protocol"], 1);
        }
        for r in [
            req("GET", "/api/version"),
            req("GET", "/healthz"),
            req("GET", "/metrics"),
            req("GET", "/"),
            req("POST", "/api/dispatcher/register"),
            req("POST", "/api/dispatcher/admission"),
            req("POST", "/api/dispatcher/log-catalog"),
            req("POST", "/api/dispatcher/adopt-logs"),
            req("POST", "/api/dispatcher/recovery"),
            req("POST", "/api/dispatcher/reconcile"),
            req("POST", "/api/dispatcher/upgrade"),
            req("GET", "/api/dispatcher/connect"),
            req("GET", "/api/dispatcher/tunnel/s1"),
            op("started"),
            op("activity"),
            op("finish"),
            op("drain_abort"),
            op("release"),
            op("block"),
            op("bot_started"),
            op("bot_activity"),
            op("bot_transcript"),
            op("bot_finish"),
        ] {
            assert_eq!(status(9, &r), None, "{} {:?}", r.method, r.path);
        }
        let mut portal = req("GET", "/api/tasks");
        portal
            .headers
            .insert("sec-fetch-site".into(), "same-origin".into());
        assert_eq!(status(9, &portal), None);
        let mut level = req("GET", "/api/tasks");
        level.headers.insert("x-axe-protocol".into(), "2".into());
        assert_eq!(status(2, &level), None);
        assert_eq!(status(3, &level), Some(426));
        level.headers.insert("x-axe-protocol".into(), "two".into());
        assert_eq!(status(0, &level), Some(400));
        assert_eq!(reason(426), "Upgrade Required");
    }

    #[test]
    fn portal_writes_are_an_explicit_allowlist() {
        for (m, p) in [
            ("POST", "/api/bots/cos/board/items/3/done"),
            ("POST", "/api/bots/cos/board/items/3/reopen"),
            ("POST", "/api/bots/cos/board/park"),
            ("POST", "/api/runtimes"),
            ("POST", "/api/runtimes/claude-1/login"),
            ("POST", "/api/runtimes/claude-1/install"),
            ("POST", "/api/runtimes/codex/install"),
            ("POST", "/api/runtimes/claude-1/check"),
            ("POST", "/api/runtimes/claude-1/retry"),
            ("DELETE", "/api/runtimes/claude-1"),
            ("POST", "/api/forms/abc/submit"),
            // Bots and their channels, the owner reset (task 2995).
            ("POST", "/api/bots"),
            ("PUT", "/api/bots/cos/channels/telegram"),
            ("PATCH", "/api/bots/cos/channels/telegram"),
            ("POST", "/api/bots/cos/channels/telegram/pair"),
            ("DELETE", "/api/bots/cos/channels/telegram"),
            ("DELETE", "/api/owner/identities/telegram"),
            // Archive and unarchive a bot (task 3032, owner msg #8432).
            ("POST", "/api/bots/cos/archive"),
            ("POST", "/api/bots/cos/unarchive"),
            // Setup dismissals (task 2996).
            ("POST", "/api/setup/dismissals"),
            ("DELETE", "/api/setup/dismissals/start_panel"),
            // API keys and sessions (task 3275): the owner's session only,
            // its role checked after (`gate`).
            ("POST", "/api/tokens"),
            ("POST", "/api/tokens/pairing"),
            ("DELETE", "/api/tokens/7"),
            // Doc comments and Ask a bot from the doc page (task 3489).
            ("POST", "/api/docs/comments"),
            ("POST", "/api/docs/comments/7/reply"),
            ("POST", "/api/docs/comments/7/resolve"),
            ("POST", "/api/docs/comments/7/reopen"),
            // Remove a comment or a reply (task 3500, owner msg #9771).
            ("POST", "/api/docs/comments/7/rm"),
            ("POST", "/api/bots/cos/wakes"),
            // The Nodes view and runtime upgrades (task 3644).
            ("POST", "/api/runtimes/upgrade"),
            ("POST", "/api/nodes/join-codes"),
            ("POST", "/api/nodes/gpu-1/drain"),
            ("POST", "/api/nodes/gpu-1/undrain"),
            ("POST", "/api/nodes/gpu-1/rotate-key"),
            ("POST", "/api/nodes/gpu-1/reconcile"),
            ("DELETE", "/api/nodes/gpu-1"),
            // The per-node speech-to-text model (task 3780).
            ("PATCH", "/api/nodes/gpu-1/stt"),
            ("POST", "/api/nodes/gpu-1/stt/install"),
            ("POST", "/api/nodes/gpu-1/stt/cancel"),
            ("DELETE", "/api/nodes/gpu-1/stt/whisper-small"),
        ] {
            assert!(portal_write(&req(m, p)), "{m} {p}");
        }
        for (m, p) in [
            ("POST", "/api/bots/cos/board/items/3/drop"),
            ("POST", "/api/bots/cos/board/items"),
            ("GET", "/api/runtimes/claude-1/login"),
            // Enrolling a node by key and joining stay off the portal.
            ("POST", "/api/nodes"),
            ("POST", "/api/nodes/join"),
            ("DELETE", "/api/nodes"),
            ("DELETE", "/api/runtimes"),
            // No other node setting.
            ("PATCH", "/api/nodes/gpu-1"),
            ("PATCH", "/api/nodes/gpu-1/labels"),
            ("POST", "/api/nodes/gpu-1/stt"),
            ("DELETE", "/api/nodes/gpu-1/stt"),
            ("POST", "/api/forms"),
            ("POST", "/api/tasks"),
            ("POST", "/api/dispatcher/runtime-alert"),
            ("DELETE", "/api/bots/cos"),
            ("POST", "/api/bots/cos/rename"),
            ("POST", "/api/bots/cos/pause"),
            ("PATCH", "/api/bot-wakes/3"),
            ("PUT", "/api/bots/cos/notes"),
            ("POST", "/api/bots/cos/tg/send"),
            ("POST", "/api/bots/cos/channels/telegram"),
            ("GET", "/api/bots/cos/channels/telegram/events"),
            ("POST", "/api/owner/identities/telegram"),
            ("PUT", "/api/setup"),
            ("DELETE", "/api/setup/dismissals"),
            ("DELETE", "/api/tokens"),
            ("PATCH", "/api/tokens/7"),
            // A doc page comments; it never writes the doc.
            ("POST", "/api/docs"),
            ("POST", "/api/docs/rm"),
            ("POST", "/api/docs/attach"),
            ("POST", "/api/docs/comments/7/delete"),
        ] {
            assert!(!portal_write(&req(m, p)), "{m} {p}");
        }
        // A bot edit changes only the runtime (task 3046).
        let edit = |body: &str| {
            let mut r = req("PATCH", "/api/bots/cos");
            r.body = body.as_bytes().to_vec();
            portal_write(&r)
        };
        assert!(edit(r#"{"agent":"codex-1","why":"edited in the portal"}"#));
        assert!(edit(r#"{"agent":"codex-1"}"#));
        // Or only its node (Placement, task 3644).
        assert!(edit(
            r#"{"node":"gpu-1","stop":true,"why":"closer to the data"}"#
        ));
        assert!(edit(r#"{"node":"node:gpu-1"}"#));
        for body in [
            r#"{"node":"gpu-1","agent":"codex-1","why":"w"}"#,
            r#"{"node":"gpu-1","identity":"x","why":"w"}"#,
            r#"{"stop":true,"why":"w"}"#,
            r#"{"glossary":"DeepSeek","why":"edited in the portal"}"#,
            r#"{"glossary":"x","agent":"codex-1","why":"w"}"#,
            r#"{"glossary":"x","identity":"x","why":"w"}"#,
            r#"{"glossary_add":["x"],"why":"w"}"#,
            r#"{"glossary_rm":["x"],"why":"w"}"#,
            r#"{"add_labels":["lab-2"],"why":"edited in the portal"}"#,
            r#"{"agent":"codex-1","identity":"x","why":"w"}"#,
            r#"{"agent":"codex-1","conduct":"x","why":"w"}"#,
            r#"{"agent":"codex-1","add_labels":["x"],"why":"w"}"#,
            r#"{"agent":"codex-1","actor":"bot:cos","why":"w"}"#,
            r#"{"why":"w"}"#,
            "",
            "not json",
        ] {
            assert!(!edit(body), "{body}");
        }
    }

    #[test]
    fn a_device_login_gives_its_link_and_code() {
        let codex =
            "Follow these steps:\n1. Open this link\n   https://auth.openai.com/codex/device\n\
                     2. Enter this one-time code (expires in 15 minutes)\n   ABCD-1E2FG\n";
        let v = device_view(codex);
        assert_eq!(v["url"], "https://auth.openai.com/codex/device");
        assert_eq!(v["code"], "ABCD-1E2FG");
        assert_eq!(v["output"], codex);
        let claude = "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&state=t\nPaste code here if prompted > ";
        let v = device_view(claude);
        assert_eq!(
            v["url"],
            "https://claude.ai/oauth/authorize?code=true&state=t"
        );
        assert!(v["code"].is_null(), "{v}");
    }

    #[test]
    fn session_writes_need_the_portal_origin_over_its_scheme() {
        // No `[server] scheme`: either scheme, the same host.
        assert!(origin_matches("http://axe.lan", "axe.lan", None));
        assert!(origin_matches("https://axe.lan", "axe.lan", None));
        assert!(!origin_matches("http://t-x.axe.lan", "axe.lan", None));
        assert!(!origin_matches("null", "axe.lan", None));
        // `scheme = "https"`: an http page cannot write.
        assert!(origin_matches(
            "https://u1.axe.example",
            "u1.axe.example",
            Some("https")
        ));
        assert!(!origin_matches(
            "http://u1.axe.example",
            "u1.axe.example",
            Some("https")
        ));
        assert!(!origin_matches(
            "https://b-u1.axe.example",
            "u1.axe.example",
            Some("https")
        ));
        assert!(origin_matches("http://axe.lan", "axe.lan", Some("http")));
    }

    #[test]
    fn old_doc_links_go_to_the_short_link() {
        for (from, to) in [
            ("/doc?path=a%2Fb.md&version=X", "/d/a/b.md?version=X"),
            (
                "/doc?server=http%3A%2F%2Fs&path=a/b.md&diff=1&from=1&to=2",
                "/d/a/b.md?server=http%3A%2F%2Fs&diff=1&from=1&to=2",
            ),
            ("/doc?path=x.md", "/d/x.md"),
            ("/doc", "/d"),
        ] {
            assert_eq!(doc_redirect(from), to, "{from}");
        }
        assert_eq!(reason(308), "Permanent Redirect");
    }

    #[test]
    fn blob_statuses_have_their_reason() {
        assert_eq!(reason(206), "Partial Content");
        assert_eq!(reason(302), "Found");
        assert_eq!(reason(416), "Range Not Satisfiable");
    }

    #[test]
    fn byte_ranges() {
        for (h, size, want) in [
            (None, 10, Full),
            (Some("bytes=0-1"), 10, Part(0, 1)),
            (Some("bytes=0-"), 10, Part(0, 9)),
            (Some("BYTES= 2-4 "), 10, Part(2, 4)),
            (Some("bytes=5-100"), 10, Part(5, 9)),
            (Some("bytes=9-9"), 10, Part(9, 9)),
            (Some("bytes=-3"), 10, Part(7, 9)),
            (Some("bytes=-30"), 10, Part(0, 9)),
            (Some("bytes=10-"), 10, Unsatisfiable),
            (Some("bytes=10-20"), 10, Unsatisfiable),
            (Some("bytes=-0"), 10, Unsatisfiable),
            (Some("bytes=0-"), 0, Unsatisfiable),
            (Some("bytes=-5"), 0, Unsatisfiable),
            // Ignored: the whole body.
            (Some("bytes=4-2"), 10, Full),
            (Some("bytes=0-1,4-5"), 10, Full),
            (Some("bytes=-"), 10, Full),
            (Some("bytes=a-b"), 10, Full),
            (Some("bytes=+1-2"), 10, Full),
            (Some("items=0-1"), 10, Full),
            (Some("bytes"), 10, Full),
            (Some(""), 10, Full),
        ] {
            assert_eq!(byte_range(h, size), want, "{h:?} of {size}");
        }
    }

    /// The portal's wake view keeps message text, files and Telegram owner
    /// notes out, but not the portal's own wakes or a press's button data.
    #[test]
    fn redact_keeps_portal_wakes_and_button_data_only() {
        let wake = |kind: &str, actor: &str, client: Option<&str>, msg: Option<(&str, &str)>| {
            serde_json::from_value::<crate::bot::Wake>(serde_json::json!({
                "id": 1, "kind": kind, "body": "note", "due_at": "", "created_at": "",
                "actor": actor, "run_id": null, "delivered_via": null, "redelivered": false,
                "client": client,
                "message": msg.map(|(k, t)| serde_json::json!({
                    "id": 2, "kind": k, "text": t, "reply_to": null, "reply_text": null,
                    "edit_of": null, "attachments": [{"name": "a.jpg"}],
                    "flags": {"transcript": "secret"}, "at": "",
                })),
            }))
            .unwrap()
        };
        let out = super::redact(vec![
            wake("wake", "owner", None, None),
            wake("wake", "owner", Some("axe_control_plane"), None),
            wake("wake", "bot:x", None, None),
            wake("message", "owner", None, Some(("voice", "hello"))),
            wake("button", "owner", None, Some(("button", "t1_a"))),
        ]);
        let bodies: Vec<&str> = out.iter().map(|w| w.body.as_str()).collect();
        assert_eq!(bodies, ["", "note", "note", "", ""]);
        let m = out[3].message.as_ref().unwrap();
        assert_eq!(m.text, "");
        assert_eq!(m.attachments, serde_json::json!([]));
        assert!(m.flags.get("transcript").is_none());
        let b = out[4].message.as_ref().unwrap();
        assert_eq!(b.text, "t1_a");
        assert_eq!(b.attachments, serde_json::json!([]));
    }
}
