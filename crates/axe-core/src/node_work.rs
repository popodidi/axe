//! The work a node credential stands for: the bots allowed on its node, the
//! tasks they own and the runs the node holds. Outside the node protocol
//! (`remote.rs`, `node_bind.rs`) a node reads only what belongs to it
//! (`crates/axe-service/src/node_access.rs`). The node comes from the
//! credential, never from a request.
use std::collections::BTreeSet;

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};

use crate::node_bind::{self, DEFAULT, UNBOUND};

/// The node or nodes one node credential speaks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeWork {
    /// The node its key is bound to. `None`: a key bound to no node (`axe
    /// mono`'s), which speaks for every node without a key of its own
    /// ([`node_bind::enrolled`]).
    node: Option<String>,
}

impl NodeWork {
    /// The work of node `node` (`node:<id>`).
    pub fn of(node: &str) -> NodeWork {
        NodeWork {
            node: Some(node.to_string()),
        }
    }

    /// The work of the node API key row `token` speaks for.
    pub fn of_key(conn: &Connection, token: Option<i64>) -> Result<NodeWork> {
        Ok(NodeWork {
            node: match token {
                Some(t) => node_bind::key_node(conn, t)?,
                None => None,
            },
        })
    }

    /// Whether the credential speaks for `node`.
    pub fn is(&self, conn: &Connection, node: &str) -> Result<bool> {
        match &self.node {
            Some(n) => Ok(n == node),
            None => {
                Ok(node != UNBOUND && !node_bind::enrolled(conn, node, crate::remote::epoch())?)
            }
        }
    }

    fn any(&self, conn: &Connection, nodes: &[String]) -> Result<bool> {
        for n in nodes {
            if n == DEFAULT || self.is(conn, n)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether bot `name` is the node's: allowed there, or with a run the
    /// node still holds (the bot was moved while it ran).
    pub fn bot(&self, conn: &Connection, name: &str) -> Result<bool> {
        if self.any(conn, &node_bind::allowed(conn, name)?)? {
            return Ok(true);
        }
        let runs = "SELECT DISTINCT r.dispatcher FROM bot_runs r JOIN bots b ON b.id=r.bot_id
                     WHERE b.name=?1 AND r.ended_at IS NULL";
        self.any_dispatcher(conn, runs, params![name])
    }

    /// Whether the credential speaks for a dispatcher `sql` returns.
    fn any_dispatcher(
        &self,
        conn: &Connection,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> Result<bool> {
        let ids: Vec<Option<String>> = conn
            .prepare_cached(sql)?
            .query_map(args, |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for id in ids.into_iter().flatten() {
            if self.is(conn, &node_bind::of_dispatcher(&id))? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether task `id` is the node's: its owner bot is allowed there, or
    /// the node ran or holds it (its run folder and logs are on that host,
    /// also after the bot moved away).
    pub fn task(&self, conn: &Connection, id: i64) -> Result<bool> {
        let t = node_bind::task_fields(conn, id)?;
        if self.any(conn, &node_bind::owner_nodes(conn, t.owner.as_deref())?)? {
            return Ok(true);
        }
        if let Some(n) = &t.pinned {
            if self.is(conn, n)? {
                return Ok(true);
            }
        }
        let held = "SELECT d.dispatcher FROM runs r JOIN dispatch_runs d ON d.run_id=r.id
                     WHERE r.task_id=?1
                    UNION SELECT c.dispatcher FROM tasks t JOIN dispatch_claims c
                     ON c.claim=t.claimed_by WHERE t.id=?1";
        self.any_dispatcher(conn, held, params![id])
    }

    /// Whether the node's housekeeping may ask where task `id` stands: one of
    /// its own ([`NodeWork::task`]), or one no bot owns (history from before
    /// every task had one), whose old run folder any host may hold.
    pub fn task_state(&self, conn: &Connection, id: i64) -> Result<bool> {
        let owner = node_bind::task_fields(conn, id)?.owner;
        Ok(!owner.is_some_and(|o| o.starts_with("bot:")) || self.task(conn, id)?)
    }

    /// The doc scopes (`global`, `owner:bot:<name>`, `label:<name>`,
    /// `repo:<name>`) of what may run on the node: its bots, their open
    /// tasks and the tasks it holds. As the node resolves them for a run
    /// (`crates/axe-node/src/context.rs`).
    pub fn scopes(&self, conn: &Connection) -> Result<BTreeSet<String>> {
        type Row = (String, String, Option<String>);
        type Task = (String, String, Option<String>, Option<String>);
        let mut out = BTreeSet::from(["global".to_string()]);
        let mut add = |labels: &str, repos: Option<&str>| {
            let names = |s: &str| serde_json::from_str::<Vec<String>>(s).unwrap_or_default();
            out.extend(names(labels).iter().map(|l| format!("label:{l}")));
            let repos = repos.map(names).unwrap_or_default();
            out.extend(repos.iter().map(|r| format!("repo:{r}")));
        };
        let bots: Vec<Row> = conn
            .prepare("SELECT name, labels, repos FROM bots")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut mine = Vec::new();
        for (name, labels, repos) in bots {
            if self.bot(conn, &name)? {
                add(&labels, repos.as_deref());
                mine.push(format!("bot:{name}"));
            }
        }
        let tasks: Vec<Task> = conn
            .prepare(
                "SELECT DISTINCT t.owner, t.labels, t.repos, c.dispatcher FROM tasks t
                  LEFT JOIN dispatch_claims c ON c.claim=t.claimed_by
                  WHERE t.state!='done' AND t.owner IS NOT NULL",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut held = Vec::new();
        for (owner, labels, repos, holder) in tasks {
            let own = mine.contains(&owner);
            // A claim it holds, of a bot that has moved away since.
            if own
                || match holder {
                    Some(d) => self.is(conn, &node_bind::of_dispatcher(&d))?,
                    None => false,
                }
            {
                add(&labels, repos.as_deref());
                if !own {
                    held.push(owner);
                }
            }
        }
        out.extend(mine.into_iter().chain(held).map(|b| format!("owner:{b}")));
        Ok(out)
    }
}

/// Whether `claim` is a claim of task `task`: its current one, or, while
/// nobody holds the task, one it had (a late word on a claim just resolved).
pub fn claim_of(conn: &Connection, task: i64, claim: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM tasks WHERE id=?1 AND claimed_by=?2
             UNION ALL SELECT 1 FROM events e JOIN tasks t ON t.id=e.task_id
              WHERE t.id=?1 AND t.claimed_by IS NULL AND e.kind='claimed' AND e.to_value=?2
             LIMIT 1",
            params![task, claim],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}
