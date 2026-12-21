//! Server-driven push dispatch (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3, Phase 1):
//! the node registry and the scheduler.
//!
//! A node that registers with `push_dispatch: true` on a multiplexed link
//! (`relay_ids`) stops pulling: the scheduler offers it ready work over its
//! control socket. Each offer takes a `dispatching` work lease with a new
//! fence (`axe_core::lease`) and goes out as a `dispatch_task` or
//! `dispatch_bot` frame; the node claims the work with that fence and
//! replies `accepted`, or refuses it (`busy`, `draining`,
//! `runtime_unhealthy`, `admission_blocked`, `stale_fence`) with its fresh
//! telemetry, and the lease goes. Stops, pauses, aborts and fenced runs go
//! out as `cancel_run`. Nodes without the capability pull as before
//! (OD-6 dual mode).
//!
//! Routing is flat (store doc, "Flat tuple rules"): the work's rule list
//! resolves to ordered (node, runtime) tuples (`axe_core::placement`: the
//! owner bot's allowed nodes, a task's pinned or requested node, each
//! node's last runtime report) and the scheduler offers it to the node of
//! the first usable tuple: a connected push node with a free slot by its
//! last telemetry (less the offers in flight), taking work, whose runtime
//! is healthy by that report ([`resolve`]). So a bot or fresh task falls
//! over across nodes, also when every runtime on one node is out; a
//! started task keeps only tuples on its pinned node and waits for it,
//! escalated (`runtime`) once that node has been offline past
//! `placement::pinned_offline` while its owner allows another (OD-3). With
//! no usable tuple the work goes to the first live node with room among
//! its tuples, which holds or releases it on its own runtimes (single-node
//! parity). A connected pull node reached in the walk pulls the work
//! itself: the walk stops there (OD-6 dual mode).
//!
//! The scheduler is one thread: a pass on each signal ([`Push::notify`]:
//! a node registers, connects, sends telemetry or answers an offer; the
//! database changes), else every [`TICK`] while a push node is connected
//! (bot wakes come due by the clock), else every [`SWEEP`] to expire leases.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axe_core::lease::{self, Attached};
use axe_core::node_bind;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{node_link, reading, State};
use crate::remote;

/// A pass at least this often while a push node is connected: bot wakes
/// fall due by the clock (a quiet window, a scheduled wake), as the node's
/// bot poll did.
const TICK: Duration = Duration::from_millis(250);
/// A pass at least this often otherwise: expiring leases.
const SWEEP: Duration = Duration::from_secs(5);

/// Whether a node's register body asks for pushed work the server gives:
/// it names the capability and echoes relay ids (a multiplexed link).
pub(super) fn accepts(register: &Value) -> bool {
    register["push_dispatch"] == true && register["relay_ids"] == true
}

/// What a push node last said of its room (`node_telemetry`, and with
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

#[derive(Default)]
struct Entry {
    telemetry: Option<Telemetry>,
    /// Offers out and not answered: (kind, work).
    offers: HashSet<(String, String)>,
    /// `cancel_run` frames sent: (kind, run).
    cancels: HashSet<(String, i64)>,
}

/// A node's answer to an offer, applied by the next pass.
struct Answer {
    kind: String,
    work: String,
    fence: i64,
    node: String,
    status: String,
}

/// The node registry's push state and the scheduler's signal.
pub(super) struct Push {
    nodes: Mutex<HashMap<String, Entry>>,
    answers: Mutex<Vec<Answer>>,
    signal: (Mutex<bool>, Condvar),
    boot: Instant,
    /// When the pinned-offline check (OD-3) last ran.
    stranded_at: Mutex<Option<Instant>>,
}

impl Push {
    pub(super) fn new() -> Push {
        Push {
            nodes: Mutex::default(),
            answers: Mutex::default(),
            signal: (Mutex::new(false), Condvar::new()),
            boot: Instant::now(),
            stranded_at: Mutex::new(None),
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

    /// Node `node` said how much room it has.
    pub(super) fn telemetry(&self, node: &str, t: &Value) {
        if let Ok(t) = serde_json::from_value::<Telemetry>(t.clone()) {
            self.entries()
                .entry(node.to_string())
                .or_default()
                .telemetry = Some(t);
            self.notify();
        }
    }

    /// Node `node`'s link ended: nothing more goes to it until it is back
    /// and says how much room it has.
    pub(super) fn disconnected(&self, node: &str) {
        self.entries().remove(node);
        self.notify();
    }

    /// Whether the server started less than the reattach grace ago.
    fn in_grace(&self) -> bool {
        (self.boot.elapsed().as_secs() as i64) < lease::reattach_grace()
    }

    fn answered(&self, a: Answer, telemetry: Option<&Value>) {
        {
            let mut nodes = self.entries();
            let e = nodes.entry(a.node.clone()).or_default();
            e.offers.remove(&(a.kind.clone(), a.work.clone()));
            if let Some(t) = telemetry.and_then(|t| serde_json::from_value(t.clone()).ok()) {
                e.telemetry = Some(t);
            }
        }
        self.answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(a);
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

/// The connected nodes the server pushes to.
pub(super) fn push_nodes(st: &State) -> Vec<String> {
    let said = st.node.lock().unwrap_or_else(|e| e.into_inner());
    node_link::connected(st)
        .into_iter()
        .filter(|id| said.get(id).is_some_and(|n| n["push_dispatch"] == true))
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
/// theirs once the reattach grace is over), offer ready work to push
/// nodes with room, and push stops, pauses and aborts.
pub(super) fn pass(st: &Arc<State>) -> Result<()> {
    let now = remote::epoch();
    let answers = std::mem::take(&mut *st.push.answers.lock().unwrap_or_else(|e| e.into_inner()));
    if !answers.is_empty() {
        let conn = st.conn();
        for a in answers {
            if a.status == "accepted" {
                lease::ack(&conn, &a.kind, &a.work, a.fence, now, lease::run_ttl())?;
            } else if lease::nack(&conn, &a.kind, &a.work, a.fence)? {
                axe_core::info!(
                    "axe server: node {} refused {} {} (fence {}): {}",
                    a.node,
                    a.kind,
                    a.work,
                    a.fence,
                    a.status
                );
            }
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
    let nodes = push_nodes(st);
    if nodes.is_empty() {
        return Ok(());
    }
    offer_ready(st, &nodes, now)?;
    push_cancels(st, &nodes)?;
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
    let live = node_link::connected(st);
    let after = axe_core::placement::pinned_offline();
    let stranded = reading(|| axe_core::placement::stranded(&st.conn(), &live, now, after))?;
    for s in stranded {
        let id = node_bind::dispatcher_of(&s.node)
            .unwrap_or(&s.node)
            .to_string();
        let blocked = format!(
            "pinned node {id} offline for over {}: task {} keeps its session and worktree there and never moves by itself",
            axe_core::board::age(after),
            s.task
        );
        let resolver = format!(
            "owner: bring node {id} back, or move the task with `axe task set {} --unpin-node --reset-session` (abandons its session and worktree on {id})",
            s.task
        );
        let resume = format!("node {id} reconnects, or the task is unpinned");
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

/// How the walk sees one candidate node.
#[derive(Debug, Clone, Default)]
pub(super) struct Seen {
    /// The node id work goes to (`node:default` resolved).
    pub id: Option<String>,
    pub view: axe_core::placement::NodeView,
    /// Connected, but pulls its work itself.
    pub pull: bool,
    /// Connected but draining (bot wakes still go: a soft drain).
    pub draining: bool,
}

/// Node `cand` (`node:<id>`) for work of `kind` (`lease::TASK`/`BOT`) as
/// the walk sees it, `push`: the connected push nodes.
pub(super) fn seen(st: &State, push: &[String], cand: &str, kind: &str) -> Result<Seen> {
    let task = kind == lease::TASK;
    let Some(node) = node_link::for_work(st, cand) else {
        return Ok(Seen::default());
    };
    let live = node_link::connected(st).contains(&node);
    let runtimes = report(st, cand);
    if !push.contains(&node) {
        // A connected pull node is live and decides its own room: it
        // claims the work itself, never by offer ([`place`]).
        return Ok(Seen {
            id: Some(node),
            view: axe_core::placement::NodeView {
                live,
                room: live,
                runtimes,
            },
            pull: live,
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
        pull: false,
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

/// [`Resolved`] for `plan` of work `kind` at `now`, `push`: the connected
/// push nodes.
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

/// The walk for work `r`: the node of its first usable tuple (a
/// connected push node with room, taking work, its runtime healthy by its
/// last report); else the first live node with room among its tuples (or
/// its nodes, with none), which holds or releases it on its own runtimes.
/// `None`: it waits (nothing fits, or a connected pull node reached in the
/// walk pulls it).
fn place(st: &Arc<State>, nodes: &[String], r: &lease::Ready, now: i64) -> Result<Option<String>> {
    let res = resolve(st, nodes, &r.plan, r.kind, now)?;
    let upto = res.chosen.map_or(res.tuples.len(), |c| c + 1);
    // A pull node met up to the choice claims the work itself.
    if res.tuples[..upto]
        .iter()
        .filter(|t| t.filtered.is_none())
        .any(|t| res.seen.get(&t.node).is_some_and(|s| s.pull))
    {
        return Ok(None);
    }
    if let Some(i) = res.chosen {
        return Ok(res.seen.get(&res.tuples[i].node).and_then(|s| s.id.clone()));
    }
    let open = |n: &str| -> Result<Option<Seen>> {
        let s = match res.seen.get(n) {
            Some(s) => s.clone(),
            None => seen(st, nodes, n, r.kind)?,
        };
        Ok((s.view.live && s.view.room && !s.pull).then_some(s))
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
    // A kind no push node has room for would not be offered ([`place`]),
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
        let key = (r.kind.to_string(), r.work.clone());
        st.push
            .entries()
            .entry(node.clone())
            .or_default()
            .offers
            .insert(key);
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
        let answer = |status: &str| Answer {
            kind: r.kind.to_string(),
            work: r.work.clone(),
            fence,
            node: node.clone(),
            status: status.to_string(),
        };
        let pending = answer("");
        let sent = node_link::submit(st, Some(&node), query, move |v| {
            let status = v["status"].as_str().unwrap_or("timeout").to_string();
            gate.push
                .answered(Answer { status, ..pending }, v.get("telemetry"));
        });
        if sent.is_err() {
            st.push.answered(answer("unavailable"), None);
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
        }
    }
    for a in stale {
        cancel(st, node, &a.kind, a.run, "fenced");
    }
    st.push.notify();
    Ok(())
}
