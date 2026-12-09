//! Label rename: `axe label rename OLD NEW`.
//!
//! A label has no table of its own: it is a name in the label lists of
//! tasks, bots, goals and services, routine templates and their occurrence
//! snapshots, the bot feed's snapshots, label subscriptions
//! (`bot_subscriptions` `label OLD`), selection rules (`match label=OLD`)
//! and the doc store (the `OLD/` folder and the `label:OLD` scope). A rename
//! moves every one of those in one database transaction, and the doc store's
//! `OLD/` folder, the attachments naming paths under it and the `label:OLD`
//! scope in one doc store commit ([`crate::doc::Store::rename_prefix`]). The
//! doc commit is made inside the database transaction, just before it
//! commits, so a doc store failure rolls the database back.
//!
//! The old name is not kept as an alias: every lookup by label would have to
//! resolve it, and a later label reusing the name would collide. Each moved
//! task gets a `labels` event, each bot and goal a `labels` audit event (as
//! their label edits write), so their history keeps the old name. Past event
//! bodies, run logs and free text (task details, bot conduct, routine
//! details, schedule objectives, doc bodies) stay as written.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::{self, Actor};

/// What a rename moves (or, with `dry_run`, would move).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Renamed {
    pub from: String,
    pub to: String,
    pub dry_run: bool,
    /// Rows changed per table (`tasks.labels`, `routines`, ... name the
    /// column when a table has more than one).
    pub tables: BTreeMap<String, usize>,
    /// The doc store part; `None` when the server has no doc store.
    pub docs: Option<crate::doc::PrefixMove>,
}

/// A rename request.
pub struct Request<'a> {
    pub from: &'a str,
    pub to: &'a str,
    pub why: &'a str,
    pub owner_ref: Option<&'a str>,
    pub dry_run: bool,
}

fn count(tx: &Transaction, sql: &str, name: &str) -> Result<usize> {
    let n: i64 = tx.query_row(sql, [name], |r| r.get(0))?;
    Ok(n as usize)
}

/// Rows of `sql` (`id`, JSON text) whose JSON `rewrite` changes, with the new text.
fn rewrites(
    tx: &Transaction,
    sql: &str,
    rewrite: impl Fn(&mut Value) -> bool,
) -> Result<Vec<(i64, String)>> {
    let rows: Vec<(i64, String)> = tx
        .prepare(sql)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for (id, text) in rows {
        let Ok(mut v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if rewrite(&mut v) {
            out.push((id, serde_json::to_string(&v)?));
        }
    }
    Ok(out)
}

/// Replaces `from` with `to` in the string array `v` (no duplicates).
fn rename_in_list(v: &mut Value, from: &str, to: &str) -> bool {
    let Some(list) = v.as_array_mut() else {
        return false;
    };
    if !list.iter().any(|x| x == from) {
        return false;
    }
    let mut seen = Vec::new();
    list.retain_mut(|x| {
        if *x == from {
            *x = Value::from(to);
        }
        let keep = !seen.contains(x);
        seen.push(x.clone());
        keep
    });
    true
}

/// A routine template or occurrence snapshot: its `labels`.
fn rename_template(v: &mut Value, from: &str, to: &str) -> bool {
    v.get_mut("labels")
        .is_some_and(|labels| rename_in_list(labels, from, to))
}

fn rename_rule(v: &mut Value, from: &str, to: &str) -> bool {
    if v.get("label").and_then(Value::as_str) == Some(from) {
        v["label"] = Value::from(to);
        return true;
    }
    false
}

const ROUTINES: &str = "SELECT id, config FROM routines ORDER BY id";
const OCCURRENCES: &str = "SELECT id, snapshot FROM routine_occurrences ORDER BY id";
const RULES: &str = "SELECT id, matcher FROM rules ORDER BY id";
/// Tables with a `labels` list column.
const LISTS: [&str; 5] = ["tasks", "bots", "goals", "services", "bot_feed"];

/// `SELECT <what> FROM <table>` rows whose `labels` hold `?1`.
fn labelled(table: &str, what: &str) -> String {
    format!(
        "SELECT {what} FROM {table} WHERE EXISTS
         (SELECT 1 FROM json_each({table}.labels) WHERE value=?1)"
    )
}

/// Rows naming `name` as a label, per table; zero counts left out.
fn uses(tx: &Transaction, name: &str) -> Result<BTreeMap<String, usize>> {
    let mut out = BTreeMap::new();
    for table in LISTS {
        let n = count(tx, &labelled(table, "COUNT(*)"), name)?;
        if n > 0 {
            out.insert(format!("{table}.labels"), n);
        }
    }
    let n = count(
        tx,
        "SELECT COUNT(*) FROM bot_subscriptions WHERE target_kind='label' AND target_id=?1",
        name,
    )?;
    if n > 0 {
        out.insert("bot_subscriptions".into(), n);
    }
    for (table, sql, f) in [
        (
            "routines",
            ROUTINES,
            rename_template as fn(&mut Value, &str, &str) -> bool,
        ),
        ("routine_occurrences", OCCURRENCES, rename_template),
        ("rules", RULES, rename_rule),
    ] {
        let n = rewrites(tx, sql, |v| f(v, name, "\0"))?.len();
        if n > 0 {
            out.insert(table.to_string(), n);
        }
    }
    Ok(out)
}

/// `(id, labels)` of each row of `table` carrying `name`.
fn rows_with(tx: &Transaction, table: &str, name: &str) -> Result<Vec<(i64, Vec<String>)>> {
    let rows: Vec<(i64, String)> = tx
        .prepare(&labelled(table, "id, labels"))?
        .query_map([name], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    rows.into_iter()
        .map(|(id, text)| Ok((id, serde_json::from_str(&text)?)))
        .collect()
}

/// `list` with `from` replaced by `to`, each label once, in order.
fn renamed(list: &[String], from: &str, to: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in list {
        let l = if l == from { to } else { l.as_str() };
        if !out.iter().any(|o| o == l) {
            out.push(l.to_string());
        }
    }
    out
}

/// Renames label `req.from` to `req.to` (an owner decision; a non-human
/// actor needs `owner_ref`). Refused when `to` is in use (as a label or a
/// doc folder), when a task carrying `from` is in progress, or while a run
/// of such a task or of a bot carrying it is live. With `dry_run`, reports
/// the same counts and changes nothing. `docs` is the server's doc store.
pub fn rename(
    conn: &mut Connection,
    actor: &Actor,
    req: &Request,
    docs: Option<&crate::doc::Store>,
) -> Result<Renamed> {
    let (from, to) = (req.from.trim(), req.to.trim());
    if req.why.trim().is_empty() {
        bail!("--why must not be empty");
    }
    db::validate_name("label", to)?;
    if from == to {
        bail!("label {from} already has that name");
    }
    let owner_ref = req.owner_ref.map(str::trim).filter(|r| !r.is_empty());
    if owner_ref.is_none() && actor.name != "human" {
        return Err(db::Forbidden(format!(
            "renaming a label is an owner decision: actor {} needs --owner-ref (e.g. \"msg #873\")",
            actor.name
        ))
        .into());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let taken = uses(&tx, to)?;
    if !taken.is_empty() {
        let list: Vec<String> = taken.iter().map(|(t, n)| format!("{t} {n}")).collect();
        bail!(
            "label {to} is already in use ({}); pick another name",
            list.join(", ")
        );
    }
    let busy = count(
        &tx,
        &labelled("tasks", "COUNT(*)").replacen("WHERE", "WHERE state='in_progress' AND", 1),
        from,
    )?;
    if busy > 0 {
        bail!("label {from} has {busy} task(s) in progress: wait for them to stop, then rename");
    }
    let live = count(
        &tx,
        "SELECT (SELECT COUNT(*) FROM runs r JOIN tasks t ON t.id=r.task_id
                  WHERE r.ended_at IS NULL
                    AND EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value=?1))
              + (SELECT COUNT(*) FROM bot_runs r JOIN bots b ON b.id=r.bot_id
                  WHERE r.ended_at IS NULL
                    AND EXISTS (SELECT 1 FROM json_each(b.labels) WHERE value=?1))",
        from,
    )?;
    if live > 0 {
        bail!("label {from} has {live} live run(s): stop them (`axe bot stop`) or wait for them to end, then rename");
    }
    let tables = uses(&tx, from)?;
    let doc_plan = docs
        .map(|d| d.rename_prefix(from, to, &actor.name, false))
        .transpose()?;
    if tables.is_empty() && doc_plan.as_ref().is_none_or(|d| d.is_empty()) {
        bail!("label {from} not found");
    }
    if req.dry_run {
        return Ok(Renamed {
            from: from.into(),
            to: to.into(),
            dry_run: true,
            tables,
            docs: doc_plan,
        });
    }
    let audit = json!({"from": from, "to": to, "why": req.why, "owner_ref": owner_ref});
    // Bots and goals record a label change as `why: ...\nCHANGE`, as their
    // edits do.
    let why = match owner_ref {
        Some(r) => format!("{} ({r})", req.why),
        None => req.why.to_string(),
    };
    let at = crate::bot::ts(crate::remote::epoch());
    for table in LISTS {
        for (id, old) in rows_with(&tx, table, from)? {
            let new = renamed(&old, from, to);
            tx.execute(
                &format!("UPDATE {table} SET labels=?2 WHERE id=?1"),
                params![id, serde_json::to_string(&new)?],
            )?;
            match table {
                "tasks" => db::write_event(
                    &tx,
                    actor,
                    id,
                    "labels",
                    Some(&old.join(",")),
                    Some(&new.join(",")),
                    Some(req.why),
                )?,
                "bots" => {
                    tx.execute(
                        "UPDATE bots SET updated_at=?2 WHERE id=?1",
                        params![id, at],
                    )?;
                    let body = format!("why: {why}\n{}", crate::bot::list_change(&old, &new));
                    crate::bot::event(&tx, id, actor, "labels", &body)?;
                }
                "goals" => {
                    tx.execute(
                        "UPDATE goals SET updated_at=?2 WHERE id=?1",
                        params![id, at],
                    )?;
                    let body = format!("why: {why}\n{}", crate::bot::list_change(&old, &new));
                    crate::goal::event(&tx, id, actor, "labels", None, owner_ref, &body, &at)?;
                }
                _ => {}
            }
        }
    }
    tx.execute(
        "UPDATE bot_subscriptions SET target_id=?2 WHERE target_kind='label' AND target_id=?1",
        params![from, to],
    )?;
    for (id, text) in rewrites(&tx, ROUTINES, |v| rename_template(v, from, to))? {
        tx.execute(
            "UPDATE routines SET config=?2, updated_at=?3 WHERE id=?1",
            params![id, text, db::now()],
        )?;
        crate::routine::audit(&tx, id, actor, "label-renamed", &audit.to_string())?;
    }
    for (id, text) in rewrites(&tx, OCCURRENCES, |v| rename_template(v, from, to))? {
        tx.execute(
            "UPDATE routine_occurrences SET snapshot=?2 WHERE id=?1",
            params![id, text],
        )?;
    }
    for (id, text) in rewrites(&tx, RULES, |v| rename_rule(v, from, to))? {
        tx.execute("UPDATE rules SET matcher=?2 WHERE id=?1", params![id, text])?;
        crate::rule::audit(&tx, Some(id), actor, "label-renamed", &audit)?;
    }
    let left = uses(&tx, from)?;
    if !left.is_empty() {
        bail!("rename left rows on {from}: {left:?}");
    }
    let docs = docs
        .map(|d| d.rename_prefix(from, to, &actor.name, true))
        .transpose()?;
    tx.commit()?;
    Ok(Renamed {
        from: from.into(),
        to: to.into(),
        dry_run: false,
        tables,
        docs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_rename_keeps_order_and_drops_duplicates() {
        let mut v = json!(["a", "old", "b"]);
        assert!(rename_in_list(&mut v, "old", "new"));
        assert_eq!(v, json!(["a", "new", "b"]));
        let mut v = json!(["new", "old"]);
        assert!(rename_in_list(&mut v, "old", "new"));
        assert_eq!(v, json!(["new"]));
        assert!(!rename_in_list(&mut json!(["x"]), "old", "new"));
        assert_eq!(
            renamed(&["new".into(), "old".into()], "old", "new"),
            ["new"]
        );
    }
}
