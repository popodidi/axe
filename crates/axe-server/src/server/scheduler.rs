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
//! Each pass offers one task per owner: the oldest that a node can take now
//! ([`Places`]), so one waiting for its node or after a refusal does not
//! hold back its owner's others.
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
use axe_core::db;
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
    /// Links of removed nodes, by connection: the number of the list without
    /// services each got, until the node said that none runs any more.
    dismissed: Mutex<HashMap<String, (String, u64)>>,
    looked: Mutex<Looked>,
    plans: Mutex<Plans>,
}

/// The plans of ready tasks no node could take, kept between passes: reading
/// one takes several queries, and a pass runs every [`TICK`] while they wait.
#[derive(Default)]
struct Plans {
    /// The change counter and the time they are read since.
    at: Option<(u64, Instant)>,
    /// [`axe_core::placement::shared_key`] then.
    shared: String,
    /// Each with the task's row it was read for.
    by_task: HashMap<i64, (db::Ready, Plan)>,
}

/// A waiting task's plan is read again at most this often, unless a change
/// to the task, the rules or a bot's nodes may let it run elsewhere: that
/// counts at once.
const REPLAN: Duration = Duration::from_secs(1);

impl Plans {
    /// Forgets them once what they share changed (it is `shared` now), or
    /// anything else in the database (its counter is `seq` now), for that at
    /// most every [`REPLAN`]; and at least every [`LOOK`].
    fn refresh(&mut self, seq: u64, shared: String) {
        let keep = self.at.is_some_and(|(s, t)| {
            let age = t.elapsed();
            shared == self.shared && (age < REPLAN || (s == seq && age < LOOK))
        });
        if !keep {
            self.at = Some((seq, Instant::now()));
            self.shared = shared;
            self.by_task.clear();
        }
    }

    /// The plan kept for `r`, if the task did not change since.
    fn kept(&self, r: &db::Ready) -> Option<Plan> {
        let (was, plan) = self.by_task.get(&r.id)?;
        (was == r).then(|| plan.clone())
    }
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
            dismissed: Mutex::default(),
            looked: Mutex::default(),
            plans: Mutex::default(),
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

    fn plans(&self) -> std::sync::MutexGuard<'_, Plans> {
        self.plans.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// For a test whose clock is not the one [`REPLAN`] is counted by: that
    /// time went by.
    #[cfg(test)]
    pub(super) fn replan(&self) {
        *self.plans() = Plans::default();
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

    /// Node `node` was removed, and its link `connection` carries one more
    /// message: a list of no services. Returns its generation and that list.
    pub(super) fn dismiss(&self, node: &str, connection: &str) -> (String, Value) {
        let entry = self.entries().remove(node);
        let mut e = entry
            .filter(|e| e.connection == connection)
            .unwrap_or_default();
        e.services.unsent();
        let seq = e.services.push(&[]).expect("nothing counts as sent");
        self.dismissals()
            .insert(connection.to_string(), (e.generation.clone(), seq));
        let list = json!({"kind": "services", "seq": seq, "services": []});
        (e.generation, list)
    }

    fn dismissals(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, u64)>> {
        self.dismissed.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether `connection` is a removed node's that may still run services.
    pub(super) fn dismissed(&self, connection: &str) -> bool {
        self.dismissals().contains_key(connection)
    }

    /// Nothing more is to come on `connection` of a removed node.
    pub(super) fn parted(&self, connection: &str) {
        self.dismissals().remove(connection);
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
        super::job(super::Job::Scheduler, || {
            if let Err(e) = pass(st) {
                axe_core::warn!("axe server: dispatch pass failed: {e:#}");
            }
        });
    }
}

/// Node `node` said on its link `connection` what its services do. A removed
/// one that read its last list: what it stopped is free for another node.
pub(super) fn service_status(
    st: &State,
    node: &str,
    connection: &str,
    r: service::Report,
) -> Result<()> {
    let dismissed = st.push.dismissals().get(connection).cloned();
    let Some((generation, seq)) = dismissed else {
        st.push.service_status(node, connection, r);
        return Ok(());
    };
    if r.seq != seq {
        return Ok(());
    }
    let (freed, runs) = service::left(&st.conn(), node, &generation, &r)?;
    if freed > 0 {
        st.push.look();
    }
    if !runs {
        axe_core::info!("axe server: removed node {node} stopped its services");
        st.push.parted(connection);
    }
    Ok(())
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
    for name in lease::expire_left(&st.conn(), now)? {
        axe_core::info!("axe server: service {name}: its removed node has stopped it by now");
        st.push.look();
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
    if node_link::submit_on(st, node, &connection, query).is_err() {
        st.push.on_link(node, &connection, |e| {
            e.services.unsent();
            e.services_due = Some(Instant::now());
        });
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
        for l in axe_core::runtime::listed_limits(&r) {
            if !l.holds(None, now) {
                healthy.insert(format!("{name}/model:{}", l.model));
            }
        }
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
/// work ([`push_nodes`]).
pub(super) fn resolve(
    st: &State,
    push: &[String],
    plan: &axe_core::placement::Plan,
    kind: &str,
    now: i64,
) -> Result<Resolved> {
    let tuples = axe_core::placement::tuples(plan, &|n| report(st, n));
    let mut seen: HashMap<String, Seen> = HashMap::new();
    for t in tuples.iter().filter(|t| t.filtered.is_none()) {
        if !seen.contains_key(&t.node) {
            seen.insert(t.node.clone(), self::seen(st, push, &t.node, kind)?);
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

/// The nodes (`node:<id>`) that hold work of `kind` no tuple of `res` can
/// run now, in order: its tuples' nodes, or its plan's with none (no entry
/// fits them). The first one live with room is offered it.
pub(super) fn fallback(
    st: &State,
    push: &[String],
    plan: &Plan,
    res: &Resolved,
    kind: &str,
) -> Result<Vec<(String, Seen)>> {
    let mut order: Vec<&String> = Vec::new();
    for t in res.tuples.iter().filter(|t| t.filtered.is_none()) {
        if !order.contains(&&t.node) {
            order.push(&t.node);
        }
    }
    // A node releases held work until its local reset. Offer it to the
    // node with the earliest usable choice across the list.
    if order.len() > 1 {
        let now = remote::epoch();
        let mut resets: HashMap<&String, i64> = HashMap::new();
        let mut model_held = false;
        for t in res.tuples.iter().filter(|t| t.filtered.is_none()) {
            let Some(r) = res.seen.get(&t.node).and_then(|s| t.listed(&s.view)) else {
                continue;
            };
            let model = axe_core::runtime::listed_limits(r)
                .iter()
                .filter(|l| l.holds(t.entry.model.as_deref(), now))
                .filter_map(|l| l.resets_at)
                .max();
            model_held |= model.is_some();
            if let Some(reset) = model.max(r["until"].as_i64()).filter(|t| *t > now) {
                resets
                    .entry(&t.node)
                    .and_modify(|v| *v = (*v).min(reset))
                    .or_insert(reset);
            }
        }
        if model_held {
            order.sort_by_key(|n| resets.get(n).copied().unwrap_or(i64::MAX));
        }
    }
    if order.is_empty() {
        order = plan.nodes.iter().collect();
    }
    order
        .into_iter()
        .map(|n| {
            let s = match res.seen.get(n) {
                Some(s) => s.clone(),
                None => seen(st, push, n, kind)?,
            };
            Ok((n.clone(), s))
        })
        .collect()
}

/// Where one pass may offer work. What it finds is kept until an offer goes
/// out (a node then has less room), so work that cannot be placed costs the
/// pass little however much of it there is.
struct Places<'a> {
    st: &'a Arc<State>,
    /// The nodes given work ([`push_nodes`]).
    nodes: &'a [String],
    now: i64,
    /// Whether a node (`node:<id>`) takes one more task.
    open: HashMap<String, bool>,
    /// The nodes work of a kind and plan may be offered to ([`Places::of`]).
    found: HashMap<(&'static str, Plan), Vec<String>>,
    /// The allowed nodes of each task owner.
    allowed: HashMap<String, Vec<String>>,
}

impl<'a> Places<'a> {
    fn new(st: &'a Arc<State>, nodes: &'a [String], now: i64) -> Places<'a> {
        Places {
            st,
            nodes,
            now,
            open: HashMap::new(),
            found: HashMap::new(),
            allowed: HashMap::new(),
        }
    }

    /// An offer went out.
    fn offered(&mut self) {
        self.open.clear();
        self.found.clear();
    }

    /// The nodes (their ids) work of `kind` that runs by `plan` may be
    /// offered to now, best first: those of its usable tuples in order (a
    /// connected node with room, taking work, its runtime healthy by its
    /// last report), then each live node with room among its tuples (or its
    /// nodes, with none), which holds or releases it on its own runtimes.
    fn of(&mut self, kind: &'static str, plan: &Plan) -> Result<&[String]> {
        use axe_core::placement::Status;
        let key = (kind, plan.clone());
        if !self.found.contains_key(&key) {
            let res = resolve(self.st, self.nodes, plan, kind, self.now)?;
            let mut out: Vec<String> = Vec::new();
            let mut add = |s: &Seen| {
                if let Some(id) = s.id.as_ref().filter(|id| !out.contains(id)) {
                    out.push(id.clone());
                }
            };
            for (t, _) in res
                .tuples
                .iter()
                .zip(&res.status)
                .filter(|(_, s)| **s == Status::Live)
            {
                res.seen.get(&t.node).into_iter().for_each(&mut add);
            }
            for (_, s) in fallback(self.st, self.nodes, plan, &res, kind)? {
                if s.view.live && s.view.room {
                    add(&s);
                }
            }
            self.found.insert(key.clone(), out);
        }
        Ok(&self.found[&key])
    }

    /// The node work `(kind, work)` that runs by `plan` is offered to: the
    /// first of [`Places::of`] that did not refuse it a moment ago
    /// ([`Entry::holds_off`]). `None`: it waits.
    fn place(&mut self, kind: &'static str, work: &str, plan: &Plan) -> Result<Option<String>> {
        let st = self.st;
        let key = (kind.to_string(), work.to_string());
        let at = Instant::now();
        let held = |id: &str| {
            let mut entries = st.push.entries();
            entries
                .get_mut(id)
                .is_some_and(|e| e.holds_off(&key, plan, at))
        };
        Ok(self.of(kind, plan)?.iter().find(|id| !held(id)).cloned())
    }

    /// Whether any node task `r` may run on takes one more task, whatever
    /// its runtimes: when none does, its plan need not be read.
    fn any_open(&mut self, r: &db::Ready) -> Result<bool> {
        let st = self.st;
        if !self.allowed.contains_key(r.queue()) {
            let nodes = reading(|| node_bind::owner_nodes(&st.conn(), r.owner.as_deref()))?;
            self.allowed.insert(r.queue().to_string(), nodes);
        }
        for n in node_bind::narrow(&self.allowed[r.queue()], r.only_node.clone()) {
            // It stands for any node a rule names ([`Plan::takes_node`]).
            if n == node_bind::DEFAULT {
                return Ok(true);
            }
            let open = match self.open.get(&n) {
                Some(open) => *open,
                None => {
                    let view = seen(st, self.nodes, &n, lease::TASK)?.view;
                    self.open.insert(n, view.live && view.room);
                    view.live && view.room
                }
            };
            if open {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Where ready task `r` is offered, with its plan; `None`: no node can
    /// take it now. The plan is read afresh before the task goes out: a kept
    /// one ([`Plans`]) only says that it still waits.
    fn task(&mut self, r: &db::Ready) -> Result<Option<(String, lease::Ready)>> {
        if !self.any_open(r)? {
            return Ok(None);
        }
        let (st, work) = (self.st, r.id.to_string());
        let kept = st.push.plans().kept(r);
        if let Some(plan) = kept {
            if self.place(lease::TASK, &work, &plan)?.is_none() {
                return Ok(None);
            }
        }
        let plan = reading(|| axe_core::placement::for_task(&st.conn(), r.id))?;
        let node = self.place(lease::TASK, &work, &plan)?;
        let mut plans = st.push.plans();
        match node {
            Some(node) => {
                plans.by_task.remove(&r.id);
                Ok(Some((node, lease::Ready::task(r, plan))))
            }
            None => {
                plans.by_task.insert(r.id, (r.clone(), plan));
                Ok(None)
            }
        }
    }
}

/// Offers what is ready to the nodes with room for it ([`Places`]): each
/// ready bot context, then one task per owner in admission order
/// (`db::ready_tasks`), the oldest a node can take now.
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
    // A kind no node has room for would not be offered, so it is not looked
    // up: a full node otherwise costs every tick the ready tasks' lookup
    // (task 4276).
    let room = |task: bool, kind: &str| nodes.iter().any(|n| has_room(st, n, task, kind));
    let mut places = Places::new(st, nodes, now);
    if room(false, lease::BOT) {
        let mut out: HashMap<String, i64> = HashMap::new();
        for (r, free) in reading(|| lease::ready_bots(&st.conn(), remote::epoch_ms()))? {
            let gone = out.entry(r.subject.clone()).or_default();
            if *gone >= free {
                continue;
            }
            if let Some(node) = places.place(r.kind, &r.work, &r.plan)? {
                if offer(st, &node, &r, now)? {
                    *gone += 1;
                    places.offered();
                }
            }
        }
    }
    if !room(true, lease::TASK) {
        return Ok(());
    }
    let seq = st.changes.current();
    let ready = reading(|| db::ready_tasks(&st.conn()))?;
    if ready.is_empty() {
        return Ok(());
    }
    let shared = reading(|| axe_core::placement::shared_key(&st.conn()))?;
    st.push.plans().refresh(seq, shared);
    for queue in ready.chunk_by(|a, b| a.queue() == b.queue()) {
        if !room(true, lease::TASK) {
            break;
        }
        for r in queue {
            let Some((node, r)) = places.task(r)? else {
                continue;
            };
            if offer(st, &node, &r, now)? {
                places.offered();
                break;
            }
        }
    }
    Ok(())
}

/// Offers `r` to node `node` under a new fence. False: it was not offered
/// (the node is not registered, or the work has a lease by now).
fn offer(st: &Arc<State>, node: &str, r: &lease::Ready, now: i64) -> Result<bool> {
    let conn = st.conn();
    let Some(generation) = remote::generation(&conn, node)? else {
        return Ok(false);
    };
    let ttl = lease::dispatch_ttl();
    let Some(fence) = lease::offer(&conn, r.kind, &r.work, node, &generation, now, ttl)? else {
        return Ok(false);
    };
    drop(conn);
    let condition = condition(st, node, now);
    let key = (r.kind.to_string(), r.work.clone());
    let connection = {
        let mut entries = st.push.entries();
        let e = entries.entry(node.to_string()).or_default();
        e.offers.insert(key);
        e.connection.clone()
    };
    let frame = match r.kind == lease::TASK {
        true => "dispatch_task",
        false => "dispatch_bot",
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
        node: node.to_string(),
        status: "unavailable".into(),
        connection,
        plan: r.plan.clone(),
        condition,
    };
    let unsent = pending.clone();
    let sent = node_link::submit(st, Some(node), query, move |v| {
        let status = v["status"].as_str().unwrap_or("timeout").to_string();
        gate.push
            .answered(Answer { status, ..pending }, v.get("telemetry"));
    });
    if sent.is_err() {
        st.push.answered(unsent, None);
    }
    Ok(true)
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
