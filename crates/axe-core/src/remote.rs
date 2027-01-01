//! Dispatcher protocol. All durable queue mutations run under the server's DB lock.
use crate::db::{self, Actor, Changes};
use crate::live::{self, LEASE_SECS};
use crate::messaging::{self, EventSink, NoopSink};
use crate::node_work::{self, NodeWork};
use crate::telemetry::agent_run;
use crate::topic::{Topic, Topics};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn epoch() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
/// Epoch milliseconds (message wakes' quiet window, `bot::ts_ms`).
pub fn epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().with_context(|| format!("missing {k}"))
}
fn number(v: &Value, k: &str) -> Result<i64> {
    v[k].as_i64().with_context(|| format!("missing {k}"))
}

/// Reconnection retains its generation; expired ownership is not transferable
/// while claims or runs are unresolved. An explicit operator reconciliation is required.
/// Each node holds its own lease (`dispatcher` row by id, v47): another
/// node's lease never blocks this one.
pub fn register(conn: &Connection, v: &Value) -> Result<Value> {
    let id = field(v, "id")?;
    let requested = field(v, "generation")?;
    let generated = uuid::Uuid::new_v4().to_string();
    let generation = if requested.is_empty() {
        generated.as_str()
    } else {
        requested
    };
    let tx = conn.unchecked_transaction()?;
    crate::node_bind::registered(&tx, id)?;
    let old = held(&tx, id)?;
    if let Some((old_generation, expires)) = old {
        if requested.is_empty() {
            tx.commit()?;
            return Ok(json!({"generation":old_generation}));
        }
        if old_generation != generation && (expires > epoch() || unresolved(&tx, id)?) {
            bail!("dispatcher ownership is active or unresolved; reconcile before replacement");
        }
    }
    let unresolved:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM runs WHERE ended_at IS NULL AND id NOT IN (SELECT run_id FROM dispatch_runs)) OR EXISTS(SELECT 1 FROM tasks WHERE state='in_progress' AND claimed_by LIKE 'dispatch:%' AND claimed_by NOT IN (SELECT claim FROM dispatch_claims))",[],|r|r.get(0))?;
    if unresolved {
        bail!("unowned dispatcher runs or claims require explicit reconciliation");
    }
    tx.execute("INSERT INTO dispatcher(id,generation,expires) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET generation=?2,expires=?3",params![id,generation,epoch()+LEASE_SECS])?;
    tx.commit()?;
    if let Some(live) = live::of(conn) {
        live.forget_lease(id);
    }
    Ok(json!({"generation":generation}))
}

/// Node `id` was heard: its lease lasts [`LEASE_SECS`] from now. A running
/// server keeps that in memory and seldom writes it ([`crate::live`]).
pub fn heartbeat(conn: &Connection, id: &str, generation: &str) -> Result<()> {
    let stored: Option<i64> = conn
        .query_row(
            "SELECT expires FROM dispatcher WHERE id=?1 AND generation=?2",
            params![id, generation],
            |r| r.get(0),
        )
        .optional()?;
    let Some(stored) = stored else {
        bail!("stale dispatcher ownership");
    };
    let expires = epoch() + LEASE_SECS;
    if let Some(live) = live::of(conn) {
        return live.renew(conn, id, generation, stored, expires);
    }
    conn.execute(
        "UPDATE dispatcher SET expires=?3 WHERE id=?1 AND generation=?2",
        params![id, generation, expires],
    )?;
    Ok(())
}

/// Node `id`'s generation and when its lease expires, if it holds one.
pub fn held(conn: &Connection, id: &str) -> Result<Option<(String, i64)>> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT generation,expires FROM dispatcher WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.map(|(generation, stored)| {
        let expires = live::of(conn).map_or(stored, |live| live.expires(id, &generation, stored));
        (generation, expires)
    }))
}

/// Whether node `id` holds a run, a task claim or a bot run still open.
pub fn unresolved(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM runs r JOIN dispatch_runs d ON r.id=d.run_id WHERE r.ended_at IS NULL AND d.dispatcher=?1) OR EXISTS(SELECT 1 FROM tasks t JOIN dispatch_claims c ON t.claimed_by=c.claim WHERE t.state='in_progress' AND c.dispatcher=?1) OR EXISTS(SELECT 1 FROM bot_runs WHERE ended_at IS NULL AND dispatcher=?1)",[id],|r|r.get(0))?)
}

/// Node `id`'s registered generation, if it holds a dispatcher lease.
pub fn generation(conn: &Connection, id: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT generation FROM dispatcher WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()?)
}

/// The nodes holding a dispatcher lease and when each expires, the
/// latest heartbeat first.
pub fn leases(conn: &Connection) -> Result<Vec<(String, i64)>> {
    let live = live::of(conn);
    let mut leases = conn
        .prepare("SELECT id,generation,expires FROM dispatcher")?
        .query_map([], |r| {
            let (id, generation, stored): (String, String, i64) = (r.get(0)?, r.get(1)?, r.get(2)?);
            let expires = live
                .as_ref()
                .map_or(stored, |live| live.expires(&id, &generation, stored));
            Ok((id, expires))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    leases.sort_by(|(a, x), (b, y)| y.cmp(x).then_with(|| a.cmp(b)));
    Ok(leases)
}

/// The node whose lease was renewed last, and when it expires.
pub fn lease(conn: &Connection) -> Result<Option<(String, i64)>> {
    Ok(leases(conn)?.into_iter().next())
}

/// Whether node `id` may adopt the log of a run no node is known to have
/// run: one of a bot allowed on it, or of work no bot owns.
pub fn may_adopt(conn: &Connection, id: &str, task: i64) -> Result<bool> {
    NodeWork::of(&crate::node_bind::of_dispatcher(id)).task_state(conn, task)
}

/// Node `id` (at `generation`) adopts the logs of finished runs `runs`; a
/// run it may not adopt ([`may_adopt`]) is left out.
pub fn adopt_logs(conn: &Connection, id: &str, generation: &str, runs: &[i64]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for run in runs {
        let task: Option<i64> = tx
            .query_row("SELECT task_id FROM runs WHERE id=?1", [run], |r| r.get(0))
            .optional()?;
        match task {
            Some(t) if may_adopt(&tx, id, t)? => {}
            _ => continue,
        }
        tx.execute("INSERT OR IGNORE INTO dispatch_runs SELECT id,?2,?3,'finished' FROM runs WHERE id=?1 AND ended_at IS NOT NULL",params![run,id,generation])?;
    }
    tx.commit()?;
    Ok(())
}

/// Reserves CLI request `key` (rows `cli:<id>` in `dispatch_ops`, node
/// `cli`) with `request`. Returns the prior (request, response) instead when
/// the key is already reserved; an empty response means it has none yet.
/// [`expire_replays`] drops reservations past [`REPLAY_SECS`].
pub fn cli_reserve(
    conn: &Connection,
    key: &str,
    request: &str,
) -> Result<Option<(String, String)>> {
    let prior: Option<(String, String)> = conn
        .query_row(
            "SELECT request,response FROM dispatch_ops WHERE id=?1 AND dispatcher='cli'",
            [key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if prior.is_none() {
        conn.execute(
            "INSERT INTO dispatch_ops(id,dispatcher,request,response) VALUES(?1,'cli',?2,'')",
            params![key, request],
        )?;
    }
    Ok(prior)
}

/// How long `dispatch_ops` keeps a reply for replay: node operations and CLI
/// request ids alike. A replay cache, not a log (`expire_replays`).
pub const REPLAY_SECS: i64 = 3600;
/// A node resend older than this (its `sent_at`) is refused with
/// [`OperationExpired`] instead of applied: its row may be gone. The margin
/// under [`REPLAY_SECS`] covers node and server clock skew.
pub const REPLAY_GUARD_SECS: i64 = REPLAY_SECS - 600;

/// An operation [`operation`] does not have: a node of another protocol
/// level asks for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnknownOperation(pub String);

impl std::fmt::Display for UnknownOperation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "unknown dispatcher operation {}", self.0)
    }
}

impl std::error::Error for UnknownOperation {}

/// A node operation resent past [`REPLAY_GUARD_SECS`] with no stored reply:
/// it may have applied once already, so the node must reconcile (HTTP 409).
#[derive(Debug)]
pub struct OperationExpired;
impl std::fmt::Display for OperationExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "operation expired: sent more than {} min ago and its reply is no longer kept; reconcile the node",
            REPLAY_GUARD_SECS / 60
        )
    }
}
impl std::error::Error for OperationExpired {}

/// Deletes `dispatch_ops` rows stored more than [`REPLAY_SECS`] before `now`,
/// and rows with no stored time (written before the cache expired), at most
/// `batch` rows per call so the writer lock is held briefly. Returns the
/// number deleted; call again while it equals `batch`.
pub fn expire_replays(conn: &Connection, now: i64, batch: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM dispatch_ops WHERE rowid IN (SELECT rowid FROM dispatch_ops \
         WHERE json_extract(request,'$.at') IS NULL \
            OR CAST(json_extract(request,'$.at') AS INTEGER) < ?1 LIMIT ?2)",
        params![now - REPLAY_SECS, batch],
    )?)
}

/// Stores the response of CLI request `key` (`cli_reserve`).
pub fn cli_record(conn: &Connection, key: &str, response: &str) -> Result<()> {
    conn.execute(
        "UPDATE dispatch_ops SET response=?2 WHERE id=?1",
        params![key, response],
    )?;
    Ok(())
}

/// The run id is mandatory: retrying a request must never select a newer run.
pub fn abort(conn: &Connection, task: i64, run: i64, actor: &Actor) -> Result<Value> {
    let tx = conn.unchecked_transaction()?;
    let task_state = db::get_task(&tx, task)?.state;
    let r = db::get_run(&tx, run)?;
    if r.task_id != task {
        bail!("run does not belong to task");
    }
    let phase: String = tx.query_row(
        "SELECT phase FROM dispatch_runs WHERE run_id=?1",
        [run],
        |r| r.get(0),
    )?;
    if phase == "aborted" {
        return Ok(json!({"run":run,"status":"confirmed","task_state":task_state}));
    }
    if r.ended_at.is_some() {
        bail!("run already ended; nothing aborted");
    }
    let current: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM dispatch_runs r JOIN dispatcher d ON r.dispatcher=d.id AND r.generation=d.generation WHERE r.run_id=?1)", [run], |r| r.get(0))?;
    if !current {
        bail!("stale dispatcher generation; reconcile the run");
    }
    if phase != "abort_requested" {
        tx.execute(
            "UPDATE dispatch_runs SET phase='abort_requested' WHERE run_id=?1",
            [run],
        )?;
        db::write_event(
            &tx,
            actor,
            task,
            "abort_requested",
            None,
            Some(&run.to_string()),
            Some("termination requested; awaiting dispatcher confirmation"),
        )?;
        db::apply_changes(
            &tx,
            actor,
            task,
            &Changes {
                state: Some("escalated".into()),
                note: Some("abort requested; awaiting termination confirmation".into()),
                ..Default::default()
            },
            None,
        )?;
    }
    tx.commit()?;
    Ok(json!({"run":run,"status":"requested"}))
}

/// Whether the run's latest protection event set it. Events are per run, so
/// protection ends with the run.
fn run_protected(conn: &Connection, task: i64, run: i64) -> Result<bool> {
    let kind: Option<String> = conn
        .query_row(
            "SELECT kind FROM events WHERE task_id=?1 AND to_value=?2
             AND kind IN ('protected','unprotected') ORDER BY id DESC LIMIT 1",
            params![task, run.to_string()],
            |r| r.get(0),
        )
        .optional()?;
    Ok(kind.as_deref() == Some("protected"))
}

/// Marks the task's live run as inside (or, with `clear`, past) a
/// non-repeatable step. A bounded drain waits for protected runs. Refused once
/// the run is being aborted, so the caller never starts the step.
pub fn protect(
    conn: &Connection,
    task: i64,
    clear: bool,
    note: Option<&str>,
    actor: &Actor,
) -> Result<Value> {
    let tx = conn.unchecked_transaction()?;
    let live: Option<(i64, String)> = tx
        .query_row(
            "SELECT r.id,d.phase FROM runs r JOIN dispatch_runs d ON d.run_id=r.id
             WHERE r.task_id=?1 AND r.ended_at IS NULL ORDER BY r.id DESC LIMIT 1",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((run, phase)) = live else {
        bail!("task {task} has no live run to protect");
    };
    if !clear && matches!(phase.as_str(), "drain_abort" | "abort_requested") {
        bail!("run {run} is being aborted; do not start the step");
    }
    let kind = if clear { "unprotected" } else { "protected" };
    db::write_event(&tx, actor, task, kind, None, Some(&run.to_string()), note)?;
    tx.commit()?;
    Ok(json!({"run":run,"protected":!clear}))
}

pub fn pending_aborts(conn: &Connection, id: &str, generation: &str) -> Result<Vec<i64>> {
    let mut q = conn.prepare("SELECT d.run_id FROM dispatch_runs d JOIN runs r ON r.id=d.run_id WHERE d.dispatcher=?1 AND d.generation=?2 AND d.phase='abort_requested' AND r.ended_at IS NULL")?;
    let rows = q
        .query_map(params![id, generation], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Why `scope`'s node may not read what `op` asks for: a task that is not
/// its own ([`NodeWork::task`]), or the config of a bot not allowed on it.
/// `None`: it may, `op` is no such read, or there is no such task.
fn read_refusal(
    conn: &Connection,
    op: &str,
    b: &Value,
    scope: &crate::node_bind::Scope,
) -> Result<Option<String>> {
    use crate::node_bind;
    let (target, nodes) = match (op, b["bot"].as_str(), b["task"].as_i64()) {
        ("runtime_layers", Some(bot), _) => {
            if NodeWork::of(&scope.node).bot(conn, bot)? {
                return Ok(None);
            }
            (format!("bot:{bot}"), node_bind::allowed(conn, bot)?)
        }
        ("events" | "task" | "session" | "routine_profile" | "runtime_layers", _, Some(task)) => {
            let known: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?1)",
                [task],
                |r| r.get(0),
            )?;
            if !known || NodeWork::of(&scope.node).task(conn, task)? {
                return Ok(None);
            }
            (format!("task:{task}"), node_bind::task_nodes(conn, task)?)
        }
        _ => return Ok(None),
    };
    Ok((!scope.allows(conn, &nodes, &target, op)?)
        .then(|| format!("{target} is not {}'s work", scope.node)))
}

/// One operation and its replay result commit together.
pub fn operation(conn: &Connection, v: &Value) -> Result<Value> {
    let scope = crate::node_bind::Scope::unbound(field(v, "dispatcher")?);
    operation_as(conn, v, &scope)
}

/// [`operation`] by a caller on node `scope.node`: `claim` and `bot_claim`
/// give it only work bound to its node (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.3), and the run
/// tokens it gets record that node.
pub fn operation_as(
    conn: &Connection,
    v: &Value,
    scope: &crate::node_bind::Scope,
) -> Result<Value> {
    operation_to(conn, v, scope, &NoopSink)
}

/// [`operation_as`], telling `sink` after the commit what it changed for chat
/// readers: a bot run that starts or ends in an `axe_chat` context moves
/// that chat's status (`working`, then `queued` or `idle`).
pub fn operation_to(
    conn: &Connection,
    v: &Value,
    scope: &crate::node_bind::Scope,
    sink: &dyn EventSink,
) -> Result<Value> {
    use crate::node_bind;
    let id = field(v, "dispatcher")?;
    let generation = field(v, "generation")?;
    let op_id = field(v, "operation_id")?;
    let op = field(v, "op")?;
    let b = &v["body"];
    let tx = conn.unchecked_transaction()?;
    match held(&tx, id)? {
        Some((g, expires)) if g == generation => {
            if expires <= epoch() {
                bail!("dispatcher lease expired");
            }
        }
        _ => bail!("stale dispatcher ownership"),
    }
    let prior: Option<(String, String, String)> = tx
        .query_row(
            "SELECT dispatcher,request,response FROM dispatch_ops WHERE id=?1",
            [op_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((owner, req, response)) = prior {
        // The stored request also carries its time (`$.at`): compare the op.
        let req: Value = serde_json::from_str(&req).unwrap_or_default();
        if owner != id || req["op"] != op || req["body"] != *b {
            bail!("operation ID reused with different request");
        }
        let response: Value = serde_json::from_str(&response)?;
        if op == "bot_claim" {
            if let Some(run) = response["run"].as_i64() {
                return Ok(json!(crate::bot::claimed_run(&tx, run)?));
            }
        }
        return Ok(response);
    }
    // No reply kept: a resend past the guard may already have applied once
    // and had its row expired. Nodes before the cache expired send no `sent_at`.
    if let Some(sent) = v["sent_at"].as_i64() {
        if journaled(op) && epoch() - sent > REPLAY_GUARD_SECS {
            return Err(OperationExpired.into());
        }
    }
    let actor = Actor::new("dispatcher");
    let task = || number(b, "task");
    let claim = || field(b, "claim");
    let check_claim = || -> Result<()> {
        let valid: bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM dispatch_claims WHERE claim=?1 AND dispatcher=?2 AND generation=?3)",params![claim()?,id,generation],|r|r.get(0))?;
        if !valid {
            bail!("claim does not belong to dispatcher");
        }
        Ok(())
    };
    // Whether the claim is one of the task's. A word on another task changes
    // nothing and is no error: a node may be late, its task claimed anew.
    let claims_task = || node_work::claim_of(&tx, task()?, claim()?);
    let check_run = || -> Result<i64> {
        let run = number(b, "run")?;
        let valid: bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM dispatch_runs WHERE run_id=?1 AND dispatcher=?2 AND generation=?3)",params![run,id,generation],|r|r.get(0))?;
        if !valid {
            bail!("run does not belong to dispatcher");
        }
        Ok(run)
    };
    let check_bot_run = || -> Result<i64> {
        let run = number(b, "run")?;
        if !crate::bot::run_owned(&tx, run, id, generation)? {
            bail!("bot run does not belong to dispatcher");
        }
        Ok(run)
    };
    // A run names its lease's fence on each operation (`lease.rs`, I3): any
    // other fence is refused (409 `stale_fence`).
    let fence = b["fence"].as_i64();
    if let Some(f) = fence {
        use crate::lease::{self, BOT, TASK};
        let work = match op {
            "prepare" | "note" | "release" | "block" | "pre_check_done" => {
                Some((TASK, Some(task()?)))
            }
            "started" | "activity" | "drain_abort" | "finish" => {
                Some((TASK, lease::task_of_run(&tx, number(b, "run")?)?))
            }
            "run_token" if b["task"].is_i64() => Some((TASK, Some(task()?))),
            "run_token" | "bot_started" | "bot_activity" | "bot_transcript" | "bot_finish" => {
                Some((BOT, lease::context_of_run(&tx, number(b, "run")?)?))
            }
            _ => None,
        };
        if let Some((kind, work)) = work {
            let work = work.map(|w| w.to_string()).unwrap_or_default();
            lease::check(&tx, kind, &work, id, f)?;
        }
    }
    // What a node reads of a task or a bot is its own work's.
    if let Some(why) = read_refusal(&tx, op, b, scope)? {
        tx.commit()?;
        return Err(db::Forbidden(why).into());
    }
    let mut events = Vec::new();
    let result = match op {
        // A draining (or removed) node takes no new task (`axe node drain`);
        // a removed one no bot wake either (a draining node's bots answer).
        "bot_claim" if !scope.claims_bots(&tx)? => Value::Null,
        "bot_claim"
            if !scope.allows(
                &tx,
                &node_bind::allowed(&tx, field(b, "bot")?)?,
                &format!("bot:{}", field(b, "bot")?),
                "bot_claim",
            )? =>
        {
            Value::Null
        }
        // A dispatched bot wake: the context the server leased, at its fence.
        "bot_claim" => {
            use crate::lease::{self, BOT};
            let bot = field(b, "bot")?;
            let key = field(b, "context")?;
            let ctx = lease::context_id(&tx, bot, key)?.map(|c| c.to_string());
            let taken = match &ctx {
                Some(c) => lease::take(
                    &tx,
                    BOT,
                    c,
                    id,
                    number(b, "fence")?,
                    epoch(),
                    lease::run_ttl(),
                )
                .is_ok(),
                None => false,
            };
            let claimed = match taken {
                true => crate::bot::claim_context_ms(
                    &tx,
                    bot,
                    Some(key),
                    b["agent"].as_str(),
                    claim()?,
                    id,
                    generation,
                    epoch_ms(),
                )?,
                false => None,
            };
            match (&claimed, &ctx) {
                (Some(c), _) => {
                    events.extend(messaging::run_context_event(&tx, c.run)?);
                    events.extend(messaging::run_reads(&tx, c.run, None)?);
                }
                // Not claimed: the lease goes unless this node's live run in
                // the context still backs it (a repeated claim).
                (None, Some(c)) if taken => {
                    lease::settle_context(&tx, c.parse()?)?;
                }
                _ => {}
            }
            json!(claimed)
        }
        "bot_started" => {
            let run = check_bot_run()?;
            crate::bot::started(
                &tx,
                run,
                field(b, "mode")?,
                b["session_id"].as_str(),
                field(b, "log")?,
                &b["event"],
            )?;
            Value::Null
        }
        "bot_transcript" => {
            let run = check_bot_run()?;
            let t: crate::transcribe::Transcript =
                serde_json::from_value(b["transcript"].clone()).context("transcript")?;
            // By wake (`voice.rs`); a node before it names the Telegram message.
            let wake = match b["wake"].as_i64().filter(|w| *w > 0) {
                Some(w) => w,
                None => crate::bot::voice_wake_of_message(&tx, run, number(b, "message")?)?,
            };
            crate::voice::set_transcript(&tx, run, wake, &t)?;
            Value::Null
        }
        "bot_activity" => {
            let run = check_bot_run()?;
            json!(crate::bot::set_activity(&tx, run, field(b, "activity")?)?)
        }
        "bot_finish" => {
            let run = check_bot_run()?;
            events.extend(messaging::run_context_event(&tx, run)?);
            let finished = crate::bot::finish(
                &tx,
                run,
                b["code"].as_i64(),
                field(b, "reason")?,
                b["session_id"].as_str(),
                b["note"].as_str(),
                epoch(),
            )?;
            crate::usage::record_best_effort(&tx, "bot", run, &b["usage"]);
            crate::iam::revoke_run(&tx, run, false, epoch())?;
            if let Some(ctx) = crate::lease::context_of_run(&tx, run)? {
                crate::lease::settle_context(&tx, ctx)?;
            }
            let mut finished = finished;
            // A shrink is an optimization; it must never fail the finish.
            tx.execute_batch("SAVEPOINT bot_shrink")?;
            match crate::bot::shrink_after(&tx, run, b["usage"]["context_tokens"].as_i64()) {
                Ok(shrink) => {
                    tx.execute_batch("RELEASE bot_shrink")?;
                    if let Some(shrink) = shrink {
                        finished["shrink"] = shrink;
                    }
                }
                Err(e) => {
                    tx.execute_batch("ROLLBACK TO bot_shrink; RELEASE bot_shrink")?;
                    crate::warn!("axe: bot run {run} shrink check failed: {e:#}");
                }
            }
            finished
        }
        "events" => json!(db::events(&tx, task()?)?),
        "task" => json!(db::get_task(&tx, task()?)?),
        "session" => json!(db::session(&tx, task()?)?),
        // A dispatched task: claimed at the fence the server leased it at.
        "claim" => {
            use crate::lease::{self, TASK};
            let t = task()?;
            let work = t.to_string();
            // The names nodes give their claims; any other may be one that
            // `POST /api/claim` gave another task.
            if scope.enforce && !claim()?.starts_with("dispatch:") {
                bail!("a node's claim is dispatch:<id>");
            }
            let taken = lease::take(
                &tx,
                TASK,
                &work,
                id,
                number(b, "fence")?,
                epoch(),
                lease::run_ttl(),
            )
            .is_ok();
            let result = match taken {
                true => match node_bind::pick(&tx, scope, db::Pick::Task(t))? {
                    Some(pick) => {
                        db::claim_in(&tx, &actor, pick, claim()?, b["max_runs"].as_i64())?
                    }
                    None => db::Claim::None,
                },
                false => db::Claim::None,
            };
            if let db::Claim::Claimed(t) = &result {
                node_bind::pin_task(&tx, t.id, &scope.node)?;
            }
            if matches!(result, db::Claim::Claimed(_)) {
                tx.execute(
                    "INSERT INTO dispatch_claims VALUES(?1,?2,?3)",
                    params![claim()?, id, generation],
                )?;
            } else if taken {
                // Not claimed: the lease goes unless this node's claim or
                // open run on the task still backs it (a repeated claim).
                lease::settle_task(&tx, t)?;
            }
            json!(result)
        }
        // The stored runtime config layers of a task or a bot
        // (`runtime_config`); the node resolves and applies health.
        // Stage 2 on the asking node (`node=` / `node-label=` rules).
        "runtime_layers" => match b["bot"].as_str() {
            Some(bot) => {
                let channel = crate::bot_context::channel_of(field(b, "context")?);
                json!(crate::runtime_config::Layers::of_bot_on(
                    &tx,
                    bot,
                    channel,
                    Some(&scope.node)
                )?)
            }
            None => json!(crate::runtime_config::Layers::of_task_on(
                &tx,
                task()?,
                Some(&scope.node)
            )?),
        },
        // The cost controls of the routine that created the task (`routine.rs`).
        "routine_profile" => json!(crate::routine::profile(&tx, task()?)?),
        "note" | "release" | "block" | "pre_check_done" if !claims_task()? => {
            check_claim()?;
            match op {
                "note" => Value::Null,
                _ => json!(false),
            }
        }
        "note" => {
            check_claim()?;
            db::write_event(
                &tx,
                &actor,
                task()?,
                "note",
                None,
                None,
                Some(field(b, "note")?),
            )?;
            Value::Null
        }
        // No runtime the task may use is healthy: back to pending until one
        // may be, the run refunded (`runtime.rs`).
        "release" => {
            check_claim()?;
            let changes = Changes {
                state: Some("pending".into()),
                not_before: Some(format!("+{}s", number(b, "wait")?.max(1))),
                note: Some(field(b, "note")?.into()),
                ..Default::default()
            };
            let released = db::apply_changes(&tx, &actor, task()?, &changes, Some(claim()?))?;
            if released {
                db::refund_run(&tx, task()?)?;
            }
            crate::lease::settle_task(&tx, task()?)?;
            json!(released)
        }
        // A routine's pre-check exited 0: the task is done with no agent run.
        "pre_check_done" => {
            check_claim()?;
            let changes = Changes {
                state: Some("done".into()),
                note: Some(field(b, "note")?.into()),
                ..Default::default()
            };
            let done = db::apply_changes(&tx, &actor, task()?, &changes, Some(claim()?))?;
            if done {
                crate::routine::pre_check_skipped(&tx, &actor, task()?)?;
            }
            crate::lease::settle_task(&tx, task()?)?;
            json!(done)
        }
        "block" => {
            check_claim()?;
            let changes = Changes {
                state: Some("escalated".into()),
                note: Some(field(b, "note")?.into()),
                ..Default::default()
            };
            let blocked = db::apply_changes(&tx, &actor, task()?, &changes, Some(claim()?))?;
            crate::lease::settle_task(&tx, task()?)?;
            json!(blocked)
        }
        "prepare" => {
            check_claim()?;
            let t = db::get_task(&tx, task()?)?;
            if t.state != "in_progress" || t.claimed_by.as_deref() != Some(claim()?) {
                bail!("task no longer claimed");
            }
            let run = db::insert_run(
                &tx,
                &db::NewRun {
                    task_id: t.id,
                    agent: field(b, "agent")?,
                    mode: field(b, "mode")?,
                    session_id: b["session_id"].as_str(),
                    claim: claim()?,
                    log_path: field(b, "log")?,
                },
            )?;
            // The runtime a stored rule picked, as a task label for stats and cost.
            if let Some(label) = b["label"].as_str().filter(|l| l.starts_with("runtime:")) {
                let add = Changes {
                    add_labels: vec![label.to_string()],
                    ..Default::default()
                };
                db::apply_changes(&tx, &actor, t.id, &add, Some(claim()?))?;
            }
            tx.execute(
                "INSERT INTO dispatch_runs VALUES(?1,?2,?3,'prepared')",
                params![run, id, generation],
            )?;
            // Recorded before spawn so the worker's own updates always follow it.
            db::write_event(
                &tx,
                &actor,
                t.id,
                "run_start",
                None,
                Some(claim()?),
                Some(&b["event"].to_string()),
            )?;
            // A run without a known session id replaces the stored one at finish.
            if b["session"].is_null() {
                db::delete_session(&tx, t.id)?;
            } else {
                let s: db::Session = serde_json::from_value(b["session"].clone())?;
                db::save_session(&tx, t.id, &s)?;
            }
            json!(run)
        }
        "started" => {
            let run = check_run()?;
            tx.execute(
                "UPDATE dispatch_runs SET phase='running' WHERE run_id=?1 AND phase='prepared'",
                [run],
            )?;
            Value::Null
        }
        "activity" => {
            let run = check_run()?;
            json!(db::set_run_activity(&tx, run, field(b, "activity")?)?)
        }
        // Decides and records in one step, so a later `protect` cannot race the kill.
        "drain_abort" => {
            let run = check_run()?;
            let r = db::get_run(&tx, run)?;
            let phase: String = tx.query_row(
                "SELECT phase FROM dispatch_runs WHERE run_id=?1",
                [run],
                |r| r.get(0),
            )?;
            let abort = r.ended_at.is_none()
                && matches!(phase.as_str(), "prepared" | "running" | "drain_abort")
                && !run_protected(&tx, r.task_id, run)?;
            if abort {
                tx.execute(
                    "UPDATE dispatch_runs SET phase='drain_abort' WHERE run_id=?1",
                    [run],
                )?;
            }
            json!(abort)
        }
        // The post-run task policy is the task primitive's (`task_policy`).
        "finish" => {
            let run = check_run()?;
            let finished = crate::task_policy::finish(&tx, &actor, run, b)?;
            crate::iam::revoke_run(&tx, run, true, epoch())?;
            if let Some(t) = crate::lease::task_of_run(&tx, run)? {
                crate::lease::settle_task(&tx, t)?;
            }
            finished
        }
        // The run's own API token (`iam::mint_run`), for its agent's
        // `AXE_TOKEN`. Not journaled: a resend mints a fresh one and revokes
        // the one a lost reply carried, so no secret is kept for a replay.
        "run_token" => {
            let (run, task) = match b["task"].as_i64() {
                Some(task) => (check_run()?, Some(task)),
                None => (check_bot_run()?, None),
            };
            let token = crate::iam::mint_run(&tx, run, task, epoch())?;
            node_bind::bind_token(&tx, run, task.is_some(), &scope.node)?;
            json!({ "token": token })
        }
        _ => return Err(UnknownOperation(op.to_string()).into()),
    };
    // Writes are replayable after a lost response, for `REPLAY_SECS`. A
    // claimed bot run's reply is rebuilt from the run (`bot::claimed_run`).
    if journaled(op) {
        let request = json!({"op":op,"body":b,"at":epoch()}).to_string();
        let stored = match (op, result["run"].as_i64()) {
            ("bot_claim", Some(run)) => json!({"run":run}),
            _ => result.clone(),
        };
        tx.execute(
            "INSERT INTO dispatch_ops(id,dispatcher,request,response) VALUES(?1,?2,?3,?4)",
            params![op_id, id, request, stored.to_string()],
        )?;
    }
    tx.commit()?;
    for ev in events {
        sink.emit(ev);
    }
    // Once for each run: a resend was answered from its stored reply above.
    let ended = match op {
        "bot_finish" => Some(agent_run::Kind::Bot),
        "finish" => Some(agent_run::Kind::Task),
        _ => None,
    };
    if let Some(kind) = ended {
        agent_run::ended(conn, kind, number(b, "run")?);
    }
    Ok(result)
}

pub use crate::task_policy::{retry_wait, QUOTA_RETRY_SECONDS};

/// What node operation `v` ([`operation`]) changes, for the server's
/// change signal (`topic.rs`): run activity lines touch only `activity`, a
/// bot run's steps only its bot, its start and end also the lists that show
/// it, task operations `tasks`. Anything else (and
/// a bot that cannot be found) touches every topic. `None`: an activity line
/// the run already shows, which `result` says changed nothing.
pub fn topics(conn: &Connection, v: &Value, result: &Value) -> Option<Topics> {
    let op = v["op"].as_str().unwrap_or("");
    if matches!(op, "activity" | "bot_activity") && *result == json!(false) {
        return None;
    }
    Some(topics_of(conn, op, v))
}

fn topics_of(conn: &Connection, op: &str, v: &Value) -> Topics {
    let b = &v["body"];
    let bot = |id: Result<Option<i64>>| match id {
        Ok(Some(id)) => Topics::bot(id),
        _ => Topics::all(),
    };
    // The bot list says what each has live, the node list counts it.
    let run_of = |id| bot(id).with(Topic::Bots).with(Topic::Node);
    match op {
        "activity" | "bot_activity" | "run_token" => Topics::of([Topic::Activity]),
        "bot_claim" => match b["bot"].as_str() {
            Some(name) => run_of(crate::bot::id_of(conn, name)),
            None => Topics::all(),
        },
        "bot_finish" => match b["run"].as_i64() {
            Some(run) => run_of(crate::bot::id_of_run(conn, run)),
            None => Topics::all(),
        },
        "bot_started" | "bot_transcript" => match b["run"].as_i64() {
            Some(run) => bot(crate::bot::id_of_run(conn, run)),
            None => Topics::all(),
        },
        "prepare" | "started" | "drain_abort" | "finish" => Topics::of([Topic::Tasks, Topic::Node]),
        "claim" | "note" | "release" | "pre_check_done" | "block" => Topics::of([Topic::Tasks]),
        _ => Topics::all(),
    }
}

/// Operations an outdated node (`version::MIN_NODE_PROTOCOL`) may still send, so it
/// finishes what it runs (HTTP 426 answers every other one): a run's
/// progress, finish and drain bookkeeping, a claim given back, and the same
/// for bot runs.
pub fn liveness(op: &str) -> bool {
    matches!(
        op,
        "started"
            | "activity"
            | "finish"
            | "drain_abort"
            | "release"
            | "block"
            | "bot_started"
            | "bot_activity"
            | "bot_transcript"
            | "bot_finish"
    )
}

/// Operations kept for replay (`dispatch_ops`) and in the node's journal:
/// all but reads and the activity overwrites, which are harmless to apply twice.
pub fn journaled(op: &str) -> bool {
    !read_only(op) && !matches!(op, "activity" | "bot_activity" | "run_token")
}

/// Operations that change nothing; they are neither journaled nor retained.
pub fn read_only(op: &str) -> bool {
    matches!(
        op,
        "events" | "task" | "session" | "runtime_layers" | "routine_profile"
    )
}

pub fn socket_config() -> tungstenite::protocol::WebSocketConfig {
    tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(2 * 1024 * 1024))
        .max_frame_size(Some(2 * 1024 * 1024))
}

pub fn reconcile(conn: &Connection, v: &Value) -> Result<Value> {
    reconcile_to(conn, v, &NoopSink)
}

/// [`reconcile`], telling `sink` of the chat contexts whose runs it ended.
pub fn reconcile_to(conn: &Connection, v: &Value, sink: &dyn EventSink) -> Result<Value> {
    let id = field(v, "id")?;
    let generation = field(v, "generation")?;
    let note = field(v, "note")?;
    if note.trim().is_empty() {
        bail!("audit note required");
    }
    let owner: Option<String> = conn
        .query_row("SELECT generation FROM dispatcher WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()?;
    if owner.as_ref().is_some_and(|g| g != generation) {
        bail!("cannot reconcile another node");
    }
    reconcile_node_to(conn, id, note, sink)?;
    Ok(json!({"ok":true}))
}

/// Resolves what node `id` left open, as it is removed: its claimed tasks are
/// escalated (`runtime`, with `note`), its runs and bot runs end, the API
/// tokens of its services are revoked, and its lease goes.
/// Claims and runs no node owns are resolved too (they block every
/// register). Another node's runs are untouched.
pub fn reconcile_node(conn: &Connection, id: &str, note: &str) -> Result<()> {
    settle_node(conn, id, note, &NoopSink, true)
}

/// [`reconcile_node`], telling `sink` of the chat contexts whose runs it ended.
pub fn reconcile_node_to(
    conn: &Connection,
    id: &str,
    note: &str,
    sink: &dyn EventSink,
) -> Result<()> {
    settle_node(conn, id, note, sink, false)
}

/// `removed`: nobody says that its processes are gone, so its services stay
/// held ([`crate::lease::leave_services`]).
fn settle_node(
    conn: &Connection,
    id: &str,
    note: &str,
    sink: &dyn EventSink,
    removed: bool,
) -> Result<()> {
    if note.trim().is_empty() {
        bail!("audit note required");
    }
    let tx = conn.unchecked_transaction()?;
    let actor = Actor::new("ops");
    let claims = db::in_progress_claims(&tx, "dispatch:")?;
    for (task, claim) in claims {
        let owner: Option<String> = tx
            .query_row(
                "SELECT dispatcher FROM dispatch_claims WHERE claim=?1",
                [&claim],
                |r| r.get(0),
            )
            .optional()?;
        if owner.as_deref().is_some_and(|o| o != id) {
            continue;
        }
        db::apply_changes(
            &tx,
            &actor,
            task,
            &Changes {
                state: Some("escalated".into()),
                escalation_class: Some("runtime".into()),
                note: Some(format!("dispatcher reconciliation: {note}")),
                ..Default::default()
            },
            Some(&claim),
        )?;
    }
    for (run, task, claim) in db::end_node_runs(&tx, id)? {
        let end = json!({"exit_code": null, "end_reason": "reconciled", "run": run, "note": note});
        db::write_event(
            &tx,
            &actor,
            task,
            "run_end",
            None,
            Some(&claim),
            Some(&end.to_string()),
        )?;
    }
    let mut events = Vec::new();
    let open: Vec<i64> = tx
        .prepare("SELECT id FROM bot_runs WHERE ended_at IS NULL AND dispatcher=?1")?
        .query_map([id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for run in open {
        events.extend(messaging::run_context_event(&tx, run)?);
    }
    crate::bot::reconcile(&tx, id, note)?;
    crate::iam::revoke_services_on(&tx, &crate::node_bind::of_dispatcher(id), epoch())?;
    if removed {
        crate::lease::leave_services(&tx, id)?;
    }
    crate::lease::release_node(&tx, id)?;
    tx.execute(
        "UPDATE dispatch_runs SET phase='finished' WHERE dispatcher=?1 AND phase!='aborted'",
        [id],
    )?;
    tx.execute("DELETE FROM dispatcher WHERE id=?1", [id])?;
    tx.commit()?;
    for ev in events {
        sink.emit(ev);
    }
    Ok(())
}

/// Seconds a task run must be open, and its last token old, before
/// [`end_unreported_runs`] may end it: a run the node heard of only after it
/// built its report is not in it yet.
pub const UNREPORTED_GRACE_SECS: i64 = 120;

/// [`UNREPORTED_GRACE_SECS`]; `$AXE_UNREPORTED_GRACE_SECONDS` overrides it
/// (tests only).
pub fn unreported_grace() -> i64 {
    std::env::var("AXE_UNREPORTED_GRACE_SECONDS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v: &i64| *v >= 0)
        .unwrap_or(UNREPORTED_GRACE_SECS)
}

/// Node `id` reported `open` as every task run it still runs (its
/// `reattach_runs` frame after a reconnect). Its other open task runs,
/// started at least [`unreported_grace`] seconds before `now`, have no process
/// left: each ends `reconciled` with a `run_end` event, its token is
/// revoked and its task's lease settles; a task still `in_progress` under
/// that run's claim is escalated (`runtime`) as [`reconcile_node`] does.
/// Returns the runs it ended.
///
/// A run started long ago may still be new to the node: the answer to its
/// `prepare` was lost in an outage. Its agent starts only with the run's
/// token, so a run that got its token within the grace goes on: the node's
/// next report names it.
pub fn end_unreported_runs(
    conn: &Connection,
    id: &str,
    open: &[i64],
    now: i64,
) -> Result<Vec<i64>> {
    let tx = conn.unchecked_transaction()?;
    let candidates: Vec<(i64, i64, String)> = tx
        .prepare(
            "SELECT r.id, r.task_id, r.claim FROM runs r
               JOIN dispatch_runs d ON d.run_id = r.id
              WHERE r.ended_at IS NULL AND d.dispatcher = ?1
                AND julianday(r.started_at) <= julianday(?2, 'unixepoch')
                AND NOT EXISTS (SELECT 1 FROM tokens t
                     WHERE t.kind = 'run' AND t.run_id = r.id
                       AND t.context_id = 'task:' || r.task_id AND t.created_at > ?2)
              ORDER BY r.id",
        )?
        .query_map(params![id, now - unreported_grace()], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let actor = Actor::new("ops");
    let mut ended = Vec::new();
    for (run, task, claim) in candidates {
        if open.contains(&run) {
            continue;
        }
        let note = format!("node {id} no longer runs it (reattach report)");
        db::end_run_with(&tx, run, None, None, "reconciled")?;
        tx.execute(
            "UPDATE dispatch_runs SET phase='finished' WHERE run_id=?1 AND phase!='aborted'",
            [run],
        )?;
        let end = json!({"exit_code": null, "end_reason": "reconciled", "run": run, "note": note});
        db::write_event(
            &tx,
            &actor,
            task,
            "run_end",
            None,
            Some(&claim),
            Some(&end.to_string()),
        )?;
        crate::iam::revoke_run(&tx, run, true, now)?;
        let t = db::get_task(&tx, task)?;
        if t.state == "in_progress" && t.claimed_by.as_deref() == Some(claim.as_str()) {
            db::apply_changes(
                &tx,
                &actor,
                task,
                &Changes {
                    state: Some("escalated".into()),
                    escalation_class: Some("runtime".into()),
                    note: Some(format!("dispatcher reconciliation: run {run}: {note}")),
                    ..Default::default()
                },
                Some(&claim),
            )?;
        }
        crate::lease::settle_task(&tx, task)?;
        ended.push(run);
    }
    tx.commit()?;
    Ok(ended)
}
