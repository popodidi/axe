//! Durable cron cursors and atomic ordinary-task creation. All times are UTC epochs.
use crate::db::{self, Actor};
use anyhow::{bail, Context, Result};
use chrono::{TimeZone, Utc};
use chrono_tz::Tz;
use croner::Cron;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS routines (
 id INTEGER PRIMARY KEY, config TEXT NOT NULL, enabled INTEGER NOT NULL,
 archived INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routine_occurrences (
 id INTEGER PRIMARY KEY, routine_id INTEGER NOT NULL REFERENCES routines(id),
 identity TEXT NOT NULL, scheduled_at INTEGER, task_id INTEGER NOT NULL UNIQUE REFERENCES tasks(id),
 snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(routine_id, identity)
);
CREATE INDEX IF NOT EXISTS routine_history ON routine_occurrences(routine_id, id);
CREATE TABLE IF NOT EXISTS routine_events (
 id INTEGER PRIMARY KEY, routine_id INTEGER NOT NULL REFERENCES routines(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT, kind TEXT NOT NULL, body TEXT NOT NULL
);";

/// Parses a standard five-field numeric cron and an IANA time zone.
pub(crate) fn parse_cron(cron: &str, timezone: &str) -> Result<(Cron, Tz)> {
    // Deliberately restrict v1 to standard five-field numeric cron syntax.
    if cron.split_whitespace().count() != 5
        || !cron
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_ascii_whitespace() || "*,-/".contains(c))
    {
        bail!("cron must contain five numeric fields (* , - / supported)");
    }
    Ok((
        cron.parse().context("invalid cron")?,
        timezone.parse().context("invalid timezone")?,
    ))
}
/// The first occurrence strictly after `now`.
pub(crate) fn next_after(cron: &str, timezone: &str, now: i64) -> Result<i64> {
    let (cron, tz) = parse_cron(cron, timezone)?;
    Ok(cron
        .find_next_occurrence(
            &tz.timestamp_opt(now, 0).single().context("invalid time")?,
            false,
        )?
        .timestamp())
}
/// The latest occurrence at or before `now`.
pub(crate) fn latest_at(cron: &str, timezone: &str, now: i64) -> Result<i64> {
    let (cron, tz) = parse_cron(cron, timezone)?;
    Ok(cron
        .find_previous_occurrence(
            &tz.timestamp_opt(now, 0).single().context("invalid time")?,
            true,
        )?
        .timestamp())
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Template {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub name: String,
    pub cron: String,
    #[serde(default = "utc")]
    pub timezone: String,
    pub title: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workload: Option<String>,
    /// The created task's owner, repos and labels, as `axe task add` sets them
    /// ([`db::Fields`]). `repos` omitted or `[]`: a run workspace
    /// with no repos. Unset fields are not stored, so templates saved
    /// before these fields existed are unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repos: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// Per-routine cost controls, read by the node from the occurrence
    /// snapshot ([`profile`]); unset fields change nothing. A shell command
    /// (`sh -c`) run in the run folder before the task's first agent run: exit
    /// 0 marks the task done with no agent, anything else starts the agent as
    /// usual; its output is a task note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_check: Option<String>,
    /// The model the agent runs with, over the selection rule's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The reasoning effort the agent runs with, over the selection rule's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The only skills (by name) the run folder gets, of the repos' own and
    /// the attached ones. Omitted: all; `[]`: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    /// The `use` list (`HARNESS[:MODEL[:EFFORT]]` entries, as `axe rule add
    /// --use`) of the tasks it creates: the rule resolver's use layer for
    /// those tasks unless a task sets its own ([`occurrence_uses`]).
    #[serde(rename = "use", default, skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<String>>,
}
/// Most bytes in a routine's `pre_check` command.
pub const PRE_CHECK_MAX: usize = 4096;
/// What a routine sets on the runs of the tasks it creates ([`Template`]'s
/// fields of the same names).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct Profile {
    pub routine: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_check: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
}
/// A template from a JSON file or request: a `project` key (templates
/// written before v35) joins the labels, first, as the v35 migration merged
/// stored ones.
pub fn parse_template(mut v: Value) -> Result<Template> {
    db::fold_project(&mut v);
    Ok(serde_json::from_value(v)?)
}
fn utc() -> String {
    "UTC".into()
}
impl Template {
    pub fn next(&self, now: i64) -> Result<i64> {
        next_after(&self.cron, &self.timezone, now)
    }
    fn latest(&self, now: i64) -> Result<i64> {
        latest_at(&self.cron, &self.timezone, now)
    }
    fn validate(&self, now: i64) -> Result<i64> {
        for (key, value) in [
            ("name", &self.name),
            ("title", &self.title),
            ("detail", &self.detail),
        ] {
            if value.trim().is_empty() {
                bail!("{key} must not be empty");
            }
        }
        if let Some(o) = &self.owner {
            db::validate_owner(o)?;
        }
        if let Some(r) = &self.repos {
            db::names("repo", r)?;
        }
        db::names("label", &self.labels)?;
        if let Some(c) = &self.pre_check {
            if c.trim().is_empty() || c.len() > PRE_CHECK_MAX {
                bail!("pre_check must be a non-empty command of at most {PRE_CHECK_MAX} bytes");
            }
        }
        if let Some(m) = &self.model {
            crate::rule::check_param("model", m)?;
        }
        if let Some(e) = &self.effort {
            crate::rule::check_param("effort", e)?;
        }
        if let Some(s) = &self.skills {
            db::names("skill", s)?;
        }
        if let Some(u) = &self.uses {
            crate::rule::checked_uses(u).context("use")?;
        }
        self.next(now)
    }
}
#[derive(Debug, Serialize)]
pub struct Routine {
    pub id: i64,
    #[serde(flatten)]
    pub template: Template,
    pub enabled: bool,
    pub archived: bool,
    pub next_at: i64,
    pub created_at: String,
    pub updated_at: String,
    pub latest_task: Option<i64>,
}
impl Routine {
    /// True when the tasks it creates have owner `owner`, every label in
    /// `labels` (AND) and, given a
    /// `repo`, work in it: the `axe routine list` filters.
    pub fn matches(&self, owner: Option<&str>, labels: &[String], repo: Option<&str>) -> bool {
        let t = &self.template;
        owner.is_none_or(|o| t.owner.as_deref() == Some(o))
            && labels.iter().all(|l| t.labels.contains(l))
            && repo.is_none_or(|r| {
                t.repos
                    .as_deref()
                    .unwrap_or_default()
                    .iter()
                    .any(|x| x == r)
            })
    }
}
fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Routine> {
    let raw: String = r.get(1)?;
    let template = serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(Routine {
        id: r.get(0)?,
        template,
        enabled: r.get(2)?,
        archived: r.get(3)?,
        next_at: r.get(4)?,
        created_at: r.get(5)?,
        updated_at: r.get(6)?,
        latest_task: r.get(7)?,
    })
}
const SELECT: &str = "SELECT r.*, (SELECT task_id FROM routine_occurrences o WHERE o.routine_id=r.id ORDER BY o.id DESC LIMIT 1) FROM routines r";
pub fn list(conn: &Connection) -> Result<Vec<Routine>> {
    Ok(conn
        .prepare(&format!("{SELECT} ORDER BY r.id DESC"))?
        .query_map([], row)?
        .collect::<rusqlite::Result<_>>()?)
}
pub fn get(conn: &Connection, id: i64) -> Result<Routine> {
    conn.query_row(&format!("{SELECT} WHERE r.id=?1"), [id], row)
        .optional()?
        .context("routine not found")
}
/// The owner of the tasks routine `r` creates: its template's `owner` (every
/// routine saved since task 3390 has one, [`save`]), else, for a routine
/// saved before, the owner whoever first saved it reads as
/// (`db::legacy_owner`). Its tasks still need an active bot owner.
pub fn owner(conn: &Connection, r: &Routine) -> Result<String> {
    if let Some(o) = &r.template.owner {
        return Ok(o.clone());
    }
    let creator: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT actor, session FROM routine_events WHERE routine_id=?1 AND kind='saved'
             ORDER BY id LIMIT 1",
            [r.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let actor = match creator {
        Some((name, session)) => Actor { name, session },
        None => Actor::new("human"),
    };
    db::legacy_owner(conn, &actor)
}
pub(crate) fn audit(
    conn: &Connection,
    id: i64,
    actor: &Actor,
    kind: &str,
    body: &str,
) -> Result<()> {
    conn.execute("INSERT INTO routine_events(routine_id,at,actor,session,kind,body) VALUES (?1,?2,?3,?4,?5,?6)", params![id, db::now(), actor.name, actor.session, kind, body])?;
    Ok(())
}
/// Gives routine `id` (owned by `from`) to `to`, inside the caller's
/// transaction, with an `owner` event; the new owner hears of its failures.
pub(crate) fn give(tx: &Transaction, actor: &Actor, id: i64, from: &str, to: &str) -> Result<()> {
    let mut r = get(tx, id)?;
    r.template.owner = Some(to.to_string());
    tx.execute(
        "UPDATE routines SET config=?2, updated_at=?3 WHERE id=?1",
        params![id, serde_json::to_string(&r.template)?, db::now()],
    )?;
    audit(
        tx,
        id,
        actor,
        "owner",
        &json!({"from": from, "to": to}).to_string(),
    )?;
    crate::subscription::default_routine(tx, actor, Some(to), id)?;
    Ok(())
}
/// Moves every routine whose created tasks are owned by `bot:old` to
/// `bot:new`, inside the caller's transaction, each with a `bot-renamed`
/// event. Returns how many routines changed.
pub(crate) fn rename_bot(tx: &Transaction, actor: &Actor, old: &str, new: &str) -> Result<usize> {
    let rows: Vec<(i64, String)> = tx
        .prepare("SELECT id, config FROM routines ORDER BY id")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let (old_owner, new_owner) = (format!("bot:{old}"), format!("bot:{new}"));
    let mut n = 0;
    for (id, raw) in rows {
        let Ok(mut t) = serde_json::from_str::<Template>(&raw) else {
            continue;
        };
        if t.owner.as_deref() != Some(old_owner.as_str()) {
            continue;
        }
        t.owner = Some(new_owner.clone());
        tx.execute(
            "UPDATE routines SET config=?2, updated_at=?3 WHERE id=?1",
            params![id, serde_json::to_string(&t)?, db::now()],
        )?;
        audit(
            tx,
            id,
            actor,
            "bot-renamed",
            &json!({"from": old_owner, "to": new_owner}).to_string(),
        )?;
        n += 1;
    }
    Ok(n)
}
pub fn save(
    conn: &mut Connection,
    actor: &Actor,
    id: Option<i64>,
    template: &Template,
    now: i64,
) -> Result<i64> {
    let next = template.validate(now)?;
    if let Some(w) = &template.workload {
        db::validate_workload(w)?;
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Owned by an active bot: given, else the one it has (a replaced
    // template keeps its owner), else the caller's own; stored explicitly.
    let old = id.map(|id| get(&tx, id)).transpose()?;
    let kept = match (&template.owner, &old) {
        (None, Some(r)) => Some(owner(&tx, r)?),
        (given, _) => given.clone(),
    };
    let mut template = template.clone();
    template.owner = Some(db::work_owner(&tx, actor, kept.as_deref())?);
    let raw = serde_json::to_string(&template)?;
    let id = if let Some(old) = old {
        let id = old.id;
        if old.archived {
            bail!("archived routine cannot be edited");
        }
        let next =
            if old.template.cron == template.cron && old.template.timezone == template.timezone {
                old.next_at
            } else {
                next
            };
        tx.execute(
            "UPDATE routines SET config=?1,next_at=?2,updated_at=?3 WHERE id=?4",
            params![raw, next, db::now(), id],
        )?;
        id
    } else {
        tx.execute("INSERT INTO routines(config,enabled,next_at,created_at,updated_at) VALUES (?1,1,?2,?3,?3)",params![raw,next,db::now()])?;
        let id = tx.last_insert_rowid();
        // Its owning bot hears of its failures (`axe bot unsubscribe --routine`).
        crate::subscription::default_routine(&tx, actor, template.owner.as_deref(), id)?;
        id
    };
    audit(&tx, id, actor, "saved", &raw)?;
    tx.commit()?;
    Ok(id)
}
pub fn change(conn: &mut Connection, actor: &Actor, id: i64, action: &str, now: i64) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let r = get(&tx, id)?;
    if r.archived {
        bail!("routine is archived");
    }
    let (enabled, archived, next) = match action {
        "pause" => (false, false, r.next_at),
        "resume" => (
            true,
            false,
            if r.enabled {
                r.next_at
            } else {
                r.template.next(now)?
            },
        ),
        "archive" => (false, true, r.next_at),
        _ => bail!("invalid routine action"),
    };
    tx.execute(
        "UPDATE routines SET enabled=?1,archived=?2,next_at=?3,updated_at=?4 WHERE id=?5",
        params![enabled, archived, next, db::now(), id],
    )?;
    audit(&tx, id, actor, action, "")?;
    if action == "archive" {
        crate::subscription::drop_source(
            &tx,
            actor,
            "routine",
            &id.to_string(),
            "routine archived",
        )?;
    }
    tx.commit()?;
    Ok(())
}
fn occurrence(
    conn: &Transaction,
    actor: &Actor,
    r: &Routine,
    identity: &str,
    scheduled: Option<i64>,
) -> Result<i64> {
    if let Some(task) = conn
        .query_row(
            "SELECT task_id FROM routine_occurrences WHERE routine_id=?1 AND identity=?2",
            params![r.id, identity],
            |r| r.get(0),
        )
        .optional()?
    {
        return Ok(task);
    }
    let t = &r.template;
    // The task action (validation, events, subscriber fan-out), with the
    // occurrence named in its `created` event.
    let task = db::add_task_in(
        conn,
        actor,
        &db::NewTask {
            agent: t.agent.as_deref(),
            title: &t.title,
            detail: &t.detail,
            state: "pending",
        },
        &[],
        t.workload.as_deref(),
        None,
        &db::Fields {
            owner: Some(owner(conn, r)?),
            repos: t.repos.clone(),
            labels: t.labels.clone(),
            uses: None,
            node: None,
        },
        Some(&format!("routine={} occurrence={identity}", r.id)),
        &|task| {
            conn.execute("INSERT INTO routine_occurrences(routine_id,identity,scheduled_at,task_id,snapshot,created_at) VALUES (?1,?2,?3,?4,?5,?6)",params![r.id,identity,scheduled,task,serde_json::to_string(t)?,db::now()])?;
            Ok(())
        },
    )?;
    audit(
        conn,
        r.id,
        actor,
        "triggered",
        &json!({"task_id":task,"identity":identity}).to_string(),
    )?;
    Ok(task)
}
pub fn trigger(conn: &mut Connection, actor: &Actor, id: i64, key: &str) -> Result<i64> {
    if key.is_empty() || key.len() > 128 {
        bail!("manual request key must contain 1..128 bytes");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let r = get(&tx, id)?;
    let identity = format!("manual:{key}");
    // Retries still return their original task after archival.
    let old = tx
        .query_row(
            "SELECT task_id FROM routine_occurrences WHERE routine_id=?1 AND identity=?2",
            params![id, identity],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(task) = old {
        return Ok(task);
    }
    if r.archived {
        bail!("routine is archived");
    }
    let task = occurrence(&tx, actor, &r, &identity, None)?;
    tx.commit()?;
    Ok(task)
}
pub fn tick(conn: &mut Connection, now: i64) -> Result<usize> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let due: Vec<_> = list(&tx)?
        .into_iter()
        .filter(|r| r.enabled && !r.archived && r.next_at <= now)
        .collect();
    for r in &due {
        let at = r.template.latest(now)?.max(r.next_at);
        occurrence(
            &tx,
            &Actor::new("scheduler"),
            r,
            &format!("scheduled:{at}"),
            Some(at),
        )?;
        tx.execute(
            "UPDATE routines SET next_at=?1 WHERE id=?2",
            params![r.template.next(now)?, r.id],
        )?;
    }
    tx.commit()?;
    Ok(due.len())
}
pub fn history(conn: &Connection, id: i64, before: i64) -> Result<Vec<Value>> {
    get(conn, id)?;
    let mut q = conn.prepare("SELECT o.id,o.identity,o.scheduled_at,o.task_id,o.snapshot,o.created_at,t.state,t.title FROM routine_occurrences o JOIN tasks t ON t.id=o.task_id WHERE o.routine_id=?1 AND o.id<?2 ORDER BY o.id DESC LIMIT 100")?;
    let rows = q.query_map(params![id,before], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"identity":r.get::<_,String>(1)?,"scheduled_at":r.get::<_,Option<i64>>(2)?,"task_id":r.get::<_,i64>(3)?,"snapshot":serde_json::from_str::<Value>(&r.get::<_,String>(4)?).unwrap_or(Value::Null),"created_at":r.get::<_,String>(5)?,"state":r.get::<_,String>(6)?,"title":r.get::<_,String>(7)?})))?.collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}
pub fn backlink(conn: &Connection, task: i64) -> Result<Option<Value>> {
    Ok(conn.query_row("SELECT routine_id,identity,scheduled_at,snapshot FROM routine_occurrences WHERE task_id=?1",[task],|r|Ok(json!({"routine_id":r.get::<_,i64>(0)?,"identity":r.get::<_,String>(1)?,"scheduled_at":r.get::<_,Option<i64>>(2)?,"snapshot":serde_json::from_str::<Value>(&r.get::<_,String>(3)?).unwrap_or(Value::Null)}))).optional()?)
}
/// Records on the routine that created `task` that its pre-check skipped
/// the agent (a `pre-check-skipped` event).
pub(crate) fn pre_check_skipped(conn: &Connection, actor: &Actor, task: i64) -> Result<()> {
    let id: Option<i64> = conn
        .query_row(
            "SELECT routine_id FROM routine_occurrences WHERE task_id=?1",
            [task],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = id {
        audit(
            conn,
            id,
            actor,
            "pre-check-skipped",
            &json!({ "task_id": task }).to_string(),
        )?;
    }
    Ok(())
}
/// The profile of the routine occurrence that created `task`, when its
/// snapshot sets any profile field.
pub fn profile(conn: &Connection, task: i64) -> Result<Option<Profile>> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT routine_id, snapshot FROM routine_occurrences WHERE task_id=?1",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((id, raw)) = row else {
        return Ok(None);
    };
    let t: Template = serde_json::from_str(&raw).context("routine snapshot")?;
    let set =
        t.pre_check.is_some() || t.model.is_some() || t.effort.is_some() || t.skills.is_some();
    Ok(set.then_some(Profile {
        routine: id,
        pre_check: t.pre_check,
        model: t.model,
        effort: t.effort,
        skills: t.skills,
    }))
}
/// The routine and `use` list of the routine occurrence that created
/// `task`, when its snapshot sets one.
pub fn occurrence_uses(
    conn: &Connection,
    task: i64,
) -> Result<Option<(i64, Vec<crate::rule::Use>)>> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT routine_id, snapshot FROM routine_occurrences WHERE task_id=?1",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((id, raw)) = row else {
        return Ok(None);
    };
    let t: Template = serde_json::from_str(&raw).context("routine snapshot")?;
    t.uses
        .map(|u| Ok((id, crate::rule::parse_uses(&u)?)))
        .transpose()
}
pub fn events(conn: &Connection, id: i64, before: i64) -> Result<Vec<Value>> {
    get(conn, id)?;
    Ok(conn.prepare("SELECT id,at,actor,session,kind,body FROM routine_events WHERE routine_id=?1 AND id<?2 ORDER BY id DESC LIMIT 100")?.query_map(params![id,before],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"at":r.get::<_,String>(1)?,"actor":r.get::<_,String>(2)?,"session":r.get::<_,Option<String>>(3)?,"kind":r.get::<_,String>(4)?,"body":r.get::<_,String>(5)?})))?.collect::<rusqlite::Result<_>>()?)
}
pub fn now() -> i64 {
    Utc::now().timestamp()
}
