//! `axe server`: the only process that opens the database. It serves a small
//! HTTP/1.1 JSON API (one request per connection) and runs the node loop
//! in the same process.

use axe_core::telemetry::job;
use axe_core::telemetry::names::Job;
use axe_core::test_timer::timer;
use std::collections::{BTreeSet, HashMap};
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
use crate::db::{self, Actor, Claim, RunFilter};
use crate::doc;
use crate::form;
use crate::goal;
use crate::hosts::{HostKind, Hosts, Links};
use crate::iam;
use crate::messaging;
use crate::node_bind;
use crate::node_metrics;
use crate::notification::notices::{self, About, Delivery};
use crate::remote;
use crate::routine;
use crate::schedule;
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
mod compress;
mod ingress;
mod node_gate;
mod node_link;
mod nodes_api;
mod rc_hub;
mod refusals;
mod scheduler;
mod tunnel_proxy;
mod tunnel_sessions;

pub const DEFAULT_LISTEN: &str = "127.0.0.1:8790";

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// The most a request with no credential may send, and how long its body may
/// take. The calls that need none (`/login`, a pairing or join code) send
/// well under 4 KiB.
const MAX_ANON_BODY_BYTES: usize = 16 * 1024;
const ANON_BODY_TIMEOUT: Duration = Duration::from_secs(10);
/// `axe tg send-file` bodies carry the raw file (Telegram's 50 MB upload cap).
const MAX_UPLOAD_BYTES: usize = channel::UPLOAD_LIMIT as usize + 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const KEEPALIVE: Duration = Duration::from_secs(15);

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
    /// Records a committed change on `topics` and wakes every waiter. When
    /// the notification log moved since the last one, it is a change of the
    /// Inbox too, and the chat streams look for notification frames
    /// ([`chat_hub::NOTIFICATIONS`]).
    fn bump(&self, topics: &Topics) {
        let g = crate::notification::GENERATION.load(Ordering::Relaxed);
        let moved = self.notified.swap(g, Ordering::Relaxed) != g;
        let noted;
        let topics = match moved && !topics.is_empty() {
            true => {
                noted = topics.clone().with(Topic::Inbox);
                &noted
            }
            false => topics,
        };
        let seq = self.notifier.bump(topics);
        // Two bumps may send out of order: keep the highest, and publish
        // it to the chat hub under the same lock, so its clients see the
        // counter rise.
        self.watch.send_if_modified(|at| {
            let newer = seq > *at;
            if newer {
                let wire = self.notifier.topics_since(*at).wire_names();
                *at = seq;
                let frame = serde_json::json!({ "seq": seq, "topics": wire }).to_string();
                self.hub.publish(chat_hub::CHANGES, frame.into());
            }
            newer
        });
        if moved {
            self.hub
                .publish(chat_hub::CHATS, chat_hub::NOTIFICATIONS.into());
        }
    }
    /// Topics changed strictly after `seen`, or [`Topics::all`] when an
    /// unclassified change happened after `seen`.
    fn topics_since(&self, seen: u64) -> Topics {
        self.notifier.topics_since(seen)
    }
    /// [`Signal::bump`] for a write to the notification log no request made,
    /// if there was one.
    fn nudge_notifications(&self) {
        let g = crate::notification::GENERATION.load(Ordering::Relaxed);
        if self.notified.load(Ordering::Relaxed) != g {
            self.bump(&Topics::of([Topic::Inbox]));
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
    /// Leases, samples and last uses newer than `db`.
    live: Arc<axe_core::live::Live>,
    /// The boot ops token (`$AXE_OPS_TOKEN_FILE`, else `ops.token` beside
    /// the database): the `ops` principal's bindings, login links unless the
    /// owner binds more (`access.rs` `ops_ctx`).
    ops_token: Option<String>,
    /// No auth (`--no-auth`, `[server] no_auth`): every request may. Else
    /// every request needs a credential (a `tokens` row, the ops token or a
    /// browser session): there is no instance token any more.
    no_auth: bool,
    /// An open server on a loopback address with no `[server] domain`: the
    /// host it listens on. It answers only loopback `Host` names and this
    /// one (`access::open_refusal`). `None`: `hosts` decides, or any host.
    local_only: Option<String>,
    /// The change signal: event streams and the Telegram board loops wait
    /// on it.
    changes: Signal,
    stop: Arc<AtomicBool>,
    connections: AtomicUsize,
    /// `[server] max_connections`: connections held at once.
    max_connections: usize,
    relay: node_link::Relay,
    /// The remote-control clients connected over the chat WebSocket.
    rc: Arc<rc_hub::RcHub>,
    /// The Cost reports kept for reuse (`axe_core::usage::CostCache`).
    cost: axe_core::usage::CostCache,
    /// Each node's last admission report and when it arrived, by node id.
    admission: Mutex<HashMap<String, (serde_json::Value, Instant)>>,
    /// The runtime alerts Telegram did not take, which are in the Inbox, and
    /// when each was last tried ([`runtime_alert`]).
    untaken: Mutex<HashMap<String, Instant>>,
    /// When each node in `admission` was last heard (`node_seen`).
    heard: Mutex<HashMap<String, crate::node_watch::Heard>>,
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
    tunnel_slots: Arc<tunnel_proxy::Slots>,
    /// TCP and shell sessions open, per node and in all.
    session_slots: Arc<tunnel_proxy::Slots>,
    /// The open `axe shell --owner` sessions, by their token.
    owner_shells: tunnel_sessions::OwnerShells,
    /// Tunnel access lines queued for one group commit.
    tunnel_log: tunnel_proxy::AccessLog,
    /// Failed Desktop pairing-code redeems, for the rate limit
    /// (`access.rs` `tokens_route`).
    pair_attempts: crate::login::Attempts,
    /// Push dispatch: the node registry and the scheduler's signal
    /// (`scheduler.rs`).
    push: scheduler::Push,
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
    fn read_db(&self) -> MutexGuard<'_, Connection> {
        axe_service::Host::conn(self, true)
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
    fn runtime_names(&self) -> axe_core::usage::RuntimeNames {
        let reports = self.admission.lock().unwrap_or_else(|e| e.into_inner());
        let mut names = axe_core::usage::RuntimeNames::new();
        for (node, (report, _)) in reports.iter() {
            for r in report["runtimes"]["list"].as_array().into_iter().flatten() {
                if let (Some(id), Some(label)) =
                    (r["name"].as_str(), crate::runtime::reported_display_name(r))
                {
                    names
                        .entry(node.clone())
                        .or_default()
                        .insert(id.into(), label.into());
                }
            }
        }
        names
    }
    fn runtimes(&self, node: Option<&str>) -> serde_json::Value {
        let Some(id) = node else {
            return runtimes_view(self);
        };
        // A removed node has no runtimes: its open cards close.
        if reading(|| node_bind::list(&self.conn(), false))
            .is_ok_and(|nodes| nodes.iter().all(|n| n.name != id))
        {
            return json!({"managed": true, "runtimes": [], "stale": false});
        }
        node_link::with_target(Some(id.into()), || runtimes_view(self))
    }
    fn on_bot_node(&self, bot: &str, node: Option<&str>, f: &mut dyn FnMut()) {
        let node = node.map(str::to_string).or_else(|| {
            let n = node_bind::bot_node(&self.conn(), bot).ok()?;
            node_bind::dispatcher_of(&n).map(str::to_string)
        });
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
        // From another node's card: that node gets the runtime, and the
        // bot, which does not live there, keeps its own.
        let home = bot.map(|b| node_bind::bot_node(&self.conn(), b));
        let home = home.transpose()?;
        let away = match (node_link::named(), &home) {
            (Some(n), Some(h)) => node_bind::dispatcher_of(h).is_some_and(|h| h != n),
            _ => false,
        };
        let v = runtime_add(self, actor, harness, bot.filter(|_| !away))?;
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
                Ok(bot) => {
                    primary_of = Some(b.to_string());
                    st.changes.bump(&Topics::of([
                        Topic::Bot(bot.id),
                        Topic::Bots,
                        Topic::Runtimes,
                    ]));
                }
                Err(e) => {
                    axe_core::warn!("axe server: bot {b}: primary {name}: {e:#}");
                    st.changes.bump(&Topics::of([Topic::Runtimes]));
                }
            }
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
    let hold = job.get("hold").cloned();
    let v = relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT).map_err(anyhow::Error::msg)?;
    if let Some(e) = v["error"].as_str() {
        bail!("{e}");
    }
    // Kept so that its lapse, which the node reports, reaches who set it
    // (`admission::lapse_known`).
    if let (Some(hold), Some(node)) = (hold, node) {
        let by = iam::By {
            token_id: None,
            actor: hold["set_by"].as_str().unwrap_or(iam::OWNER).to_string(),
        };
        let target = node_bind::of_dispatcher(&node);
        let kind = admission::HOLD_SET;
        if let Err(e) = iam::record(&st.conn(), &by, kind, &target, &hold, None, remote::epoch()) {
            axe_core::warn!("axe server: admission hold on {node} not recorded: {e:#}");
        }
    }
    Ok(v)
}

/// Has the node apply a registry change (`runtime_add`, `runtime_remove`)
/// or check a login (`runtime_check`).
fn runtime_job(st: &State, job: serde_json::Value) -> Result<serde_json::Value> {
    let node = node_wide(st)?;
    if job["kind"] == "runtime_name" && st.admission()["runtimes"]["display_names"] != true {
        bail!("this node has not reported display name support yet (requires protocol 6)");
    }
    let v = relay_job(st, job, node.as_deref(), FORM_RELAY_TIMEOUT).map_err(anyhow::Error::msg)?;
    if let Some(e) = v["error"].as_str() {
        bail!("{e}");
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
fn wake_hold(st: &State, b: &bot::Bot) -> Option<bot::WakeHold> {
    let node = b.node.as_deref().unwrap_or(node_bind::DEFAULT);
    let runtimes = crate::runtime::view(&st.node_admission(node));
    let list = runtimes["runtimes"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    // Its list as that node gets it (tuples elsewhere dropped).
    let rule_uses = {
        let conn = st.conn();
        bot::next_wake_layers(&conn, &b.name, Some(node))
            .map(|l| {
                crate::runtime_config::RuntimeConfig::resolve(
                    &l,
                    crate::runtime_config::Limits::ANY,
                )
                .uses
            })
            .unwrap_or_default()
    };
    crate::runtime::wake_hold(
        list,
        &b.agent,
        b.backup.as_deref(),
        &rule_uses,
        remote::epoch(),
    )
    .map(|h| h.for_api())
}

/// The node's runtimes ([`crate::runtime::view`]) with each one's uses:
/// the bots on that node it is the first choice (primary), the next named
/// runtime (backup) or a later entry (fallback) of in their lists, and
/// `tasks` when selection rules pick its harness for tasks (no rule: claude-code).
fn runtimes_view(st: &State) -> serde_json::Value {
    let mut v = crate::runtime::view(&st.admission());
    let (bots, rules) = {
        let conn = st.conn();
        (
            crate::bot::list(&conn).unwrap_or_default(),
            crate::rule::list(&conn).unwrap_or_default(),
        )
    };
    // Each bot's list on this node, and the harnesses tasks may run on, as
    // the resolver gives them (`runtime_config`).
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    let limits = Limits::of(&st.cfg, &[], None);
    // A runtime serves only the bots on its own node.
    let here = st.report_node().map(|id| node_bind::of_dispatcher(&id));
    let bots: Vec<(String, String, Option<String>, Vec<crate::rule::Use>)> = bots
        .into_iter()
        .filter(|b| match (b.node.as_deref(), here.as_deref()) {
            (Some(n), Some(h)) => {
                n == h || n == node_bind::DEFAULT || b.allowed_nodes.iter().any(|a| a == h)
            }
            _ => true,
        })
        .map(|b| {
            // Its list apart from any run, then what `channel=` rules add.
            let channels = crate::rule::CHANNELS.iter().map(|c| Some(c.to_string()));
            let mut uses: Vec<crate::rule::Use> = vec![];
            for channel in std::iter::once(None).chain(channels) {
                let subject = crate::rule::Subject {
                    bot: Some(b.name.clone()),
                    labels: b.labels.clone(),
                    repos: b.repos.clone().unwrap_or_default(),
                    channel,
                    ..Default::default()
                };
                let l = Layers {
                    rule: crate::rule::select(&rules, &subject).cloned(),
                    ..Default::default()
                }
                .on(here.as_deref());
                // Only a matched rule names fallbacks, not the built-in default.
                if l.rule.is_some() {
                    for u in RuntimeConfig::resolve(&l, limits).uses {
                        if !uses.contains(&u) {
                            uses.push(u);
                        }
                    }
                }
            }
            (b.name, b.agent, b.backup, uses)
        })
        .collect();
    let task_rules: Vec<Layers> = match rules.is_empty() {
        true => vec![Layers::default()],
        false => rules
            .into_iter()
            .filter(|r| r.matcher.bot.is_none() && r.matcher.channel.is_none())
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

/// The runtimes a rule is checked against, each tagged with its node
/// (`node`: the node id): a rule scoped to a bot (owning it, or matching
/// `owner=bot:<b>` / `bot=<b>`) uses its allowed nodes' reports, a shared
/// rule every node's. An explicit `node/runtime` tuple must name an
/// enrolled node, within the bot's allowed nodes for a scoped rule (the G3
/// ceiling: a bot writes tuples only on its own allowed nodes); a bot's own
/// rule uses only runtimes its nodes have and are enabled.
fn rule_runtimes(
    st: &State,
    owner: Option<&str>,
    rule: &crate::rule::NewRule,
) -> Result<Vec<serde_json::Value>> {
    let scope = owner
        .or(rule.matcher.owner.as_deref())
        .and_then(|o| o.strip_prefix("bot:"))
        .or(rule.matcher.bot.as_deref());
    let allowed: Option<Vec<String>> = match scope {
        Some(b) => Some(node_bind::allowed(&st.conn(), b)?),
        None => None,
    };
    for u in rule.uses.iter().filter(|u| u.is_tuple()) {
        let id = u.node.as_deref().unwrap_or_default();
        let n = node_bind::of_dispatcher(id);
        if node_bind::state(&st.conn(), id)?.is_none_or(|s| s == "removed") {
            return Err(HttpError(
                400,
                format!("use {u}: no enrolled node {id} (see axe node list)"),
            )
            .into());
        }
        if let (Some(b), Some(a)) = (scope, &allowed) {
            if !a.iter().any(|x| *x == n || x == node_bind::DEFAULT) {
                let shown: Vec<&str> = a
                    .iter()
                    .map(|x| node_bind::dispatcher_of(x).unwrap_or(x))
                    .collect();
                return Err(HttpError(
                    403,
                    format!(
                        "use {u}: node {id} is not one of bot {b}'s allowed nodes ({}); \
                         allowing a node is the owner's (`axe bot set {b} --allow-node {id}`)",
                        shown.join(", ")
                    ),
                )
                .into());
            }
        }
    }
    if owner.is_none() && rule.uses.iter().all(|u| crate::harness::known(&u.harness)) {
        return Ok(vec![]);
    }
    let nodes: Vec<String> = match &allowed {
        Some(a) => a.clone(),
        None => {
            let reports = st.admission.lock().unwrap_or_else(|e| e.into_inner());
            reports
                .keys()
                .map(|k| node_bind::of_dispatcher(k))
                .collect()
        }
    };
    let mut list: Vec<serde_json::Value> = Vec::new();
    let mut reported = false;
    for n in &nodes {
        let view = crate::runtime::view(&st.node_admission(n));
        reported |= !view["report_age_seconds"].is_null();
        let id = node_bind::dispatcher_of(n).unwrap_or(n);
        for mut r in view["runtimes"].as_array().cloned().unwrap_or_default() {
            r["node"] = json!(id);
            list.push(r);
        }
    }
    let Some(owner) = owner else { return Ok(list) };
    let shown = nodes
        .iter()
        .map(|n| node_shown(n))
        .collect::<Vec<_>>()
        .join(", ");
    let usable = |r: &serde_json::Value| r["pending"] != true && r["state"] != "disabled";
    for u in &rule.uses {
        let on = |r: &serde_json::Value| u.node.as_deref().is_none_or(|n| r["node"] == n);
        let fits = |r: &serde_json::Value| {
            on(r) && axe_core::placement::runtimes_of(std::slice::from_ref(r), u).len() == 1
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
            None if !reported => format!(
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
                 nodes have and are enabled (`axe runtimes list --node ID`), and adding or \
                 enabling one is the owner's: ask the owner"
            ),
        )
        .into());
    }
    Ok(list)
}

/// Whether bot `owner` may select primary or backup `name` on `node`:
/// `node` must have reported its runtimes since the server started, and the
/// resolved runtime must be enabled (neither pending nor disabled). Unlike
/// [`bot_runtime_ok`], never falls back to server `[agents.*]` config or allows
/// disabled runtimes. 403 otherwise.
fn bot_selected_runtime_ok(st: &State, owner: &str, node: &str, name: &str) -> Result<()> {
    let view = crate::runtime::view(&st.node_admission(node));
    let shown = node_shown(node);
    if view["report_age_seconds"].is_null() {
        return Err(HttpError(
            403,
            format!(
                "{owner} may not select runtime {name:?}: {shown} has not reported its runtimes \
                 since the server started; a bot selects only enabled runtimes its node \
                 reports (`axe runtimes list --node ID`), and adding or enabling one is the \
                 owner's: ask the owner"
            ),
        )
        .into());
    }
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    let enabled: Vec<serde_json::Value> = list
        .iter()
        .filter(|r| r["pending"] != true && r["state"] != "disabled")
        .cloned()
        .collect();
    if let Some(r) = crate::runtime::resolve_listed(&list, name) {
        if r["state"] != "disabled" {
            return Ok(());
        }
        let rname = r["name"].as_str().unwrap_or(name);
        return Err(HttpError(
            403,
            format!(
                "{owner} may not select runtime {name:?}: runtime {rname} on {shown} is disabled; \
                 a bot selects only enabled runtimes its node has ({}), and enabling one is \
                 the owner's: ask the owner",
                runtime_names(&enabled)
            ),
        )
        .into());
    }
    let why = if list
        .iter()
        .any(|r| r["pending"] == true && (r["name"] == name || r["agent"] == name))
    {
        format!("runtime {name:?} on {shown} is still being added")
    } else {
        format!(
            "no enabled runtime of {shown} matches {name:?}; it has {}",
            runtime_names(&enabled)
        )
    };
    Err(HttpError(
        403,
        format!(
            "{owner} may not select runtime {name:?}: {why}; a bot selects only enabled \
             runtimes its node has (`axe runtimes list --node ID`), and adding or enabling one \
             is the owner's: ask the owner"
        ),
    )
    .into())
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
/// `missing`, each pinned runtime or `use` entry it cannot serve (none of
/// its runtimes, or only disabled ones).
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
        .filter(|n| crate::runtime::resolve_listed(&list, n).is_none())
        .cloned()
        .collect();
    for u in &config.uses {
        let fit = axe_core::placement::runtimes_of(&list, u);
        if fit.iter().all(|r| r["state"] == "disabled") {
            let s = u.to_string();
            if !missing.contains(&s) {
                missing.push(s);
            }
        }
    }
    let names: Vec<&str> = list.iter().filter_map(|r| r["name"].as_str()).collect();
    json!({"runtimes": names, "missing": missing, "stale": view["stale"]})
}

/// A task's or bot's flat selection (`axe rule explain`, `rule.explain`):
/// its plan (allowed nodes, constraints, walk list), every (node, runtime)
/// tuple in order with its status (`live`, `offline`, `full`, `out`,
/// `filtered`, each with why) and the chosen one, and the resolved config
/// on the chosen node (the node config's limits as this server reads
/// them), and with none chosen, `unplaced` ([`unplaced`]). `on`: a bot's runs on one channel or in one context; without it,
/// `channel_rules` names the `channel=` rules left out.
fn runtime_config_view(
    st: &State,
    task: Option<i64>,
    bot: Option<&str>,
    on: axe_service::ExplainOn,
) -> Result<serde_json::Value> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    use axe_service::ExplainOn;
    let now = remote::epoch();
    let mut channel: Option<String> = None;
    let mut context: Option<String> = None;
    let mut channel_rules: Vec<String> = vec![];
    let (plan, kind) = {
        let conn = st.conn();
        match (task, bot) {
            (Some(id), None) => (axe_core::placement::for_task(&conn, id)?, lease_kind(true)),
            (None, Some(b)) => {
                let id = bot::get(&conn, b)?.id;
                match on {
                    ExplainOn::Any => {
                        channel_rules = crate::rule::channel_rules(&conn, b)?
                            .iter()
                            .map(crate::rule::Rule::key)
                            .collect();
                    }
                    ExplainOn::Channel(c) => {
                        crate::rule::check_channel(c)
                            .map_err(|e| HttpError(400, format!("{e:#}")))?;
                        channel = Some(c.to_string());
                    }
                    ExplainOn::Context(k) => {
                        let key = axe_core::bot_context::resolve(&conn, id, k)
                            .map_err(|e| HttpError(400, format!("{e:#}")))?;
                        channel = axe_core::bot_context::channel_of(&key).map(String::from);
                        context = Some(key);
                    }
                }
                let plan = axe_core::placement::for_bot(&conn, b, channel.as_deref())?;
                // A context that has not run yet places as its channel does.
                let ctx = match &context {
                    Some(k) => axe_core::bot_context::find(&conn, id, k)?,
                    None => None,
                };
                let plan = match ctx {
                    Some(c) => axe_core::placement::for_context(&conn, plan, c, now * 1000)?,
                    None => plan,
                };
                (plan, lease_kind(false))
            }
            _ => bail!("give exactly one of task or bot"),
        }
    };
    let push = scheduler::push_nodes(st);
    let res = scheduler::resolve(st, &push, &plan, kind, now)?;
    let tuples: Vec<serde_json::Value> = res
        .tuples
        .iter()
        .zip(&res.status)
        .enumerate()
        .map(|(i, (t, status))| {
            let seen = res.seen.get(&t.node);
            let mut v = json!({
                "tuple": t.label(),
                "node": t.node,
                "runtime": t.runtime,
                "entry": t.entry.to_string(),
                "chosen": res.chosen == Some(i),
            });
            // `status` (live, offline, full, out, filtered) and its `why`.
            if let Ok(serde_json::Value::Object(s)) = serde_json::to_value(status) {
                for (k, x) in s {
                    v[k] = x;
                }
            }
            if let Some(limits) = seen
                .and_then(|s| t.listed(&s.view))
                .and_then(|r| r.get("model_limits"))
            {
                v["model_limits"] = limits.clone();
            }
            if t.session {
                v["session"] = json!(true);
            }
            if seen.is_some_and(|s| s.outdated) {
                v["upgrade_required"] = json!(true);
            }
            if seen.is_some_and(|s| s.draining) {
                v["draining"] = json!(true);
            }
            v
        })
        .collect();
    let chosen = res.chosen.map(|i| res.tuples[i].clone());
    let (layers, limits, node) = {
        let conn = st.conn();
        // The config on the chosen tuple's node (else the first one's).
        let node = chosen
            .as_ref()
            .map(|t| t.node.clone())
            .or_else(|| {
                res.tuples
                    .iter()
                    .find(|t| t.filtered.is_none())
                    .map(|t| t.node.clone())
            })
            .or_else(|| plan.nodes.first().cloned())
            .unwrap_or_else(|| node_bind::UNBOUND.to_string());
        match (task, bot) {
            (Some(id), None) => {
                let task = db::get_task(&conn, id)?;
                (
                    Layers::of_task_on(&conn, id, Some(&node))?,
                    Limits::of(&st.cfg, &task.labels, task.owner.as_deref()),
                    node,
                )
            }
            (None, Some(b)) => (
                Layers::of_bot_on(&conn, b, channel.as_deref(), Some(&node))?,
                Limits::of(&st.cfg, &[], None),
                node,
            ),
            _ => bail!("give exactly one of task or bot"),
        }
    };
    let config = RuntimeConfig::resolve(&layers, limits);
    let on_node = runtimes_on_node(st, &node, &config);
    let unplaced = match chosen {
        Some(_) => None,
        None => Some(unplaced(
            st,
            &push,
            &plan,
            &res,
            task.map(|id| (id, &layers)),
            config.max_resumes,
            now,
        )?),
    };
    let mut v = json!({
        "plan": plan,
        "tuples": tuples,
        "chosen": chosen.as_ref().map(|t| t.label()),
        "layers": layers,
        "config": config,
        "node": node,
        "on_node": on_node,
    });
    if let Some(u) = unplaced {
        v["unplaced"] = u;
    }
    if let Some(c) = channel {
        v["channel"] = json!(c);
    }
    if let Some(c) = context {
        v["context"] = json!(c);
    }
    if !channel_rules.is_empty() {
        v["channel_rules"] = json!(channel_rules);
    }
    Ok(v)
}

/// What becomes of work no tuple can run now (`axe rule explain`):
/// `then` is `resume` (a task's session goes on, on `runtime` of `node`,
/// if its own `--use` allows it), `escalate` (`node` is offered the task, has no
/// runtime for any entry and escalates it, `Dispatcher::missing`) or `wait`;
/// `nodes`, each node it may go to with its `state`; and `fits`, whether any
/// entry has a runtime on them by their last reports.
fn unplaced(
    st: &State,
    push: &[String],
    plan: &axe_core::placement::Plan,
    res: &scheduler::Resolved,
    task: Option<(i64, &crate::runtime_config::Layers)>,
    max_resumes: Option<u64>,
    now: i64,
) -> Result<serde_json::Value> {
    let fits = res.tuples.iter().any(|t| t.filtered.is_none());
    let nodes = scheduler::fallback(st, push, plan, res, lease_kind(task.is_some()))?;
    let state = |n: &str, s: &scheduler::Seen| match () {
        _ if n == node_bind::UNBOUND => "not_allowed",
        _ if s.outdated => "outdated",
        _ if s.view.live && !s.view.room => "full",
        _ if s.view.live && fits => "unhealthy",
        _ if s.view.live => "no_runtime",
        _ if s.draining => "draining",
        _ => "offline",
    };
    let mut v = json!({
        "then": "wait",
        "fits": fits,
        "nodes": nodes
            .iter()
            .map(|(n, s)| json!({"node": n, "state": state(n, s)}))
            .collect::<Vec<_>>(),
    });
    // The node it is offered to, which escalates only tasks (a bot's wakes
    // wait there).
    let offered = nodes.iter().find(|(_, s)| s.view.live && s.view.room);
    let (Some((id, layers)), Some((node, seen))) = (task, offered) else {
        return Ok(v);
    };
    // As the node resumes it (`Dispatcher::admit_claimed`).
    let session =
        db::session(&st.conn(), id)?.filter(|s| max_resumes.is_none_or(|max| s.resume_count < max));
    let runtime = session.and_then(|s| {
        let list = seen.view.runtimes.as_deref().unwrap_or_default();
        crate::runtime::resolve_listed(list, &s.agent)
            .filter(|r| {
                layers.task_allows_resume(|u| crate::runtime::listed_serves(r, u))
                    && crate::runtime::listed_runs(r, None, now)
                    && !crate::runtime::listed_limits(r)
                        .iter()
                        .any(|l| l.holds(plan.model_on(node, r, None).as_deref(), now))
            })
            .and_then(|r| r["name"].as_str().map(String::from))
    });
    if let Some(r) = runtime {
        v["then"] = json!("resume");
        v["runtime"] = json!(r);
        v["node"] = json!(node);
    } else if !fits {
        v["then"] = json!("escalate");
        v["node"] = json!(node);
    }
    Ok(v)
}

/// The lease kind of a task (`true`) or bot.
fn lease_kind(task: bool) -> &'static str {
    match task {
        true => axe_core::lease::TASK,
        false => axe_core::lease::BOT,
    }
}

/// What each runtime of node `node`'s report `runtimes` is, by its Inbox
/// group.
fn reported_states(node: &str, runtimes: &serde_json::Value) -> Vec<(String, String)> {
    let list = runtimes["list"].as_array().into_iter().flatten();
    list.filter_map(|r| {
        let (name, state) = (r["name"].as_str()?, r["state"].as_str()?);
        let group = axe_core::notification::inbox::runtime_group(node, name);
        Some((group, state.to_string()))
    })
    .collect()
}

/// The service layer's view of this server ([`axe_service::Host`]).
impl axe_service::Host for State {
    fn runtime_names(&self) -> axe_core::usage::RuntimeNames {
        crate::core::Axe::runtime_names(self)
    }

    fn runtime_states(&self) -> HashMap<String, String> {
        let reports = self.admission.lock().unwrap_or_else(|e| e.into_inner());
        reports
            .iter()
            .flat_map(|(node, (report, _))| reported_states(node, &report["runtimes"]))
            .collect()
    }

    fn cost_cache(&self) -> &axe_core::usage::CostCache {
        &self.cost
    }

    fn conn(&self, read: bool) -> MutexGuard<'_, Connection> {
        let (kind, (conn, waited)) = if read {
            ("read", self.db.read())
        } else {
            ("write", self.db.write())
        };
        self.metrics.db_lock_on(kind, waited);
        conn
    }

    fn owned_work_enforced(&self) -> bool {
        self.cfg.server.owned_work == crate::config::OwnedWork::Enforce
    }

    fn node_binding_enforced(&self) -> bool {
        self.cfg.server.node_binding == crate::config::NodeBinding::Enforce
    }

    fn rule_runtimes(
        &self,
        owner: Option<&str>,
        rule: &crate::rule::NewRule,
    ) -> Result<Vec<serde_json::Value>, axe_service::ServiceError> {
        rule_runtimes(self, owner, rule).map_err(service_error)
    }

    fn runtime_config(
        &self,
        task: Option<i64>,
        bot: Option<&str>,
        on: axe_service::ExplainOn,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        runtime_config_view(self, task, bot, on).map_err(service_error)
    }

    fn check_agent(
        &self,
        agent: Option<&str>,
        owner: Option<&str>,
    ) -> Result<(), axe_service::ServiceError> {
        if let (Some(name), Some(owner)) = (agent, owner) {
            let node = node_bind::owner_node(&self.conn(), Some(owner))?;
            let view = crate::runtime::view(&self.node_admission(&node));
            if view["runtimes"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|r| r["name"] == name && r["pending"] != true)
            }) {
                return Ok(());
            }
        }
        State::check_agent(self, |c| c.validate_agent(agent)).map_err(service_error)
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

    fn docs(&self) -> &doc::Store {
        &self.docs
    }

    fn doc_url(&self, path: &str) -> Option<String> {
        self.links().doc(path)
    }

    fn blobs(&self) -> &blob::Store {
        &self.blobs
    }

    fn blob_refs_list(&self) -> Result<serde_json::Value, axe_service::ServiceError> {
        let run = || -> Result<serde_json::Value> {
            let refs = self.refs.index(Some(&self.docs), || self.conn())?;
            let mut out = Vec::new();
            for meta in self.blobs.list()? {
                let mut v = serde_json::to_value(&meta)?;
                let r = refs.get(&meta.sha256).cloned().unwrap_or_default();
                v["names"] = json!(r.names);
                v["tasks"] = json!(r.tasks);
                out.push(v);
            }
            Ok(serde_json::Value::Array(out))
        };
        run().map_err(service_error)
    }

    fn blob_resolve(&self, url: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        let run = || -> Result<serde_json::Value> {
            let (sha, name) = match crate::blob_refs::signed_links(url).into_iter().next() {
                Some(hit) => hit,
                None => {
                    let maps = self.refs.link_maps(Some(&self.docs))?;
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
            let meta = self
                .blobs
                .stat(&sha)?
                .ok_or_else(|| HttpError(404, format!("blob {sha} not found")))?;
            let mut v = serde_json::to_value(&meta)?;
            v["name"] = json!(name);
            Ok(v)
        };
        run().map_err(service_error)
    }

    fn blob_link_url(&self, path: &str) -> Option<String> {
        self.links().blob(path)
    }

    fn service_tunnels(&self) -> Option<crate::service::Tunnels> {
        service_tunnels(self)
    }

    fn service_log(
        &self,
        dispatcher: Option<String>,
        service: &str,
        lines: u64,
    ) -> serde_json::Value {
        let query = json!({"kind":"service_log","service":service,"lines":lines});
        relay(self, dispatcher, query)
    }

    fn tunnels_enabled(&self) -> bool {
        self.hosts.is_some() && self.tunnels_on
    }

    fn tunnel_url(&self, id: &str) -> Option<String> {
        self.hosts
            .as_ref()
            .filter(|_| self.tunnels_on)
            .map(|h| format!("{}/", h.tunnel_url(id)))
    }

    fn tunnel_settle(&self) {
        tunnel_proxy::settle(self);
    }

    fn tunnel_config(&self) -> (i64, tunnel::Caps) {
        (
            i64::try_from(self.cfg.tunnels.default_ttl_seconds).unwrap_or(i64::MAX),
            tunnel::Caps {
                per_owner: self.cfg.tunnels.max_per_owner,
                open: self.cfg.tunnels.max_open,
            },
        )
    }

    fn node_for_work(&self, work: &str) -> Option<String> {
        node_link::for_work(self, work)
    }

    fn changed(&self) {
        self.changes.bump(&Topics::all());
    }

    fn changed_on(&self, topics: &Topics) {
        self.changes.bump(topics);
    }

    fn chat_changed(&self, chat: i64) {
        use crate::messaging::EventSink;
        self.chat_sink()
            .emit(crate::messaging::CoreEvent::ChatChanged { chat });
    }

    fn rc_clients(&self) -> Vec<serde_json::Value> {
        self.rc
            .list()
            .into_iter()
            .map(|c| serde_json::to_value(c).unwrap_or_default())
            .collect()
    }

    fn rc_request(
        &self,
        client: &str,
        req: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        self.rc.request(client, req, timeout)
    }

    fn admission_view(&self) -> serde_json::Value {
        self.admission()
    }

    fn admission_job(
        &self,
        job: serde_json::Value,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        node_admission_job(self, job).map_err(service_error)
    }

    fn press_retro(
        &self,
        bot: &str,
        msg: i64,
        data: &str,
        actor: &Actor,
    ) -> Result<(), axe_service::ServiceError> {
        self.telegram
            .as_ref()
            .ok_or_else(|| axe_service::ServiceError::new(409, "retro service unavailable"))?
            .desktop_press(self, bot, msg, data, actor)
            .map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))
    }

    fn accept_recs(
        &self,
        actor: &Actor,
        items: &[crate::ask::RetroItem],
    ) -> Result<usize, axe_service::ServiceError> {
        crate::core::Axe::accept_recs(self, actor, items)
            .map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))
    }

    fn forms(&self) -> &form::Forms {
        &self.forms
    }

    fn form_page(&self) -> &str {
        &self.form_page
    }

    fn form_sender_ok(&self, bot: &str) -> Result<(), axe_service::ServiceError> {
        form_sender(self, bot).map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))
    }

    fn form_sign(
        &self,
        req: &crate::sealed::Request,
        asker: Option<String>,
        now: i64,
    ) -> Result<form::Form, axe_service::ServiceError> {
        sign_form(self, req, asker, now).map_err(service_error)
    }

    fn form_prompt(&self, form: &form::Form, bot: &str) -> serde_json::Value {
        form_prompt(self, form, bot)
    }

    fn form_post(
        &self,
        form: &form::Form,
        chat: i64,
        who: &str,
        chain: crate::messaging::Chain,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        form_post(self, form, chat, who, chain).map_err(service_error)
    }

    fn form_event(&self, form: &form::Form, body: &str) {
        form_event(self, form, body);
    }

    fn form_submit(&self, sealed: &str) -> Result<form::Form, axe_service::ServiceError> {
        crate::core::Axe::form_submit(self, sealed)
            .map_err(|e| axe_service::ServiceError::new(409, format!("{e:#}")))
    }

    fn portal_url(&self) -> Option<String> {
        self.links().portal()
    }

    fn page_url(&self, path: &str) -> Option<String> {
        self.links().page(path)
    }

    fn login_link(
        &self,
        ttl: i64,
        next: Option<&str>,
        role: Option<&str>,
        by: &iam::By,
    ) -> Result<(String, i64), axe_service::ServiceError> {
        login_path(self, ttl, next, role, by).map_err(service_error)
    }

    fn owner_alert(&self, bot: &str, text: &str) -> serde_json::Value {
        owner_alert(self, bot, text)
    }

    fn on_cross_bot_denial(
        &self,
        principal: &str,
        bot: &str,
        perm: &str,
        policy: Option<&str>,
        method: &str,
        path: &[String],
    ) {
        access::cross_bot_denial(self, principal, bot, Some(perm), policy, method, path);
    }

    fn chat_sink(&self) -> Box<dyn crate::messaging::EventSink + '_> {
        Box::new(self.chat_sink())
    }

    fn bot_runtime_ok(&self, node: &str, agent: &str) -> Result<(), axe_service::ServiceError> {
        bot_runtime_ok(self, node, agent).map_err(service_error)
    }

    fn bot_selected_runtime_ok(
        &self,
        owner: &str,
        node: &str,
        agent: &str,
    ) -> Result<(), axe_service::ServiceError> {
        bot_selected_runtime_ok(self, owner, node, agent).map_err(service_error)
    }

    fn bot_wake_hold(&self, bot: &bot::Bot) -> Option<bot::WakeHold> {
        wake_hold(self, bot)
    }

    fn bot_edit(
        &self,
        actor: &Actor,
        name: &str,
        edit: &bot::Edit,
        why: &str,
    ) -> Result<bot::Bot, axe_service::ServiceError> {
        crate::core::Axe::bot_edit(self, actor, name, edit, why).map_err(service_error)
    }

    fn bot_change_in(
        &self,
        actor: &Actor,
        name: &str,
        action: &str,
        context: Option<&str>,
    ) -> Result<bot::Bot, axe_service::ServiceError> {
        crate::core::Axe::bot_change_in(self, actor, name, action, context).map_err(service_error)
    }

    fn bot_archive_notes(
        &self,
        bot: &bot::Bot,
        actor: &str,
        text: &str,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        archive_notes(self, bot, actor, text).map_err(service_error)
    }

    fn bot_renamed(&self, actor: &Actor, bot: bot::Bot, moved: bot::Renamed) -> serde_json::Value {
        bot_renamed(self, actor, bot, moved)
    }

    fn bot_archived(&self, bot: &str) {
        channel_api::bot_archived(self, bot);
    }

    fn bot_run_log(
        &self,
        run_id: i64,
        query: &[(String, String)],
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let q = |k: &str| {
            query
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        let after = q("after")
            .map(|v| {
                v.parse::<u64>().map_err(|_| {
                    axe_service::ServiceError::bad_request(format!("invalid after {v:?}"))
                })
            })
            .transpose()?;
        let before = q("before")
            .map(|v| {
                v.parse::<u64>().map_err(|_| {
                    axe_service::ServiceError::bad_request(format!("invalid before {v:?}"))
                })
            })
            .transpose()?;
        let run = bot::get_run(&self.conn(), run_id).map_err(service_error)?;
        let owner = Some(run.dispatcher.clone());
        let mut relay_q = json!({"kind":"bot_log","run":run.id});
        relay_q["after"] = json!(after);
        relay_q["before"] = json!(before);
        relay_q["generation"] = json!(q("generation"));
        let mut response = relay(self, owner, relay_q);
        response["run"] = serde_json::to_value(run).map_err(|e| service_error(e.into()))?;
        Ok(response)
    }

    fn bot_run_meta(&self, run_id: i64) -> Result<serde_json::Value, axe_service::ServiceError> {
        let mut meta = crate::run_meta::bot_run(&self.conn(), run_id).map_err(service_error)?;
        let owner = meta["run"]["dispatcher"].as_str().map(String::from);
        meta["files"] = relay(
            self,
            owner,
            json!({"kind":"bot_log_meta","run":meta["run"]["id"]}),
        );
        Ok(meta)
    }

    fn bot_board(
        &self,
        name: &str,
        since: Option<i64>,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let b = crate::core::Axe::board(self, name, since, self.links().portal().as_deref())
            .map_err(service_error)?;
        serde_json::to_value(b).map_err(|e| service_error(e.into()))
    }

    fn bot_board_items(&self, name: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        let items = crate::core::Axe::board_items(self, name).map_err(service_error)?;
        serde_json::to_value(items).map_err(|e| service_error(e.into()))
    }

    fn bot_board_add(
        &self,
        actor: &Actor,
        name: &str,
        item: &crate::board::NewItem,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out = crate::core::Axe::board_add(self, actor, name, item).map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_board_edit(
        &self,
        actor: &Actor,
        name: &str,
        id: i64,
        edit: &crate::board::ItemEdit,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out =
            crate::core::Axe::board_edit(self, actor, name, id, edit).map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_board_state(
        &self,
        actor: &Actor,
        name: &str,
        id: i64,
        state: &str,
        why: &str,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out = crate::core::Axe::board_state(self, actor, name, id, state, why)
            .map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_board_park(
        &self,
        actor: &Actor,
        name: &str,
        park: &crate::board::Park,
        wake: bool,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out =
            crate::core::Axe::board_park(self, actor, name, park, wake).map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_board_views(&self, name: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out = crate::core::Axe::board_views(self, name).map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_board_view_set(
        &self,
        actor: &Actor,
        name: &str,
        channel: &str,
        chat: i64,
        thread: i64,
        edit: &crate::board::ViewEdit,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let out = crate::core::Axe::board_view_set(self, actor, name, channel, chat, thread, edit)
            .map_err(service_error)?;
        serde_json::to_value(out).map_err(|e| service_error(e.into()))
    }

    fn bot_channel_running(&self, id: i64) -> bool {
        channel_api::running(self, id)
    }

    fn bot_channel_connect(
        &self,
        name: &str,
        _kind: &str,
        body: serde_json::Value,
        actor: Actor,
    ) -> Result<axe_service::Reply, axe_service::ServiceError> {
        let r = channel_api::connect_json(self, name, body, actor).map_err(service_error)?;
        Ok(axe_service::Reply {
            status: r.status,
            body: axe_service::Body::Encoded(r.body),
        })
    }

    fn bot_channel_set(
        &self,
        name: &str,
        _kind: &str,
        body: serde_json::Value,
        actor: Actor,
    ) -> Result<axe_service::Reply, axe_service::ServiceError> {
        let r = channel_api::patch_json(self, name, body, actor).map_err(service_error)?;
        Ok(axe_service::Reply {
            status: r.status,
            body: axe_service::Body::Encoded(r.body),
        })
    }

    fn bot_channel_pair(
        &self,
        name: &str,
        _kind: &str,
        actor: Actor,
    ) -> Result<axe_service::Reply, axe_service::ServiceError> {
        let r = channel_api::pair_bot(self, name, actor).map_err(service_error)?;
        Ok(axe_service::Reply {
            status: r.status,
            body: axe_service::Body::Encoded(r.body),
        })
    }

    fn bot_channel_rm(
        &self,
        name: &str,
        _kind: &str,
        actor: Actor,
    ) -> Result<axe_service::Reply, axe_service::ServiceError> {
        let r = channel_api::remove_bot(self, name, actor).map_err(service_error)?;
        Ok(axe_service::Reply {
            status: r.status,
            body: axe_service::Body::Encoded(r.body),
        })
    }

    fn bot_tg_action(
        &self,
        name: &str,
        action: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        tg_json_action(self, name, action, body).map_err(service_error)
    }

    fn owner_identity_cleared(&self) {
        if let Some(gw) = &self.telegram {
            gw.set_owner(None);
        }
    }

    fn setup_view(&self) -> Result<serde_json::Value, axe_service::ServiceError> {
        let view = setup_view(self).map_err(service_error)?;
        serde_json::to_value(view).map_err(|e| service_error(e.into()))
    }

    fn setup_dismiss(
        &self,
        id: &str,
        dismissed: bool,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        self.setup
            .set(id, dismissed)
            .map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))?;
        self.setup_view()
    }

    fn label_rename_warnings(&self, from: &str, to: &str) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.cfg.metrics.labels.iter().any(|p| p == from) {
            warnings.push(format!(
                "server config [metrics] labels names {from}: change it to {to} and restart the server"
            ));
        }
        if self
            .cfg
            .rules
            .iter()
            .any(|r| r.matcher.label.as_deref() == Some(from))
        {
            warnings.push(format!(
                "a server config [[rule]] matches label {from}: change it to {to} (and on each node's config)"
            ));
        }
        warnings
    }

    fn run_log(
        &self,
        run: serde_json::Value,
        owner: Option<String>,
        query: &[(String, String)],
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let q = |k: &str| {
            query
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        let after = q("after").and_then(|v| v.parse::<u64>().ok());
        let before = q("before").and_then(|v| v.parse::<u64>().ok());
        let run_id = run["id"].as_i64().unwrap_or_default();
        let mut relay_q = json!({"kind": "log", "run": run_id});
        relay_q["after"] = json!(after);
        relay_q["before"] = json!(before);
        relay_q["generation"] = json!(q("generation"));
        let mut response = relay(self, owner, relay_q);
        response["run"] = run;
        Ok(response)
    }

    fn run_meta_files(&self, run_id: i64, owner: Option<String>) -> serde_json::Value {
        relay(self, owner, json!({"kind": "log_meta", "run": run_id}))
    }

    fn owner_view(
        &self,
        view: &str,
        bot: &str,
        arg: &str,
    ) -> Result<String, axe_service::ServiceError> {
        crate::core::Axe::view(self, view, bot, arg, self.links().portal().as_deref())
            .map_err(service_error)
    }

    fn resolve_refs(
        &self,
        who: &str,
        iam: Option<&axe_core::iam::Ctx>,
        ids: &[String],
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let conn = self.conn();
        let src = crate::refs::Sources {
            conn: &conn,
            docs: Some(&self.docs),
            blobs: Some(&self.blobs),
            links: self.links(),
            who,
            iam,
            now: crate::remote::epoch(),
        };
        let resolved = crate::refs::resolve(&src, ids).map_err(service_error)?;
        serde_json::to_value(resolved).map_err(|e| service_error(e.into()))
    }

    fn search(
        &self,
        who: &str,
        iam: Option<&axe_core::iam::Ctx>,
        q: &str,
        kinds: &[axe_core::search::SearchKind],
        scope_chat_id: Option<i64>,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        // Reconcile docs.git incrementally if docs are requested. If git sync
        // fails, keep previously indexed docs searchable and flag staleness.
        let mut docs_stale = false;
        if kinds.contains(&axe_core::search::SearchKind::Doc) {
            if let Err(e) = axe_core::search::sync_docs(
                &self.db,
                &self.docs,
                axe_core::search::DEFAULT_BATCH_SIZE,
            ) {
                axe_core::warn!("search: docs sync failed: {e:#}");
                docs_stale = true;
            }
        }

        let (conn, _) = self.db.read();
        // Verify scope=chat:<id> membership before allowing contextual boost
        // so a scope hint can never broaden visibility or probe chat membership.
        let (verified_chat_id, verified_chat_bot) = match scope_chat_id {
            Some(cid) => match crate::messaging::get(&conn, who, cid) {
                Ok(chat) => {
                    let bot = chat
                        .members
                        .iter()
                        .find(|m| m.principal.starts_with("bot:"))
                        .map(|m| m.principal.clone());
                    (Some(cid), bot)
                }
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let req = axe_core::search::SearchRequest {
            q,
            kinds: kinds.to_vec(),
            scope_chat_id: verified_chat_id,
            scope_chat_bot: verified_chat_bot.as_deref(),
            limit,
            cursor,
            docs_stale,
            ..Default::default()
        };
        let resp = axe_core::search::query(&conn, iam, &req).map_err(service_error)?;
        serde_json::to_value(resp).map_err(|e| service_error(e.into()))
    }

    fn server_config(&self) -> Result<serde_json::Value, axe_service::ServiceError> {
        let config = serde_json::to_value(&self.cfg).map_err(|e| service_error(e.into()))?;
        Ok(json!({
            "config_path": self.config_path.display().to_string(),
            "db_path": self.db_path.display().to_string(),
            "auth": !self.no_auth,
            "config": config,
        }))
    }

    fn server_version(&self) -> serde_json::Value {
        serde_json::to_value(version::server_version(
            self.min_protocol,
            self.blobs.max_bytes,
        ))
        .unwrap_or_default()
    }

    fn server_routing(&self) -> Result<serde_json::Value, axe_service::ServiceError> {
        use crate::core::Axe as _;
        let r = self.routing(None).map_err(service_error)?;
        serde_json::to_value(r).map_err(|e| service_error(e.into()))
    }

    fn telemetry_max(&self, activity: bool) -> serde_json::Value {
        let cfg = &self.cfg.telemetry;
        let max = if axe_core::telemetry::off_because(cfg).is_some() {
            axe_core::config::TelemetryLevel::Off
        } else {
            cfg.send
        };
        let mut v = json!({ "max": max });
        if activity && max != axe_core::config::TelemetryLevel::Off {
            let dir = axe_core::config::expand_tilde(&cfg.dir);
            v["activity"] = json!(axe_core::telemetry::report::activity(
                &dir,
                axe_core::telemetry::now()
            ));
        }
        v
    }

    fn store_stats(&self) -> Result<serde_json::Value, axe_service::ServiceError> {
        let refs = self
            .refs
            .index(Some(&self.docs), || self.conn())
            .map_err(service_error)?;
        let since = time::OffsetDateTime::now_utc() - time::Duration::days(STORE_RECENT_DAYS);
        let blobs = self.blobs.list().map_err(service_error)?;
        let stats = blob::stats(&blobs, since, STORE_TOP_TYPES, |sha| refs.contains_key(sha))
            .map_err(service_error)?;
        let mut v = serde_json::to_value(&stats).map_err(|e| service_error(e.into()))?;
        v["recent_days"] = STORE_RECENT_DAYS.into();
        let mut t = blob::Tally::default();
        for d in self.docs.list(None).map_err(service_error)? {
            t.add(d.size);
        }
        v["docs"] = serde_json::to_value(t).map_err(|e| service_error(e.into()))?;
        Ok(v)
    }

    fn runtimes_view(&self) -> serde_json::Value {
        runtimes_view(self)
    }

    fn runtime_add(
        &self,
        actor: &Actor,
        harness: &str,
        bot: Option<&str>,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        runtime_add(self, actor, harness, bot).map_err(service_error)
    }

    fn runtime_login(
        &self,
        name: &str,
        method: &str,
        provider: Option<&str>,
        via: Option<&str>,
        bot: Option<&str>,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        let via = match (via, bot) {
            (Some("web"), _) => LoginVia::Web,
            (None | Some("telegram"), Some(bot)) => LoginVia::Telegram {
                bot,
                tell_owner: true,
            },
            (None | Some("telegram"), None) => {
                return Err(axe_service::ServiceError::bad_request(
                    "name the bot that sends the owner the login (bot), or use \"via\": \"web\"",
                ))
            }
            (Some(v), _) => {
                return Err(axe_service::ServiceError::bad_request(format!(
                    "unknown via {v:?} (expected web or telegram)"
                )))
            }
        };
        let l = runtime_login(self, via, name, method, provider).map_err(service_error)?;
        let page = &self.form_page;
        let mut out = json!({"runtime": name, "text": l.text});
        if let LoginVia::Web = via {
            out["via"] = json!("web");
            out["form"] = l.form.map_or(json!(null), |f| f.view(page));
            out["device"] = l.device.unwrap_or(json!(null));
        }
        Ok(out)
    }

    fn runtime_job(
        &self,
        job: serde_json::Value,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        runtime_job(self, job).map_err(service_error)
    }

    fn runtime_retry(&self, name: &str) -> Result<(String, Vec<i64>), axe_service::ServiceError> {
        runtime_retry(self, name).map_err(service_error)
    }

    fn runtime_install(
        &self,
        target: &str,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        runtime_install(self, target).map_err(service_error)
    }

    fn runtime_remove(
        &self,
        name: &str,
        pending: bool,
    ) -> Result<String, axe_service::ServiceError> {
        runtime_remove(self, name, pending).map_err(service_error)
    }

    fn node_view(&self, node: node_bind::Node) -> serde_json::Value {
        nodes_api::view(self, node)
    }

    fn node_current(&self) -> Option<serde_json::Value> {
        let id = self.report_node();
        let nodes = self.node.lock().unwrap_or_else(|e| e.into_inner());
        id.and_then(|i| nodes.get(&i).cloned())
    }

    fn node_metrics(&self, range: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        let node = self.report_node().unwrap_or_default();
        let series = node_metrics::query(
            &self.conn(),
            &node,
            range,
            remote::epoch(),
            &self.cfg.node_metrics,
        )
        .map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))?;
        serde_json::to_value(series).map_err(|e| service_error(e.into()))
    }

    fn node_tunnels(&self, range: &str) -> Result<serde_json::Value, axe_service::ServiceError> {
        if self.hosts.is_none() || !self.tunnels_on {
            return Err(axe_service::ServiceError::not_found(TUNNELS_OFF));
        }
        let now = remote::epoch();
        let grid = node_metrics::grid(range, now, &self.cfg.node_metrics)
            .map_err(|e| axe_service::ServiceError::bad_request(format!("{e:#}")))?;
        tunnel_proxy::settle(self);
        let node = node_link::named();
        let stats =
            tunnel::stats(&self.conn(), &grid, now, node.as_deref()).map_err(service_error)?;
        serde_json::to_value(stats).map_err(|e| service_error(e.into()))
    }

    fn node_logs(
        &self,
        name: &str,
        lines: usize,
    ) -> Result<serde_json::Value, axe_service::ServiceError> {
        nodes_api::node_logs(self, name, lines).map_err(service_error)
    }

    fn node_warn_drain(&self, name: &str, stop_services: bool, now: i64) {
        nodes_api::warn_bots(self, name, stop_services, now);
    }

    fn node_migrate_plan(
        &self,
        from: &str,
        to: &str,
        stop: bool,
        old_node_stopped: bool,
    ) -> Result<Vec<node_bind::BotMove>, axe_service::ServiceError> {
        nodes_api::migrate_plan(self, from, to, stop, old_node_stopped).map_err(service_error)
    }

    fn node_removed(&self, name: &str, now: i64) -> Vec<String> {
        nodes_api::node_removed(self, name, now)
    }
}

/// A server error as the service layer carries it: its status as
/// [`error_response`] would answer it.
fn service_error(e: anyhow::Error) -> axe_service::ServiceError {
    if e.is::<crate::service::MayStillRun>() {
        return e.into();
    }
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
        Ok(r) => Ok(Response {
            status: r.status,
            body: r.bytes(),
        }),
        Err(e) => Ok(Response {
            status: e.status,
            body: serde_json::to_vec(&e.body())?,
        }),
    }
}

/// Checks `perm` (`rc.read` or `rc.drive`) for an async rc route and returns
/// the verified `actor` payload to send in `rc_req` / `rc_watch`.
fn rc_auth(
    st: &State,
    req: &Request,
    perm: &str,
) -> std::result::Result<serde_json::Value, axe_service::ServiceError> {
    let caller = access::caller_of(st, req);
    if let Some(ctx) = &caller.checked {
        let ok = iam::check(&st.conn(), ctx, perm, "*")
            .map_err(|e| axe_service::ServiceError::forbidden(format!("checking access: {e:#}")))?;
        if !ok {
            let why = format!(
                "{} lacks {perm} on *{}",
                ctx.principal,
                ctx.role_override
                    .as_deref()
                    .map(|r| format!(" (this credential carries only {r})"))
                    .unwrap_or_default()
            );
            return Err(axe_service::ServiceError::forbidden(why)
                .with("missing_perm", perm)
                .with("blocked_by", "*"));
        }
    }
    Ok(axe_service::ops::rc::actor(st, &caller))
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
            r["name"].as_str()?;
            let n = crate::runtime::identified(r);
            Some(match r["harness"].as_str() {
                Some(h) => format!("{n} ({h})"),
                None => n,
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
    conn_scope(true, f)
}

/// Runs `f` with [`State::conn`] on the writer, also inside [`reading`]:
/// for what the server itself records about a request (a refusal, a token's
/// last use), never for a GET's handler. The caller holds no connection.
fn writing<T>(f: impl FnOnce() -> T) -> T {
    conn_scope(false, f)
}

/// Runs `f` with [`READING`] set to `read`, then restores it.
fn conn_scope<T>(read: bool, f: impl FnOnce() -> T) -> T {
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            READING.set(self.0);
        }
    }
    let _reset = Reset(READING.replace(read));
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

    /// Node `id` reported just now, or answered its link.
    fn heard(&self, id: &str) {
        self.heard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string(), crate::node_watch::Heard::now());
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
    let api_conn = db::open_cached(&opts.db_path, writer_kib).inspect_err(|_| {
        axe_core::telemetry::critical(axe_core::telemetry::names::Problem::Database, 0);
    })?;
    let blobs = blob::Store::open(&cfg.blobs, &opts.db_path).context("open the blob store")?;
    let docs = doc::Store::open(&cfg.docs, &opts.db_path)
        .context("open the doc store (is git installed?)")?;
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
    let live = axe_core::live::Live::open(&db.write().0, remote::epoch())?;
    for name in axe_core::lease::restore_services(&db.write().0, remote::epoch())? {
        axe_core::info!("axe server: service {name} stays with the node that last ran it");
    }
    let state = Arc::new(State {
        live,
        metrics: crate::metrics::Metrics::new(&cfg.metrics.owners, &cfg.metrics.labels),
        cfg: cfg.clone(),
        config_path: opts.config_path,
        db_path: opts.db_path,
        db,
        ops_token,
        no_auth,
        local_only: (no_auth && loopback && hosts.is_none())
            .then(|| axe_core::hosts::host_name(&opts.listen)),
        changes: Signal::default(),
        stop: Arc::clone(&stop),
        connections: AtomicUsize::new(0),
        max_connections: cfg.server.max_connections,
        relay: Mutex::default(),
        rc: Arc::default(),
        cost: Default::default(),
        admission: Mutex::default(),
        untaken: Mutex::default(),
        heard: Mutex::default(),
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
        tunnel_slots: Arc::default(),
        session_slots: Arc::default(),
        owner_shells: Default::default(),
        tunnel_log: tunnel_proxy::AccessLog::default(),
        min_protocol: min_protocol()?,
        node: Mutex::default(),
        upgrade: Mutex::default(),
        watch: Mutex::default(),
        conflicts: Mutex::default(),
        pair_attempts: crate::login::Attempts::default(),
        push: scheduler::Push::new(),
    });
    {
        let st = Arc::clone(&state);
        crate::metrics::spawn_named("forms", move || form_loop(&st));
    }
    channel_api::startup(&state);
    // Only reads: the listener is bound, and a write would leave every
    // request, `/healthz` too, waiting for the write lock.
    let left_over = reading(|| axe_core::tunnel_session::left_over(&state.conn()))?;
    state.metrics.refresh_from(&state.db)?;
    {
        let st = Arc::clone(&state);
        crate::metrics::spawn_named("housekeeping", move || housekeeping_loop(&st, left_over));
    }
    {
        let st = Arc::clone(&state);
        crate::metrics::spawn_named("search-backfill", move || {
            job(Job::SearchBackfill, || {
                if let Err(e) = axe_core::search::ensure_backfilled(
                    &st.db,
                    Some(&st.docs),
                    Some(&st.blobs),
                    axe_core::search::DEFAULT_BATCH_SIZE,
                ) {
                    axe_core::warn!("search: startup backfill failed: {e:#}");
                }
            })
        });
    }
    {
        let st = Arc::clone(&state);
        crate::metrics::spawn_named("doc-maintain", move || doc_maintain_loop(&st));
    }
    {
        let st = Arc::clone(&state);
        std::thread::spawn(move || node_watch_loop(&st));
    }
    {
        let st = Arc::clone(&state);
        crate::metrics::spawn_named("scheduler", move || scheduler::run(&st));
    }
    let served = ingress::run(Arc::clone(&state), listener, opts.ready, cfg.server.workers);
    // The last write: what only memory holds.
    let stored = state
        .live
        .close(&state.conn(), cfg.node_metrics.rollup_seconds);
    served.and(stored.context("store the last node samples"))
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

    fn json<T: DeserializeOwned>(&self) -> Result<T> {
        let body: &[u8] = if self.body.is_empty() {
            b"{}"
        } else {
            &self.body
        };
        serde_json::from_slice(body)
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

/// `$AXE_MIN_PROTOCOL`, else `version::MIN_PROTOCOL`: the oldest level
/// served. The override is for rehearsals and tests of a contract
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
        // A batch says its version itself, and any version can be passed on.
        ["api", "version" | "telemetry"] => false,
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

/// The 426 for a client's request below `min_protocol`, or 400 for a
/// protocol header that is not a level. Nodes have a minimum of their own
/// (`node_gate.rs`).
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

/// The 426 for a request of an outdated node ([`node_gate::refuse`]).
fn node_gate(st: &State, req: &Request) -> Option<Response> {
    protocol_gated(req)
        .then(|| node_gate::refuse(st, req))
        .flatten()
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
        || e.downcast_ref::<axe_core::lease::StaleFence>().is_some()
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
        408 => "Request Timeout",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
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
    if let Some((op, _)) = axe_service::route(&req.method, &p) {
        return match op.id {
            "blob.list" | "blob.resolve" | "service.log" | "store.stats" => true,
            "blob.link" => p.get(2).is_some_and(|sha| blob::check_sha(sha).is_ok()),
            id if id.starts_with("doc.") => op.kind == axe_service::OpKind::Read,
            _ => false,
        };
    }
    req.method == "GET" && matches!(p.as_slice(), ["api", "blobs", ..])
}

/// The control-plane owner writes a portal session may make, only from this
/// server's own pages ([`same_origin`]; single owner, so no roles): the
/// board presses (tick or reopen an item, park a decision; task 2044) and
/// runtime management (add, install, log in, check, retry, remove, and the
/// sealed reply to a login form; task 2993), bot creation and edits, each
/// bot's channels (connect, change, re-pair, disconnect), the owner
/// identity reset (task 2995) and the setup dismissals (the start panel,
/// task 2996), and from a doc page its comments (create, reply, resolve,
/// reopen, remove; never a doc write) and Ask a bot's wake (task 3489). A
/// bot edit may change only its runtime (task 3046, owner msg #8490):
/// labels, identity and conduct change with the token. API keys and
/// sessions are minted and revoked from Settings (task 3275). Nothing else
/// a session sends writes.
fn portal_write(req: &Request) -> bool {
    let p: Vec<&str> = req.path.iter().map(String::as_str).collect();
    if req.method == "PATCH" && matches!(p.as_slice(), ["api", "bots", _]) {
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
                    "login" | "install" | "check" | "retry" | "name"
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
                    "reply" | "resolve" | "reopen"
                ]
                | ["api", "bots", _, "wakes"]
        ) | ("PATCH" | "PUT", ["api", "bots", _, "channels", _])
            | (
                "DELETE",
                ["api", "runtimes", _]
                    | ["api", "bots", _, "channels", _]
                    | ["api", "owner", "identities", _]
                    | ["api", "setup", "dismissals", _]
                    | ["api", "tokens", _]
                    | ["api", "nodes", _]
                    | ["api", "docs", "comments", _]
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

/// Whether the request comes with an `axe shell --owner` token, which signs
/// no browser in: a session would outlive it.
fn owner_shell(st: &State, req: &Request) -> bool {
    matches!(&req.auth(st).cred, access::Cred::Token { t, .. } if t.kind == iam::SHELL)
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
        ("POST", false) if owner_shell(st, req) => (
            error(403, "an axe shell --owner token signs no browser in"),
            None,
        ),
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
    write_response_with(w, r, cors, "")
}

/// [`write_response`] with the header lines `headers`.
fn write_response_with(
    w: &mut dyn Write,
    r: &Response,
    cors: Option<&str>,
    headers: &str,
) -> std::io::Result<()> {
    // A 429 says when to retry (`retry_after` in its body).
    let mut extra = match r.status {
        429 => serde_json::from_slice::<serde_json::Value>(&r.body)
            .ok()
            .and_then(|v| v["retry_after"].as_i64())
            .map(|s| format!("Retry-After: {s}\r\n"))
            .unwrap_or_default(),
        _ => String::new(),
    };
    extra.push_str(headers);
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

/// Whether a request comes with a credential, before its body is kept:
/// none needed (an open server), any live bearer, or a browser session. What
/// it may do is the gate's to decide, once the body is here.
fn signed_in(st: &State, req: &Request) -> bool {
    !matches!(req.auth(st).cred, access::Cred::None) || session(st, req).is_some()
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

/// What a successful write request changed, for the change signal
/// (`topic.rs`): a node operation by its op (`remote::topics`); a task,
/// goal or bot route its task, goal or bot. Everything else touches every
/// topic. `None`: nothing changed, or the node's admission report, whose
/// route announces only what it changed.
fn write_topics(st: &State, req: &Request, resp: &Response) -> Option<Topics> {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["api", "dispatcher", "operation"] => match req.json::<serde_json::Value>() {
            Ok(v) => {
                let result = serde_json::from_slice(&resp.body).unwrap_or_default();
                return remote::topics(&st.conn(), &v, &result);
            }
            Err(_) => Topics::all(),
        },
        ["api", "dispatcher", "admission"] => return None,
        ["api", "dispatcher", "runtime-alert"] => Topics::of([Topic::Runtimes, Topic::Node]),
        ["api", "dispatcher", "log-catalog" | "adopt-logs" | "register" | "recovery" | "upgrade" | "reconcile"
        | "service-token" | "service-notice"] => Topics::of([Topic::Node]),
        ["api", "nodes", _, "migrate"] => Topics::of([Topic::Node, Topic::Bots]),
        ["api", "nodes", ..] => Topics::of([Topic::Node]),
        ["api", "runtimes", ..] => Topics::of([Topic::Runtimes]),
        ["api", "tasks", ..] | ["api", "claim"] | ["api", "routines", ..] => {
            Topics::of([Topic::Tasks])
        }
        ["api", "goals", ..] => Topics::of([Topic::Goals]),
        ["api", "docs", ..] => Topics::of([Topic::Docs]),
        ["api", "blobs", ..] => Topics::of([Topic::Blobs]),
        ["api", "forms", ..] => Topics::of([Topic::Forms]),
        // The node list names its services, tunnels and bots.
        ["api", "services", ..] => Topics::of([Topic::Services, Topic::Node]),
        ["api", "tunnels", ..] | ["api", "node", "tunnels", ..] => {
            Topics::of([Topic::Tunnels, Topic::Node])
        }
        ["api", "chats", ..] => Topics::of([Topic::Chats]),
        ["api", "pins", ..] => Topics::of([Topic::Pins]),
        // A chat's read mark moves with its group.
        ["api", "inbox", ..] => Topics::of([Topic::Inbox, Topic::Chats]),
        ["api", "bots"] => Topics::of([Topic::Bots, Topic::Node]),
        ["api", "bots", name]
        | ["api", "bots", name, "rename" | "archive" | "unarchive" | "pause" | "resume" | "stop" | "reset" | "channels"
        | "telegram", ..] => match bot::id_of(&st.conn(), name) {
            Ok(Some(id)) => Topics::of([Topic::Bot(id), Topic::Bots, Topic::Node]),
            _ => Topics::all(),
        },
        ["api", "bots", name, ..] => match bot::id_of(&st.conn(), name) {
            Ok(Some(id)) => Topics::bot(id),
            _ => Topics::all(),
        },
        _ => Topics::all(),
    })
}

/// A node read (`remote::read_only`, e.g. `task`, `events`) sent as
/// `POST /api/dispatcher/operation`. It changes nothing, so it must not bump
/// the change counter: each bump makes every open dashboard reload.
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
    access::permits(st, &ctx, None, &req.method, &req.path)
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
    let read = req.method == "GET";
    let gated = gate(st, req);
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
    // A cross-bot wake is refused with the chat hint before actor_mismatch.
    let p_ref: Vec<&str> = req.path.iter().map(String::as_str).collect();
    if let Some((op, params)) = axe_service::route(&req.method, &p_ref) {
        if op.id == "bot.wake" {
            let body = serde_json::from_slice(&req.body).unwrap_or_default();
            let call = axe_service::Request {
                method: req.method.clone(),
                path: req.path.clone(),
                params: params
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
                query: Vec::new(),
                body,
            };
            let caller = access::caller_of(st, req);
            if let Err(e) = axe_service::Service::new(st).wake_gate(&caller, &call) {
                observe(e.status);
                let resp = Response {
                    status: e.status,
                    body: serde_json::to_vec(&e.body())?,
                };
                return Ok(write_response(w, &resp, None)?);
            }
        }
    }
    // A `tokens` credential is its principal: a write naming another
    // actor is refused, and an omitted one is filled in (`access.rs`).
    if let Some(why) = access::actor_mismatch(req.auth(st), req) {
        observe(400);
        return Ok(write_response(w, &error(400, &why), None)?);
    }
    // `task claim` of an old CLI: not for a bot or task run (or audits it).
    if let Some(r) = access::claim_gate(st, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    // Node identity: a node key speaks only for its own node (or audits it).
    if let Some(r) = access::node_gate(st, req) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    let _bound = access::bind(req.auth(st).expect());
    if let Some(r) = protocol_gate(st.min_protocol, req).or_else(|| node_gate(st, req)) {
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    }
    if req.method == "POST" && req.path == ["api", "telemetry"] {
        return telemetry_relay(w, req, &observe);
    }
    if is_blob_body(req) {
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
            st.tunnel_slots.in_flight() + st.session_slots.in_flight(),
        );
        body.push_str(&crate::metrics::Metrics::render_threads());
        body.push_str(&st.changes.hub.render());
        body.push_str(&st.rc.render());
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
    // Nor is a pairing code or the key it becomes, nor a run's or service's
    // token: a resend mints one that replaces it, and a node operation has
    // its own replay id (`remote::operation`).
    let request_id = req.headers.get(REQUEST_ID_HEADER).filter(|_| {
        !read
            && req.path != ["api", "login-links"]
            && req.path != PAIR_MINT
            && req.path != PAIR_REDEEM
            && req.path != ["api", "dispatcher", "operation"]
            && req.path != ["api", "dispatcher", "service-token"]
    });
    let mut resp = match request_id {
        Some(id) => replayable(st, req, id),
        None if read => read_route(st, req),
        None => route(st, req).unwrap_or_else(|e| error_response(&e)),
    };
    // Here on the request's blocking thread, and inside its observed CPU.
    let encoding = compress::reply(req, &mut resp);
    observe(resp.status);
    if !read && resp.status < 300 && !read_only_operation(req) {
        if let Some(topics) = write_topics(st, req, &resp) {
            st.changes.bump(&topics);
        }
    }
    let cors = if read { cors } else { None };
    Ok(write_response_with(w, &resp, cors, encoding)?)
}

/// `POST /api/telemetry`: a node or Axe (macOS) hands over its Usage, which
/// goes out with this server's own (`axe_core::telemetry::send`). Only the
/// outbox on disk is touched here, never the network or the database.
fn telemetry_relay(w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    use axe_core::telemetry::send::{relay, Relayed};
    use axe_telemetry::BadBatch;
    let mut refuse = |status, why: &str, extra: &str| {
        observe(status);
        let r = error(status, why);
        let len = Some(r.body.len());
        write_head(w, status, "application/json", len, None, extra)?;
        w.write_all(&r.body)?;
        Ok(w.flush()?)
    };
    match relay(&req.body) {
        Relayed::Kept(reply) => {
            observe(200);
            let body = reply.write();
            let kind = axe_telemetry::CONTENT_TYPE;
            write_head(w, 200, kind, Some(body.len()), None, "")?;
            w.write_all(&body)?;
            Ok(w.flush()?)
        }
        Relayed::Bad(e) => {
            let status = match e {
                BadBatch::TooLarge => 413,
                BadBatch::NoDictionary(_) => 415,
                BadBatch::Corrupt | BadBatch::Invalid(_) => 400,
            };
            refuse(status, &e.to_string(), "")
        }
        Relayed::Off => refuse(
            503,
            "this server passes no telemetry on",
            "Retry-After: 3600\r\n",
        ),
        Relayed::Full => refuse(
            503,
            "the telemetry could not be kept",
            "Retry-After: 300\r\n",
        ),
    }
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
/// reply returns the original response instead of applying the write again
/// (or, when that response showed a secret, the error of [`shown_once`]).
/// The response is only for the credential that made the request: another one
/// with the same id is refused.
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
    let sender = access::sender(st, req);
    let reserved = (|| -> Result<Option<Response>> {
        let request = json!({"at": remote::epoch(), "fingerprint": fingerprint, "sender": sender})
            .to_string();
        let prior = remote::cli_reserve(&st.conn(), &key, &request)?;
        let Some((request, response)) = prior else {
            return Ok(None);
        };
        let request: serde_json::Value = serde_json::from_str(&request)?;
        // One kept by a server from before `sender` has none, for the hour
        // after the upgrade: its client may be waiting for it.
        let other = |s: &str| s != sender;
        if request["fingerprint"] != fingerprint.as_str()
            || request["sender"].as_str().is_some_and(other)
        {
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
    let once = shown_once(req, &resp).map(|why| error(409, &why));
    let kept = once.as_ref().unwrap_or(&resp);
    let stored = json!({
        "status": kept.status,
        "body": String::from_utf8_lossy(&kept.body),
    });
    if let Err(e) = remote::cli_record(&st.conn(), &key, &stored.to_string()) {
        axe_core::warn!("axe server: cannot record response of request {id}: {e:#}");
    }
    resp
}

/// Why a retry cannot have the reply `resp` to `req` again: it shows a
/// secret, so [`replayable`] stores this error in its place. An
/// operation whose reply gains such a secret is listed here (or, when
/// running it twice is harmless, left out of the replay in `serve`).
/// `None` for any other reply.
fn shown_once(req: &Request, resp: &Response) -> Option<String> {
    if resp.status >= 300 {
        return None;
    }
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    let (op, params) = axe_service::route(&req.method, &path)?;
    let v: serde_json::Value = serde_json::from_slice(&resp.body).unwrap_or_default();
    let (done, next) = match op.id {
        // The provider's sign-in link and code, unless the method is
        // another one; the node shows a running login again.
        "runtimes.login" => {
            let b: serde_json::Value = req.json().unwrap_or_default();
            if b["method"].as_str().is_some_and(|m| m != "device") {
                return None;
            }
            let runtime = v["runtime"].as_str().unwrap_or("NAME");
            let bot = b["bot"].as_str().unwrap_or("BOT");
            return Some(format!(
                "this request was already done: a sign-in of runtime {runtime} was started. Its \
                 link and code are not kept for a retry: log in again (`axe runtimes login \
                 {runtime} --method device --bot {bot}`), which shows a sign-in that still runs"
            ));
        }
        "token.create" => {
            let id = &v["token"]["id"];
            (
                format!("API key {id} was created"),
                format!("revoke it (`axe token revoke {id}`) and create a new one"),
            )
        }
        "node.add" | "node.rotate-key" => {
            let id = &v["token"];
            let node = v["node"].as_str().or(v["node"]["name"].as_str());
            let node = node.unwrap_or("NAME");
            (
                format!("node {node} got key {id}"),
                format!(
                    "revoke it (`axe token revoke {id}`) and create a new one \
                     (`axe node rotate-key {node}`)"
                ),
            )
        }
        "node.code" => (
            "a node join code was created".into(),
            "create a new one (`axe node code`); the lost one expires within 10 minutes".into(),
        ),
        "bot.channel_connect" | "bot.channel_set" | "bot.channel_pair"
            if v["pair_url"].is_string() =>
        {
            let bot = params.iter().find(|(k, _)| *k == "name");
            let bot = bot.map_or("NAME", |(_, b)| b);
            (
                format!("the Telegram channel of bot {bot} was changed and got a pairing link"),
                format!(
                    "create a new link (`axe bot channel telegram pair {bot}`); the lost one \
                     expires within 10 minutes"
                ),
            )
        }
        _ => return None,
    };
    Some(format!(
        "this request was already done: {done}. Its secret is shown only once and cannot be \
         shown again: {next}"
    ))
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
fn blob_stored(st: &State, stored: Result<(blob::Meta, bool)>) -> Response {
    stored
        .and_then(|(meta, created)| {
            {
                let (conn, _) = st.db.write();
                let _ = axe_core::search::upsert_blob(
                    &conn,
                    &meta.sha256,
                    None,
                    &meta.content_type,
                    meta.size,
                    None,
                    meta.created_at.as_deref().unwrap_or(""),
                );
            }
            let mut v = serde_json::to_value(&meta)?;
            v["created"] = created.into();
            ok(if created { 201 } else { 200 }, &v)
        })
        .unwrap_or_else(|e| blob_error(&e))
}

/// Binary blob body routes (`POST /api/blobs`, `GET|HEAD /api/blobs/{sha}`):
/// streamed HTTP-adapted; metadata blob ops (`list`, `resolve`, `link`) go
/// through `axe-service`.
fn is_blob_body(req: &Request) -> bool {
    let p: Vec<&str> = req.path.iter().map(String::as_str).collect();
    matches!(
        (req.method.as_str(), p.as_slice()),
        ("POST", ["api", "blobs"])
    ) || matches!(
        (req.method.as_str(), p.as_slice()),
        ("GET" | "HEAD", ["api", "blobs", sha]) if *sha != "resolve"
    )
}

/// Binary `/api/blobs` body routes (the caller checked the token): upload
/// and download.
fn blob_api(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    // `None`: the response was streamed already.
    let result = (|| -> Result<Option<Response>> {
        if let Some(sha) = path.get(2) {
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
            ("GET", ["api", "blobs", sha]) | ("HEAD", ["api", "blobs", sha]) => {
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
/// single file to export. Always the whole file: `have` is the JSON read's.
fn doc_download(st: &State, w: &mut dyn Out, req: &Request, observe: &dyn Fn(u16)) -> Result<()> {
    let caller = access::caller_of(st, req);
    let call = axe_service::Request {
        method: req.method.clone(),
        path: req.path.clone(),
        params: Vec::new(),
        query: req
            .query
            .iter()
            .filter(|(k, v)| !v.is_empty() && *k != "have")
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        body: json!({}),
    };
    let reply = match axe_service::Service::new(st).dispatch(
        &axe_service::ops::doc::SHOW,
        &caller,
        &call,
    ) {
        Ok(r) => r,
        Err(e) => {
            let r = Response {
                status: e.status,
                body: serde_json::to_vec(&e.body())?,
            };
            observe(r.status);
            return Ok(write_response(w, &r, None)?);
        }
    };
    let v = reply.json();
    let path = v["path"].as_str().unwrap_or_default();
    let Some(body) = v["content"].as_str().map(String::from) else {
        let r = error(400, &format!("{path} is a folder; export one of its files"));
        observe(r.status);
        return Ok(write_response(w, &r, None)?);
    };
    let name = path.rsplit('/').next().unwrap_or(path);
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

/// A doc reply with its share link (`url`, the full page,
/// [`Links::doc`]) when the control plane is on (`[server] domain`).
fn doc_url(st: &State, mut v: serde_json::Value, path: &str) -> serde_json::Value {
    if let Some(url) = st.links().doc(path) {
        v["url"] = url.into();
    }
    v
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
    if req.method == "GET" && path == ["api", "version"] {
        if let Some(min) = node_gate::version_min(st, req) {
            let mut v = version::server_version(st.min_protocol, st.blobs.max_bytes);
            v.min_protocol = min;
            return ok(200, &v);
        }
    }
    // Every ordinary JSON operation lives in the service layer (`axe_service::OPS`).
    if let Some((op, params)) = axe_service::route(&req.method, &path) {
        return service_call(st, req, op, params);
    }
    // Explicit unauthenticated node join (`POST /api/nodes/join`).
    if path.as_slice() == ["api", "nodes", "join"] {
        if let Some(r) = nodes_api::route(st, req, &path)? {
            return Ok(r);
        }
    }
    if let Some(r) = service_route(st, req, &path)? {
        return Ok(r);
    }
    // Explicit unauthenticated Desktop pairing redeem (`POST /api/tokens/pairing/redeem`).
    if path.get(1) == Some(&"tokens") && path[0] == "api" {
        if let Some(r) = access::tokens_route(st, req, &path)? {
            return Ok(r);
        }
    }
    match (req.method.as_str(), path.as_slice()) {
        ("POST", ["api", "bots", name, "tg", "send-file"]) => tg_send_file(st, req, name),
        ("GET", ["healthz"]) => ok(200, &json!({ "ok": true })),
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
                let its = match owner.as_deref() {
                    _ if run.ended_at.is_none() => false,
                    Some(id) => Some(id) == b["id"].as_str(),
                    None => remote::may_adopt(&conn, remote::field(&b, "id")?, run.task_id)?,
                };
                if its {
                    result.push(run);
                }
            }
            ok(200, &result)
        }
        ("POST", ["api", "dispatcher", "admission"]) => {
            let mut b: serde_json::Value = req.json()?;
            remote::heartbeat(
                &st.conn(),
                remote::field(&b, "id")?,
                remote::field(&b, "generation")?,
            )?;
            // With no cap on bot runs, each active bot has a slot.
            let slots = &mut b["admission"]["pools"]["bots"];
            if slots.is_object() && slots["total"].is_null() {
                let active = reading(|| bot::list(&st.conn()))?
                    .iter()
                    .filter(|b| b.state == "active")
                    .count();
                slots["total"] = json!(active);
            }
            // Only what the report changed is announced (`write_topics` names
            // nothing for it): `node` for a visible change, `runtimes` when
            // the listed ones changed (runtime cards close on it).
            let mut topics: Vec<Topic> = Vec::new();
            // The runtimes whose state changed: the Inbox shows it on a row.
            let mut moved: BTreeSet<String> = BTreeSet::new();
            {
                let id = remote::field(&b, "id")?.to_string();
                let new = &b["admission"];
                let mut a = st.admission.lock().unwrap_or_else(|e| e.into_inner());
                let old = a.get(&id);
                if old.is_none_or(|(old, _)| old["runtimes"] != new["runtimes"]) {
                    topics.push(Topic::Runtimes);
                    let was = old.map(|(old, _)| reported_states(&id, &old["runtimes"]));
                    let was = was.unwrap_or_default();
                    let is = reported_states(&id, &new["runtimes"]);
                    let gone = was.iter().filter(|r| !is.contains(r));
                    let came = is.iter().filter(|r| !was.contains(r));
                    moved.extend(gone.chain(came).map(|(group, _)| group.clone()));
                }
                if old.is_none_or(|(old, at)| {
                    at.elapsed() > admission::REPORT_STALE || !admission::same_view(old, new)
                }) {
                    topics.push(Topic::Node);
                }
                a.insert(id.clone(), (new.clone(), Instant::now()));
                st.heard(&id);
            }
            for group in &moved {
                axe_core::notification::inbox::changed(&st.conn(), group)?;
            }
            if let Err(e) = notices::reported(
                &mut st.conn(),
                remote::field(&b, "id")?,
                &b["admission"]["runtimes"],
            ) {
                axe_core::warn!("axe server: closing runtime notices: {e:#}");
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
                match stored {
                    Ok(_) => topics.push(Topic::NodeSamples),
                    Err(e) => axe_core::warn!("axe server: node sample: {e:#}"),
                }
            }
            if !topics.is_empty() {
                st.changes.bump(&Topics::of(topics));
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
                .set_node_state(&id, crate::node_watch::state(&seen, after));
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
            let outdated = node_gate::at_register(st, &id, &b, protocol);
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
                    // Since when it gets no work (`node_gate.rs`).
                    "outdated": outdated,
                    // Its host name (an older node sends none).
                    "host": b["host"].as_str().filter(|h| !h.is_empty()),
                    "registered_at": db::now(),
                    // Its speech-to-text models (an older node sends none).
                    "stt": b["stt"],
                    // Which sessions it takes (an older node says nothing).
                    "tunnels": b["tunnels"],
                    "machine_id": b["machine_id"],
                }),
            );
            // The speech model the server set for it (`nodes.stt_model`).
            v["stt_model"] = json!(node_bind::stt_model(&st.conn(), &id)?);
            st.push.notify();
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
                "min_protocol": node_gate::min_level(st),
                "relay_ids": true,
                // Takes `settled` run ends (`bot::ServerInfo::run_settle`).
                "run_settle": true,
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
            if node_gate::unoffered(&v) {
                if let Some(r) = node_gate::unknown(st, req) {
                    return Ok(r);
                }
            }
            let scope = access::node_scope(st, req, remote::field(&v, "dispatcher")?)?;
            let (result, used) = crate::metrics::with_thread_cpu(|| {
                remote::operation_to(&st.conn(), &v, &scope, &st.chat_sink())
            });
            let op = v["op"].as_str().unwrap_or("");
            st.metrics.observe_op(op, start, used);
            if let Err(e) = &result {
                if e.downcast_ref::<remote::UnknownOperation>().is_some() {
                    if let Some(r) = node_gate::unknown(st, req) {
                        return Ok(r);
                    }
                }
            }
            let mut result = result?;
            // Bot claim: attach eligible connected rc clients from the relay's
            // in-memory connection list (no server policy logic, never for tasks).
            if op == "bot_claim" {
                if let Some(obj) = result.as_object_mut() {
                    let run = obj.get("run").and_then(serde_json::Value::as_i64);
                    let bot = obj.get("bot").and_then(|b| b["name"].as_str());
                    let eligible = match (bot, run) {
                        (Some(bot), Some(run)) => st.rc.briefed(bot, run),
                        _ => st.rc.eligible(),
                    };
                    if !eligible.is_empty() {
                        obj.insert("rc_clients".into(), json!(eligible));
                    }
                }
            }
            // Bot finish (R7 = B): notify any connected rc client that saw this
            // run so pending consent prompts and Watching/Driving pills clear
            // immediately. In-memory, fire-and-forget; Desktop owns policy.
            if op == "bot_finish" {
                if let Some(run) = v["body"]["run"].as_i64().or_else(|| v["run"].as_i64()) {
                    st.rc.notify_run_ended(run);
                }
            }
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
        // A runtime turned needs_login or limited: one card to the owner.
        ("POST", ["api", "dispatcher", "runtime-alert"]) => {
            let mut b: serde_json::Value = req.json()?;
            // Its key's node, else the one it names (nodes up to v0.17 name none).
            let scope = access::node_scope(st, req, b["id"].as_str().unwrap_or_default())?;
            let node = node_bind::dispatcher_of(&scope.node).filter(|id| !id.is_empty());
            // The card is about that node only where there are several.
            let nodes = reading(|| node_bind::list(&st.conn(), false))?;
            let known = |id: &&str| nodes.len() > 1 && nodes.iter().any(|n| n.name == *id);
            b["node"] = json!(node.filter(known));
            // Keep the actual node identity even when the card omits it.
            let source = node
                .or(match nodes.as_slice() {
                    [only] => Some(only.name.as_str()),
                    _ => None,
                })
                .unwrap_or_default();
            ok(200, &runtime_alert(st, source, &b)?)
        }
        // The `task claim` command of a CLI before v0.17.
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
        _ => {
            if let Some(r) = node_gate::unknown(st, req) {
                return Ok(r);
            }
            let msg = format!("no route for {} /{}", req.method, path.join("/"));
            Err(HttpError(404, msg).into())
        }
    }
}

/// Log cursor parameters of a run log request: (after, before).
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
    // Nor does a node open a tunnel as a visitor.
    let visitor = !owner_shell(st, req) && !access::is_node(st, req) && authorized(st, req);
    if !visitor && session(st, req).is_none() {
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

/// Node-side service token minting and notices (`service.rs`).
/// User-facing `/api/services` routes live in `axe-service`.
fn service_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    use crate::service;
    let r = match (req.method.as_str(), path) {
        // An opted-in service's API token, minted as the node starts it
        // (`service::mint_token`). Not journaled: a resend mints a fresh
        // one and revokes the one a lost reply carried.
        ("POST", ["api", "dispatcher", "service-token"]) => {
            #[derive(Deserialize)]
            struct Mint {
                id: String,
                generation: String,
                service: String,
                #[serde(default)]
                fence: Option<i64>,
            }
            let b: Mint = req.json()?;
            let scope = access::node_scope(st, req, &b.id)?;
            let token = service::mint_token(
                &mut st.conn(),
                &b.id,
                &b.generation,
                &b.service,
                b.fence,
                &scope,
            )
            .map_err(|e| HttpError(409, format!("{e:#}")))?;
            ok(200, &json!({ "token": token }))
        }
        ("POST", ["api", "dispatcher", "service-notice"]) => {
            let n: service::Notice = req.json()?;
            // S2b: only the node running the services speaks for them.
            let scope = access::node_scope(st, req, n.id.as_deref().unwrap_or_default())?;
            let id =
                n.id.clone()
                    .or_else(|| axe_core::node_bind::dispatcher_of(&scope.node).map(String::from))
                    .filter(|d| !d.is_empty());
            // On the writer: a refusal is recorded.
            service::check_notice(&st.conn(), &n, id.as_deref(), &scope)?;
            let mut done = serde_json::to_value(service::notify(&mut st.conn(), &n)?)?;
            if let Some(text) = done["owner_text"].as_str().map(String::from) {
                done["owner"] = server_notice(st, &n.bot, About::Services(&n.services), &text);
            }
            ok(200, &done)
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

/// Best effort. The existing caller throttles count delivery on either surface.
fn owner_alert(st: &State, bot: &str, text: &str) -> serde_json::Value {
    server_notice(st, bot, About::Server, text)
}

fn server_notice(st: &State, bot: &str, about: About, text: &str) -> serde_json::Value {
    let dest = match notices::destination(&st.conn()) {
        Ok(d) => d,
        Err(e) => return json!({"sent": false, "reason": format!("{e:#}")}),
    };
    let banner = dest != Delivery::Telegram;
    let result = writing(|| notices::owner(&mut st.conn(), about, text, banner));
    st.changes.nudge_notifications();
    if !banner {
        if let Err(e) = result {
            axe_core::warn!("axe server: notice not logged: {e:#}");
        }
        return telegram_alert(st, bot, text);
    }
    let desktop = match result {
        Ok(()) => json!({"sent":true}),
        Err(e) => json!({"sent":false, "reason":format!("{e:#}")}),
    };
    if dest == Delivery::Desktop {
        return desktop;
    }
    combined(desktop, telegram_alert(st, bot, text))
}

fn combined(desktop: serde_json::Value, telegram: serde_json::Value) -> serde_json::Value {
    json!({
        "sent": desktop["sent"] == true || telegram["sent"] == true,
        "desktop": desktop, "telegram": telegram
    })
}

/// Also used for Telegram sign-in links, which never enter the notification log.
fn telegram_alert(st: &State, bot: &str, text: &str) -> serde_json::Value {
    match &st.telegram {
        Some(gw) => gw
            .owner_alert(st, bot, text)
            .unwrap_or_else(|e| json!({"sent": false, "reason": format!("{e:#}")})),
        None => json!({"sent": false, "reason": "telegram is not configured on this server"}),
    }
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

/// An alert that comes again within this time is the same one, tried again.
const UNTAKEN: Duration = Duration::from_secs(60);

/// A login started in Telegram answers that chat, irrespective of the
/// notice destination; the Inbox has the answer too. Recovery still retires
/// any earlier Desktop warning. The node sends an alert that Telegram did not
/// take every few seconds: it is logged the first time.
fn runtime_alert(st: &State, node: &str, b: &serde_json::Value) -> Result<serde_json::Value> {
    use crate::core::Axe;
    use axe_core::runtime_views::{alert_text, Clock};

    let dest = notices::destination(&st.conn())?;
    let origin = st.telegram.as_ref().and_then(|gw| gw.take_login_origin(b));
    let desktop = origin.is_none() && dest != Delivery::Telegram;
    let text = if b["class"] != crate::runtime::CREDIT_OK {
        let routing = st.routing(b["node"].as_str())?;
        let clock = Clock::new("", remote::epoch());
        Some(alert_text(b, &routing, None, &clock))
    } else {
        None
    };
    let of = format!("{node} {} ", b["runtime"]);
    let alert = format!("{of}{b}");
    let untaken = || st.untaken.lock().unwrap_or_else(|e| e.into_inner());
    let again = {
        let mut tried = untaken();
        // After it worked, the same alert is news.
        let over =
            |k: &String| b["state"] == crate::runtime::OK && *k != alert && k.starts_with(&of);
        tried.retain(|k, at| at.elapsed() < UNTAKEN && !over(k));
        !desktop && tried.contains_key(&alert)
    };
    let sent = !again && notices::runtime(&mut st.conn(), node, b, text.as_deref(), desktop)?;
    st.changes.nudge_notifications();
    if desktop && dest == Delivery::Desktop {
        return Ok(json!({"sent":sent}));
    }
    let telegram = match &st.telegram {
        Some(gw) => {
            let taken = gw.runtime_alert(st, b, origin);
            match &taken {
                Err(_) if !desktop => drop(untaken().insert(alert, Instant::now())),
                _ => drop(untaken().remove(&alert)),
            }
            taken?
        }
        None => json!({"sent": false, "reason": "telegram is not configured on this server"}),
    };
    Ok(if desktop {
        combined(json!({"sent":sent}), telegram)
    } else {
        telegram
    })
}

/// `GET /api/refs?ids=task:3089,doc:PATH,...`: typed refs resolved in one
/// `POST /api/bots/<name>/tg/send-file`: raw binary Telegram upload (explicit
/// transport adapter; JSON Telegram actions live in `axe_service`).
fn tg_send_file(st: &State, req: &Request, name: &str) -> Result<Response> {
    let gw = st
        .telegram
        .as_ref()
        .ok_or_else(|| HttpError(409, "telegram is not configured on this server".into()))?;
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

/// JSON outbound Telegram actions (`Host::bot_tg_action`).
fn tg_json_action(
    st: &State,
    name: &str,
    action: &str,
    body: serde_json::Value,
) -> Result<serde_json::Value> {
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
        buttons: Option<Vec<(String, String)>>,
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
    let parse = |v: serde_json::Value| -> Result<serde_json::Value> { Ok(v) };
    let _ = &parse;
    let gw = st
        .telegram
        .as_ref()
        .ok_or_else(|| HttpError(409, "telegram is not configured on this server".into()))?;
    let sink = telegram::TgSink {
        gateway: gw,
        store: st,
    };
    let from = |v: serde_json::Value| -> Result<serde_json::Value> { Ok(v) };
    let _ = from;
    match action {
        "send" => {
            let b: Send = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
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
            Ok(serde_json::to_value(crate::messaging::send_tg_message(
                &sink, name, &text, &b.opts,
            )?)?)
        }
        "send-sealed" => {
            #[derive(Deserialize)]
            struct Sealed {
                text: String,
                message: String,
            }
            let b: Sealed = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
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
            Ok(serde_json::to_value(
                gw.send_sealed(st, name, &b.text, &link)?,
            )?)
        }
        "edit" => {
            let b: Edit = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            let e = crate::messaging::TgEdit {
                text: b.text,
                html: b.html,
                buttons: b.buttons,
                rows: b.rows,
            };
            Ok(serde_json::to_value(
                crate::messaging::ChannelSink::tg_edit(&sink, name, b.msg, &e)?,
            )?)
        }
        "retro" => {
            let limit = match &body["limit"] {
                serde_json::Value::Null => None,
                l => crate::ask::retro_limit(Some(&l.to_string()))
                    .map_err(|e| HttpError(400, format!("{e:#}")))?,
            };
            let o: telegram::SendOpts = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            Ok(serde_json::to_value(gw.send_retro(st, name, &o, limit)?)?)
        }
        "pin" | "unpin" => {
            let b: Pin = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            Ok(serde_json::to_value(gw.pin(
                st,
                name,
                b.msg,
                action == "pin",
                b.silent,
            )?)?)
        }
        "react" => {
            let b: Msg = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            Ok(serde_json::to_value(
                crate::messaging::ChannelSink::tg_react(&sink, name, b.msg, &b.emoji)?,
            )?)
        }
        "delete" => {
            let b: Msg = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            Ok(serde_json::to_value(crate::messaging::ChannelSink::tg_rm(
                &sink, name, b.msg,
            )?)?)
        }
        "typing" => {
            let b: Typing = serde_json::from_value(body)
                .map_err(|e| HttpError(400, format!("invalid JSON body: {e}")))?;
            Ok(serde_json::to_value(gw.typing(st, name, b.chat)?)?)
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
            form_wake(st, &f);
        }
        form::Delivery::Refused(e) => axe_core::warn!("axe server: form {id}: refused: {e}"),
        form::Delivery::Unavailable(e) => axe_core::warn!("axe server: form {id}: held: {e}"),
    }
    form_chat_sync(st);
    let topics = match f.spec.target {
        crate::sealed::Target::Task { .. } => Topics::of([Topic::Forms, Topic::Tasks]),
        _ => Topics::of([Topic::Forms]),
    };
    st.changes.bump(&topics);
    Some(f)
}

/// A due system wake, with no message or button reference. The stable key
/// also deduplicates against wakes already taken by a run.
fn form_wake(st: &State, f: &form::Form) {
    let Some(asker) = &f.asker else { return };
    let enqueue = || -> Result<String> {
        let mut conn = st.conn();
        let name = bot::bound_name(&conn, asker)?.context("asking bot no longer exists")?;
        let now = remote::epoch();
        bot::add_wake_in(
            &mut conn,
            &Actor::new("forms"),
            &name,
            now,
            &f.wake_note(),
            Some(&format!("form-{}", f.spec.form)),
            None,
            f.wake_context().as_deref(),
            now,
        )?;
        Ok(name)
    };
    match enqueue() {
        Ok(name) => {
            st.forms.wake_recorded(&f.spec.form);
            crate::core::Axe::changed_bot(st, &name);
        }
        Err(e) => axe_core::warn!("axe server: form {}: wake: {e:#}", f.spec.form),
    }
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
        .heard
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .map(|h| h.seen(Instant::now()));
    let report = in_memory.or_else(|| {
        let leases = remote::leases(&st.conn()).unwrap_or_default();
        // The lease runs 60 s from the node's last heartbeat (`remote::heartbeat`).
        leases
            .into_iter()
            .find(|(l, _)| l == id)
            .map(|(_, expires)| (expires.max(60) - 60) as u64)
            .map(|last| (last, now.saturating_sub(last)))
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
        last_report: report.map(|(last, _)| last),
        silent_for: report.map_or(0, |(_, age)| age),
        protocol: node["protocol"].as_u64().map(|p| p as u32),
        min_protocol: node_gate::min_level(st),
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
/// the gateway (unless `[server] node_alerts = false`); silence nothing
/// depends on (`node_watch::needed`) is only logged. A draining or
/// removed node is not watched: it may go away on purpose.
///
/// `leased` is each node's liveness at the last pass: a node that went
/// silent sends nothing, so its lease running out is announced here.
fn node_watch_tick(st: &State, leased: &mut HashMap<String, bool>) {
    let now = remote::epoch() as u64;
    let Ok(nodes) = reading(|| node_bind::list(&st.conn(), false)) else {
        return;
    };
    let live: HashMap<String, bool> = nodes.iter().map(|n| (n.name.clone(), n.leased)).collect();
    if live != *leased {
        *leased = live;
        st.changes.bump(&Topics::of([Topic::Node]));
    }
    let watched: Vec<_> = nodes
        .into_iter()
        .filter(|n| n.state == "active")
        .map(|n| {
            let seen = node_seen(st, &n.name, now);
            (n, seen)
        })
        .collect();
    let active: Vec<String> = watched.iter().map(|(n, _)| n.name.clone()).collect();
    st.metrics.retain_node_states(&active);
    st.watch
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|n, _| active.contains(n));
    let after = st.cfg.server.node_silent_seconds;
    for (n, seen) in &watched {
        let id = &n.name;
        st.metrics
            .set_node_state(id, crate::node_watch::state(seen, after));
        let needed = || {
            let others_up = watched.iter().any(|(o, s)| {
                o.name != *id && s.last_report.is_some() && s.silent_for < after.max(1)
            });
            let last = seen.last_report.unwrap_or(0);
            let ms = remote::epoch_ms();
            match reading(|| crate::node_watch::needed(&st.conn(), n, last, others_up, ms)) {
                Ok(why) => {
                    if let Some(why) = why {
                        axe_core::info!("axe server: silent node {id} is needed: {why}");
                    }
                    why.is_some()
                }
                // Asked again on the next pass.
                Err(e) => {
                    axe_core::warn!("axe server: node watch: {id}: {e:#}");
                    false
                }
            }
        };
        let due = st
            .watch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.clone())
            .or_default()
            .step(seen, now, after, needed);
        for a in due {
            let text = a.text;
            if !a.tell {
                axe_core::info!("axe server: node alert (nothing needs it, not sent): {text}");
                continue;
            }
            if !st.cfg.server.node_alerts {
                axe_core::info!("axe server: node alert (off by [server] node_alerts): {text}");
                continue;
            }
            let told = server_notice(st, "", About::Node(id), &text);
            axe_core::info!("axe server: node alert: {text} ({told})");
        }
    }
}

/// Runs [`node_watch_tick`] every few seconds (at most a quarter of
/// `node_silent_seconds`, so a short test threshold is kept to the second).
fn node_watch_loop(st: &State) {
    let every = Duration::from_secs((st.cfg.server.node_silent_seconds / 4).clamp(1, 5));
    let mut leased = HashMap::new();
    while !st.stop.load(Ordering::SeqCst) {
        job(Job::NodeWatch, || node_watch_tick(st, &mut leased));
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

/// Drops node samples and rollups past their retention, giving the writer up
/// between batches: it first runs right after start, when the disk is cold.
fn prune_node_metrics(st: &State) {
    let now = remote::epoch();
    let (mut raw, mut rolled) = (0, 0);
    while !st.stop.load(Ordering::SeqCst) {
        let batch = node_metrics::PRUNE_BATCH;
        match node_metrics::prune(&st.conn(), now, &st.cfg.node_metrics, batch) {
            Ok((r, l)) => {
                raw += r;
                rolled += l;
                if r < batch && l < batch {
                    break;
                }
            }
            Err(e) => {
                axe_core::warn!("node metrics prune: {e:#}");
                break;
            }
        }
    }
    if raw + rolled > 0 {
        axe_core::info!("axe server: pruned {raw} node samples and {rolled} rollups");
    }
}

/// Drops notifications past their time, giving the writer up between batches.
fn prune_notifications(st: &State) {
    use axe_core::notification::inbox;
    let (runtimes, now) = (axe_service::Host::runtime_states(st), remote::epoch());
    let mut dropped = 0;
    while !st.stop.load(Ordering::SeqCst) {
        match inbox::prune(&mut st.conn(), &runtimes, now, inbox::PRUNE_BATCH) {
            Ok(n) => {
                dropped += n;
                if n < inbox::PRUNE_BATCH {
                    break;
                }
            }
            Err(e) => {
                axe_core::warn!("notifications prune: {e:#}");
                break;
            }
        }
    }
    if dropped > 0 {
        st.changes.nudge_notifications();
        axe_core::info!("axe server: dropped {dropped} old notifications");
    }
}

fn housekeeping_loop(st: &State, mut left_over: Option<i64>) {
    let mut left_threads = true;
    let mut last_metrics = Instant::now();
    let mut last_idle: Option<Instant> = None;
    let mut last_prune: Option<Instant> = None;
    let mut last_release = Instant::now();
    // Not at start: rows from before the upgrade carry no time, and a node
    // resend in flight across the restart (backoff up to 10 s) needs its row.
    let mut next_replays = Instant::now() + Duration::from_secs(300);
    while !st.stop.load(Ordering::SeqCst) {
        let started = Instant::now();
        job(Job::Housekeeping, || {
            if let Some(last) = left_over {
                let now = remote::epoch();
                match axe_core::tunnel_session::end_left_over(&st.conn(), last, now) {
                    Ok(_) => left_over = None,
                    // Tried again on the next pass.
                    Err(e) => axe_core::warn!("tunnel sessions left open: {e:#}"),
                }
            }
            if left_threads {
                match axe_core::messaging::end_left_threads(&mut st.conn(), remote::epoch()) {
                    Ok(n) => {
                        left_threads = false;
                        if n > 0 {
                            axe_core::info!("axe server: ended {n} old thread memberships");
                            st.changes.bump(&Topics::of([Topic::Chats]));
                        }
                    }
                    // Tried again on the next pass.
                    Err(e) => axe_core::warn!("old thread memberships: {e:#}"),
                }
            }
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
            // A pushed node reports a pause once, when it starts: the clock
            // says when it has lasted.
            for node in node_link::connected(st) {
                if let Err(e) = watch_pause(st, &node) {
                    axe_core::warn!("axe server: pause watch: {e:#}");
                }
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
                    Ok(n) if n > 0 => st.changes.bump(&Topics::of([Topic::Tunnels, Topic::Node])),
                    Err(e) => axe_core::warn!("tunnel expiry: {e:#}"),
                    _ => {}
                }
            }
            if st.live.due(remote::epoch()) {
                let width = st.cfg.node_metrics.rollup_seconds;
                if let Err(e) = st.live.tick(&st.conn(), remote::epoch(), width) {
                    axe_core::warn!(
                        "axe server: storing leases, node samples and last uses: {e:#}"
                    );
                }
            }
            if last_metrics.elapsed() >= Duration::from_secs(15) {
                if let Err(e) = st.metrics.refresh_from(&st.db) {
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
                prune_node_metrics(st);
                prune_notifications(st);
                last_prune = Some(Instant::now());
            }
            if last_release.elapsed() >= Duration::from_secs(60) {
                crate::metrics::release_freed_memory();
                last_release = Instant::now();
            }
        });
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
        job(Job::DocMaintain, || match docs.maintain(false) {
            Ok(true) => axe_core::info!(
                "axe server: packed the doc store in {} ms",
                started.elapsed().as_millis()
            ),
            Ok(false) => {}
            Err(e) => axe_core::warn!("doc store maintenance: {e:#}"),
        });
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
        job(Job::Forms, || form_pass(st));
        for _ in 0..50 {
            if st.stop.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(timer(Duration::from_millis(100)));
        }
    }
}

fn form_pass(st: &State) {
    st.forms.sweep(remote::epoch());
    for f in st.forms.pending_wakes() {
        form_wake(st, &f);
    }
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
}

/// Tells the owner a form's outcome where its prompt went; `open` (the open
/// forms' buttons there) replaces the prompt's keyboard (none: removes it).
fn form_notify(st: &State, f: &form::Form, open: Option<&[(String, String)]>) {
    if let (Some(gw), Some(p)) = (&st.telegram, &f.prompt) {
        gw.form_outcome(st, &p.bot, p.chat, f, open);
    }
}

/// Validates `req`, has the node sign it and keeps the form.
fn sign_form(
    st: &State,
    req: &crate::sealed::Request,
    asker: Option<String>,
    now: i64,
) -> Result<form::Form> {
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
        .add_for(req, signed, asker, now)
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
        // A login already running on the node comes back as it is
        // (`"resumed"`): its link and code still work.
        let resumed = v["resumed"] == true;
        axe_core::info!(
            "axe server: runtime {runtime}: device login {}",
            if resumed { "resumed" } else { "started" }
        );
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
        let text = match resumed {
            true => format!(
                "A sign-in of runtime {runtime} is already running: here it is again.\n\n{text}"
            ),
            false => text,
        };
        let LoginVia::Telegram {
            bot,
            tell_owner: true,
        } = via
        else {
            return Ok(LoginStarted { text, form, device });
        };
        let told = telegram_alert(st, bot, &text);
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
    json!({
        "url": crate::runtime::device_link(output),
        "code": crate::runtime::device_code(output),
        "output": output,
    })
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
    let f = sign_form(st, &req, None, now)?;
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
    f: &form::Form,
    chat: i64,
    who: &str,
    chain: crate::messaging::Chain,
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
        chain,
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
        byte_range, device_view, origin_matches, portal_write, protocol_gate, reading, reason,
        writing, ByteRange::*, Request, READING,
    };

    #[test]
    fn a_read_is_read_only_again_after_a_write_inside_it() {
        assert!(!READING.get());
        reading(|| {
            assert!(READING.get());
            writing(|| {
                assert!(!READING.get());
                reading(|| assert!(READING.get()));
                assert!(!READING.get());
            });
            assert!(READING.get());
            let panicked = std::panic::catch_unwind(|| writing(|| panic!("inside")));
            assert!(panicked.is_err() && READING.get());
        });
        assert!(!READING.get());
    }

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
            op("task"),
            op("claim"),
            op("prepare"),
            op("bot_claim"),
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
            ("POST", "/api/runtimes/claude-1/name"),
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
            ("DELETE", "/api/docs/comments/7"),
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
            ("DELETE", "/api/bots/cos/board/items/3"),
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
            ("DELETE", "/api/docs/a.md"),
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
                    "id": 2, "kind": k, "text": t, "reply_to": 1, "reply_text": "quoted",
                    "edit_of": null, "attachments": [{"name": "a.jpg"}],
                    "flags": {"transcript": "secret", "reply_quote": "quoted"}, "at": "",
                })),
            }))
            .unwrap()
        };
        let out = axe_service::ops::bot::redact_wakes(vec![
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
        assert_eq!((&m.reply_text, &m.flags), (&None, &serde_json::json!({})));
        let b = out[4].message.as_ref().unwrap();
        assert_eq!(b.text, "t1_a");
        assert_eq!(b.attachments, serde_json::json!([]));
    }
}
