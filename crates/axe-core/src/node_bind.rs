//! Node binding (store doc harvis/docs/decisions/axe-principal-isolation.md
//! §3.3, rollout step 5): each bot lives on one node (`bots.node`), work
//! runs on its owner bot's node, and a node's API key names the node it is
//! (`tokens.node`). Node ids are principals: `node:<dispatcher id>`, or
//! [`DEFAULT`] for a bot added before any node was known, which the first
//! node to register is given ([`registered`]). Work no bot owns (history
//! from before task 3390) is [`UNBOUND`]: no node runs it.
//!
//! A bot always lives on one node (task 3574): [`place`] picks it when a
//! bot is added (the only node, else the one named), and v51
//! ([`migrate_place_bots`]) placed the bots that predate it.
//!
//! Step 6 (§3.6) adds the `nodes` table: the enrolled nodes and their
//! lifecycle (`active`, `draining`, `removed`), apart from the transient
//! `dispatcher` lease rows (one per connected node, keyed by its id).

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::db::Pick;
use crate::iam;

/// The node of a bot added while no node was known (a fresh install whose
/// node has not registered yet): [`registered`] binds it to the first node.
/// Not a placement anyone sets: `axe bot set --node default` is refused.
pub const DEFAULT: &str = iam::NODE_DEFAULT;

/// The node of a bot no node runs: one whose node was force-removed
/// (`axe node rm --force`). Nothing claims its work until the human binds
/// it again (`axe bot set --node`).
pub const UNBOUND: &str = "node:none";

/// A runtime check that could not be made: the node has not reported its
/// runtimes since the server started (`bot_runtime_ok` in the server). A
/// move keeps the bot's runtimes unchecked then (the node says what it
/// lacks when it runs, [`crate::bot::edit`]); a runtime named outright is
/// still refused.
#[derive(Debug)]
pub struct NoReport(pub String);

impl std::fmt::Display for NoReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NoReport {}

/// Node lifecycle states (`nodes.state`).
pub const STATES: [&str; 3] = ["active", "draining", "removed"];

/// The `nodes` table (v47): enrolled nodes by id (`name`, the dispatcher id
/// its key speaks for, without `node:`). v53 ([`migrate_meta`], store doc
/// harvis/docs/decisions/axe-multi-node-ux.md) adds what the node said of
/// itself at its last register (`last_build`, `last_protocol`, `os`,
/// `arch`), the owner's `labels`, its pinned identity (`pubkey`,
/// `machine_id`, the highest `reconnect_epoch` it proved), when it was
/// removed and whether its drain stops services too.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS nodes (
 name TEXT PRIMARY KEY,
 state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','draining','removed')),
 created_at TEXT NOT NULL,
 last_seen_at TEXT,
 last_build TEXT,
 last_protocol INTEGER,
 os TEXT,
 arch TEXT,
 labels TEXT NOT NULL DEFAULT '[]',
 pubkey TEXT,
 machine_id TEXT,
 reconnect_epoch INTEGER NOT NULL DEFAULT 0,
 removed_at TEXT,
 drain_stop_services INTEGER NOT NULL DEFAULT 0,
 stt_model TEXT
);
CREATE TABLE IF NOT EXISTS node_join_codes (
 code_hash TEXT PRIMARY KEY,
 name TEXT,
 created_at TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 created_by TEXT NOT NULL,
 used_at TEXT,
 used_by TEXT
);
";

/// The columns v53 adds to a v47-v52 `nodes` ([`migrate_meta`]).
const META_COLUMNS: [(&str, &str); 10] = [
    ("last_build", "TEXT"),
    ("last_protocol", "INTEGER"),
    ("os", "TEXT"),
    ("arch", "TEXT"),
    ("labels", "TEXT NOT NULL DEFAULT '[]'"),
    ("pubkey", "TEXT"),
    ("machine_id", "TEXT"),
    ("reconnect_epoch", "INTEGER NOT NULL DEFAULT 0"),
    ("removed_at", "TEXT"),
    ("drain_stop_services", "INTEGER NOT NULL DEFAULT 0"),
];

/// v53: the node metadata and identity columns and `node_join_codes`
/// (additive: a v52 binary names its columns on every write).
pub fn migrate_meta(tx: &Transaction) -> Result<()> {
    for (col, decl) in META_COLUMNS {
        let has: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('nodes') WHERE name=?1)",
            [col],
            |r| r.get(0),
        )?;
        if !has {
            tx.execute_batch(&format!("ALTER TABLE nodes ADD COLUMN {col} {decl}"))?;
        }
    }
    Ok(())
}

/// v56: `nodes.stt_model`, the node's speech-to-text model (store doc
/// harvis/docs/decisions/axe-stt-model-choice.md; `NULL`: the built-in
/// default, `transcribe::DEFAULT_MODEL`). Additive: a v55 binary never
/// names it.
pub fn migrate_stt(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('nodes') WHERE name='stt_model')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE nodes ADD COLUMN stt_model TEXT")?;
    }
    Ok(())
}

/// Node `name`'s speech-to-text model (`None`: the built-in default).
pub fn stt_model(conn: &Connection, name: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT stt_model FROM nodes WHERE name=?1", [name], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten())
}

/// Sets node `name`'s speech-to-text model (`None`: back to the default);
/// returns the one it had. The caller checks the model against what the
/// node supports.
pub fn set_stt_model(tx: &Transaction, name: &str, model: Option<&str>) -> Result<Option<String>> {
    let Some(st) = state(tx, name)? else {
        bail!("node {name} not found");
    };
    if st == "removed" {
        bail!("node {name} is removed");
    }
    let before = stt_model(tx, name)?;
    tx.execute(
        "UPDATE nodes SET stt_model=?2 WHERE name=?1",
        params![name, model],
    )?;
    Ok(before)
}

/// The node principal of dispatcher `id`.
pub fn of_dispatcher(id: &str) -> String {
    format!("node:{id}")
}

/// A node id or `node:<id>`; returns the stored `node:<id>` form. `default`
/// parses (it is a stored binding) but callers that place work refuse it
/// ([`parse_placement`]).
pub fn parse(node: &str) -> Result<String> {
    let node = node.trim();
    let id = node.strip_prefix("node:").unwrap_or(node);
    if id == "none" {
        bail!("node:none is no node: name a node id from `axe node list`");
    }
    if id.is_empty()
        || id.len() > 100
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        bail!("invalid node {node:?}: want a node id or node:<id>");
    }
    Ok(format!("node:{id}"))
}

/// Whether work bound to `work` may run on node `caller`.
pub fn runs_on(work: &str, caller: &str) -> bool {
    work != UNBOUND && (work == DEFAULT || work == caller)
}

/// The dispatcher id of node principal `node` (`node:<id>`); `None` for
/// [`DEFAULT`] and [`UNBOUND`], which name no one node.
pub fn dispatcher_of(node: &str) -> Option<&str> {
    (node != DEFAULT && node != UNBOUND)
        .then(|| node.strip_prefix("node:"))
        .flatten()
}

/// What a node operation is checked against: the caller's node and whether
/// a mismatch is refused (`enforce`) or only recorded (`audit`).
#[derive(Debug, Clone)]
pub struct Scope {
    /// The caller's node (`node:<id>`): its key's `tokens.node`, else the
    /// dispatcher id it names.
    pub node: String,
    pub enforce: bool,
    /// The credential, for the audit record.
    pub by: iam::By,
}

impl Scope {
    /// The scope of a caller with no bound key (an open server, the owner, tests):
    /// the node its body names, audited only.
    pub fn unbound(dispatcher: &str) -> Scope {
        Scope {
            node: of_dispatcher(dispatcher),
            enforce: false,
            by: iam::By {
                token_id: None,
                actor: "dispatcher".into(),
            },
        }
    }

    /// Whether the caller may run work bound to `work`; a mismatch is
    /// recorded (`deny` or `would_deny`) against `target`.
    pub fn allows(
        &self,
        conn: &Connection,
        work: &[String],
        target: &str,
        what: &str,
    ) -> Result<bool> {
        if runs_on_any(work, &self.node) {
            return Ok(true);
        }
        let kind = if self.enforce { "deny" } else { "would_deny" };
        let bound = work.join(",");
        let detail = serde_json::json!({"node": self.node, "bound": bound, "op": what,
            "mode": if self.enforce { "enforce" } else { "audit" }});
        let why = format!("{target} runs on {bound}, not {}", self.node);
        iam::record(
            conn,
            &self.by,
            kind,
            target,
            &detail,
            Some(&why),
            crate::remote::epoch(),
        )?;
        if !self.enforce {
            crate::info!("axe: node binding (audit): {why}");
        }
        Ok(!self.enforce)
    }

    /// Whether the caller's node takes new tasks: not while it drains or
    /// after it was removed (`axe node drain`, `axe node rm`).
    pub fn claims(&self, conn: &Connection) -> Result<bool> {
        let Some(id) = dispatcher_of(&self.node) else {
            return Ok(true);
        };
        Ok(state(conn, id)?.is_none_or(|s| s == "active"))
    }

    /// Whether the caller's node runs bot wakes: also while it drains (a
    /// soft drain keeps its bots answering, so they hear of it), not after
    /// it was removed.
    pub fn claims_bots(&self, conn: &Connection) -> Result<bool> {
        let Some(id) = dispatcher_of(&self.node) else {
            return Ok(true);
        };
        Ok(state(conn, id)?.is_none_or(|s| s != "removed"))
    }
}

/// `bot_nodes` (v60, store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §1.1): a bot's
/// owner-approved ordered allowed nodes (`allowed_nodes`), first entry the
/// preferred one (OD-4: no primary node beyond the order). During the
/// transition `bots.node` stays synced to the first entry ([`set_allowed`]);
/// Phase 4 drops it.
pub const BOT_NODES: &str = "
CREATE TABLE IF NOT EXISTS bot_nodes (
 bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
 node TEXT NOT NULL,
 position INTEGER NOT NULL,
 PRIMARY KEY (bot_id, node)
);
";

/// v60: `bot_nodes`, backfilled from `bots.node` (one row, position 0,
/// for every bot on a real node; [`DEFAULT`] and [`UNBOUND`] bots get none
/// and keep reading `bots.node`, [`allowed`]); `tasks.requested_node` and
/// `tasks.pinned_node` (a task with runs is pinned to its owner's node,
/// the one node it could have run on); `services.node` (nullable: none is
/// its owner's first allowed node). Additive: a v59 binary never names
/// them, and [`allowed`] ignores `bot_nodes` rows that disagree with the
/// `bots.node` such a binary writes.
pub fn migrate_allowed(tx: &Transaction) -> Result<()> {
    tx.execute_batch(BOT_NODES)?;
    // Rows a v59 binary left stale (it moved a bot by `bots.node` alone).
    tx.execute(
        "DELETE FROM bot_nodes WHERE bot_id IN (SELECT b.id FROM bots b
           WHERE b.node IS NOT (SELECT n.node FROM bot_nodes n WHERE n.bot_id=b.id
             ORDER BY n.position, n.node LIMIT 1))",
        [],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO bot_nodes(bot_id, node, position)
         SELECT id, node, 0 FROM bots WHERE node NOT IN (?1, ?2)",
        params![DEFAULT, UNBOUND],
    )?;
    for (table, col) in [
        ("tasks", "requested_node"),
        ("tasks", "pinned_node"),
        ("services", "node"),
    ] {
        if !crate::db::has_column(tx, table, col)? {
            tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} TEXT"))?;
            if col == "pinned_node" {
                tx.execute(
                    "UPDATE tasks SET pinned_node=(SELECT b.node FROM bots b
                       WHERE 'bot:' || b.name = tasks.owner AND b.node NOT IN (?1, ?2))
                     WHERE runs > 0 OR EXISTS (SELECT 1 FROM runs r WHERE r.task_id=tasks.id)",
                    params![DEFAULT, UNBOUND],
                )?;
            }
        }
    }
    Ok(())
}

/// Bot `name`'s allowed nodes in order (`bot_nodes`): `[bots.node]` when it
/// has none or the first disagrees with `bots.node` (a [`DEFAULT`] or
/// [`UNBOUND`] bot, or a move written by a binary from before v60);
/// `[UNBOUND]` for a bot that is gone.
pub fn allowed(conn: &Connection, name: &str) -> Result<Vec<String>> {
    let Some((id, node)) = conn
        .query_row("SELECT id, node FROM bots WHERE name=?1", [name], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    else {
        return Ok(vec![UNBOUND.to_string()]);
    };
    let list: Vec<String> = conn
        .prepare("SELECT node FROM bot_nodes WHERE bot_id=?1 ORDER BY position, node")?
        .query_map([id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(reconcile(node, list))
}

/// The transition sync read side: `bot_nodes` holds only while its first
/// entry is `bots.node`.
fn reconcile(node: String, list: Vec<String>) -> Vec<String> {
    if list.first() == Some(&node) {
        list
    } else {
        vec![node]
    }
}

/// Every bot's allowed nodes by bot id ([`allowed`] for a list).
pub fn allowed_all(conn: &Connection) -> Result<std::collections::HashMap<i64, Vec<String>>> {
    let mut out: std::collections::HashMap<i64, Vec<String>> = std::collections::HashMap::new();
    let rows: Vec<(i64, String)> = conn
        .prepare("SELECT bot_id, node FROM bot_nodes ORDER BY bot_id, position, node")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, n) in rows {
        out.entry(id).or_default().push(n);
    }
    let bots: Vec<(i64, String)> = conn
        .prepare("SELECT id, node FROM bots")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(bots
        .into_iter()
        .map(|(id, node)| {
            let list = out.remove(&id).unwrap_or_default();
            (id, reconcile(node, list))
        })
        .collect())
}

/// Sets bot `name`'s allowed nodes to `nodes` in order (each `node:<id>`,
/// no repeats) and syncs `bots.node` to the first; empty unbinds it
/// ([`UNBOUND`]). Returns the old list, or `None` when unchanged.
pub fn set_allowed(tx: &Transaction, name: &str, nodes: &[String]) -> Result<Option<Vec<String>>> {
    let old = allowed(tx, name)?;
    let new: Vec<String> = match nodes {
        [] => vec![UNBOUND.to_string()],
        n => n.to_vec(),
    };
    if old == new {
        return Ok(None);
    }
    for (i, n) in new.iter().enumerate() {
        if new[..i].contains(n) {
            bail!("node {n} given twice");
        }
    }
    let id: i64 = tx.query_row("SELECT id FROM bots WHERE name=?1", [name], |r| r.get(0))?;
    tx.execute("DELETE FROM bot_nodes WHERE bot_id=?1", [id])?;
    if new.len() > 1 || (new[0] != DEFAULT && new[0] != UNBOUND) {
        for (i, n) in new.iter().enumerate() {
            tx.execute(
                "INSERT INTO bot_nodes(bot_id, node, position) VALUES(?1, ?2, ?3)",
                params![id, n, i as i64],
            )?;
        }
    }
    tx.execute("UPDATE bots SET node=?2 WHERE id=?1", params![id, new[0]])?;
    Ok(Some(old))
}

/// Whether work allowed on `nodes` may run on node `caller`.
pub fn runs_on_any(nodes: &[String], caller: &str) -> bool {
    nodes.iter().any(|n| runs_on(n, caller))
}

/// The nodes work owned by `owner` may run on, in order: its bot's
/// allowed nodes ([`allowed`]); [`UNBOUND`] for work no bot owns.
pub fn owner_nodes(conn: &Connection, owner: Option<&str>) -> Result<Vec<String>> {
    match owner.and_then(|o| o.strip_prefix("bot:")) {
        Some(bot) => allowed(conn, bot),
        None => Ok(vec![UNBOUND.to_string()]),
    }
}

/// A task's node fields (v60): the node it was asked to run on before its
/// first run (`--node`) and the node its first run stamped (sticky).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskNodes {
    pub owner: Option<String>,
    pub requested: Option<String>,
    pub pinned: Option<String>,
}

/// Task `task`'s [`TaskNodes`].
pub fn task_fields(conn: &Connection, task: i64) -> Result<TaskNodes> {
    Ok(conn
        .query_row(
            "SELECT owner, requested_node, pinned_node FROM tasks WHERE id=?1",
            [task],
            |r| {
                Ok(TaskNodes {
                    owner: r.get(0)?,
                    requested: r.get(1)?,
                    pinned: r.get(2)?,
                })
            },
        )
        .optional()?
        .unwrap_or_default())
}

/// The nodes task `task` may run on, in order (Stage 1's candidates before
/// any `--on` rule, OD-2): only its pinned node once a run stamped one,
/// else only its requested node, else its owner's allowed nodes; a pinned
/// or requested node its owner no longer allows leaves it nowhere
/// ([`UNBOUND`], G3).
pub fn task_nodes(conn: &Connection, task: i64) -> Result<Vec<String>> {
    let t = task_fields(conn, task)?;
    let allowed = owner_nodes(conn, t.owner.as_deref())?;
    Ok(narrow(&allowed, t.pinned.or(t.requested)))
}

/// `allowed` narrowed to `only` when set: `[only]` if allowed, else
/// [`UNBOUND`].
pub fn narrow(allowed: &[String], only: Option<String>) -> Vec<String> {
    match only {
        None => allowed.to_vec(),
        Some(n) if allowed.contains(&n) || allowed.iter().any(|a| a == DEFAULT) => vec![n],
        Some(_) => vec![UNBOUND.to_string()],
    }
}

/// Stamps task `task`'s pinned node on its first claim (OD-2): `node`
/// unless one is already stamped. Never moves an existing pin.
pub fn pin_task(tx: &Transaction, task: i64, node: &str) -> Result<()> {
    if dispatcher_of(node).is_none() {
        return Ok(());
    }
    tx.execute(
        "UPDATE tasks SET pinned_node=?2 WHERE id=?1 AND pinned_node IS NULL",
        params![task, node],
    )?;
    Ok(())
}

/// A node named for work (`--node`) must be one of the owner's allowed
/// nodes (G3). Returns the stored `node:<id>` form.
pub fn check_allowed(allowed: &[String], node: &str) -> Result<String> {
    let n = parse_placement(node)?;
    if !allowed.contains(&n) {
        return Err(crate::db::Forbidden(format!(
            "node {n} is not one of the owner's allowed nodes ({}); the owner allows it with              `axe bot set <bot> --allow-node {}`",
            allowed.join(", "),
            n.strip_prefix("node:").unwrap_or(&n)
        ))
        .into());
    }
    Ok(n)
}

/// The node bot `name` lives on: its first allowed node ([`allowed`]);
/// [`UNBOUND`] for a bot that is gone (its
/// work runs nowhere until it is given to a bot that exists).
pub fn bot_node(conn: &Connection, name: &str) -> Result<String> {
    Ok(conn
        .query_row("SELECT node FROM bots WHERE name=?1", [name], |r| r.get(0))
        .optional()?
        .unwrap_or_else(|| UNBOUND.to_string()))
}

/// The node work owned by `owner` runs on: its bot's own node. Work no bot
/// owns (`human` history from before task 3390) has no node: [`UNBOUND`].
pub fn owner_node(conn: &Connection, owner: Option<&str>) -> Result<String> {
    match owner.and_then(|o| o.strip_prefix("bot:")) {
        Some(bot) => bot_node(conn, bot),
        None => Ok(UNBOUND.to_string()),
    }
}

/// The node task `task` runs on: its pinned node, else its requested
/// node, else its owner's first allowed node ([`task_nodes`]).
pub fn task_node(conn: &Connection, task: i64) -> Result<String> {
    Ok(task_nodes(conn, task)?
        .into_iter()
        .next()
        .unwrap_or_else(|| UNBOUND.to_string()))
}

/// The node a run or service credential executes on (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §1.3, ST-3 A):
/// a run token's node (`tokens.node`, else its run's node: `bot_runs` for
/// a bot run, `dispatch_runs` for a task run, context `task:<N>`); a
/// service token's service node ([`crate::service::node_of`]). `None` for
/// any other credential (the owner's, a node's, a person's key).
pub fn caller_node(
    conn: &Connection,
    token: Option<i64>,
    kind: Option<&str>,
    run: Option<i64>,
    context: Option<&str>,
) -> Result<Option<String>> {
    if let Some(name) = context.and_then(|c| c.strip_prefix("service:")) {
        if kind == Some(iam::API_KEY) {
            return match crate::service::get(conn, name) {
                Ok(s) => Ok(Some(crate::service::node_of(conn, &s)?)),
                Err(_) => Ok(Some(UNBOUND.to_string())),
            };
        }
    }
    if kind != Some(iam::RUN) {
        return Ok(None);
    }
    if let Some(t) = token {
        let bound: Option<String> = conn
            .query_row("SELECT node FROM tokens WHERE id=?1", [t], |r| r.get(0))
            .optional()?
            .flatten();
        if bound.is_some() {
            return Ok(bound);
        }
    }
    let Some(run) = run else {
        return Ok(None);
    };
    let sql = if context.is_some_and(|c| c.starts_with("task:")) {
        "SELECT dispatcher FROM dispatch_runs WHERE run_id=?1"
    } else {
        "SELECT dispatcher FROM bot_runs WHERE id=?1"
    };
    Ok(conn
        .query_row(sql, [run], |r| r.get::<_, String>(0))
        .optional()?
        .map(|d| of_dispatcher(&d)))
}

/// The node a live API key is bound to (`tokens.node`), if any.
pub fn key_node(conn: &Connection, token: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            &format!(
                "SELECT node FROM tokens WHERE id=?1 AND NOT {}",
                iam::SERVICE_KEY
            ),
            [token],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// Whether node `node` is enrolled: a live API key is bound to it, so only
/// that key speaks for it (an open server no longer may, test 8 of the
/// store doc's §5).
pub fn enrolled(conn: &Connection, node: &str, now: i64) -> Result<bool> {
    Ok(conn.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM tokens WHERE node=?1 AND kind='api_key'
              AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)
              AND NOT {})",
            iam::SERVICE_KEY
        ),
        params![node, now],
        |r| r.get(0),
    )?)
}

/// Records on run `run`'s live token the node it runs on.
pub fn bind_token(tx: &Transaction, run: i64, task: bool, node: &str) -> Result<()> {
    let pattern = if task { "task:%" } else { "" };
    tx.execute(
        "UPDATE tokens SET node=?2 WHERE kind='run' AND run_id=?1 AND revoked_at IS NULL
          AND (CASE WHEN ?3 = '' THEN context_id IS NULL OR context_id NOT LIKE 'task:%'
               ELSE context_id LIKE ?3 END)",
        params![run, node, pattern],
    )?;
    Ok(())
}

/// What a `claim` by `scope`'s node may take: with `enforce`, a named task
/// only when bound to the node (else `None`, recorded), the oldest ready
/// task only among those bound to it. In audit mode the pick is unchanged
/// (a named task's mismatch is recorded here, the oldest's by [`claim`]).
pub fn pick(tx: &Transaction, scope: &Scope, pick: Pick) -> Result<Option<Pick>> {
    if !scope.claims(tx)? {
        return Ok(None);
    }
    match pick {
        Pick::Task(t) => Ok(scope
            .allows(tx, &task_nodes(tx, t)?, &format!("task:{t}"), "claim")?
            .then_some(pick)),
        _ if !scope.enforce => Ok(Some(pick)),
        Pick::Oldest => {
            let mut ready = crate::db::ready_tasks(tx)?;
            ready.sort_by_key(|r| r.id);
            for r in ready {
                if runs_on_any(&task_nodes(tx, r.id)?, &scope.node) {
                    return Ok(Some(Pick::Task(r.id)));
                }
            }
            Ok(None)
        }
    }
}

/// `POST /api/claim` by a node credential: [`crate::db::claim`] of the
/// oldest ready task bound to `scope`'s node ([`pick`]).
pub fn claim(
    conn: &mut Connection,
    actor: &crate::db::Actor,
    by: &str,
    scope: &Scope,
) -> Result<crate::db::Claim> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let result = match pick(&tx, scope, Pick::Oldest)? {
        Some(p) => crate::db::claim_in(&tx, actor, p, by, None)?,
        None => crate::db::Claim::None,
    };
    if let crate::db::Claim::Claimed(t) = &result {
        scope.allows(
            &tx,
            &task_nodes(&tx, t.id)?,
            &format!("task:{}", t.id),
            "claim",
        )?;
        pin_task(&tx, t.id, &scope.node)?;
    }
    tx.commit()?;
    Ok(result)
}

/// Sets bot `name`'s node (the human's, `axe bot set --node`): its only
/// allowed node ([`set_allowed`]). Returns the old first node, or `None`
/// when it was already its only node.
pub fn set_bot(tx: &Transaction, name: &str, node: &str) -> Result<Option<String>> {
    let old = bot_node(tx, name)?;
    let nodes = match node {
        UNBOUND => Vec::new(),
        n => vec![n.to_string()],
    };
    Ok(set_allowed(tx, name, &nodes)?.map(|_| old))
}

/// An enrolled node as `axe node list` and `show` print it (`GET
/// /api/nodes`): its lifecycle state, when it was last seen (its lease's
/// last heartbeat, else its last register) and what is bound to it. The
/// server adds what it knows only in memory (`connected`, `build`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Node {
    /// The node id (`node:<name>` is its principal).
    pub name: String,
    pub state: String,
    pub created_at: String,
    #[serde(default)]
    pub last_seen_at: Option<String>,
    /// Its lease (`dispatcher` row) is live: it heartbeated in the last 60 s.
    #[serde(default)]
    pub leased: bool,
    /// Bots bound to it, not archived.
    #[serde(default)]
    pub bots: Vec<String>,
    /// Archived bots still bound to it.
    #[serde(default)]
    pub archived_bots: Vec<String>,
    /// Task runs and bot runs it holds open.
    #[serde(default)]
    pub live_runs: i64,
    #[serde(default)]
    pub live_bot_runs: i64,
    /// Services it runs: its bots'.
    #[serde(default)]
    pub services: Vec<String>,
    /// Open tunnels bound to it.
    #[serde(default)]
    pub tunnels: i64,
    /// Live API keys bound to it.
    #[serde(default)]
    pub keys: i64,
    /// What it said of itself at its last register (v53): its build
    /// (`version::build()`), protocol level, OS and CPU architecture.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(as = "Option<crate::version::Build>"))]
    pub last_build: Option<serde_json::Value>,
    #[serde(default)]
    pub last_protocol: Option<i64>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
    /// The owner's labels (`gpu`, `lan`): informational.
    #[serde(default)]
    pub labels: Vec<String>,
    /// Its pinned Ed25519 public key (base64url), when it joined with one
    /// (`axe node join`); `None`: a legacy key node.
    #[serde(default)]
    pub pubkey: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    /// The highest reconnect epoch it proved.
    #[serde(default)]
    pub reconnect_epoch: i64,
    #[serde(default)]
    pub removed_at: Option<String>,
    /// Its drain stops its services too (`axe node drain --stop-services`).
    #[serde(default)]
    pub stop_services: bool,
    /// Its speech-to-text model (v56); `None`: the built-in default.
    #[serde(default)]
    pub stt_model: Option<String>,
}

/// A node as the API returns it: its row and what the server holds in
/// memory of it.
#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeDetail"))]
pub struct View {
    #[serde(flatten)]
    pub node: Node,
    /// Its control link is up.
    pub connected: bool,
    pub principal: String,
    /// Its build and protocol level, as it last said them.
    #[cfg_attr(feature = "ts", ts(as = "Option<crate::version::Build>"))]
    pub build: serde_json::Value,
    #[cfg_attr(feature = "ts", ts(as = "Option<i64>"))]
    pub protocol: serde_json::Value,
    /// What it said when it registered with this server run; absent until
    /// then, as the next two are.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(as = "Option<i64>", optional = nullable))]
    pub registered_at: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(as = "Option<String>", optional = nullable))]
    pub host: Option<serde_json::Value>,
    /// The oldest level it is served at: below it, it is paused.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub min_protocol: Option<u32>,
    /// The tcp and shell sessions it takes; null from an older node.
    pub sessions: serde_json::Value,
    /// Its speech-to-text setting and models (`axe stt list --json`).
    pub stt: serde_json::Value,
}

/// The newest lines of a node's daemon log, oldest first.
#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeLogs"))]
pub struct Logs {
    pub node: String,
    pub lines: Vec<String>,
}

/// A code a new node joins with, shown once.
#[derive(Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeJoinCode"))]
pub struct JoinCode {
    pub code: String,
    /// Unix seconds.
    pub expires_at: i64,
    /// The name the node gets, when one was asked for.
    pub name: Option<String>,
    pub server: Option<String>,
    /// What to run on the new computer.
    pub command: String,
}

/// A node's new key, shown once.
#[derive(Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeKey"))]
pub struct NewKey {
    pub node: String,
    pub token: i64,
    pub secret: String,
    /// The keys that stop working after `grace_seconds`.
    pub old_tokens: Vec<i64>,
    pub grace_seconds: i64,
    pub server: Option<String>,
}

/// One bot of a [`Migration`]: whether it can move, and why not.
#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BotMove {
    pub bot: String,
    /// The runtimes its rules name.
    pub runtimes: Vec<String>,
    /// Those the target node lacks.
    pub missing: Vec<String>,
    pub live_run: Option<i64>,
    /// Its services that the node it leaves may still run, as that node is
    /// not connected: each could run twice after the move.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub may_still_run: Vec<String>,
    pub ok: bool,
    pub problems: Vec<String>,
}

/// What moving a node's bots to another would do, or did.
#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeMigration"))]
pub struct Migration {
    pub from: String,
    pub to: String,
    pub dry_run: bool,
    pub bots: Vec<BotMove>,
    /// Empty on a dry run.
    pub moved: Vec<String>,
}

/// Node `name`'s lifecycle state; `None` for a node never enrolled.
pub fn state(conn: &Connection, name: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT state FROM nodes WHERE name=?1", [name], |r| {
            r.get(0)
        })
        .optional()?)
}

/// A node name as `axe node add` takes it: a node id or `node:<id>`, not
/// `default` or `none`. Returns the bare id.
pub fn name(node: &str) -> Result<String> {
    let p = parse(node)?;
    if p == DEFAULT {
        bail!("default is no node of its own: name the node");
    }
    Ok(p["node:".len()..].to_string())
}

fn ts(epoch: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(epoch)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default()
}

/// Every node ever enrolled (`removed` ones with `all`), oldest first.
pub fn list(conn: &Connection, all: bool) -> Result<Vec<Node>> {
    let names: Vec<String> = conn
        .prepare("SELECT name FROM nodes WHERE ?1 OR state!='removed' ORDER BY created_at, name")?
        .query_map([all], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let bots = placements(conn)?;
    let mut out = Vec::with_capacity(names.len());
    for n in names {
        out.push(view(conn, &n, &bots)?);
    }
    Ok(out)
}

/// Node `name` ([`list`]'s row), or an error naming it.
pub fn get(conn: &Connection, name: &str) -> Result<Node> {
    if state(conn, name)?.is_none() {
        bail!("node {name} not found");
    }
    view(conn, name, &placements(conn)?)
}

/// A bot as the node list needs it: its name, whether it is archived and
/// its allowed nodes ([`allowed`]).
struct Placement {
    name: String,
    archived: bool,
    nodes: Vec<String>,
}

/// Every bot's [`Placement`], oldest first: not [`crate::bot::list`], which
/// also reads each bot's runs, wakes and settings.
fn placements(conn: &Connection) -> Result<Vec<Placement>> {
    let mut nodes = allowed_all(conn)?;
    let rows: Vec<(i64, String, bool)> = conn
        .prepare(
            "SELECT b.id, b.name, COALESCE((SELECT e.kind='archive' FROM bot_events e
              WHERE e.bot_id=b.id AND e.kind IN ('archive','unarchive')
              ORDER BY e.id DESC LIMIT 1), 0) FROM bots b ORDER BY b.id",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows
        .into_iter()
        .map(|(id, name, archived)| Placement {
            name,
            archived,
            nodes: nodes.remove(&id).unwrap_or_default(),
        })
        .collect())
}

fn view(conn: &Connection, name: &str, bots: &[Placement]) -> Result<Node> {
    let (state, created_at, seen): (String, String, Option<String>) = conn.query_row(
        "SELECT state, created_at, last_seen_at FROM nodes WHERE name=?1",
        [name],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let meta = meta(conn, name)?;
    let now = crate::remote::epoch();
    let lease = crate::remote::held(conn, name)?.map(|(_, expires)| expires);
    // The lease runs 60 s from the last heartbeat (`remote::heartbeat`).
    let last_seen_at = match lease {
        Some(e) => Some(ts(e - 60)).max(seen),
        None => seen,
    };
    let principal = of_dispatcher(name);
    let mut bound = Vec::new();
    let mut archived = Vec::new();
    for b in bots.iter().filter(|b| b.nodes.contains(&principal)) {
        if b.archived {
            archived.push(b.name.clone());
        } else {
            bound.push(b.name.clone());
        }
    }
    let services: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT s.name FROM services s JOIN bots b ON s.owner = 'bot:' || b.name
              WHERE COALESCE(s.node, b.node)=?1 ORDER BY s.name",
        )?;
        let rows = stmt.query_map([&principal], |r| r.get(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let count = |sql: &str, v: &str| -> Result<i64> { Ok(conn.query_row(sql, [v], |r| r.get(0))?) };
    Ok(Node {
        name: name.to_string(),
        state,
        created_at,
        last_seen_at,
        leased: lease.is_some_and(|e| e > now),
        bots: bound,
        archived_bots: archived,
        // An open run keeps its work's lease (`lease::settle_task`) or its
        // context's run slot (`bot::OPEN_RUNS`): read from those, not from
        // every run there ever was.
        live_runs: count(
            "SELECT COUNT(*) FROM work_leases l CROSS JOIN runs r ON r.task_id=CAST(l.work_id AS INTEGER)
              CROSS JOIN dispatch_runs d ON d.run_id=r.id
              WHERE l.node_id=?1 AND l.work_kind='task' AND r.ended_at IS NULL
                AND d.dispatcher=l.node_id",
            name,
        )?,
        live_bot_runs: count(
            "SELECT COUNT(*) FROM bot_contexts x CROSS JOIN bot_runs r ON r.id=x.live_run_id
              WHERE r.ended_at IS NULL AND r.dispatcher=?1",
            name,
        )?,
        services,
        tunnels: count(
            "SELECT COUNT(*) FROM tunnels WHERE state='open' AND node=?1",
            name,
        )?,
        keys: conn.query_row(
            &format!(
                "SELECT COUNT(*) FROM tokens WHERE node=?1 AND kind='api_key' AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at > ?2) AND NOT {}",
                iam::SERVICE_KEY
            ),
            params![principal, now],
            |r| r.get(0),
        )?,
        last_build: meta
            .build
            .as_deref()
            .and_then(|b| serde_json::from_str(b).ok()),
        last_protocol: meta.protocol,
        os: meta.os,
        arch: meta.arch,
        labels: meta.labels,
        pubkey: meta.pubkey,
        machine_id: meta.machine_id,
        reconnect_epoch: meta.reconnect_epoch,
        removed_at: meta.removed_at,
        stop_services: meta.stop_services,
        stt_model: stt_model(conn, name)?,
    })
}

/// A node's v53 columns.
#[derive(Debug, Clone, Default)]
pub struct Meta {
    /// `version::build()` as JSON text.
    pub build: Option<String>,
    pub protocol: Option<i64>,
    pub os: Option<String>,
    pub arch: Option<String>,
    pub labels: Vec<String>,
    pub pubkey: Option<String>,
    pub machine_id: Option<String>,
    pub reconnect_epoch: i64,
    pub removed_at: Option<String>,
    pub stop_services: bool,
}

/// Node `name`'s v53 columns.
pub fn meta(conn: &Connection, name: &str) -> Result<Meta> {
    Ok(conn.query_row(
        "SELECT last_build, last_protocol, os, arch, labels, pubkey, machine_id,
          reconnect_epoch, removed_at, drain_stop_services FROM nodes WHERE name=?1",
        [name],
        |r| {
            let labels: String = r.get(4)?;
            Ok(Meta {
                build: r.get(0)?,
                protocol: r.get(1)?,
                os: r.get(2)?,
                arch: r.get(3)?,
                labels: serde_json::from_str(&labels).unwrap_or_default(),
                pubkey: r.get(5)?,
                machine_id: r.get(6)?,
                reconnect_epoch: r.get(7)?,
                removed_at: r.get(8)?,
                stop_services: r.get(9)?,
            })
        },
    )?)
}

/// What a node says of itself at register, kept on its row so it outlives
/// a server restart (`axe node list`).
#[derive(Debug, Clone, Default)]
pub struct Said {
    pub build: Option<serde_json::Value>,
    pub protocol: Option<i64>,
    pub os: Option<String>,
    pub arch: Option<String>,
}

/// Records what node `id` said at register ([`Said`]); fields it did not
/// send keep their stored value.
pub fn record_said(conn: &Connection, id: &str, said: &Said) -> Result<()> {
    let short = |v: &Option<String>| v.as_deref().map(|s| s.chars().take(40).collect::<String>());
    conn.execute(
        "UPDATE nodes SET last_build=COALESCE(?2, last_build), last_protocol=COALESCE(?3, last_protocol),
          os=COALESCE(?4, os), arch=COALESCE(?5, arch) WHERE name=?1",
        params![
            id,
            said.build
                .as_ref()
                .filter(|b| !b.is_null())
                .map(|b| b.to_string()),
            said.protocol,
            short(&said.os),
            short(&said.arch)
        ],
    )?;
    Ok(())
}

/// The drain a node is told of (register, admission replies and every
/// control-socket query): whether it drains and whether services stop too.
pub fn drain_of(conn: &Connection, id: &str) -> Result<serde_json::Value> {
    let row: Option<(String, bool)> = conn
        .query_row(
            "SELECT state, drain_stop_services FROM nodes WHERE name=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(match row {
        Some((s, stop)) if s == "draining" => {
            serde_json::json!({"draining": true, "stop_services": stop})
        }
        _ => serde_json::json!({"draining": false, "stop_services": false}),
    })
}

/// Node `id` registered: enrolls a node first seen (one started before
/// `axe node add`, or on an open server) as `active` and stamps when it
/// was seen. Refused for a removed node: its id is retired until `axe
/// node add` enrolls it again. While it is the only node, the bots added
/// before any node was known ([`DEFAULT`]) are bound to it.
pub fn registered(tx: &Transaction, id: &str) -> Result<()> {
    if state(tx, id)?.as_deref() == Some("removed") {
        bail!("node {id} was removed (axe node rm); `axe node add {id}` enrolls it again");
    }
    tx.execute(
        "INSERT INTO nodes(name, state, created_at, last_seen_at) VALUES(?1, 'active', ?2, ?2)
         ON CONFLICT(name) DO UPDATE SET last_seen_at=?2",
        params![id, crate::db::now()],
    )?;
    if placed(tx)? == [id] {
        let node = of_dispatcher(id);
        place_unplaced(tx, &node)?;
        // Their services were stamped with the same placeholder (v62).
        tx.execute(
            "UPDATE services SET node=?2 WHERE node=?1",
            params![DEFAULT, node],
        )?;
    }
    Ok(())
}

/// The nodes a bot may live on: every enrolled node not removed, by name.
pub fn placed(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT name FROM nodes WHERE state != 'removed' ORDER BY name")?;
    let names = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(names)
}

/// The bots still on [`DEFAULT`], by name.
fn unplaced(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT name FROM bots WHERE node=?1 ORDER BY name")?;
    let names = stmt
        .query_map([DEFAULT], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(names)
}

/// Binds every bot on [`DEFAULT`] to `node`; returns their names.
fn place_unplaced(tx: &Transaction, node: &str) -> Result<Vec<String>> {
    let names = unplaced(tx)?;
    tx.execute(
        "UPDATE bots SET node=?2 WHERE node=?1",
        params![DEFAULT, node],
    )?;
    for n in &names {
        crate::info!("axe: bot {n} now lives on {node}, the only node");
    }
    Ok(names)
}

/// The node a new bot lives on (`axe bot add [--node ID]`, `POST
/// /api/bots`): the node named (an active enrolled one), else the only
/// enrolled node. With several, one must be named; with none yet (a fresh
/// install whose node has not registered), [`DEFAULT`] until the first node
/// registers ([`registered`]).
pub fn place(conn: &Connection, named: Option<&str>) -> Result<String> {
    if let Some(n) = named.map(str::trim).filter(|n| !n.is_empty()) {
        let node = parse_placement(n)?;
        check_target(conn, &node)?;
        return Ok(node);
    }
    match placed(conn)?.as_slice() {
        [] => Ok(DEFAULT.to_string()),
        [only] => {
            let node = of_dispatcher(only);
            check_target(conn, &node)?;
            Ok(node)
        }
        many => bail!(
            "this server has {} nodes ({}): name the one the bot lives on with --node ID \
             (`\"node\"` on POST /api/bots)",
            many.len(),
            many.join(", ")
        ),
    }
}

/// [`parse`] of a node a bot is bound to by name (`--node`): a node id;
/// `default` is no node a bot lives on.
pub fn parse_placement(node: &str) -> Result<String> {
    let parsed = parse(node)?;
    if parsed == DEFAULT {
        bail!("a bot lives on one node: name a node id from `axe node list`, not default");
    }
    Ok(parsed)
}

/// v51 (task 3574): every bot lives on a node. Bots on [`DEFAULT`] go to
/// the only enrolled node; with several the upgrade stops and names them
/// (the owner binds them with the release before, `axe bot set NAME --node
/// ID`); with none they stay until the first node registers. Then `bots`
/// loses the column default, so a bot is never placed by omission. The
/// caller turns foreign keys off.
pub fn migrate_place_bots(tx: &Transaction) -> Result<()> {
    let bots = unplaced(tx)?;
    if !bots.is_empty() {
        match placed(tx)?.as_slice() {
            [] => {}
            [only] => {
                place_unplaced(tx, &of_dispatcher(only))?;
            }
            many => bail!(
                "schema 51: bots {} live on no node and this server has {} nodes ({}), so \
                 axe cannot tell where they live. With the axe release you ran before, bind \
                 each one: `axe bot set NAME --node ID --why \"bind before upgrade\"` (ids from \
                 `axe node list`), then start this release again. The database is unchanged.",
                bots.join(", "),
                many.len(),
                many.join(", ")
            ),
        }
    }
    let default: Option<String> = tx.query_row(
        "SELECT dflt_value FROM pragma_table_info('bots') WHERE name='node'",
        [],
        |r| r.get(0),
    )?;
    if default.is_some() {
        crate::db::rebuild_table(tx, crate::bot::SCHEMA, "bots")?;
    }
    Ok(())
}

/// Enrolls node `name` as `active` unless it is enrolled already (a key
/// minted for it with `POST /api/tokens`). Refused for a removed node.
pub fn enroll(conn: &Connection, name: &str) -> Result<()> {
    if state(conn, name)?.as_deref() == Some("removed") {
        bail!("node {name} was removed; `axe node add {name}` enrolls it again");
    }
    conn.execute(
        "INSERT OR IGNORE INTO nodes(name, state, created_at) VALUES(?1, 'active', ?2)",
        params![name, crate::db::now()],
    )?;
    Ok(())
}

/// Enrolls node `name` (`axe node add`): a new or removed node becomes
/// `active`; an enrolled one is refused (its key: `axe node rotate-key`).
/// The caller mints its key ([`mint_key`]).
pub fn add(tx: &Transaction, name: &str) -> Result<()> {
    match state(tx, name)?.as_deref() {
        None => {
            tx.execute(
                "INSERT INTO nodes(name, state, created_at) VALUES(?1, 'active', ?2)",
                params![name, crate::db::now()],
            )?;
        }
        Some("removed") => {
            tx.execute(
                "UPDATE nodes SET state='active', removed_at=NULL WHERE name=?1",
                [name],
            )?;
        }
        Some(s) => bail!(
            "node {name} is already enrolled ({s}); `axe node rotate-key {name}` gives it a new key"
        ),
    }
    Ok(())
}

/// The label of a key `axe node add` and `rotate-key` mint.
pub const KEY_LABEL: &str = "node key";

/// Mints an API key for node `name` (`node:<name>`, `roles/node.default`,
/// bound to it: `tokens.node`). Returns its secret, shown once.
pub fn mint_key(tx: &Transaction, name: &str, by: &iam::By, now: i64) -> Result<(i64, String)> {
    let principal = of_dispatcher(name);
    let (t, secret) = iam::mint(
        tx,
        &iam::NewToken {
            principal: principal.clone(),
            kind: iam::API_KEY.into(),
            label: Some(KEY_LABEL.into()),
            node: Some(principal),
            ..Default::default()
        },
        by,
        now,
    )?;
    Ok((t.id, secret))
}

/// Node `name`'s live keys but `keep`: (id, expires_at).
pub fn keys(conn: &Connection, name: &str, now: i64) -> Result<Vec<i64>> {
    Ok(conn
        .prepare(&format!(
            "SELECT id FROM tokens WHERE node=?1 AND kind='api_key' AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?2) AND NOT {} ORDER BY id",
            iam::SERVICE_KEY
        ))?
        .query_map(params![of_dispatcher(name), now], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

/// `axe node rotate-key`: a new key for node `name`; its older keys expire
/// `grace` seconds from `now` (revoked at once with 0), so the node keeps
/// working until it restarts with the new one. Returns the new key's id and
/// secret and the old keys' ids.
pub fn rotate_key(
    tx: &Transaction,
    name: &str,
    grace: i64,
    by: &iam::By,
    now: i64,
) -> Result<(i64, String, Vec<i64>)> {
    match state(tx, name)?.as_deref() {
        None => bail!("node {name} not found"),
        Some("removed") => bail!("node {name} was removed; `axe node add {name}` enrolls it again"),
        Some(_) => {}
    }
    let old = keys(tx, name, now)?;
    let (id, secret) = mint_key(tx, name, by, now)?;
    for k in &old {
        if grace <= 0 {
            iam::revoke(tx, *k, by, Some("node key rotated"), now)?;
        } else {
            tx.execute(
                "UPDATE tokens SET expires_at=?2 WHERE id=?1
                  AND (expires_at IS NULL OR expires_at > ?2)",
                params![k, now + grace],
            )?;
            iam::record(
                tx,
                by,
                "token_expire",
                &format!("token:{k}"),
                &serde_json::json!({"node": of_dispatcher(name), "grace_seconds": grace}),
                Some("node key rotated"),
                now,
            )?;
        }
    }
    Ok((id, secret, old))
}

/// `axe node drain` (`draining`) and `undrain` (`active`): a draining node
/// claims no new task and runs no scheduled service; its live runs finish,
/// its bots keep answering and its long-running services and tunnels stay
/// up, unless `stop_services` (decision A of store doc
/// harvis/docs/decisions/axe-multi-node-ux.md). The node hears of it on its
/// control socket (`drain_of`).
pub fn set_state(tx: &Transaction, name: &str, to: &str, stop_services: bool) -> Result<String> {
    let Some(from) = state(tx, name)? else {
        bail!("node {name} not found");
    };
    if from == "removed" {
        bail!("node {name} was removed; `axe node add {name}` enrolls it again");
    }
    if !matches!(to, "active" | "draining") {
        bail!("a node is drained or made active here, not {to}");
    }
    tx.execute(
        "UPDATE nodes SET state=?2, drain_stop_services=?3 WHERE name=?1",
        params![name, to, to == "draining" && stop_services],
    )?;
    Ok(from)
}

/// The most labels a node keeps.
pub const LABELS_MAX: usize = 32;

/// A node label: `KEY` or `KEY=VALUE` (`gpu`, `gpu=a100`, `lan=office`);
/// the key is lowercase letters, digits, `-`, `_`, `.` (up to 32), the
/// value any 1-64 characters but whitespace and `,`.
pub fn check_label(label: &str) -> Result<()> {
    let (key, value) = match label.split_once('=') {
        Some((k, v)) => (k, Some(v)),
        None => (label, None),
    };
    let key_ok = !key.is_empty()
        && key.len() <= 32
        && key
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.'));
    let value_ok = value.is_none_or(|v| {
        !v.is_empty()
            && v.chars().count() <= 64
            && !v.chars().any(|c| c.is_whitespace() || c == ',')
    });
    if !key_ok || !value_ok {
        bail!(
            "invalid node label {label:?}: KEY or KEY=VALUE (key: lowercase letters, digits, -, _, .; value: no spaces or commas)"
        );
    }
    Ok(())
}

/// Sets node `name`'s labels (informational: placement stays the owner's,
/// decision F of store doc harvis/docs/decisions/axe-multi-node-ux.md):
/// each of `add` replaces a label with the same key; each of `remove` (a
/// key, or a whole `KEY=VALUE`) drops it. Returns the labels after.
pub fn set_labels(
    tx: &Transaction,
    name: &str,
    add: &[String],
    remove: &[String],
) -> Result<Vec<String>> {
    match state(tx, name)?.as_deref() {
        None => bail!("node {name} not found"),
        Some("removed") => bail!("node {name} was removed"),
        Some(_) => {}
    }
    let key = |l: &str| l.split_once('=').map_or(l, |(k, _)| k).to_string();
    let mut labels = meta(tx, name)?.labels;
    for r in remove {
        let k = key(r.trim());
        labels.retain(|l| key(l) != k);
    }
    for a in add {
        let a = a.trim();
        check_label(a)?;
        let k = key(a);
        labels.retain(|l| key(l) != k);
        labels.push(a.to_string());
    }
    if labels.len() > LABELS_MAX {
        bail!("a node keeps at most {LABELS_MAX} labels");
    }
    tx.execute(
        "UPDATE nodes SET labels=?2 WHERE name=?1",
        params![name, serde_json::to_string(&labels)?],
    )?;
    Ok(labels)
}

/// Whether bot `bot` may move to node `to` (`axe bot set --node`):
/// [`DEFAULT`], or an enrolled `active` node.
pub fn check_target(conn: &Connection, to: &str) -> Result<()> {
    let Some(id) = dispatcher_of(to) else {
        return Ok(());
    };
    match state(conn, id)?.as_deref() {
        Some("active") => Ok(()),
        Some(s) => bail!("node {id} is {s}: a bot moves only to an active node"),
        None => bail!(
            "no node {id}: enroll it first (axe node add {id}) or name one from axe node list"
        ),
    }
}

/// Why node `name` cannot be removed cleanly: bots still bound to it (not
/// archived) or runs and claims it holds open. `None`: it can.
pub fn remove_blockers(conn: &Connection, name: &str) -> Result<Option<String>> {
    let n = get(conn, name)?;
    // A bot allowed on other nodes too loses only this one ([`remove`]).
    let principal = of_dispatcher(name);
    let only: Vec<String> = crate::bot::list(conn)?
        .into_iter()
        .filter(|b| !b.archived && b.allowed_nodes() == [principal.clone()])
        .map(|b| b.name)
        .collect();
    if !only.is_empty() {
        return Ok(Some(format!(
            "bots still live on node {name}: {}; move them (`axe bot set <bot> --node <other>`) or archive them first, or pass --force",
            only.join(", ")
        )));
    }
    let _ = n;
    if crate::remote::unresolved(conn, name)? {
        return Ok(Some(format!(
            "node {name} holds open runs or claims; `axe node reconcile {name} --note \"...\"` resolves them first, or pass --force"
        )));
    }
    Ok(None)
}

/// What [`remove`] did.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeRemoved"))]
pub struct Removed {
    pub name: String,
    pub revoked_keys: Vec<i64>,
    pub closed_tunnels: usize,
    /// Bots paused and unbound (`--force`).
    pub paused_bots: Vec<String>,
    /// Archived bots unbound.
    pub unbound_bots: Vec<String>,
    pub reconciled: bool,
}

/// A removed node, and the open forms closed with it.
#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeRemoval"))]
pub struct Removal {
    #[serde(flatten)]
    pub removed: Removed,
    pub closed_forms: Vec<String>,
}

/// `axe node rm`: revokes node `name`'s keys, closes its tunnels, clears
/// its lease and marks it `removed`; no other node gets its services until it
/// stopped them ([`crate::lease::leave_services`]); archived bots bound to it are
/// unbound ([`UNBOUND`]). Refused while [`remove_blockers`] finds any,
/// unless `force` (a dead or compromised host): its open runs are
/// reconciled (tasks escalated, `runtime`), and every bot bound to it is
/// paused, unbound and loses its session.
pub fn remove(
    conn: &mut Connection,
    name: &str,
    force: bool,
    note: &str,
    by: &iam::By,
) -> Result<Removed> {
    let now = crate::remote::epoch();
    if state(conn, name)?.as_deref() == Some("removed") {
        bail!("node {name} is already removed");
    }
    if !force {
        if let Some(why) = remove_blockers(conn, name)? {
            bail!("{why}");
        }
    }
    let actor = crate::db::Actor::new(&by.actor);
    let mut out = Removed {
        name: name.to_string(),
        ..Default::default()
    };
    if force && crate::remote::unresolved(conn, name)? {
        crate::remote::reconcile_node(conn, name, &format!("node {name} force-removed: {note}"))?;
        out.reconciled = true;
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let principal = of_dispatcher(name);
    let mut bound: Vec<(String, bool)> = Vec::new();
    for b in crate::bot::list(&tx)?
        .into_iter()
        .filter(|b| b.allows(&principal))
    {
        let rest: Vec<String> = b
            .allowed_nodes()
            .into_iter()
            .filter(|n| *n != principal)
            .collect();
        if rest.is_empty() {
            bound.push((b.name, b.archived));
        } else if let Some(old) = set_allowed(&tx, &b.name, &rest)? {
            crate::service::follow_nodes(&tx, &actor, &b.name, &old, &rest, false)?;
            // Its other allowed nodes keep it running (G3: never outside them).
            crate::bot::event(
                &tx,
                b.id,
                &actor,
                "node",
                &serde_json::json!({"why": format!("node {name} removed: {note}"),
                    "from": old, "to": rest,
                    "change": format!("{} -> {}", old.join(","), rest.join(","))})
                .to_string(),
            )?;
        }
    }
    for (bot, archived) in bound {
        let why = format!("node {name} removed: {note}");
        crate::bot::unbind(&tx, &actor, &bot, !archived, &why)?;
        if archived {
            out.unbound_bots.push(bot);
        } else {
            out.paused_bots.push(bot);
        }
    }
    for k in keys(&tx, name, now)? {
        iam::revoke(&tx, k, by, Some(&format!("node {name} removed")), now)?;
        out.revoked_keys.push(k);
    }
    // Service API tokens minted on it (S3). Its services may still run there.
    iam::revoke_services_on(&tx, &principal, now)?;
    crate::lease::leave_services(&tx, name)?;
    out.closed_tunnels =
        crate::tunnel::close_on_node(&tx, &actor, name, &format!("node {name} removed"))?;
    tx.execute("DELETE FROM dispatcher WHERE id=?1", [name])?;
    // Its pinned identity goes with it: re-enrolled, it joins anew.
    tx.execute(
        "UPDATE nodes SET state='removed', removed_at=?2, pubkey=NULL, machine_id=NULL,
          drain_stop_services=0 WHERE name=?1",
        params![name, crate::db::now()],
    )?;
    tx.commit()?;
    Ok(out)
}
