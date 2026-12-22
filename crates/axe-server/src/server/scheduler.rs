//! Server-driven push dispatch (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3, Phase 1):
//! the node registry and the scheduler.
//!
//! The scheduler offers ready work to the nodes over their control sockets;
//! no node asks for any (`node_gate.rs` says which ones get it). Each offer takes a `dispatching` work lease with a new
//! fence (`axe_core::lease`) and goes out as a `dispatch_task` or
//! `dispatch_bot` frame; the node claims the work with that fence and
//! replies `accepted`, or refuses it (`busy`, `draining`,
//! `runtime_unhealthy`, `admission_blocked`, `stale_fence`) with its fresh
//! telemetry, and the lease goes. Refused work waits before that node gets
//! it again (`refusals.rs`); another node is offered it at once. Stops,
//! pauses, aborts and fenced runs go out as `cancel_run`.
//!
//! Routing is flat (store doc, "Flat tuple rules"): the work's rule list
//! resolves to ordered (node, runtime) tuples (`axe_core::placement`: the
//! owner bot's allowed nodes, a task's pinned or requested node, each
//! node's last runtime report) and the scheduler offers it to the node of
//! the first usable tuple: a connected node with a free slot by its
//! last telemetry (less the offers in flight), taking work, whose runtime
//! is healthy by that report ([`resolve`]). So a bot or fresh task falls
//! over across nodes, also when every runtime on one node is out; a
//! started task keeps only tuples on its pinned node and waits for it,
//! escalated (`runtime`) once that node has been offline past
//! `placement::pinned_offline` while its owner allows another (OD-3). With
//! no usable tuple the work goes to the first live node with room among
//! its tuples, which holds or releases it on its own runtimes (single-node
//! parity). A connected node that needs an upgrade counts as offline.
//!
//! It also pushes what a node runs besides ([`push_work`]): the services
//! declared to it (`services`, whole and numbered) and the voice messages
//! queued for its live bot runs (`voices`). A node says what its services
//! do on its link (`service_status`: on each (re)connect, on a change and
//! after applying a push); the first word on a new link starts a full
//! sync, so nothing pushed while it was down is lost.
//!
//! `axe node --once` asks for one pass (`node_pass`, [`Pass`]): it is
//! offered what is ready until nothing more fits, then told so
//! (`pass_done`).
//!
//! The scheduler is one thread: a pass on each signal ([`Push::notify`]:
//! a node registers, connects, sends telemetry or answers an offer; the
//! database changes), else every [`TICK`] while a node is connected
//! (bot wakes come due by the clock), else every [`SWEEP`] to expire leases.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axe_core::lease::{self, Attached};
use axe_core::node_bind::{self, Scope};
use axe_core::placement::Plan;
use serde::Deserialize;
use serde_json::{json, Value};

use super::refusals::{Condition, Refusals};
use super::{node_gate, node_link, reading, State};
use crate::remote;
use crate::service;
use crate::topic::{Topic, Topics};

/// A pass at least this often while a node is connected: bot wakes fall due
/// by the clock (a quiet window, a scheduled wake).
const TICK: Duration = Duration::from_millis(250);
/// A pass at least this often otherwise: expiring leases.
const SWEEP: Duration = Duration::from_secs(5);

/// What a node last said of its room (`node_telemetry`, and with
/// each `ack`/`nack`).
#[derive(Debug, Clone, Default, Deserialize)]
pub(super) struct Telemetry {
    /// Free task slots.
    #[serde(default)]
    pub tasks_free: i64,
    /// Free bot slots; `None`: no cap (one per active bot).
    #[serde(default)]
    pub bots_free: Option<i64>,
    /// It takes new tasks: not draining, held or exiting, a runtime healthy.
    #[serde(default)]
    pub tasks: bool,
    /// It takes bot runs.
    #[serde(default)]
    pub bots: bool,
}

/// What the server knows of one link: a new one per connection.
#[derive(Default)]
struct Entry {
    /// The connection ([`node_link`]) it is about.
    connection: String,
    generation: String,
    /// Whose work the node's credential runs.
    scope: Option<Scope>,
    telemetry: Option<Telemetry>,
    /// Offers out and not answered: (kind, work).
    offers: HashSet<(String, String)>,
    /// What it refused and is not offered again yet.
    refusals: Refusals,
    /// `cancel_run` frames sent: (kind, run).
    cancels: HashSet<(String, i64)>,
    services: service::Pushed,
    /// When its services are next synced ([`push_work`]).
    services_due: Option<Instant>,
    /// Voice messages sent and still without a transcript: (run, wake).
    voices: HashSet<(i64, i64)>,
    /// The one pass the node asked for, while it lasts.
    pass: Option<Pass>,
}

/// One pass for a node that takes what is ready now and then no more
/// (`node_pass`): over once a scheduler pass has nothing to offer it.
#[derive(Default)]
struct Pass {
    /// Offers it refused, (kind, work): not offered again in this pass.
    refused: HashSet<(String, String)>,
}

impl Entry {
    /// Whether it is not offered `work`, to run by `plan`, now: that is out
    /// to it, or it refused it (in this pass, or a moment ago).
    fn holds_off(&mut self, work: &(String, String), plan: &Plan, now: Instant) -> bool {
        self.offers.contains(work)
            || self.pass.as_ref().is_some_and(|p| p.refused.contains(work))
            || self.refusals.waits(work, plan, now)
    }

    /// The node speaks for its services on this link: it takes them pushed.
    fn reports(&self) -> bool {
        self.services.speaks()
    }
}

/// A node's answer to an offer, applied by the next pass.
#[derive(Clone)]
struct Answer {
    kind: String,
    work: String,
    fence: i64,
    node: String,
    status: String,
    /// The link it was offered on, with what plan and in what state the
    /// node was.
    connection: String,
    plan: Plan,
    condition: Condition,
}

/// The node registry's push state and the scheduler's signal.
pub(super) struct Push {
    nodes: Mutex<HashMap<String, Entry>>,
    answers: Mutex<Vec<Answer>>,
    signal: (Mutex<bool>, Condvar),
    boot: Instant,
    /// When the pinned-offline check (OD-3) last ran.
    stranded_at: Mutex<Option<Instant>>,
    /// Links that ended with a service report not synced yet (a stopping
    /// node's last one).
    ended: Mutex<Vec<(String, Entry)>>,
    looked: Mutex<Looked>,
}

/// What [`push_work`] last looked at.
#[derive(Default)]
struct Looked {
    /// The change counter then, and when; `None`: look again now.
    at: Option<(u64, Instant)>,
    /// [`service::placement_key`] then.
    placement: String,
}

impl Push {
    pub(super) fn new() -> Push {
        Push {
            nodes: Mutex::default(),
            answers: Mutex::default(),
            signal: (Mutex::new(false), Condvar::new()),
            boot: Instant::now(),
            stranded_at: Mutex::new(None),
            ended: Mutex::default(),
            looked: Mutex::default(),
        }
    }

    /// Runs a pass soon; signals coalesce.
    pub(super) fn notify(&self) {
        let (flag, cv) = &self.signal;
        *flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
        cv.notify_one();
    }

    fn wait(&self, d: Duration) {
        let (flag, cv) = &self.signal;
        let mut set = flag.lock().unwrap_or_else(|e| e.into_inner());
        if !*set {
            set = cv.wait_timeout(set, d).unwrap_or_else(|e| e.into_inner()).0;
        }
        *set = false;
    }

    fn entries(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.nodes.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Node `node` has a new link, `connection`: what went out on an
    /// earlier one may be lost, so all of it goes out again.
    pub(super) fn connected(&self, node: &str, connection: &str, generation: &str, scope: Scope) {
        let entry = Entry {
            connection: connection.to_string(),
            generation: generation.to_string(),
            scope: Some(scope),
            ..Default::default()
        };
        self.entries().insert(node.to_string(), entry);
        self.look();
    }

    /// `f` on what the server knows of node `node`'s link `connection`;
    /// nothing when a newer one replaced it.
    fn on_link(&self, node: &str, connection: &str, f: impl FnOnce(&mut Entry)) {
        if let Some(e) = self.entries().get_mut(node) {
            if e.connection == connection {
                f(e);
            }
        }
    }

    /// Node `node` said how much room it has.
    pub(super) fn telemetry(&self, node: &str, connection: &str, t: &Value) {
        if let Ok(t) = serde_json::from_value::<Telemetry>(t.clone()) {
            self.on_link(node, connection, |e| e.telemetry = Some(t));
            self.notify();
        }
    }

    /// Node `node` has room `t` for one pass ([`Pass`]).
    pub(super) fn pass_asked(&self, node: &str, connection: &str, t: &Value) {
        let t = serde_json::from_value::<Telemetry>(t.clone()).unwrap_or_default();
        self.on_link(node, connection, |e| {
            e.telemetry = Some(t);
            e.pass = Some(Pass::default());
            e.refusals = Refusals::default();
        });
        self.notify();
    }

    /// The nodes whose pass has no offer out.
    fn passes(&self) -> Vec<String> {
        self.entries()
            .iter()
            .filter(|(_, e)| e.pass.is_some() && e.offers.is_empty())
            .map(|(n, _)| n.clone())
            .collect()
    }

    /// Node `node` said what its services do.
    pub(super) fn service_status(&self, node: &str, connection: &str, r: service::Report) {
        self.on_link(node, connection, |e| {
            if !e.reports() {
                self.looked.lock().unwrap_or_else(|e| e.into_inner()).at = None;
            }
            e.services.told(r);
            e.services_due = Some(Instant::now());
        });
        self.notify();
    }

    /// Whether node `node` says what its services do on its link.
    pub(super) fn reports(&self, node: &str) -> bool {
        self.entries().get(node).is_some_and(Entry::reports)
    }

    /// Node `node`'s link `connection` ended: nothing more goes to it
    /// until it is back and says how much room it has.
    pub(super) fn disconnected(&self, node: &str, connection: &str) {
        {
            let mut nodes = self.entries();
            if nodes.get(node).is_some_and(|e| e.connection == connection) {
                let e = nodes.remove(node).expect("the entry just read");
                if e.reports() && e.services_due.is_some_and(|t| t <= Instant::now()) {
                    let mut ended = self.ended.lock().unwrap_or_else(|e| e.into_inner());
                    ended.push((node.to_string(), e));
                }
            }
        }
        self.notify();
    }

    /// The next pass looks for work to push, whatever changed.
    fn look(&self) {
        self.looked.lock().unwrap_or_else(|e| e.into_inner()).at = None;
        self.notify();
    }

    /// Whether the server started less than the reattach grace ago.
    fn in_grace(&self) -> bool {
        (self.boot.elapsed().as_secs() as i64) < lease::reattach_grace()
    }

    fn answered(&self, mut a: Answer, telemetry: Option<&Value>) {
        let (node, key) = (a.node.clone(), (a.kind.clone(), a.work.clone()));
        let accepted = a.status == "accepted";
        let telemetry: Option<Telemetry> =
            telemetry.and_then(|t| serde_json::from_value(t.clone()).ok());
        if let Some(t) = &telemetry {
            a.condition.telemetry = t.clone();
        }
        // First: a pass that sees no offer out has its answer to apply.
        self.answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(a);
        if let Some(e) = self.entries().get_mut(&node) {
            e.offers.remove(&key);
            if telemetry.is_some() {
                e.telemetry = telemetry;
            }
            if let Some(p) = e.pass.as_mut().filter(|_| !accepted) {
                p.refused.insert(key);
            }
        }
        self.notify();
    }
}

/// The scheduler thread: a pass on each signal, else per [`TICK`] or
/// [`SWEEP`], until the server stops.
pub(super) fn run(st: &Arc<State>) {
    use std::sync::atomic::Ordering;
    while !st.stop.load(Ordering::SeqCst) {
        let busy = !push_nodes(st).is_empty();
        st.push.wait(if busy { TICK } else { SWEEP });
        if let Err(e) = pass(st) {
            axe_core::warn!("axe server: dispatch pass failed: {e:#}");
        }
    }
}

/// The connected nodes the server gives work to.
pub(super) fn push_nodes(st: &State) -> Vec<String> {
    node_link::connected(st)
        .into_iter()
        .filter(|id| node_gate::takes_work(st, id))
        .collect()
}

/// Sends node `node` a `cancel_run` for run `run` (`task` or `bot`), once
/// per run while it stays wanted.
fn cancel(st: &Arc<State>, node: &str, kind: &str, run: i64, reason: &str) {
    let key = (kind.to_string(), run);
    if !st
        .push
        .entries()
        .entry(node.to_string())
        .or_default()
        .cancels
        .insert(key)
    {
        return;
    }
    let query = json!({"kind": "cancel_run", "run_kind": kind, "run": run, "reason": reason});
    if node_link::submit(st, Some(node), query, |_| {}).is_err() {
        // Not sent: try again on a later pass.
        if let Some(e) = st.push.entries().get_mut(node) {
            e.cancels.remove(&(kind.to_string(), run));
        }
    }
}

/// One pass: apply offer answers, expire leases (fencing bot runs past
/// theirs once the reattach grace is over), push services and voice
/// messages, offer ready work to nodes with room, push stops, pauses and
/// aborts, and end the node passes ([`Pass`]) that had nothing to take.
pub(super) fn pass(st: &Arc<State>) -> Result<()> {
    let now = remote::epoch();
    // Before the answers: theirs are all applied below.
    let idle = st.push.passes();
    let answers = std::mem::take(&mut *st.push.answers.lock().unwrap_or_else(|e| e.into_inner()));
    if !answers.is_empty() {
        let conn = st.conn();
        for a in answers {
            let work = (a.kind.clone(), a.work.clone());
            if a.status == "accepted" {
                lease::ack(&conn, &a.kind, &a.work, a.fence, now, lease::run_ttl())?;
                st.push
                    .on_link(&a.node, &a.connection, |e| e.refusals.accepted(&work));
                continue;
            }
            let released = lease::nack(&conn, &a.kind, &a.work, a.fence)?;
            // An answer about an offer the work has moved on from (another
            // lease has it) says nothing of the next one.
            if !released && lease::get(&conn, &a.kind, &a.work)?.is_some() {
                continue;
            }
            let mut wait = Duration::ZERO;
            st.push.on_link(&a.node, &a.connection, |e| {
                wait = e
                    .refusals
                    .refused(work, &a.status, a.plan, a.condition, Instant::now());
            });
            axe_core::info!(
                "axe server: node {} refused {} {} (fence {}): {}; not offered to it again for {} s",
                a.node,
                a.kind,
                a.work,
                a.fence,
                a.status,
                wait.as_secs()
            );
        }
    }
    let fenced = lease::sweep(&st.conn(), now, !st.push.in_grace())?;
    if !fenced.is_empty() {
        st.changes.bump(&axe_core::topic::Topics::all());
    }
    for f in &fenced {
        cancel(st, &f.node, "bot", f.run, "fenced");
    }
    escalate_stranded(st, now)?;
    push_work(st)?;
    // An outdated node finishes its runs: it hears of their stops too.
    let mut linked = node_link::connected(st);
    linked.retain(|id| node_link::relay_ids(st, id));
    push_cancels(st, &linked)?;
    let nodes = push_nodes(st);
    if nodes.is_empty() {
        return Ok(());
    }
    offer_ready(st, &nodes, now)?;
    end_passes(st, &idle);
    Ok(())
}

/// Tells each of `idle` (no offer out when this scheduler pass began) that
/// was offered nothing in it that its pass is over; it gets nothing more
/// until it says it has room.
fn end_passes(st: &Arc<State>, idle: &[String]) {
    let done = st.push.passes();
    for node in done.iter().filter(|n| idle.contains(n)) {
        let connection = {
            let mut nodes = st.push.entries();
            let Some(e) = nodes.get_mut(node) else {
                continue;
            };
            e.pass = None;
            e.telemetry = None;
            e.connection.clone()
        };
        let sent = node_link::submit_on(st, node, &connection, json!({"kind": "pass_done"}));
        if sent.is_err() {
            // A full queue (the link is there, or the node asks again).
            st.push.on_link(node, &connection, |e| {
                e.pass = Some(Pass::default());
            });
        }
    }
}

/// [`push_work`] looks at the database at least this often, for what
/// changes without an announcement.
const LOOK: Duration = Duration::from_secs(5);

/// How often a node's services are synced when nothing changed: it renews
/// their tunnels ([`service::sync`]), well within their life.
fn services_every(st: &State) -> Duration {
    Duration::from_secs((st.cfg.tunnels.default_ttl_seconds / 4).clamp(1, 30))
}

/// Syncs the services of each node that said something new of them, or of
/// all when a declaration, a binding or a lease moved, and pushes a node
/// its declarations when they differ from the last it got (`services`);
/// pushes the voice messages queued for its live bot runs (`voices`).
fn push_work(st: &Arc<State>) -> Result<()> {
    let ended = std::mem::take(&mut *st.push.ended.lock().unwrap_or_else(|e| e.into_inner()));
    for (node, e) in ended {
        if let (Some((statuses, leases)), Some(scope)) = (e.services.reported(), &e.scope) {
            if let Err(e) = sync_services(st, &node, &e.generation, &statuses, &leases, scope) {
                axe_core::warn!("axe server: node {node}: last services report: {e:#}");
            }
        }
    }
    let nodes = push_nodes(st);
    if nodes.is_empty() {
        return Ok(());
    }
    let seq = st.changes.current();
    let look = {
        let mut l = st.push.looked.lock().unwrap_or_else(|e| e.into_inner());
        let due = l.at.is_none_or(|(s, t)| s != seq || t.elapsed() >= LOOK);
        if due {
            l.at = Some((seq, Instant::now()));
        }
        due
    };
    if look {
        let key = reading(|| service::placement_key(&st.conn()))?;
        let mut l = st.push.looked.lock().unwrap_or_else(|e| e.into_inner());
        if l.placement != key {
            l.placement = key;
            drop(l);
            for e in st.push.entries().values_mut() {
                e.services_due = Some(Instant::now());
            }
        }
    }
    // A node's trouble (a stale generation, a full queue) is its own.
    for node in nodes {
        if let Err(e) = push_services(st, &node) {
            axe_core::warn!("axe server: node {node}: services: {e:#}");
        }
        if look {
            if let Err(e) = push_voices(st, &node) {
                axe_core::warn!("axe server: node {node}: voice messages: {e:#}");
            }
        }
    }
    Ok(())
}

/// One node's part of [`push_work`]: its services.
fn push_services(st: &Arc<State>, node: &str) -> Result<()> {
    let (connection, generation, scope, (statuses, leases)) = {
        let mut nodes = st.push.entries();
        let Some(e) = nodes.get_mut(node) else {
            return Ok(());
        };
        let now = Instant::now();
        let (Some(told), Some(scope)) = (e.services.reported(), e.scope.clone()) else {
            return Ok(());
        };
        if e.services_due.is_some_and(|t| t > now) {
            return Ok(());
        }
        // Until this one is through; a failed one is tried again soon.
        e.services_due = Some(now + LOOK);
        (e.connection.clone(), e.generation.clone(), scope, told)
    };
    let services = sync_services(st, node, &generation, &statuses, &leases, &scope)?;
    // It may have released a lease another node waits for.
    st.push.look();
    let seq = {
        let mut nodes = st.push.entries();
        let Some(e) = nodes.get_mut(node).filter(|e| e.connection == connection) else {
            return Ok(());
        };
        if e.services_due.is_some_and(|t| t > Instant::now()) {
            e.services_due = Some(Instant::now() + services_every(st));
        }
        e.services.push(&services)
    };
    let Some(seq) = seq else { return Ok(()) };
    let query = json!({"kind": "services", "seq": seq, "services": services});
    if node_link::submit_on(st, node, &connection, query).is_ok() {
        st.push
            .on_link(node, &connection, |e| e.services.pushed(&services));
    } else {
        st.push
            .on_link(node, &connection, |e| e.services_due = Some(Instant::now()));
    }
    Ok(())
}

/// Node `dispatcher` reported its services `statuses`: applies them
/// ([`service::sync`]), announces what changed and returns the node's
/// declarations as it gets them.
pub(super) fn sync_services(
    st: &State,
    dispatcher: &str,
    generation: &str,
    statuses: &std::collections::BTreeMap<String, service::Status>,
    leases: &service::Leases,
    scope: &Scope,
) -> Result<Vec<service::Service>> {
    use axe_core::topic::{Topic, Topics};
    // Only the services bound to the node and leased to it.
    let synced = service::sync(
        &mut st.conn(),
        dispatcher,
        generation,
        statuses,
        leases,
        scope,
        super::service_tunnels(st).as_ref(),
        remote::epoch(),
    )?;
    // A report that changed nothing is silent (`write_topics` names nothing).
    if synced.changed || synced.tunnels_changed {
        let mut topics = Topics::of([Topic::Services, Topic::Node]);
        if synced.tunnels_changed {
            topics.add(Topic::Tunnels);
        }
        st.changes.bump(&topics);
    }
    Ok(synced
        .services
        .into_iter()
        .map(|s| super::service_view(st, s))
        .collect())
}

/// One node's part of [`push_work`]: each voice message queued for one of
/// its live bot runs, once per link.
fn push_voices(st: &Arc<State>, node: &str) -> Result<()> {
    let Some((connection, generation)) = st
        .push
        .entries()
        .get(node)
        .map(|e| (e.connection.clone(), e.generation.clone()))
    else {
        return Ok(());
    };
    let queued = reading(|| axe_core::bot::queued_voices(&st.conn(), node, &generation))?;
    let wanted: HashSet<(i64, i64)> = queued.iter().map(|v| (v.run, v.wake)).collect();
    let mut new = Vec::new();
    st.push.on_link(node, &connection, |e| {
        e.voices.retain(|v| wanted.contains(v));
        new = queued;
        new.retain(|v| !e.voices.contains(&(v.run, v.wake)));
    });
    if new.is_empty() {
        return Ok(());
    }
    let query = json!({"kind": "voices", "voices": new});
    if node_link::submit_on(st, node, &connection, query).is_ok() {
        st.push.on_link(node, &connection, |e| {
            e.voices.extend(new.iter().map(|v| (v.run, v.wake)));
        });
    }
    Ok(())
}

/// How often the pinned-offline check (OD-3) runs.
const STRANDED_EVERY: Duration = Duration::from_secs(5);

/// OD-3: escalates (`runtime`) each pending task whose pinned node has been
/// offline past `placement::pinned_offline`, naming the way out
/// (`axe task set <id> --unpin-node --reset-session`). Only when its owner
/// allows another node (`placement::stranded`): a bot on one node waits
/// for it as before.
fn escalate_stranded(st: &Arc<State>, now: i64) -> Result<()> {
    {
        let mut at = st
            .push
            .stranded_at
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if at.is_some_and(|a| a.elapsed() < STRANDED_EVERY) {
            return Ok(());
        }
        *at = Some(Instant::now());
    }
    // The server's own restart is no node going offline.
    if st.push.in_grace() {
        return Ok(());
    }
    // One that needs an upgrade is gone since that showed, link or not.
    let (mut live, mut outdated) = (Vec::new(), Vec::new());
    for id in node_link::connected(st) {
        match node_gate::outdated(st, &id) {
            Some(since) => outdated.push((id, since)),
            None => live.push(id),
        }
    }
    let after = axe_core::placement::pinned_offline();
    let stranded =
        reading(|| axe_core::placement::stranded(&st.conn(), &live, &outdated, now, after))?;
    for s in stranded {
        let id = node_bind::dispatcher_of(&s.node)
            .unwrap_or(&s.node)
            .to_string();
        let upgrade = outdated.iter().any(|(n, _)| *n == id);
        let (is, back, resumes) = match upgrade {
            true => ("needing an upgrade", "upgrade axe on", "is upgraded"),
            false => ("offline", "bring back", "reconnects"),
        };
        let blocked = format!(
            "pinned node {id} {is} for over {}: task {} keeps its session and worktree there and never moves by itself",
            axe_core::board::age(after),
            s.task
        );
        let resolver = format!(
            "owner: {back} node {id}, or move the task with `axe task set {} --unpin-node --reset-session` (abandons its session and worktree on {id})",
            s.task
        );
        let resume = format!("node {id} {resumes}, or the task is unpinned");
        let actor = axe_core::db::Actor::new("server");
        match axe_core::db::escalate(
            &mut st.conn(),
            &actor,
            s.task,
            &blocked,
            &resolver,
            &resume,
            "runtime",
        ) {
            Ok(_) => {
                axe_core::info!("axe server: task {} escalated: {blocked}", s.task);
                st.changes.bump(&axe_core::topic::Topics::all());
            }
            Err(e) => axe_core::warn!("axe server: escalate task {}: {e:#}", s.task),
        }
    }
    Ok(())
}

/// Whether node `node` has room for one more `kind` offer by its last
/// telemetry, less the offers in flight.
fn has_room(st: &State, node: &str, task: bool, kind: &str) -> bool {
    let entries = st.push.entries();
    let Some(e) = entries.get(node) else {
        return false;
    };
    let Some(t) = &e.telemetry else {
        return false;
    };
    let out = e.offers.iter().filter(|(k, _)| k == kind).count() as i64;
    match task {
        true => t.tasks && t.tasks_free - out > 0,
        false => t.bots && t.bots_free.is_none_or(|f| f - out > 0),
    }
}

/// Node `n`'s (`node:<id>`) runtimes by its last report; `None`: it has
/// not reported (the walk offers it the entry as written).
pub(super) fn report(st: &State, n: &str) -> Option<Vec<Value>> {
    let view = axe_core::runtime::view(&st.node_admission(n));
    match view["runtimes"].as_array() {
        Some(l) if !l.is_empty() || view["report_age_seconds"].is_u64() => Some(l.clone()),
        _ => None,
    }
}

/// What node `node` (its id) last said of its room and its runtimes, for
/// the work it refuses ([`Refusals`]).
fn condition(st: &State, node: &str, now: i64) -> Condition {
    let mut healthy = std::collections::BTreeSet::new();
    for r in report(st, &node_bind::of_dispatcher(node)).unwrap_or_default() {
        let Some(name) = r["name"].as_str() else {
            continue;
        };
        if !axe_core::runtime::listed_runs(&r, None, now) {
            continue;
        }
        healthy.insert(name.to_string());
        for p in r["providers"].as_array().into_iter().flatten() {
            if let (Some(id), Some("ok" | "unchecked")) = (p["id"].as_str(), p["state"].as_str()) {
                healthy.insert(format!("{name}/{id}"));
            }
        }
    }
    let telemetry = st
        .push
        .entries()
        .get(node)
        .and_then(|e| e.telemetry.clone());
    Condition {
        telemetry: telemetry.unwrap_or_default(),
        healthy,
    }
}

/// How the walk sees one candidate node.
#[derive(Debug, Clone, Default)]
pub(super) struct Seen {
    /// The node id work goes to (`node:default` resolved).
    pub id: Option<String>,
    pub view: axe_core::placement::NodeView,
    /// Connected, but it needs an upgrade (`node_gate.rs`): no work goes to it.
    pub outdated: bool,
    /// Connected but draining (bot wakes still go: a soft drain).
    pub draining: bool,
}

/// Node `cand` (`node:<id>`) for work of `kind` (`lease::TASK`/`BOT`) as
/// the walk sees it, `push`: the nodes given work ([`push_nodes`]).
pub(super) fn seen(st: &State, push: &[String], cand: &str, kind: &str) -> Result<Seen> {
    let task = kind == lease::TASK;
    let Some(node) = node_link::for_work(st, cand) else {
        return Ok(Seen::default());
    };
    let runtimes = report(st, cand);
    if !push.contains(&node) {
        return Ok(Seen {
            outdated: node_gate::outdated(st, &node).is_some(),
            id: Some(node),
            view: axe_core::placement::NodeView {
                runtimes,
                ..Default::default()
            },
            draining: false,
        });
    }
    let scope = node_bind::Scope {
        node: node_bind::of_dispatcher(&node),
        enforce: true,
        by: axe_core::iam::By {
            token_id: None,
            actor: "dispatcher".into(),
        },
    };
    let takes = reading(|| match task {
        true => scope.claims(&st.conn()),
        false => scope.claims_bots(&st.conn()),
    })?;
    let draining = reading(|| node_bind::state(&st.conn(), &node))?.as_deref() == Some("draining");
    Ok(Seen {
        view: axe_core::placement::NodeView {
            live: takes,
            room: has_room(st, &node, task, kind),
            runtimes,
        },
        id: Some(node),
        outdated: false,
        draining,
    })
}

/// Work's resolved tuples, each one's status and the chosen one
/// (`axe_core::placement::walk`), with how each node was seen. The
/// scheduler offers to the chosen tuple's node; `axe rule explain` prints
/// them.
pub(super) struct Resolved {
    pub tuples: Vec<axe_core::placement::Tuple>,
    pub status: Vec<axe_core::placement::Status>,
    pub chosen: Option<usize>,
    pub seen: HashMap<String, Seen>,
}

/// [`Resolved`] for `plan` of work `kind` at `now`, `push`: the nodes given
/// work ([`push_nodes`]); `held`: whether a node (its id) is offered nothing
/// for this work now, as if it had no room.
pub(super) fn resolve(
    st: &State,
    push: &[String],
    plan: &axe_core::placement::Plan,
    kind: &str,
    now: i64,
    held: &dyn Fn(&str) -> bool,
) -> Result<Resolved> {
    let tuples = axe_core::placement::tuples(plan, &|n| report(st, n));
    let mut seen: HashMap<String, Seen> = HashMap::new();
    for t in tuples.iter().filter(|t| t.filtered.is_none()) {
        if !seen.contains_key(&t.node) {
            let mut s = self::seen(st, push, &t.node, kind)?;
            s.view.room &= !s.id.as_deref().is_some_and(held);
            seen.insert(t.node.clone(), s);
        }
    }
    let (status, chosen) = axe_core::placement::walk(
        &tuples,
        &|n| seen.get(n).map(|s| s.view.clone()).unwrap_or_default(),
        now,
    );
    Ok(Resolved {
        tuples,
        status,
        chosen,
        seen,
    })
}

/// The walk for work `r`: the node of its first usable tuple (a
/// connected node with room, taking work, its runtime healthy by its last
/// report); else the first live node with room among its tuples (or
/// its nodes, with none), which holds or releases it on its own runtimes.
/// A node that refused it a moment ago has no room for it
/// ([`Entry::holds_off`]). `None`: it waits (nothing fits).
fn place(st: &Arc<State>, nodes: &[String], r: &lease::Ready, now: i64) -> Result<Option<String>> {
    let work = (r.kind.to_string(), r.work.clone());
    let at = Instant::now();
    let held = |id: &str| {
        let mut entries = st.push.entries();
        entries
            .get_mut(id)
            .is_some_and(|e| e.holds_off(&work, &r.plan, at))
    };
    let res = resolve(st, nodes, &r.plan, r.kind, now, &held)?;
    if let Some(i) = res.chosen {
        return Ok(res.seen.get(&res.tuples[i].node).and_then(|s| s.id.clone()));
    }
    let open = |n: &str| -> Result<Option<Seen>> {
        let s = match res.seen.get(n) {
            Some(s) => s.clone(),
            None => seen(st, nodes, n, r.kind)?,
        };
        let room = s.view.room && !s.id.as_deref().is_some_and(held);
        Ok((s.view.live && room).then_some(s))
    };
    let mut order: Vec<&str> = res
        .tuples
        .iter()
        .filter(|t| t.filtered.is_none())
        .map(|t| t.node.as_str())
        .collect();
    if order.is_empty() {
        order = r.plan.nodes.iter().map(String::as_str).collect();
    }
    for n in order {
        if let Some(s) = open(n)? {
            return Ok(s.id);
        }
    }
    Ok(None)
}

/// Offers each ready unit of work to the first of its candidate nodes that
/// fits ([`place`]).
fn offer_ready(st: &Arc<State>, nodes: &[String], now: i64) -> Result<()> {
    for n in nodes {
        let waits = |e: &Entry| !e.refusals.is_empty();
        if st.push.entries().get(n).is_some_and(waits) {
            let c = condition(st, n, now);
            if let Some(e) = st.push.entries().get_mut(n) {
                e.refusals.observe(&c, Instant::now());
            }
        }
    }
    // A kind no node has room for would not be offered ([`place`]),
    // so it is not looked up: a full node otherwise costs every tick the
    // ready tasks' lookup (task 4276).
    let tasks = nodes.iter().any(|n| has_room(st, n, true, lease::TASK));
    let bots = nodes.iter().any(|n| has_room(st, n, false, lease::BOT));
    if !tasks && !bots {
        return Ok(());
    }
    let ready = reading(|| lease::ready_of(&st.conn(), remote::epoch_ms(), tasks, bots))?;
    for r in ready {
        let Some(node) = place(st, nodes, &r, now)? else {
            continue;
        };
        let task = r.kind == lease::TASK;
        let conn = st.conn();
        let Some(generation) = remote::generation(&conn, &node)? else {
            continue;
        };
        let Some(fence) = lease::offer(
            &conn,
            r.kind,
            &r.work,
            &node,
            &generation,
            now,
            lease::dispatch_ttl(),
        )?
        else {
            continue;
        };
        drop(conn);
        let condition = condition(st, &node, now);
        let key = (r.kind.to_string(), r.work.clone());
        let connection = {
            let mut entries = st.push.entries();
            let e = entries.entry(node.clone()).or_default();
            e.offers.insert(key);
            e.connection.clone()
        };
        let frame = if task {
            "dispatch_task"
        } else {
            "dispatch_bot"
        };
        let query = json!({
            "kind": frame,
            "dispatch_id": uuid::Uuid::new_v4().to_string(),
            "fence_token": fence,
            "work": r.body,
        });
        axe_core::info!(
            "axe server: {frame} {} {} to node {node} (fence {fence})",
            r.kind,
            r.work
        );
        let gate = Arc::clone(st);
        let pending = Answer {
            kind: r.kind.to_string(),
            work: r.work.clone(),
            fence,
            node: node.clone(),
            status: "unavailable".into(),
            connection,
            plan: r.plan.clone(),
            condition,
        };
        let unsent = pending.clone();
        let sent = node_link::submit(st, Some(&node), query, move |v| {
            let status = v["status"].as_str().unwrap_or("timeout").to_string();
            gate.push
                .answered(Answer { status, ..pending }, v.get("telemetry"));
        });
        if sent.is_err() {
            st.push.answered(unsent, None);
        }
    }
    Ok(())
}

/// Pushes each node's bot stops and pauses and its task aborts as
/// `cancel_run`, and forgets ones no longer wanted.
fn push_cancels(st: &Arc<State>, nodes: &[String]) -> Result<()> {
    for node in nodes {
        let (bots, tasks) = reading(|| -> Result<_> {
            let conn = st.conn();
            let Some(generation) = remote::generation(&conn, node)? else {
                return Ok((Vec::new(), Vec::new()));
            };
            Ok((
                axe_core::bot::control(&conn, node, &generation)?,
                remote::pending_aborts(&conn, node, &generation)?,
            ))
        })?;
        let wanted: HashSet<(String, i64)> = bots
            .iter()
            .map(|(r, _)| ("bot".to_string(), *r))
            .chain(tasks.iter().map(|r| ("task".to_string(), *r)))
            .collect();
        if let Some(e) = st.push.entries().get_mut(node) {
            e.cancels.retain(|k| wanted.contains(k));
        }
        for (run, reason) in bots {
            cancel(st, node, "bot", run, &reason);
        }
        for run in tasks {
            cancel(st, node, "task", run, "abort");
        }
    }
    Ok(())
}

/// Node `node` reattached its open runs after a reconnect: those whose
/// lease moved on get `cancel_run` (`fenced`); the rest go on. Its open
/// task runs it did not list (`open_tasks`) end `reconciled`.
pub(super) fn reattach(st: &Arc<State>, node: &str, frame: &Value) -> Result<()> {
    let runs: Vec<Attached> = serde_json::from_value(frame["runs"].clone()).unwrap_or_default();
    let stale = lease::reattach(&st.conn(), node, &runs, remote::epoch(), lease::run_ttl())?;
    if !runs.is_empty() {
        axe_core::info!(
            "axe server: node {node} reattached {} run(s); {} stale",
            runs.len(),
            stale.len()
        );
    }
    // Every task run it still runs (a node that sends the list): its other
    // open runs have no process left and end `reconciled`.
    if let Some(open) = frame["open_tasks"].as_array() {
        let open: Vec<i64> = open.iter().filter_map(|v| v.as_i64()).collect();
        let ended = remote::end_unreported_runs(&st.conn(), node, &open, remote::epoch())?;
        if !ended.is_empty() {
            axe_core::info!(
                "axe server: node {node} no longer runs {} task run(s); ended reconciled: {ended:?}",
                ended.len()
            );
            st.changes.bump(&Topics::of([Topic::Tasks, Topic::Node]));
        }
    }
    for a in stale {
        cancel(st, node, &a.kind, a.run, "fenced");
    }
    st.push.notify();
    Ok(())
}
