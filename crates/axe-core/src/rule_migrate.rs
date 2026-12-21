//! v63: two-stage selection (Stage 1 `--on` node rules, Stage 2 `--use`
//! rules with `node=` / `node-label=` keys, a bot's primary and backup
//! runtime) becomes flat (node, runtime) tuple lists (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, "Flat tuple
//! rules"). Each step keeps the choice two-stage made:
//!
//! 1. A rule with `--on` targets and `use` entries: its entries on each
//!    target node in `--on` order (`label:` targets expand to the enrolled
//!    nodes carrying the label now, `any` keeps the bare entries). An
//!    `--on`-only rule takes the entries of the rule Stage 2 picked for its
//!    match (merged into a rule with the same match, if any), and each rule
//!    with entries that Stage 2 picked over it for some of its subjects
//!    (`label=writing` beside `owner=bot:x`) gets a rule for both matches,
//!    its entries in that node order.
//! 2. A `node=` / `node-label=` rule: its entries become tuples on that
//!    node, first in the rule with the same match without the node key
//!    (created when there is none).
//! 3. Each bot (computed from the rules before 1 and 2, as two-stage
//!    chose): for each node in its Stage 1 order (the `--on` rule matching
//!    it, else its allowed nodes), the list Stage 2 used there: the
//!    `node=` / `node-label=` rule's entries where one won, else its primary,
//!    its backup, then its rule's entries. One allowed node keeps the
//!    rule's entries bare (`n/primary, n/backup, claude-code:opus, ...`);
//!    several get them as tuples per node, so the fallover order is the
//!    same. The list goes into the rule the bot matches after 1 and 2 (one
//!    `bot=<name>` rule is created when none does).
//!
//! Then `rules.on_nodes`, `bots.agent` and `bots.backup` are dropped: going
//! back below v63 means restoring the backup taken before the upgrade.
use anyhow::Result;
use rusqlite::{params, Transaction};
use serde_json::{json, Map, Value};

use crate::db::{self, Actor};

const NODE_KEYS: [&str; 2] = ["node", "node-label"];

#[derive(Debug, Clone)]
struct Row {
    id: i64,
    matcher: Map<String, Value>,
    uses: Vec<Value>,
    priority: i64,
    on: Vec<String>,
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

/// A rule entry on node `id` (`None`: as written).
fn on_node(u: &Value, id: Option<&str>) -> Value {
    let mut u = u.clone();
    if let (Some(id), Some(o)) = (id, u.as_object_mut()) {
        o.insert("node".into(), json!(id));
    }
    u
}

fn push_unique(out: &mut Vec<Value>, u: Value) {
    if !out.contains(&u) {
        out.push(u);
    }
}

fn without_node_keys(m: &Map<String, Value>) -> Map<String, Value> {
    m.iter()
        .filter(|(k, _)| !NODE_KEYS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// Whether rule match `want` holds for a subject described by match `have`
/// (each key one value), bots seeing only rules naming a bot.
fn holds(want: &Map<String, Value>, have: &Map<String, Value>) -> bool {
    if have.contains_key("bot") && !want.contains_key("bot") {
        return false;
    }
    want.iter().all(|(k, v)| have.get(k) == Some(v))
}

/// The rule (with entries, no node keys) Stage 2 picked for subject `have`.
fn stage2<'a>(rules: &'a [Row], have: &Map<String, Value>) -> Option<&'a Row> {
    rules
        .iter()
        .filter(|r| {
            !r.uses.is_empty() && !r.matcher.keys().any(|k| NODE_KEYS.contains(&k.as_str()))
        })
        .filter(|r| holds(&r.matcher, have))
        .max_by_key(|r| (r.matcher.len(), r.priority, r.id))
}

/// Node ids (`nodes.name`) a Stage 1 target or `node-label` names: an id,
/// `label:KEY[=VALUE]`; `None` for `any`.
fn target_nodes(t: &str, nodes: &[(String, Vec<String>)]) -> Option<Vec<String>> {
    if t == "any" {
        return None;
    }
    if let Some(label) = t.strip_prefix("label:") {
        return Some(label_nodes(label, nodes));
    }
    Some(vec![t.strip_prefix("node:").unwrap_or(t).to_string()])
}

fn label_nodes(want: &str, nodes: &[(String, Vec<String>)]) -> Vec<String> {
    nodes
        .iter()
        .filter(|(_, l)| !label_hits(want, l).is_empty())
        .map(|(n, _)| n.clone())
        .collect()
}

/// `base` on each node of Stage 1 targets `on`, in order (`any`: as
/// written); `base` itself when no target names a node.
fn on_order(on: &[String], base: &[Value], nodes: &[(String, Vec<String>)]) -> Vec<Value> {
    let mut out = Vec::new();
    for t in on {
        match target_nodes(t, nodes) {
            Some(ns) => {
                for n in ns {
                    for u in base {
                        push_unique(&mut out, on_node(u, Some(&n)));
                    }
                }
            }
            None => {
                for u in base {
                    push_unique(&mut out, u.clone());
                }
            }
        }
    }
    if out.is_empty() {
        out = base.to_vec();
    }
    out
}

fn default_uses() -> Vec<Value> {
    vec![json!({"harness": crate::harness::DEFAULT_HARNESS})]
}

/// The v63 step ([`self`]); a database without the old columns is done.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    let has_on = db::has_column(tx, "rules", "on_nodes")?;
    let has_agent = db::has_column(tx, "bots", "agent")?;
    if !has_on && !has_agent {
        // A lowered database whose replay re-added the backup column only.
        if db::has_column(tx, "bots", "backup")? {
            tx.execute_batch("ALTER TABLE bots DROP COLUMN backup")?;
        }
        return Ok(());
    }
    let actor = Actor::new("server");
    let on_col = if has_on { "on_nodes" } else { "NULL" };
    let mut rules: Vec<Row> = tx
        .prepare(&format!(
            "SELECT id, matcher, uses, priority, {on_col} FROM rules ORDER BY id"
        ))?
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(|(id, m, u, priority, on)| Row {
            id,
            matcher: serde_json::from_str(&m).unwrap_or_default(),
            uses: serde_json::from_str(&u).unwrap_or_default(),
            priority,
            on: on
                .and_then(|o| serde_json::from_str(&o).ok())
                .unwrap_or_default(),
        })
        .collect();
    let before: Vec<(i64, Value)> = rules
        .iter()
        .map(|r| (r.id, json!({"match": r.matcher, "use": r.uses, "on": r.on})))
        .collect();
    let nodes: Vec<(String, Vec<String>)> = tx
        .prepare("SELECT name, labels FROM nodes WHERE state != 'removed' ORDER BY name")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(|(n, l)| (n, serde_json::from_str(&l).unwrap_or_default()))
        .collect();
    let bot_lists = match has_agent {
        true => bot_lists(tx, &rules, &nodes)?,
        false => Vec::new(),
    };
    let mut removed: Vec<i64> = Vec::new();
    // Rules step 1 adds: (match, entries, priority).
    let mut extra: Vec<(Map<String, Value>, Vec<Value>, i64)> = Vec::new();

    // 1. Stage 1 rules.
    let on_rules: Vec<i64> = rules
        .iter()
        .filter(|r| !r.on.is_empty())
        .map(|r| r.id)
        .collect();
    for id in on_rules {
        let r = rules.iter().find(|r| r.id == id).cloned().expect("listed");
        let mut base = r.uses.clone();
        let mut into = r.id;
        if base.is_empty() {
            let twin = rules
                .iter()
                .filter(|o| {
                    o.id != r.id && o.on.is_empty() && o.matcher == r.matcher && !o.uses.is_empty()
                })
                .max_by_key(|o| (o.priority, o.id))
                .map(|o| o.id);
            base = stage2(&rules, &r.matcher).map_or_else(default_uses, |w| w.uses.clone());
            if let Some(t) = twin {
                into = t;
                removed.push(r.id);
            }
        }
        let out = on_order(&r.on, &base, &nodes);
        // An `--on`-only rule ordered the nodes of every subject it
        // matches, whichever rule Stage 2 then took: a rule with entries
        // that also matches some of those subjects and names a key this
        // one does not (`label=writing` beside `owner=bot:x`) gets a rule
        // for both, its entries in this node order, so it still wins there.
        if r.uses.is_empty() {
            for w in rules.iter().filter(|w| {
                w.id != r.id
                    && w.on.is_empty()
                    && !w.uses.is_empty()
                    && !w.matcher.keys().any(|k| NODE_KEYS.contains(&k.as_str()))
                    && w.matcher.contains_key("bot") == r.matcher.contains_key("bot")
                    && w.matcher.keys().any(|k| !r.matcher.contains_key(k))
                    && w.matcher
                        .iter()
                        .all(|(k, v)| r.matcher.get(k).is_none_or(|rv| rv == v))
            }) {
                let mut m = r.matcher.clone();
                m.extend(w.matcher.clone());
                if rules.iter().any(|o| o.matcher == m) || extra.iter().any(|(e, _, _)| *e == m) {
                    continue;
                }
                extra.push((
                    m,
                    on_order(&r.on, &w.uses, &nodes),
                    w.priority.max(r.priority),
                ));
            }
        }
        for row in rules.iter_mut().filter(|o| o.id == into) {
            row.uses = out.clone();
            row.on.clear();
        }
        if into != r.id {
            rules.retain(|o| o.id != r.id);
        }
    }

    // 2. node= / node-label= rules.
    let node_rules: Vec<i64> = rules
        .iter()
        .filter(|r| r.matcher.keys().any(|k| NODE_KEYS.contains(&k.as_str())))
        .map(|r| r.id)
        .collect();
    for id in node_rules {
        let r = rules.iter().find(|r| r.id == id).cloned().expect("listed");
        // A bot's node rule lives on in that bot's list (step 3).
        if r.matcher.contains_key("bot") && has_agent {
            rules.retain(|o| o.id != r.id);
            removed.push(r.id);
            continue;
        }
        let ids: Vec<String> = match (r.matcher.get("node"), r.matcher.get("node-label")) {
            (Some(n), _) => vec![s(n).strip_prefix("node:").unwrap_or(s(n)).to_string()],
            (None, Some(l)) => label_nodes(s(l), &nodes),
            (None, None) => Vec::new(),
        };
        let base_match = without_node_keys(&r.matcher);
        let mut head = Vec::new();
        for n in &ids {
            for u in &r.uses {
                push_unique(&mut head, on_node(u, Some(n)));
            }
        }
        let twin = rules
            .iter()
            .filter(|o| o.matcher == base_match && !o.uses.is_empty())
            .max_by_key(|o| (o.priority, o.id))
            .map(|o| o.id);
        match twin {
            Some(t) => {
                for row in rules.iter_mut().filter(|o| o.id == t) {
                    let mut out = head.clone();
                    for u in &row.uses {
                        push_unique(&mut out, u.clone());
                    }
                    row.uses = out;
                }
                rules.retain(|o| o.id != r.id);
                removed.push(r.id);
            }
            None => {
                let mut out = head;
                for u in stage2(&rules, &base_match).map_or_else(default_uses, |w| w.uses.clone()) {
                    push_unique(&mut out, u);
                }
                for row in rules.iter_mut().filter(|o| o.id == r.id) {
                    row.matcher = base_match.clone();
                    row.uses = out.clone();
                }
            }
        }
    }

    // 3. Each bot's list, as two-stage chose (from `original`).
    for (name, list) in bot_lists {
        let repos: Vec<String> = tx
            .query_row("SELECT repos FROM bots WHERE name=?1", [&name], |r| {
                r.get::<_, Option<String>>(0)
            })?
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default();
        let subject = Subject::bot(&name, &repos);
        let winner = rules
            .iter()
            .filter(|r| r.matcher.contains_key("bot") && subject.holds(&r.matcher))
            .max_by_key(|r| (r.matcher.len(), r.priority, r.id))
            .map(|r| r.id);
        match winner {
            Some(w) => {
                for row in rules.iter_mut().filter(|r| r.id == w) {
                    row.uses = list.clone();
                }
            }
            None => {
                let mut m = Map::new();
                m.insert("bot".into(), json!(name));
                tx.execute(
                    "INSERT INTO rules(matcher,uses,priority,created_at,owner) VALUES (?1,?2,0,?3,NULL)",
                    params![
                        Value::Object(m.clone()).to_string(),
                        Value::Array(list.clone()).to_string(),
                        db::now()
                    ],
                )?;
                let id = tx.last_insert_rowid();
                crate::rule::audit(
                    tx,
                    Some(id),
                    &actor,
                    "migrated",
                    &json!({"why": "v63: bot primary and backup as tuples", "bot": name,
                            "match": m, "use": list}),
                )?;
            }
        }
    }

    // Write back what changed.
    for (id, old) in &before {
        match rules.iter().find(|r| r.id == *id) {
            None => {
                tx.execute("DELETE FROM rules WHERE id=?1", [id])?;
                crate::rule::audit(
                    tx,
                    Some(*id),
                    &actor,
                    "migrated",
                    &json!({"why": "v63: merged into another rule as tuples", "from": old}),
                )?;
            }
            Some(r) => {
                let now = json!({"match": r.matcher, "use": r.uses, "on": r.on});
                if &now == old {
                    continue;
                }
                tx.execute(
                    "UPDATE rules SET matcher=?2, uses=?3 WHERE id=?1",
                    params![
                        id,
                        Value::Object(r.matcher.clone()).to_string(),
                        Value::Array(r.uses.clone()).to_string()
                    ],
                )?;
                crate::rule::audit(
                    tx,
                    Some(*id),
                    &actor,
                    "migrated",
                    &json!({"why": "v63: flat (node, runtime) tuples", "from": old,
                            "to": {"match": r.matcher, "use": r.uses}}),
                )?;
            }
        }
    }
    for (m, uses, priority) in &extra {
        tx.execute(
            "INSERT INTO rules(matcher,uses,priority,created_at,owner) VALUES (?1,?2,?3,?4,NULL)",
            params![
                Value::Object(m.clone()).to_string(),
                Value::Array(uses.clone()).to_string(),
                priority,
                db::now()
            ],
        )?;
        let id = tx.last_insert_rowid();
        crate::rule::audit(
            tx,
            Some(id),
            &actor,
            "migrated",
            &json!({"why": "v63: an --on rule's node order for a more specific rule's entries",
                    "match": m, "use": uses}),
        )?;
    }
    let _ = removed;
    if has_on {
        tx.execute_batch("ALTER TABLE rules DROP COLUMN on_nodes")?;
    }
    if has_agent {
        tx.execute_batch("ALTER TABLE bots DROP COLUMN agent")?;
    }
    if db::has_column(tx, "bots", "backup")? {
        tx.execute_batch("ALTER TABLE bots DROP COLUMN backup")?;
    }
    Ok(())
}

/// A subject as two-stage matched it: a bot (name, repos) on a node.
#[derive(Debug, Clone, Default)]
struct Subject {
    bot: Option<String>,
    repos: Vec<String>,
    node: Option<String>,
    node_labels: Vec<String>,
}

impl Subject {
    fn bot(name: &str, repos: &[String]) -> Subject {
        Subject {
            bot: Some(name.to_string()),
            repos: repos.to_vec(),
            ..Subject::default()
        }
    }

    /// Whether two-stage's `Match::matches` held for rule match `m`.
    fn holds(&self, m: &Map<String, Value>) -> bool {
        m.iter().all(|(k, v)| match k.as_str() {
            "bot" => self.bot.as_deref() == v.as_str(),
            "repo" => self.repos.iter().any(|r| Some(r.as_str()) == v.as_str()),
            "node" => self.node.as_deref() == v.as_str(),
            "node-label" => !label_hits(s(v), &self.node_labels).is_empty(),
            // workload, goal, label, owner: a bot has none.
            _ => false,
        })
    }
}

fn label_hits<'a>(want: &str, labels: &'a [String]) -> Vec<&'a String> {
    labels
        .iter()
        .filter(|l| match want.split_once('=') {
            Some(_) => *l == want,
            None => *l == want || l.split_once('=').is_some_and(|(k, _)| k == want),
        })
        .collect()
}

/// Each bot's flat list as two-stage chose (store doc §2.1-§2.2 as
/// built): Stage 1 order, then on each node the Stage 2 list there.
fn bot_lists(
    tx: &Transaction,
    rules: &[Row],
    nodes: &[(String, Vec<String>)],
) -> Result<Vec<(String, Vec<Value>)>> {
    type BotRow = (i64, String, String, Option<String>, Option<String>);
    let bots: Vec<BotRow> = tx
        .prepare("SELECT id, name, agent, backup, repos FROM bots ORDER BY id")?
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for (bot_id, name, agent, backup, repos) in bots {
        let primary = match agent.trim() {
            "" => crate::harness::DEFAULT_AGENT.to_string(),
            p => p.to_string(),
        };
        let backup = backup
            .map(|b| b.trim().to_string())
            .filter(|b| !b.is_empty() && b != "none" && *b != primary);
        let mut allowed: Vec<String> = tx
            .prepare("SELECT node FROM bot_nodes WHERE bot_id=?1 ORDER BY position, node")?
            .query_map([bot_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if allowed.is_empty() {
            allowed.push(
                tx.query_row("SELECT node FROM bots WHERE id=?1", [bot_id], |r| r.get(0))
                    .unwrap_or_else(|_| crate::node_bind::DEFAULT.to_string()),
            );
        }
        let repos: Vec<String> = repos
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default();
        let subject = Subject::bot(&name, &repos);
        // Stage 1: the `--on` rule matching it (one naming no bot too).
        let on = rules
            .iter()
            .filter(|r| !r.on.is_empty())
            .filter(|r| subject.holds(&r.matcher))
            .max_by_key(|r| (r.matcher.len(), r.priority, r.id));
        let mut order: Vec<String> = Vec::new();
        if let Some(r) = on {
            for t in &r.on {
                let ns: Vec<String> = match target_nodes(t, nodes) {
                    Some(ids) => ids
                        .iter()
                        .map(|i| crate::node_bind::of_dispatcher(i))
                        .collect(),
                    None => allowed.clone(),
                };
                for n in ns {
                    if allowed.contains(&n) && !order.contains(&n) {
                        order.push(n);
                    }
                }
            }
        }
        if order.is_empty() {
            order = allowed.clone();
        }
        // Stage 2 on each node.
        let mut per_node: Vec<(Option<String>, Vec<Value>)> = Vec::new();
        for n in &order {
            let id = crate::node_bind::dispatcher_of(n).map(String::from);
            let labels = nodes
                .iter()
                .find(|(name, _)| Some(name) == id.as_ref())
                .map(|(_, l)| l.clone())
                .unwrap_or_default();
            let on_node = Subject {
                node: id.as_ref().map(|i| crate::node_bind::of_dispatcher(i)),
                node_labels: labels,
                ..subject.clone()
            };
            let won = rules
                .iter()
                .filter(|r| !r.uses.is_empty() && r.matcher.contains_key("bot"))
                .filter(|r| on_node.holds(&r.matcher))
                .max_by_key(|r| (r.matcher.len(), r.priority, r.id));
            let names_node =
                won.is_some_and(|r| r.matcher.keys().any(|k| NODE_KEYS.contains(&k.as_str())));
            let mut list = Vec::new();
            if !names_node {
                for p in std::iter::once(&primary).chain(backup.iter()) {
                    push_unique(&mut list, json!({"harness": p}));
                }
            }
            for u in won.map(|r| r.uses.clone()).unwrap_or_default() {
                push_unique(&mut list, u);
            }
            per_node.push((id, list));
        }
        let mut flat = Vec::new();
        match per_node.as_slice() {
            // Its one allowed node: every entry bare (each stands for its
            // runtimes there, and on any node allowed later, as before).
            [(_, list)] if order == allowed => {
                for u in list {
                    push_unique(&mut flat, u.clone());
                }
            }
            _ => {
                for (id, list) in &per_node {
                    for u in list {
                        push_unique(&mut flat, on_node(u, id.as_deref()));
                    }
                }
            }
        }
        out.push((name, flat));
    }
    Ok(out)
}
