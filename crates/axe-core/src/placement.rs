//! Stage 1 of two-stage routing (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2, Phase 2):
//! which nodes a unit of work may go to, in order. Stage 2 (the runtime on
//! the chosen node) is `runtime_config` with the node in the rule subject.
//!
//! The candidates are the owner bot's allowed nodes (`node_bind::allowed`,
//! the G3 ceiling), ordered and narrowed by the winning `--on` rule
//! ([`crate::rule::select_on`]); a task with a pinned node (stamped by its
//! first run) has only that one and holds there (OD-2), as does a task with
//! a requested node (`--node`) before its first run. The scheduler walks
//! the candidates and offers the work to the first one that is live, has
//! room and a healthy runtime (`server/scheduler.rs`).
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::node_bind;
use crate::rule::{self, NodeInfo, Rule};

/// Stage 1 for one task or bot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Stage1 {
    /// The owner bot's allowed nodes, in order.
    pub allowed: Vec<String>,
    /// A task's requested node (`--node`), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested: Option<String>,
    /// A task's pinned node, if a run stamped one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<String>,
    /// The winning `--on` rule (`rule:N (match)`), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
    /// Its `--on` targets as written.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub on: Vec<String>,
    /// The nodes to try, in order.
    pub candidates: Vec<String>,
    /// Locked to its pinned node: waits there, never spills over (OD-2).
    pub held: bool,
}

/// Every enrolled node that is not removed, with its labels.
pub fn nodes(conn: &Connection) -> Result<Vec<NodeInfo>> {
    let rows: Vec<(String, String)> = conn
        .prepare("SELECT name, labels FROM nodes WHERE state != 'removed' ORDER BY name")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows
        .into_iter()
        .map(|(name, labels)| NodeInfo {
            node: node_bind::of_dispatcher(&name),
            labels: serde_json::from_str(&labels).unwrap_or_default(),
        })
        .collect())
}

/// The candidates of work allowed on `allowed`: the winning `--on` rule's
/// targets within `allowed` when it names any of them, else `allowed`.
fn ordered(
    allowed: &[String],
    subject: &rule::Subject,
    rules: &[Rule],
    nodes: &[NodeInfo],
) -> (Option<&'static str>, Stage1) {
    let mut s = Stage1 {
        allowed: allowed.to_vec(),
        candidates: allowed.to_vec(),
        ..Stage1::default()
    };
    if let Some(r) = rule::select_on(rules, subject) {
        s.rule = Some(r.key());
        s.on = r.on.clone();
        let expanded = rule::expand_on(&r.on, nodes, allowed);
        if !expanded.is_empty() {
            s.candidates = expanded;
            return (None, s);
        }
        return (Some("no --on target is an allowed node"), s);
    }
    (None, s)
}

/// Stage 1 of task `task`.
pub fn for_task(
    conn: &Connection,
    task: i64,
    rules: &[Rule],
    nodes: &[NodeInfo],
) -> Result<Stage1> {
    let t = node_bind::task_fields(conn, task)?;
    let allowed = node_bind::owner_nodes(conn, t.owner.as_deref())?;
    if let Some(only) = t.pinned.clone().or(t.requested.clone()) {
        return Ok(Stage1 {
            candidates: node_bind::narrow(&allowed, Some(only)),
            allowed,
            held: t.pinned.is_some(),
            requested: t.requested,
            pinned: t.pinned,
            ..Stage1::default()
        });
    }
    let subject = rule::task_subject(conn, task)?;
    Ok(ordered(&allowed, &subject, rules, nodes).1)
}

/// Stage 1 of bot `bot` (its wakes always place afresh: bots spill over).
pub fn for_bot(conn: &Connection, bot: &str, rules: &[Rule], nodes: &[NodeInfo]) -> Result<Stage1> {
    let allowed = node_bind::allowed(conn, bot)?;
    let subject = rule::bot_subject(conn, bot)?;
    Ok(ordered(&allowed, &subject, rules, nodes).1)
}

/// Stage 1 of bot context `ctx` at `now_ms`: the bot's ([`for_bot`]),
/// narrowed to the node its due wakes ask for (`axe bot wake --node`) when
/// every due wake names one (the earliest's); a wake for any node keeps
/// the bot's order, and the wakes for another node wait for a run there.
pub fn for_context(conn: &Connection, bot: Stage1, ctx: i64, now_ms: i64) -> Result<Stage1> {
    let (any, node): (bool, Option<String>) = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
                 AND julianday(due_at)<=julianday(?2) AND node IS NULL),
               (SELECT node FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
                 AND julianday(due_at)<=julianday(?2) AND node IS NOT NULL
               ORDER BY julianday(due_at), id LIMIT 1)",
        params![ctx, crate::bot::ts_ms(now_ms)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(match node {
        Some(n) if !any => Stage1 {
            candidates: node_bind::narrow(&bot.allowed, Some(n.clone())),
            requested: Some(n),
            rule: None,
            on: Vec::new(),
            ..bot
        },
        _ => bot,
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
/// seen for `after` seconds at `now`, whose owner allows another node, so
/// unpinning could move them (a bot on one node keeps waiting for it as
/// before: single-node parity).
pub fn stranded(conn: &Connection, live: &[String], now: i64, after: i64) -> Result<Vec<Stranded>> {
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
        let lease: Option<i64> = conn
            .query_row(
                "SELECT expires FROM dispatcher WHERE id=?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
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
        if now - seen < after {
            continue;
        }
        out.push(Stranded { task, node });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: i64, m: &[&str], on: &[&str]) -> Rule {
        let mut matcher = rule::Match::default();
        for p in m {
            matcher.set(p).unwrap();
        }
        Rule {
            id,
            matcher,
            uses: Vec::new(),
            priority: 0,
            created_at: String::new(),
            owner: None,
            on: on.iter().map(|t| rule::parse_on(t).unwrap()).collect(),
        }
    }

    fn node(name: &str, labels: &[&str]) -> NodeInfo {
        NodeInfo {
            node: format!("node:{name}"),
            labels: labels.iter().map(|l| l.to_string()).collect(),
        }
    }

    #[test]
    fn on_rules_order_and_narrow_within_the_allowed_nodes() {
        let nodes = [
            node("mac", &["local"]),
            node("vm", &["remote", "zone=eu"]),
            node("spare", &["remote"]),
        ];
        let allowed: Vec<String> = ["node:vm", "node:mac"].map(String::from).to_vec();
        let bot = rule::Subject {
            bot: Some("ops".into()),
            ..Default::default()
        };
        // No --on rule: the allowed order.
        let (_, s) = ordered(&allowed, &bot, &[], &nodes);
        assert_eq!(s.candidates, allowed);
        // A bot rule orders by its targets, never past the allowed nodes.
        let rules = [rule(1, &["bot=ops"], &["mac", "label:remote"])];
        let (_, s) = ordered(&allowed, &bot, &rules, &nodes);
        assert_eq!(s.candidates, ["node:mac", "node:vm"]);
        assert_eq!(s.rule.as_deref(), Some("rule:1 (bot=ops)"));
        // A default --on rule applies to bots too (Walkthrough A).
        let rules = [rule(2, &[], &["mac"])];
        let (_, s) = ordered(&allowed, &bot, &rules, &nodes);
        assert_eq!(s.candidates, ["node:mac"]);
        // label:KEY=VALUE and any.
        let task = rule::Subject::default();
        let rules = [rule(3, &[], &["label:zone=eu", "any"])];
        let (_, s) = ordered(&allowed, &task, &rules, &nodes);
        assert_eq!(s.candidates, ["node:vm", "node:mac"]);
        // Targets outside the allowed nodes leave the allowed order.
        let rules = [rule(4, &[], &["spare"])];
        let (why, s) = ordered(&allowed, &task, &rules, &nodes);
        assert_eq!(s.candidates, allowed);
        assert!(why.is_some());
    }
}
