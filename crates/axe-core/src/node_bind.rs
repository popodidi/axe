//! Node binding (store doc harvis/docs/decisions/axe-principal-isolation.md
//! §3.3, rollout step 5): each bot lives on one node (`bots.node`), work
//! runs on its owner bot's node, and a node's API key names the node it is
//! (`tokens.node`). Node ids are principals: `node:<dispatcher id>`, or
//! [`DEFAULT`] for work any node runs (human-owned work, and bots no one
//! has bound yet). Step 6 adds the `nodes` table and multi-node routing.

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::db::Pick;
use crate::iam;

/// The node work goes to when it names none: any node runs it.
pub const DEFAULT: &str = iam::NODE_DEFAULT;

/// The node principal of dispatcher `id`.
pub fn of_dispatcher(id: &str) -> String {
    format!("node:{id}")
}

/// A node as `axe bot set --node` takes it: `default`, a dispatcher id or
/// `node:<id>`; returns the stored `node:<id>` form.
pub fn parse(node: &str) -> Result<String> {
    let node = node.trim();
    let id = node.strip_prefix("node:").unwrap_or(node);
    if id.is_empty()
        || id.len() > 100
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        bail!("invalid node {node:?}: want default, a node id or node:<id>");
    }
    Ok(format!("node:{id}"))
}

/// Whether work bound to `work` may run on node `caller`.
pub fn runs_on(work: &str, caller: &str) -> bool {
    work == DEFAULT || work == caller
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
    /// The scope of a caller with no bound key (the legacy token, tests):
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
    pub fn allows(&self, conn: &Connection, work: &str, target: &str, what: &str) -> Result<bool> {
        if runs_on(work, &self.node) {
            return Ok(true);
        }
        let kind = if self.enforce { "deny" } else { "would_deny" };
        let detail = serde_json::json!({"node": self.node, "bound": work, "op": what,
            "mode": if self.enforce { "enforce" } else { "audit" }});
        let why = format!("{target} runs on {work}, not {}", self.node);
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

    /// Whether the caller sees work bound to `work` in a list (`ready`):
    /// a list records nothing, the claim that follows does.
    pub fn lists(&self, work: &str) -> bool {
        !self.enforce || runs_on(work, &self.node)
    }
}

/// The node bot `name` lives on; [`DEFAULT`] for a bot that is gone.
pub fn bot_node(conn: &Connection, name: &str) -> Result<String> {
    Ok(conn
        .query_row("SELECT node FROM bots WHERE name=?1", [name], |r| r.get(0))
        .optional()?
        .unwrap_or_else(|| DEFAULT.to_string()))
}

/// The node work owned by `owner` runs on: a bot's own node, else
/// [`DEFAULT`] (human-owned and unowned work).
pub fn owner_node(conn: &Connection, owner: Option<&str>) -> Result<String> {
    match owner.and_then(|o| o.strip_prefix("bot:")) {
        Some(bot) => bot_node(conn, bot),
        None => Ok(DEFAULT.to_string()),
    }
}

/// The node task `task` runs on (its owner's, [`owner_node`]).
pub fn task_node(conn: &Connection, task: i64) -> Result<String> {
    let owner: Option<String> = conn
        .query_row("SELECT owner FROM tasks WHERE id=?1", [task], |r| r.get(0))
        .optional()?
        .flatten();
    owner_node(conn, owner.as_deref())
}

/// The node a live API key is bound to (`tokens.node`), if any.
pub fn key_node(conn: &Connection, token: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT node FROM tokens WHERE id=?1", [token], |r| r.get(0))
        .optional()?
        .flatten())
}

/// Whether node `node` is enrolled: a live API key is bound to it, so only
/// that key speaks for it (the legacy token and an open server no longer
/// may, test 8 of the store doc's §5).
pub fn enrolled(conn: &Connection, node: &str, now: i64) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM tokens WHERE node=?1 AND kind='api_key'
          AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2))",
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
/// (the claim records a mismatch).
pub fn pick(tx: &Transaction, scope: &Scope, pick: Pick) -> Result<Option<Pick>> {
    if !scope.enforce {
        return Ok(Some(pick));
    }
    match pick {
        Pick::Task(t) => Ok(scope
            .allows(tx, &task_node(tx, t)?, &format!("task:{t}"), "claim")?
            .then_some(pick)),
        // The oldest ready task of an eligible owner is that owner's head.
        Pick::Oldest => {
            let mut oldest = None;
            for r in crate::db::ready_heads(tx)? {
                if runs_on(&owner_node(tx, r.owner.as_deref())?, &scope.node)
                    && oldest.is_none_or(|o| r.id < o)
                {
                    oldest = Some(r.id);
                }
            }
            Ok(oldest.map(Pick::Task))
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
            &task_node(&tx, t.id)?,
            &format!("task:{}", t.id),
            "claim",
        )?;
    }
    tx.commit()?;
    Ok(result)
}

/// Sets bot `name`'s node (the human's, `axe bot set --node`). Returns
/// the old node, or `None` when it was already there.
pub fn set_bot(tx: &Transaction, name: &str, node: &str) -> Result<Option<String>> {
    let old = bot_node(tx, name)?;
    if old == node {
        return Ok(None);
    }
    tx.execute("UPDATE bots SET node=?2 WHERE name=?1", params![name, node])?;
    Ok(Some(old))
}

/// v45: `bots.node` (backfilled to the node holding the dispatcher lease,
/// the one node every bot ran on before; [`DEFAULT`] with none) and
/// `tokens.node`. Runs before the v35 rebuild, which copies the current
/// `bots` columns (`bot::SCHEMA` declares the column).
pub fn migrate_bots(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bots') WHERE name='node')",
        [],
        |r| r.get(0),
    )?;
    if has {
        return Ok(());
    }
    tx.execute_batch(&format!(
        "ALTER TABLE bots ADD COLUMN node TEXT NOT NULL DEFAULT '{DEFAULT}'"
    ))?;
    let lease: Option<String> = tx
        .query_row("SELECT id FROM dispatcher LIMIT 1", [], |r| r.get(0))
        .optional()?;
    if let Some(id) = lease {
        tx.execute("UPDATE bots SET node=?1", [of_dispatcher(&id)])?;
    }
    Ok(())
}

/// v45: `tokens.node` and its index, after `iam::SCHEMA` (which declares
/// the column for a new database).
pub fn migrate_tokens(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tokens') WHERE name='node')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE tokens ADD COLUMN node TEXT")?;
    }
    // [`enrolled`] runs on every node request.
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS tokens_node ON tokens(node) WHERE node IS NOT NULL",
    )?;
    Ok(())
}
