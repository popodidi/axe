//! Server notices are addressed to the owner directly. The destination
//! is independent of subscriptions and of the delayed Telegram fallback.
//! Every notice is logged; one that Desktop does not show is `inbox_only`.
use super::{inbox, insert, mark, sinks, New, OWNER};
use crate::{remote, runtime};
use anyhow::{Context, Result};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Delivery {
    #[default]
    Telegram,
    Desktop,
    Both,
}

pub(super) fn delivery(config: &Value) -> Result<Delivery> {
    serde_json::from_value(config["server_notices"].clone())
        .context("server_notices must be desktop, telegram or both")
}

pub fn destination(conn: &Connection) -> Result<Delivery> {
    let desktop = sinks(conn, OWNER)?
        .into_iter()
        .find(|s| s.sink == "desktop")
        .expect("every sink listed");
    delivery(&desktop.config)
}

/// Whether the owner has this very notice unread already, as the last word on
/// its thing (the server has no such: its notices are about many). Asked for
/// one that goes to Telegram only: its sender tries again until Telegram took
/// it, which without Telegram is never.
fn told(conn: &Connection, n: &New) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM notifications WHERE principal=?1 AND group_ref=?2
           AND read_at IS NULL AND kind=?3 AND title=?4 AND body=?5
           AND (?2=?6 OR id=(SELECT MAX(id) FROM notifications
             WHERE principal=?1 AND group_ref=?2)))",
        params![n.principal, n.group, n.kind, n.title, n.body, inbox::SERVER],
        |r| r.get(0),
    )?)
}

fn notice(kind: &str, source_ref: String, group: String, text: &str, data: Value) -> New<'static> {
    let (title, body) = text.split_once('\n').unwrap_or((text, ""));
    // Long access and conflict explanations belong in the banner body.
    let (title, body) = if title.chars().count() > 90 {
        text.strip_prefix("axe: ")
            .unwrap_or(text)
            .split_once(": ")
            .unwrap_or(("Axe server", text))
    } else {
        (title, body)
    };
    New {
        principal: OWNER,
        kind: kind.into(),
        origin_channel: String::new(),
        source_ref,
        title: title.into(),
        body: body.into(),
        severity: "high",
        data,
        group,
        inbox_only: false,
    }
}

/// What a server notice is about.
#[derive(Clone, Copy, Debug)]
pub enum About<'a> {
    Server,
    Node(&'a str),
    /// These services keep crashing.
    Services(&'a [String]),
}

/// The node watch sends periodic reminders. Keep only its latest status
/// unread per node, without collapsing unrelated access or service events.
/// A notice of several services is one banner, and news of each of them.
/// Without `banner` only the Inbox shows it.
pub fn owner(conn: &mut Connection, about: About, text: &str, banner: bool) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let add = |n: New| -> Result<()> {
        let n = New {
            inbox_only: n.inbox_only || !banner,
            ..n
        };
        if !banner && told(&tx, &n)? {
            return Ok(());
        }
        if n.kind == "server.node" {
            mark(
                &tx,
                OWNER,
                "kind='server.node' AND source_ref=json_extract(?2,'$')",
                &json!(n.source_ref),
            )?;
        }
        insert(&tx, &n).map(drop)
    };
    match about {
        About::Node(id) => {
            let source = format!("node:{id}");
            let data = json!({"node":id});
            add(notice("server.node", source.clone(), source, text, data))?;
        }
        About::Services(names) if !names.is_empty() => {
            for (i, name) in names.iter().enumerate() {
                add(New {
                    inbox_only: i > 0,
                    ..notice(
                        "server.notice",
                        inbox::SERVER.into(),
                        format!("service:{name}"),
                        text,
                        json!({"event":"crash_loop","service":name}),
                    )
                })?;
            }
        }
        About::Server | About::Services(_) => {
            let (source, group) = (inbox::SERVER.into(), inbox::SERVER.into());
            add(notice("server.notice", source, group, text, json!({})))?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// A runtime alert can close a previous notice even after a destination
/// change or when a login result belongs to a Telegram chat. Only persist
/// the fields needed for display, deduplication and recovery. Without
/// `banner` only the Inbox shows it. Whether it is new.
pub fn runtime(
    conn: &mut Connection,
    node: &str,
    a: &Value,
    text: Option<&str>,
    banner: bool,
) -> Result<bool> {
    let name = a["runtime"].as_str().unwrap_or_default();
    let nearly = a["class"] == runtime::NEARLY_OUT;
    let recovered = a["state"] == runtime::OK && !nearly;
    if text.is_none() && !recovered {
        return Ok(false);
    }
    let model = a["quota"]["model"].as_str();
    let group = inbox::runtime_group(node, name);
    let mut source = group.clone();
    if let Some(m) = model {
        source.push_str(&format!(":model:{m}"));
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let window = a["quota"]["resets_at"].as_i64().or(a["until"].as_i64());
    // Include read rows too: dismissing a banner or restarting the node
    // must not make the same family, class and window eligible again. One
    // that only the Inbox showed was no banner yet.
    let kind = if nearly {
        "server.nearly_out"
    } else if recovered || a["state"] == runtime::REMOVED {
        "server.runtime_result"
    } else {
        "server.runtime"
    };
    if (nearly || model.is_some())
        && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notifications WHERE principal=?1
         AND kind=?2 AND source_ref=?3 AND json_extract(data,'$.window') IS ?4
         AND (inbox_only=0 OR NOT ?5))",
            params![OWNER, kind, source, window, banner],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(false);
    }
    let new = text.map(|text| {
        let data = json!({"node":node,"runtime":name,"provider":a["provider"],"window":window,"model":model});
        New {
            inbox_only: !banner,
            ..notice(kind, source.clone(), group, text, data)
        }
    });
    if let Some(n) = &new {
        if !banner && told(&tx, n)? {
            return Ok(false);
        }
    }
    // Replace an earlier warning for the same login, including when
    // the node retries after the Telegram half of a dual delivery failed.
    if recovered || (text.is_some() && !nearly) {
        mark(
            &tx,
            OWNER,
            "kind='server.runtime' AND source_ref=json_extract(?2,'$.source')
             AND json_extract(data,'$.provider') IS json_extract(?2,'$.provider')",
            &json!({"source":source, "provider":a["provider"]}),
        )?;
    }
    if let Some(n) = &new {
        if nearly || model.is_some() {
            mark(
                &tx,
                OWNER,
                "kind='server.nearly_out' AND source_ref=json_extract(?2,'$')",
                &json!(source),
            )?;
        }
        insert(&tx, n)?;
    }
    tx.commit()?;
    Ok(text.is_some())
}

/// A passing periodic probe may have no alert of its own. Only use a
/// fresh report from the node that raised the notice.
pub fn reported(conn: &mut Connection, node: &str, report: &Value) -> Result<()> {
    let Some(list) = report["list"].as_array() else {
        return Ok(());
    };
    let mut ids = Vec::new();
    let mut stmt = conn.prepare(
        "SELECT id, kind, data FROM notifications WHERE principal=?1 AND read_at IS NULL
         AND kind IN ('server.runtime','server.nearly_out') AND json_extract(data,'$.node')=?2",
    )?;
    let rows = stmt.query_map(params![OWNER, node], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (id, kind, data) = row?;
        let d: Value = serde_json::from_str(&data)?;
        let resolved = match list.iter().find(|r| r["name"] == d["runtime"]) {
            None => report["managed"] == true,
            Some(r) if d["model"].is_string() => {
                runtime::model_notice_resolved(r, &d, kind == "server.nearly_out", remote::epoch())
            }
            Some(r) if kind == "server.nearly_out" => d["window"].as_i64().is_some_and(|w| {
                remote::epoch() >= w
                    || r["quota"]["resets_at"]
                        .as_i64()
                        .is_some_and(|reset| reset > w)
            }),
            Some(r) if d["provider"].is_string() => {
                !r["providers"].as_array().is_some_and(|providers| {
                    providers.iter().any(|p| {
                        p["id"] == d["provider"] && p["state"] == crate::failure::OUT_OF_CREDIT
                    })
                })
            }
            Some(r) => r["state"] == runtime::OK,
        };
        if resolved {
            ids.push(id);
        }
    }
    drop(stmt);
    if !ids.is_empty() {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        mark(
            &tx,
            OWNER,
            "id IN (SELECT value FROM json_each(?2))",
            &json!(ids),
        )?;
        tx.commit()?;
    }
    Ok(())
}
