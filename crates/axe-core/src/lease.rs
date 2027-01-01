//! Work leases and fencing for server-pushed dispatch (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3-§5, Phase 1).
//!
//! A lease names the one node that may run a unit of work: a task, or a bot
//! context. The primary key `(work_kind, work_id)` keeps at most one per
//! unit (invariants I1, I2), and every lease carries a fence token drawn
//! from one counter that only grows (I3): a node names its fence on every
//! operation of the work, and an operation naming any other fence is
//! refused with [`StaleFence`] (HTTP 409 `stale_fence`).
//!
//! Life of a lease:
//!
//! - **dispatching**: the server offered the work to a node ([`offer`]); it
//!   lapses after [`DISPATCH_TTL`] unless the node takes it.
//! - **running**: the node acknowledged it ([`ack`]) or claimed it with its
//!   fence ([`take`]). A task lease then lasts as long as the node's claim
//!   on the task or its open run: it never lapses into failover (a protected deploy must
//!   not be cut off by a network blip). A bot-context lease with a live run
//!   is renewed while the node's link is up ([`renew`]); past its expiry
//!   the run is fenced ([`sweep`]): it ends `fenced`, its token is revoked
//!   and its wakes go back to the queue for the next dispatch.
//! - **shared**: a running service lease whose node knows that another node
//!   may get the service: it stops it by itself when it cannot reach the
//!   server. Only such a lease runs out ([`expire_services`]). A service that
//!   is `running` is one its node may keep running without the server, so
//!   nobody else gets it until that node is back or removed, or the user says
//!   that it stopped ([`disown`]).
//! - **left**: the node of a service lease was removed ([`leave_services`]).
//!   Nothing renews it, and nobody gets the service until the node said that
//!   it stopped it ([`crate::service::left`]) or the lease ran out
//!   ([`expire_left`]): by then the node has stopped it by itself.
use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// A task (`work_id` = task id).
pub const TASK: &str = "task";
/// A bot context (`work_id` = `bot_contexts.id`).
pub const BOT: &str = "bot_context";
/// A service (`work_id` = its name; store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, ST-2 B): the
/// node that runs it holds it while its link and its reports renew it
/// ([`renew`], [`hold_service`]).
pub const SERVICE: &str = "service";

/// Seconds an offered lease waits for the node to take it.
pub const DISPATCH_TTL: i64 = 10;
/// Seconds a running bot lease lasts without its node's link answering
/// (store doc OD-5 option A); also how long an acknowledged lease waits for
/// the node's claim.
pub const RUN_TTL: i64 = 60;
/// Seconds after the server starts before any running lease is expired:
/// nodes reattach their runs after a server restart (store doc §4.2).
pub const REATTACH_GRACE: i64 = 60;

fn env_secs(var: &str, default: i64, min: i64) -> i64 {
    std::env::var(var)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v: &i64| *v >= min)
        .unwrap_or(default)
}

/// [`RUN_TTL`]; `$AXE_LEASE_TTL_SECONDS` overrides it (tests and rehearsals only).
pub fn run_ttl() -> i64 {
    env_secs("AXE_LEASE_TTL_SECONDS", RUN_TTL, 1)
}

/// [`DISPATCH_TTL`]; `$AXE_DISPATCH_TTL_SECONDS` overrides it (tests only).
pub fn dispatch_ttl() -> i64 {
    env_secs("AXE_DISPATCH_TTL_SECONDS", DISPATCH_TTL, 1)
}

/// [`REATTACH_GRACE`]; `$AXE_REATTACH_GRACE_SECONDS` overrides it (tests only).
pub fn reattach_grace() -> i64 {
    env_secs("AXE_REATTACH_GRACE_SECONDS", REATTACH_GRACE, 0)
}

/// The tables (v59).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS work_leases (
  work_kind   TEXT    NOT NULL,
  work_id     TEXT    NOT NULL,
  node_id     TEXT    NOT NULL,
  generation  TEXT    NOT NULL,
  fence_token INTEGER NOT NULL,
  state       TEXT    NOT NULL,
  leased_at   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  PRIMARY KEY (work_kind, work_id)
);
CREATE INDEX IF NOT EXISTS work_leases_node ON work_leases(node_id);
CREATE TABLE IF NOT EXISTS work_fence (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  last INTEGER NOT NULL
);
INSERT OR IGNORE INTO work_fence(id, last) VALUES (1, 0);
";

/// An operation named a fence that is not its work's active lease (HTTP 409).
#[derive(Debug)]
pub struct StaleFence {
    pub kind: String,
    pub work: String,
    pub fence: i64,
}
impl std::fmt::Display for StaleFence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "stale_fence: {} {} fence {} is not its active lease",
            self.kind, self.work, self.fence
        )
    }
}
impl std::error::Error for StaleFence {}

/// One lease row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub kind: String,
    pub work: String,
    pub node: String,
    pub generation: String,
    pub fence: i64,
    pub state: String,
    pub leased_at: i64,
    pub expires_at: i64,
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Lease> {
    Ok(Lease {
        kind: r.get(0)?,
        work: r.get(1)?,
        node: r.get(2)?,
        generation: r.get(3)?,
        fence: r.get(4)?,
        state: r.get(5)?,
        leased_at: r.get(6)?,
        expires_at: r.get(7)?,
    })
}

const COLUMNS: &str =
    "work_kind, work_id, node_id, generation, fence_token, state, leased_at, expires_at";

/// The lease on `(kind, work)`, if any.
pub fn get(conn: &Connection, kind: &str, work: &str) -> Result<Option<Lease>> {
    Ok(conn
        .query_row(
            &format!("SELECT {COLUMNS} FROM work_leases WHERE work_kind=?1 AND work_id=?2"),
            params![kind, work],
            row,
        )
        .optional()?)
}

/// Every lease, by kind and work.
pub fn list(conn: &Connection) -> Result<Vec<Lease>> {
    Ok(conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM work_leases ORDER BY work_kind, CAST(work_id AS INTEGER)"
        ))?
        .query_map([], row)?
        .collect::<rusqlite::Result<_>>()?)
}

/// The next fence token: one more than any ever issued.
fn next_fence(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row(
        "UPDATE work_fence SET last = last + 1 WHERE id = 1 RETURNING last",
        [],
        |r| r.get(0),
    )?)
}

/// Offers `(kind, work)` to node `node` (registered as `generation`): a
/// `dispatching` lease expiring `ttl` seconds after `now`. `None` when the
/// work already has a lease (I1, I2, I4).
pub fn offer(
    conn: &Connection,
    kind: &str,
    work: &str,
    node: &str,
    generation: &str,
    now: i64,
    ttl: i64,
) -> Result<Option<i64>> {
    if get(conn, kind, work)?.is_some() {
        return Ok(None);
    }
    let fence = next_fence(conn)?;
    conn.execute(
        &format!("INSERT INTO work_leases({COLUMNS}) VALUES (?1,?2,?3,?4,?5,'dispatching',?6,?7)"),
        params![kind, work, node, generation, fence, now, now + ttl],
    )?;
    Ok(Some(fence))
}

/// The node acknowledged offer `fence`: the lease runs, expiring `ttl`
/// seconds after `now` unless the node claims the work first. False when
/// the lease moved on (or the claim already ran it).
pub fn ack(
    conn: &Connection,
    kind: &str,
    work: &str,
    fence: i64,
    now: i64,
    ttl: i64,
) -> Result<bool> {
    Ok(conn.execute(
        "UPDATE work_leases SET state='running', expires_at=?4
          WHERE work_kind=?1 AND work_id=?2 AND fence_token=?3 AND state='dispatching'",
        params![kind, work, fence, now + ttl],
    )? == 1)
}

/// The node refused offer `fence`: the lease goes, so the work can be
/// offered again (with a new fence). False when it was no longer offered.
pub fn nack(conn: &Connection, kind: &str, work: &str, fence: i64) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM work_leases WHERE work_kind=?1 AND work_id=?2 AND fence_token=?3
          AND state='dispatching'",
        params![kind, work, fence],
    )? == 1)
}

/// Refuses `fence` unless it is the active lease of `(kind, work)` and node
/// `node` holds it.
pub fn check(conn: &Connection, kind: &str, work: &str, node: &str, fence: i64) -> Result<()> {
    match get(conn, kind, work)? {
        Some(l) if l.fence == fence && l.node == node && l.state != LEFT => Ok(()),
        _ => Err(StaleFence {
            kind: kind.to_string(),
            work: work.to_string(),
            fence,
        }
        .into()),
    }
}

/// Node `node` claims `(kind, work)` with `fence` ([`check`]): the lease
/// runs from `now` for `ttl` seconds.
pub fn take(
    conn: &Connection,
    kind: &str,
    work: &str,
    node: &str,
    fence: i64,
    now: i64,
    ttl: i64,
) -> Result<()> {
    check(conn, kind, work, node, fence)?;
    conn.execute(
        "UPDATE work_leases SET state='running', expires_at=?3 WHERE work_kind=?1 AND work_id=?2",
        params![kind, work, now + ttl],
    )?;
    Ok(())
}

/// Whether a node other than `node`, or one that was removed, holds a lease on `(kind, work)`.
pub fn held_elsewhere(conn: &Connection, kind: &str, work: &str, node: &str) -> Result<bool> {
    Ok(get(conn, kind, work)?.is_some_and(|l| l.node != node || l.state == LEFT))
}

/// Drops node `node`'s lease on `(kind, work)`.
pub fn release(conn: &Connection, kind: &str, work: &str, node: &str) -> Result<bool> {
    let held = conn.execute(
        "DELETE FROM work_leases WHERE work_kind=?1 AND work_id=?2 AND node_id=?3",
        params![kind, work, node],
    )? == 1;
    if held && kind == SERVICE {
        freed(conn, work)?;
    }
    Ok(held)
}

/// Service `name`'s lease went, and no node runs it on: its stored status says
/// so until a node reports it again. [`restore_services`] tells by it.
fn freed(conn: &Connection, name: &str) -> Result<()> {
    conn.execute(
        "UPDATE services SET status=json_set(status,'$.freed',json('true')) WHERE name=?1",
        [name],
    )?;
    Ok(())
}

/// At the server's start: a server from before [`SHARED`] dropped the lease of
/// each service whose node went away, also of one that the node runs on
/// without the server. Whether it does is not known, so the node that last
/// said it runs the service holds it again, until it is back, is removed, or
/// the user says that it stopped. Returns the services.
pub fn restore_services(conn: &Connection, now: i64) -> Result<Vec<String>> {
    let lost: Vec<(String, String)> = conn
        .prepare(
            "SELECT s.name, n.name FROM services s
               JOIN nodes n ON n.name = json_extract(s.status,'$.dispatcher')
              WHERE n.state<>'removed' AND s.owner LIKE 'bot:%'
                AND json_extract(s.status,'$.state') NOT IN ('','stopped','exited')
                AND json_extract(s.status,'$.freed') IS NULL
                AND NOT EXISTS (SELECT 1 FROM work_leases
                  WHERE work_kind=?1 AND work_id=s.name)
              ORDER BY s.name",
        )?
        .query_map([SERVICE], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (name, node) in &lost {
        hold_service(conn, name, node, "", now, 0, false)?;
    }
    Ok(lost.into_iter().map(|(name, _)| name).collect())
}

/// Drops every lease on a run node `node` holds (reconciliation). Its
/// services may still run there: their leases go as they would without it.
pub fn release_node(conn: &Connection, node: &str) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM work_leases WHERE node_id=?1 AND work_kind<>?2",
        [node, SERVICE],
    )?)
}

/// The state of a service lease whose node stops the service by itself when
/// it cannot reach the server.
pub const SHARED: &str = "shared";

/// Node `node` applied a list that does not leave service `name` to it alone.
pub fn share(conn: &Connection, name: &str, node: &str) -> Result<()> {
    conn.execute(
        "UPDATE work_leases SET state=?4
          WHERE work_kind=?1 AND work_id=?2 AND node_id=?3 AND state='running'",
        params![SERVICE, name, node, SHARED],
    )?;
    Ok(())
}

/// Node `node` is about to be told that service `name` is its alone.
pub fn unshare(conn: &Connection, name: &str, node: &str) -> Result<()> {
    conn.execute(
        "UPDATE work_leases SET state='running'
          WHERE work_kind=?1 AND work_id=?2 AND node_id=?3 AND state=?4",
        params![SERVICE, name, node, SHARED],
    )?;
    Ok(())
}

/// The node that may run service `name` for as long as it is away: it holds
/// the lease, never said that it knows the service is shared, and is not
/// connected.
pub fn kept_away(conn: &Connection, name: &str) -> Result<Option<String>> {
    Ok(match get(conn, SERVICE, name)? {
        Some(l) if l.state == "running" && !crate::live::linked(conn, &l.node)? => Some(l.node),
        _ => None,
    })
}

/// The user says that the node [away](kept_away) runs service `name` no more.
pub fn disown(conn: &Connection, name: &str) -> Result<()> {
    if let Some(node) = kept_away(conn, name)? {
        release(conn, SERVICE, name, &node)?;
        crate::info!("axe: service {name}: node {node} is away and, as the user says, stopped it");
    }
    Ok(())
}

/// The state of a service lease whose node was removed.
pub const LEFT: &str = "left";

/// Node `node` is removed: it may still run its services, so its leases on
/// them stay as long as they would without another word to it.
pub fn leave_services(conn: &Connection, node: &str) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE work_leases SET state=?3 WHERE work_kind=?1 AND node_id=?2",
        params![SERVICE, node, LEFT],
    )?)
}

/// The server has one more word for the removed node `node` (its process of
/// `generation`), which counts its self-fence from it: what it [left](LEFT)
/// is held until `until`.
pub fn extend_left(conn: &Connection, node: &str, generation: &str, until: i64) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE work_leases SET expires_at=?5
          WHERE work_kind=?1 AND node_id=?2 AND generation=?3 AND state=?4",
        params![SERVICE, node, generation, LEFT, until],
    )?)
}

/// Drops the [`LEFT`] leases that ran out by `now`, and returns their
/// services. Also right after the server's start: no removed node comes back
/// to take its services again.
pub fn expire_left(conn: &Connection, now: i64) -> Result<Vec<String>> {
    let free: Vec<String> = conn
        .prepare_cached(
            "DELETE FROM work_leases WHERE work_kind=?1 AND state=?2 AND expires_at <= ?3
              RETURNING work_id",
        )?
        .query_map(params![SERVICE, LEFT, now], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for name in &free {
        freed(conn, name)?;
    }
    Ok(free)
}

/// SQL: task lease `l` is backed by its node's claim on the task, or by
/// the task's newest run while it is open on that node: an agent that
/// moves its task on (`axe task wait`, `done`, `escalate`) ends the claim
/// before its process exits, and the node's `finish` must still name a live
/// fence or the run would never end (task 4212).
const TASK_CLAIMED: &str = "(EXISTS (SELECT 1 FROM tasks t JOIN dispatch_claims c
    ON c.claim = t.claimed_by WHERE t.id = CAST(l.work_id AS INTEGER)
    AND t.state = 'in_progress' AND c.dispatcher = l.node_id)
  OR EXISTS (SELECT 1 FROM runs r JOIN dispatch_runs d ON d.run_id = r.id
    WHERE r.id = (SELECT MAX(id) FROM runs WHERE task_id = CAST(l.work_id AS INTEGER))
    AND r.ended_at IS NULL AND d.dispatcher = l.node_id))";

/// SQL: bot lease `l` is backed by a live run of its node in the context.
const BOT_LIVE: &str = "EXISTS (SELECT 1 FROM bot_contexts x JOIN bot_runs r
    ON r.id = x.live_run_id WHERE x.id = CAST(l.work_id AS INTEGER)
    AND r.ended_at IS NULL AND r.dispatcher = l.node_id)";

/// Drops task `task`'s lease once neither a claim nor an open run of its
/// node backs it (the run ended, the task was released or blocked).
pub fn settle_task(conn: &Connection, task: i64) -> Result<()> {
    conn.execute(
        &format!(
            "DELETE FROM work_leases AS l WHERE l.work_kind='task' AND l.work_id=?1
              AND l.state='running' AND NOT {TASK_CLAIMED}"
        ),
        [task.to_string()],
    )?;
    Ok(())
}

/// Drops bot context `ctx`'s lease once no live run of its node backs it.
pub fn settle_context(conn: &Connection, ctx: i64) -> Result<()> {
    conn.execute(
        &format!(
            "DELETE FROM work_leases AS l WHERE l.work_kind='bot_context' AND l.work_id=?1
              AND l.state='running' AND NOT {BOT_LIVE}"
        ),
        [ctx.to_string()],
    )?;
    Ok(())
}

/// The server is about to send node `node` something on its live link at
/// `now`: each of its running bot leases with a live run, and each of its
/// service leases, lasts another `ttl` seconds. Renewed before the frame
/// goes out, so a lease always outlasts the node's self-fence, which counts
/// from the last frame it heard. Returns how many.
pub fn renew(conn: &Connection, node: &str, now: i64, ttl: i64) -> Result<usize> {
    Ok(conn.execute(
        &format!(
            "UPDATE work_leases AS l SET expires_at=?2 WHERE l.node_id=?1
              AND ((l.work_kind='service' AND l.state IN ('running','shared'))
                OR (l.work_kind='bot_context' AND l.state='running' AND {BOT_LIVE}))"
        ),
        params![node, now + ttl],
    )?)
}

/// A bot run the server fenced: its lease expired while it ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fenced {
    pub node: String,
    pub run: i64,
    pub bot: String,
    pub fence: i64,
}

/// Expires what is due at `now`: offers nobody took, acknowledged leases
/// never claimed, task leases whose claim ended, bot leases whose run
/// ended. With `expire_runs` (the server's reattach grace is over) a bot
/// lease past its expiry with a live run is fenced: the run ends `fenced`
/// (its wakes return to the queue, `bot::finish`), its token is revoked and
/// the lease goes. Task leases with a live claim never expire here.
pub fn sweep(conn: &Connection, now: i64, expire_runs: bool) -> Result<Vec<Fenced>> {
    conn.execute(
        "DELETE FROM work_leases WHERE state='dispatching' AND expires_at <= ?1",
        [now],
    )?;
    conn.execute(
        &format!(
            "DELETE FROM work_leases AS l WHERE l.work_kind='task' AND l.state='running'
              AND l.expires_at <= ?1 AND NOT {TASK_CLAIMED}"
        ),
        [now],
    )?;
    conn.execute(
        &format!(
            "DELETE FROM work_leases AS l WHERE l.work_kind='bot_context' AND l.state='running'
              AND l.expires_at <= ?1 AND NOT {BOT_LIVE}"
        ),
        [now],
    )?;
    let mut fenced = Vec::new();
    if !expire_runs {
        return Ok(fenced);
    }
    expire_services(conn, now)?;
    let due: Vec<(String, String, i64, i64, String)> = conn
        .prepare(&format!(
            "SELECT l.work_id, l.node_id, l.fence_token, x.live_run_id, b.name
               FROM work_leases l JOIN bot_contexts x ON x.id = CAST(l.work_id AS INTEGER)
               JOIN bots b ON b.id = x.bot_id
              WHERE l.work_kind='bot_context' AND l.state='running' AND l.expires_at <= ?1
                AND {BOT_LIVE}"
        ))?
        .query_map([now], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (work, node, fence, run, bot) in due {
        let note = format!(
            "fenced: node {node} did not answer for {} s; its wakes go to the next dispatch",
            run_ttl()
        );
        crate::bot::finish(conn, run, None, "fenced", None, Some(&note), now)?;
        crate::iam::revoke_run(conn, run, false, now)?;
        conn.execute(
            "DELETE FROM work_leases WHERE work_kind='bot_context' AND work_id=?1",
            [&work],
        )?;
        crate::info!("axe: bot {bot} run {run} fenced (node {node}, fence {fence})");
        fenced.push(Fenced {
            node,
            run,
            bot,
            fence,
        });
    }
    Ok(fenced)
}

/// The lease a task run `run` works under: its task's.
pub fn task_of_run(conn: &Connection, run: i64) -> Result<Option<i64>> {
    Ok(conn
        .query_row("SELECT task_id FROM runs WHERE id=?1", [run], |r| r.get(0))
        .optional()?)
}

/// The context bot run `run` works in.
pub fn context_of_run(conn: &Connection, run: i64) -> Result<Option<i64>> {
    Ok(conn
        .query_row("SELECT context_id FROM bot_runs WHERE id=?1", [run], |r| {
            r.get::<_, Option<i64>>(0)
        })
        .optional()?
        .flatten())
}

/// The id of bot `bot`'s context `key`.
pub fn context_id(conn: &Connection, bot: &str, key: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT c.id FROM bot_contexts c JOIN bots b ON b.id=c.bot_id
              WHERE b.name=?1 AND c.context_key=?2",
            params![bot, key],
            |r| r.get(0),
        )
        .optional()?)
}

/// Work ready for a push: a ready task or a ready bot context, with its
/// placement plan (`placement.rs`: its allowed nodes and walk list) and
/// the frame body the node gets.
#[derive(Debug, Clone, PartialEq)]
pub struct Ready {
    pub kind: &'static str,
    pub work: String,
    /// Where it may run ([`crate::placement::Plan`]).
    pub plan: crate::placement::Plan,
    /// The task id or bot name.
    pub subject: String,
    pub body: Value,
}

impl Ready {
    /// Ready task `r`, to run by `plan`.
    pub fn task(r: &crate::db::Ready, plan: crate::placement::Plan) -> Ready {
        Ready {
            kind: TASK,
            work: r.id.to_string(),
            plan,
            subject: r.id.to_string(),
            body: json!(r),
        }
    }
}

/// What is ready to push at `now_ms` and not leased: the bot contexts
/// ([`ready_bots`]), then the tasks in admission order (`db::ready_tasks`).
pub fn ready(conn: &Connection, now_ms: i64) -> Result<Vec<Ready>> {
    let mut out = ready_bots(conn, now_ms)?;
    let mut taken = std::collections::HashMap::new();
    out.retain(|(r, free)| {
        let n: &mut i64 = taken.entry(r.subject.clone()).or_default();
        *n += 1;
        *n <= *free
    });
    let mut out: Vec<Ready> = out.into_iter().map(|(r, _)| r).collect();
    for r in crate::db::ready_tasks(conn)? {
        out.push(Ready::task(&r, crate::placement::for_task(conn, r.id)?));
    }
    Ok(out)
}

/// The bot contexts ready to push at `now_ms` and not leased, the first to
/// go first, each with how many of its bot's may go: its free
/// `max_concurrent_runs` (live runs and its outstanding leases count). There
/// can be more than that, as one that no node takes now is not to keep the
/// next one waiting.
pub fn ready_bots(conn: &Connection, now_ms: i64) -> Result<Vec<(Ready, i64)>> {
    let mut out = Vec::new();
    for name in crate::bot::ready_ms(conn, now_ms)? {
        let (max, busy): (i64, i64) = conn.query_row(
            &format!(
                "SELECT b.max_concurrent_runs,
                   (SELECT COUNT(*) {} AND NOT EXISTS (SELECT 1 FROM work_leases l
                      WHERE l.work_kind='bot_context' AND l.work_id = CAST(x.id AS TEXT)))
                 + (SELECT COUNT(*) FROM work_leases l JOIN bot_contexts c
                      ON l.work_kind='bot_context' AND l.work_id = CAST(c.id AS TEXT)
                     WHERE c.bot_id=b.id)
                 FROM bots b WHERE b.name=?1",
                crate::bot::OPEN_RUNS
            ),
            [&name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let free = max - busy;
        if free <= 0 {
            continue;
        }
        // One plan per channel: `channel=` rules place each on its own.
        let mut plans: std::collections::BTreeMap<Option<&str>, crate::placement::Plan> =
            std::collections::BTreeMap::new();
        for key in crate::bot::ready_contexts_ms(conn, &name, now_ms)? {
            let Some(ctx) = context_id(conn, &name, &key)? else {
                continue;
            };
            if get(conn, BOT, &ctx.to_string())?.is_some() {
                continue;
            }
            let channel = crate::bot_context::channel_of(&key);
            let plan = match plans.get(&channel) {
                Some(p) => p.clone(),
                None => {
                    let p = crate::placement::for_bot(conn, &name, channel)?;
                    plans.insert(channel, p.clone());
                    p
                }
            };
            let ready = Ready {
                kind: BOT,
                work: ctx.to_string(),
                plan: crate::placement::for_context(conn, plan, ctx, now_ms)?,
                subject: name.clone(),
                body: json!({"bot": name, "context": key}),
            };
            out.push((ready, free));
        }
    }
    Ok(out)
}

/// A node's open run as it reattaches after a reconnect (`reattach_runs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attached {
    /// `task` or `bot`.
    pub kind: String,
    pub run: i64,
    pub fence: i64,
}

/// Node `node` reattaches its open runs `runs` at `now`: a run whose lease
/// is still its own at that fence goes on (a bot lease is renewed for
/// `ttl`); the others are stale and the node must stop them. Returns the
/// stale ones.
pub fn reattach(
    conn: &Connection,
    node: &str,
    runs: &[Attached],
    now: i64,
    ttl: i64,
) -> Result<Vec<Attached>> {
    let mut stale = Vec::new();
    for a in runs {
        let (kind, work) = match a.kind.as_str() {
            "task" => (TASK, task_of_run(conn, a.run)?),
            "bot" => (BOT, context_of_run(conn, a.run)?),
            other => bail!("unknown run kind {other}"),
        };
        let ok = match work {
            Some(w) => check(conn, kind, &w.to_string(), node, a.fence).is_ok(),
            None => false,
        };
        if !ok {
            stale.push(a.clone());
        } else if kind == BOT {
            conn.execute(
                "UPDATE work_leases SET expires_at=MAX(expires_at, ?3)
                  WHERE work_kind=?1 AND work_id=?2",
                params![kind, work.unwrap_or_default().to_string(), now + ttl],
            )?;
        }
    }
    Ok(stale)
}

/// Node `node` (registered as `generation`) runs service `name` at `now`:
/// its lease is renewed for `ttl` seconds, or a new one is taken (a fresh
/// fence) when the service has none. `None` while another node holds it:
/// the service moved and its old node has not stopped it yet (or has not
/// answered for [`run_ttl`] seconds: [`sweep`] then fences it), or a node
/// that was removed [left](LEFT) it, whatever its name. Store doc
/// ST-2 B: services run under the same leases and fences as runs. `shared`: a
/// new lease is [`SHARED`] from its start, as the node never hears that the
/// service is its alone.
pub fn hold_service(
    conn: &Connection,
    name: &str,
    node: &str,
    generation: &str,
    now: i64,
    ttl: i64,
    shared: bool,
) -> Result<Option<i64>> {
    match get(conn, SERVICE, name)? {
        Some(l) if l.node == node && l.state != LEFT => {
            conn.execute(
                "UPDATE work_leases SET expires_at=?3, generation=?4
                  WHERE work_kind=?1 AND work_id=?2",
                params![SERVICE, name, now + ttl, generation],
            )?;
            Ok(Some(l.fence))
        }
        Some(_) => Ok(None),
        None => {
            let fence = next_fence(conn)?;
            let state = if shared { SHARED } else { "running" };
            conn.execute(
                &format!("INSERT INTO work_leases({COLUMNS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)"),
                params![
                    SERVICE,
                    name,
                    node,
                    generation,
                    fence,
                    state,
                    now,
                    now + ttl
                ],
            )?;
            Ok(Some(fence))
        }
    }
}

/// Service leases past their expiry at `now` whose node stops the service by
/// itself ([`SHARED`]): it has not reported for [`run_ttl`] seconds, so the
/// lease goes and the service's node (`services.node`) takes it again at its
/// next report. The API token of a service whose bot is allowed on several
/// nodes is revoked: its node fenced itself (store doc ST-2 B) and mints a
/// fresh one when it runs it again. A service its node has to itself is never
/// fenced and keeps running through a partition: it keeps its lease and its
/// token. Returns the services.
pub fn expire_services(conn: &Connection, now: i64) -> Result<Vec<(String, String)>> {
    let due: Vec<(String, String)> = conn
        .prepare(
            "SELECT work_id, node_id FROM work_leases
              WHERE work_kind=?1 AND expires_at <= ?2 AND state=?3 ORDER BY work_id",
        )?
        .query_map(params![SERVICE, now, SHARED], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (name, node) in &due {
        conn.execute(
            "DELETE FROM work_leases WHERE work_kind=?1 AND work_id=?2",
            params![SERVICE, name],
        )?;
        freed(conn, name)?;
        let owner: Option<String> = conn
            .query_row("SELECT owner FROM services WHERE name=?1", [name], |r| {
                r.get(0)
            })
            .optional()?;
        if crate::node_bind::owner_nodes(conn, owner.as_deref())?.len() > 1 {
            crate::iam::revoke_service(conn, name, now)?;
        }
        crate::info!(
            "axe: service {name} lease expired (node {node} did not report for {} s)",
            run_ttl()
        );
    }
    Ok(due)
}
