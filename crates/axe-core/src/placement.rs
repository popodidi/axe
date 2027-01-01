//! Where a unit of work runs: its rule's `use` list resolved to an ordered
//! list of (node, runtime) tuples, and the first usable one (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, "Flat tuple
//! rules"). One path for tasks and bots:
//!
//! - [`Plan`] (database only): the subject's allowed nodes (the owner
//!   bot's `bot_nodes`, the G3 ceiling) narrowed by its constraints (a
//!   started task's pinned node, OD-2; a requested `--node`; a bot wake's
//!   node), and its walk list (`runtime_config`: the use layer, then the
//!   winning rule, else the default harness).
//! - [`tuples`] (with each node's runtime report): every entry in order;
//!   `node/runtime` is one tuple, kept only on an allowed node; a bare
//!   `harness` (or runtime name) expands in place to each of its runtimes on
//!   each allowed node, in allowed-node order, then the node's runtime
//!   order. A bot's session tuple goes first.
//! - [`walk`] (with each node's live state): the first tuple whose node is
//!   live with room and whose runtime is healthy. Among one entry's
//!   runtimes on one node the least busy goes first (today's spread).
//!
//! The scheduler offers the work to the chosen tuple's node
//! (`server/scheduler.rs`); the node gets the list projected onto itself
//! (`runtime_config::Layers::of_task_on`) and picks with its own, fresher
//! health.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use crate::node_bind;
use crate::rule::Use;

/// What a subject may run on, before any node's report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize)]
pub struct Plan {
    /// The owner bot's allowed nodes, in order.
    pub allowed: Vec<String>,
    /// A task's requested node (`--node`), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested: Option<String>,
    /// A task's pinned node, if a run stamped one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<String>,
    /// Locked to its pinned node: waits there, never moves (OD-2).
    pub held: bool,
    /// The nodes its tuples may use, in order (`allowed` narrowed).
    pub nodes: Vec<String>,
    /// Why `nodes` is narrower than `allowed`, for explain.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub narrowed: Option<String>,
    /// Where its list comes from (`rule:N (match)`, a use layer, `no rule`).
    pub source: String,
    /// Its walk list, in order.
    pub entries: Vec<Use>,
    /// A task's agent pin (`axe task add --agent`): goes first.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin: Option<String>,
    /// Routine defaults and the task overrides that take precedence over them.
    #[serde(skip)]
    pub profile_model: Option<String>,
    #[serde(skip)]
    pub task_uses: Vec<Use>,
    /// A bot's last session: (node, runtime). Its tuple goes first.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<(String, String)>,
}

impl Plan {
    fn new(allowed: Vec<String>, c: &crate::runtime_config::RuntimeConfig) -> Plan {
        Plan {
            nodes: allowed.clone(),
            allowed,
            source: c.rule_key.clone(),
            entries: c.uses.clone(),
            pin: c.runtime.clone(),
            ..Plan::default()
        }
    }

    /// The model the node would actually pass, including a bare runtime's
    /// inherited entry and the routine profile. None for a CLI default.
    pub fn model_on(&self, node: &str, r: &Value, entry: Option<&Use>) -> Option<String> {
        let explicit =
            entry.filter(|u| !u.names_runtime() || u.model.is_some() || u.effort.is_some());
        let selected = explicit.or_else(|| {
            self.entries.iter().find(|u| {
                (u.node.is_none() || u.node.as_deref() == node_bind::dispatcher_of(node))
                    && (!u.names_runtime() || u.model.is_some() || u.effort.is_some())
                    && crate::runtime::listed_serves(r, u)
            })
        });
        let task_use = entry
            .or(selected)
            .is_some_and(|u| self.task_uses.contains(u));
        if !task_use && self.profile_model.is_some() {
            return self.profile_model.clone();
        }
        selected.and_then(|u| u.model.clone())
    }

    /// Whether node `n` (`node:<id>`) is one its tuples may use.
    pub fn takes_node(&self, n: &str) -> bool {
        self.nodes.iter().any(|a| a == n || a == node_bind::DEFAULT)
    }

    /// Why an explicit tuple on node `n` is dropped, if it is.
    fn drops(&self, n: &str) -> Option<String> {
        if self.takes_node(n) {
            return None;
        }
        let shown = node_bind::dispatcher_of(n).unwrap_or(n);
        Some(
            match (&self.narrowed, self.allowed.iter().any(|a| a == n)) {
                (Some(why), true) => format!("{why}, not {shown}"),
                _ => format!("{shown} is not an allowed node"),
            },
        )
    }
}

/// [`Plan`] of task `task`: its owner bot's allowed nodes, narrowed to
/// its pinned node (OD-2), else its requested node.
pub fn for_task(conn: &Connection, task: i64) -> Result<Plan> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    let t = node_bind::task_fields(conn, task)?;
    let allowed = node_bind::owner_nodes(conn, t.owner.as_deref())?;
    let c = RuntimeConfig::resolve(&Layers::of_task(conn, task)?, Limits::ANY);
    let mut p = Plan::new(allowed, &c);
    p.profile_model = crate::routine::profile(conn, task)?.and_then(|p| p.model);
    if p.profile_model.is_some() {
        p.task_uses = c.task_uses;
    }
    if let Some(only) = t.pinned.clone().or(t.requested.clone()) {
        let shown = node_bind::dispatcher_of(&only).unwrap_or(&only).to_string();
        p.narrowed = Some(match t.pinned.is_some() {
            true => format!("started task pinned to {shown}"),
            false => format!("task requested node {shown}"),
        });
        p.nodes = node_bind::narrow(&p.allowed, Some(only));
        p.held = t.pinned.is_some();
        p.requested = t.requested;
        p.pinned = t.pinned;
    }
    Ok(p)
}

/// What the [`Plan`]s of all tasks share: the rules, and the nodes each bot
/// may use. While it and the task's own row read the same, so does its plan.
pub fn shared_key(conn: &Connection) -> Result<String> {
    Ok(conn.query_row(
        "SELECT json_array(
          (SELECT json_group_array(json_array(id, matcher, uses, priority, owner)) FROM rules),
          (SELECT json_group_array(json_array(id, name, node)) FROM bots),
          (SELECT json_group_array(json_array(bot_id, node, position)) FROM bot_nodes))",
        [],
        |r| r.get(0),
    )?)
}

/// [`Plan`] of bot `bot`'s runs on `channel` ([`crate::rule::CHANNELS`];
/// `None`: apart from any run) (its wakes place afresh on every run), with
/// its latest session first.
pub fn for_bot(conn: &Connection, bot: &str, channel: Option<&str>) -> Result<Plan> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    let allowed = node_bind::allowed(conn, bot)?;
    let layers = Layers::of_bot(conn, bot, channel)?;
    let c = RuntimeConfig::resolve(&layers, Limits::ANY);
    let mut p = Plan::new(allowed, &c);
    p.session = session(conn, bot)?;
    Ok(p)
}

/// Bot `bot`'s latest saved session: the node and runtime it lives on.
fn session(conn: &Connection, bot: &str) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT c.session_node, c.session_agent FROM bot_contexts c JOIN bots b ON b.id=c.bot_id
              WHERE b.name=?1 AND c.session_id IS NOT NULL AND c.session_agent IS NOT NULL
                AND c.session_node IS NOT NULL
              ORDER BY c.last_run_at DESC, c.id DESC LIMIT 1",
            [bot],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?)
}

/// [`Plan`] of bot context `ctx` at `now_ms`: the bot's on its channel
/// ([`for_bot`]),
/// narrowed to the node its due wakes ask for (`axe bot wake --node`) when
/// every due wake names one (the earliest's); a wake for any node keeps
/// the bot's order, and the wakes for another node wait for a run there.
pub fn for_context(conn: &Connection, bot: Plan, ctx: i64, now_ms: i64) -> Result<Plan> {
    let (any, node): (bool, Option<String>) = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
                 AND julianday(due_at)<=julianday(?2) AND node IS NULL),
               (SELECT node FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
                 AND julianday(due_at)<=julianday(?2) AND node IS NOT NULL
               ORDER BY julianday(due_at), id LIMIT 1)",
        params![ctx, crate::bot::ts_ms(now_ms)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // This context's own session, else the bot's latest.
    let own: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT session_node, session_agent FROM bot_contexts
              WHERE id=?1 AND session_id IS NOT NULL",
            [ctx],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let mut p = bot;
    if let Some((Some(n), Some(a))) = own {
        p.session = Some((n, a));
    }
    if let Some(n) = node.filter(|_| !any) {
        let shown = node_bind::dispatcher_of(&n).unwrap_or(&n).to_string();
        p.nodes = node_bind::narrow(&p.allowed, Some(n.clone()));
        p.narrowed = Some(format!("wake asks for node {shown}"));
        p.requested = Some(n);
    }
    Ok(p)
}

/// One (node, runtime) tuple of a resolved list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Tuple {
    /// `node:<id>` (or `node:default`).
    pub node: String,
    /// The runtime on it; `None`: the node has not reported its runtimes,
    /// so the entry goes to it as written (it says what it lacks).
    pub runtime: Option<String>,
    /// The list entry it comes from, as written.
    pub entry: Use,
    /// That entry's position in the list.
    pub index: usize,
    /// Why it is not a candidate (an explicit tuple outside the allowed or
    /// pinned nodes), if it is not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filtered: Option<String>,
    /// It holds the bot's session, so it went first.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub session: bool,
}

impl Tuple {
    pub fn listed<'a>(&self, v: &'a NodeView) -> Option<&'a Value> {
        let name = self.runtime.as_deref()?;
        v.runtimes.as_ref()?.iter().find(|r| r["name"] == name)
    }

    /// `node/runtime` as `axe rule explain` shows it.
    pub fn label(&self) -> String {
        let node = self.node.strip_prefix("node:").unwrap_or(&self.node);
        format!(
            "{node}/{}",
            self.runtime.as_deref().unwrap_or(&self.entry.harness)
        )
    }
}

/// The runtimes of report `list` (a `runtime::view`'s, in the node's
/// order) entry `u` names: a harness's runtimes that serve it; a runtime
/// by name; else the one an agent template resolves to, as a node resolves
/// a pin (`runtime::resolve_listed`).
pub fn runtimes_of<'a>(list: &'a [Value], u: &Use) -> Vec<&'a Value> {
    let shown = || list.iter().filter(|r| r["pending"] != true);
    if !u.names_runtime() {
        return shown()
            .filter(|r| crate::runtime::listed_serves(r, u))
            .collect();
    }
    crate::runtime::resolve_listed(list, &u.harness)
        .into_iter()
        .collect()
}

/// `plan`'s tuples in order, each node's runtimes from `report`
/// (`None`: the node has not reported). Explicit tuples outside the
/// plan's nodes stay in the list, `filtered`; a bot's session tuple goes
/// first. Keep distinct models on a runtime with per-model limits.
pub fn tuples(plan: &Plan, report: &dyn Fn(&str) -> Option<Vec<Value>>) -> Vec<Tuple> {
    let mut out: Vec<Tuple> = Vec::new();
    let push = |t: Tuple, split_models: bool, out: &mut Vec<Tuple>| {
        let seen = out.iter().any(|o| {
            o.node == t.node
                && o.runtime.is_some()
                && o.runtime == t.runtime
                && (!split_models || o.entry.model == t.entry.model)
                && o.filtered.is_none()
        });
        if !seen {
            out.push(t);
        }
    };
    let mut entries: Vec<Use> = Vec::new();
    if let Some(p) = &plan.pin {
        entries.push(Use {
            node: None,
            harness: p.clone(),
            model: None,
            effort: None,
        });
    }
    entries.extend(plan.entries.iter().cloned());
    for (index, e) in entries.iter().enumerate() {
        let nodes: Vec<String> = match &e.node {
            Some(n) => {
                let n = node_bind::of_dispatcher(n);
                if let Some(why) = plan.drops(&n) {
                    push(
                        Tuple {
                            node: n,
                            runtime: None,
                            entry: e.clone(),
                            index,
                            filtered: Some(why),
                            session: false,
                        },
                        false,
                        &mut out,
                    );
                    continue;
                }
                vec![n]
            }
            // No tuple on "no node" (a task pinned outside its owner's
            // allowed nodes has none).
            None => plan
                .nodes
                .iter()
                .filter(|n| *n != node_bind::UNBOUND)
                .cloned()
                .collect(),
        };
        for n in nodes {
            let Some(list) = report(&n) else {
                push(
                    Tuple {
                        node: n,
                        runtime: None,
                        entry: e.clone(),
                        index,
                        filtered: None,
                        session: false,
                    },
                    false,
                    &mut out,
                );
                continue;
            };
            for r in runtimes_of(&list, e) {
                let mut entry = e.clone();
                let split_models = r["model_limits"].is_array();
                if split_models {
                    let use_entry = (index != 0 || plan.pin.is_none()).then_some(e);
                    entry.model = plan.model_on(&n, r, use_entry);
                }
                push(
                    Tuple {
                        node: n.clone(),
                        runtime: r["name"].as_str().map(String::from),
                        entry,
                        index,
                        filtered: None,
                        session: false,
                    },
                    split_models,
                    &mut out,
                );
            }
        }
    }
    // Session first among its entry's tuples: a resume stays on the node
    // and runtime holding the session while that entry is the first usable
    // one, and a higher entry that recovers still wins.
    if let Some((sn, sr)) = &plan.session {
        if let Some(i) = out.iter().position(|t| {
            t.filtered.is_none() && &t.node == sn && t.runtime.as_deref() == Some(sr.as_str())
        }) {
            let at = out
                .iter()
                .position(|t| t.index == out[i].index)
                .unwrap_or(i);
            let mut t = out.remove(i);
            t.session = true;
            out.insert(at, t);
        }
    }
    out
}

/// A node as the walk sees it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeView {
    /// Connected and taking this kind of work.
    pub live: bool,
    /// A free slot for one more.
    pub room: bool,
    /// Its runtime report (`None`: none yet).
    pub runtimes: Option<Vec<Value>>,
}

/// One tuple's status in the walk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", content = "why", rename_all = "lowercase")]
pub enum Status {
    /// Its node is live with room and its runtime can run it.
    Live,
    /// Its node is not connected (or not taking this work).
    Offline,
    /// Its node has no free slot.
    Full,
    /// Its runtime cannot run now (limited, needs login, disabled...).
    Out(String),
    /// Dropped from the candidates ([`Tuple::filtered`]).
    Filtered(String),
}

/// The walk over `tuples` with `node` giving each node's state at `now`:
/// each tuple's status and the index of the chosen one, the first live
/// tuple (among its entry's live runtimes on that node, the least busy by
/// its report's `in_use`, then by name). `None`: nothing can run it now.
pub fn walk(
    tuples: &[Tuple],
    node: &dyn Fn(&str) -> NodeView,
    now: i64,
) -> (Vec<Status>, Option<usize>) {
    let mut status = Vec::with_capacity(tuples.len());
    for t in tuples {
        if let Some(why) = &t.filtered {
            status.push(Status::Filtered(why.clone()));
            continue;
        }
        // A runtime out by its node's last report is out, live or not.
        let v = node(&t.node);
        status.push(match runtime_out(&v, t, now) {
            Some(why) => Status::Out(why),
            None if !v.live => Status::Offline,
            None if !v.room => Status::Full,
            None => Status::Live,
        });
    }
    let first = status.iter().position(|s| *s == Status::Live);
    let chosen = first.map(|f| {
        let lead = &tuples[f];
        let busy = |i: usize| -> (u64, String) {
            let v = node(&tuples[i].node);
            let in_use = v
                .runtimes
                .as_ref()
                .and_then(|l| {
                    l.iter()
                        .find(|r| r["name"].as_str() == tuples[i].runtime.as_deref())
                })
                .and_then(|r| r["in_use"].as_u64())
                .unwrap_or(0);
            (in_use, tuples[i].runtime.clone().unwrap_or_default())
        };
        // A runtime pick (or the session tuple) is exact; a harness's
        // runtimes on one node share the load.
        if lead.entry.names_runtime() || lead.session {
            return f;
        }
        (f..tuples.len())
            .filter(|&i| {
                status[i] == Status::Live
                    && tuples[i].index == lead.index
                    && tuples[i].node == lead.node
            })
            .min_by_key(|&i| busy(i))
            .unwrap_or(f)
    });
    (status, chosen)
}

/// Why tuple `t`'s runtime cannot run now by node `v`'s report, if not.
fn runtime_out(v: &NodeView, t: &Tuple, now: i64) -> Option<String> {
    let r = t.listed(v)?;
    if crate::runtime::listed_runs(r, t.entry.provider(), now) {
        return crate::runtime::listed_limits(r)
            .iter()
            .filter(|l| l.holds(t.entry.model.as_deref(), now))
            .max_by_key(|l| l.resets_at)
            .map(|l| l.describe(crate::bot::ts));
    }
    Some(match r["healthy"] == true {
        true => "provider unavailable".into(),
        false => r["state"].as_str().unwrap_or("unhealthy").to_string(),
    })
}

/// The default time a task waits for its offline pinned node before it is
/// escalated (OD-3): 15 minutes. `AXE_PINNED_OFFLINE_SECONDS` sets it (tests).
pub const PINNED_OFFLINE: i64 = 15 * 60;

/// [`PINNED_OFFLINE`], or `AXE_PINNED_OFFLINE_SECONDS`.
pub fn pinned_offline() -> i64 {
    std::env::var("AXE_PINNED_OFFLINE_SECONDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v: &i64| *v >= 0)
        .unwrap_or(PINNED_OFFLINE)
}

/// A ready task waiting for its pinned node (OD-3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stranded {
    pub task: i64,
    pub node: String,
}

/// The pending tasks pinned to a node that is not `live` and has not been
/// seen (or, for one of `outdated`, has needed an upgrade) for `after`
/// seconds at `now`, whose owner allows another node, so
/// unpinning could move them (a bot on one node keeps waiting for it as
/// before: single-node parity).
pub fn stranded(
    conn: &Connection,
    live: &[String],
    outdated: &[(String, i64)],
    now: i64,
    after: i64,
) -> Result<Vec<Stranded>> {
    let rows: Vec<(i64, String, Option<String>)> = conn
        .prepare(
            "SELECT id, pinned_node, owner FROM tasks
              WHERE state='pending' AND pinned_node IS NOT NULL ORDER BY id",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for (task, node, owner) in rows {
        let Some(id) = node_bind::dispatcher_of(&node) else {
            continue;
        };
        if live.iter().any(|l| l == id) {
            continue;
        }
        let allowed = node_bind::owner_nodes(conn, owner.as_deref())?;
        if !allowed
            .iter()
            .any(|a| *a != node && node_bind::dispatcher_of(a).is_some())
        {
            continue;
        }
        // Last seen: its lease's last heartbeat (60 s before it expires),
        // else the row's last register.
        let lease = crate::remote::held(conn, id)?.map(|(_, expires)| expires);
        let row: Option<String> = conn
            .query_row(
                "SELECT last_seen_at FROM nodes WHERE name=?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let seen = lease
            .map(|e| e - 60)
            .max(row.as_deref().and_then(crate::bot::epoch_of))
            .unwrap_or(0);
        let seen = outdated
            .iter()
            .find(|(o, _)| o == id)
            .map_or(seen, |(_, since)| *since);
        if now - seen < after {
            continue;
        }
        out.push(Stranded { task, node });
    }
    Ok(out)
}
