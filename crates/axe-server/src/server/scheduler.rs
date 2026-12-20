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
//! Routing is today's: work goes to its owner bot's node
//! (`node_link::for_work`), only when that node is a connected push node
//! with a free slot by its last telemetry less the offers in flight.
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
}

impl Push {
    pub(super) fn new() -> Push {
        Push {
            nodes: Mutex::default(),
            answers: Mutex::default(),
            signal: (Mutex::new(false), Condvar::new()),
            boot: Instant::now(),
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
fn push_nodes(st: &State) -> Vec<String> {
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
    let nodes = push_nodes(st);
    if nodes.is_empty() {
        return Ok(());
    }
    offer_ready(st, &nodes, now)?;
    push_cancels(st, &nodes)?;
    Ok(())
}

/// Offers each ready unit of work to its node, while that node has room.
fn offer_ready(st: &Arc<State>, nodes: &[String], now: i64) -> Result<()> {
    let ready = reading(|| lease::ready(&st.conn(), remote::epoch_ms()))?;
    for r in ready {
        let Some(node) = node_link::for_work(st, &r.binding) else {
            continue;
        };
        if !nodes.contains(&node) {
            continue;
        }
        let task = r.kind == lease::TASK;
        {
            let entries = st.push.entries();
            let Some(e) = entries.get(&node) else {
                continue;
            };
            let Some(t) = &e.telemetry else {
                continue;
            };
            let out = e.offers.iter().filter(|(k, _)| k == r.kind).count() as i64;
            let room = match task {
                true => t.tasks && t.tasks_free - out > 0,
                false => t.bots && t.bots_free.is_none_or(|f| f - out > 0),
            };
            if !room {
                continue;
            }
        }
        let conn = st.conn();
        let scope = node_bind::Scope {
            node: node_bind::of_dispatcher(&node),
            enforce: true,
            by: axe_core::iam::By {
                token_id: None,
                actor: "dispatcher".into(),
            },
        };
        let takes = match task {
            true => scope.claims(&conn)?,
            false => scope.claims_bots(&conn)?,
        };
        let Some(generation) = remote::generation(&conn, &node)? else {
            continue;
        };
        if !takes {
            continue;
        }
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
/// lease moved on get `cancel_run` (`fenced`); the rest go on.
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
    for a in stale {
        cancel(st, node, &a.kind, a.run, "fenced");
    }
    st.push.notify();
    Ok(())
}
