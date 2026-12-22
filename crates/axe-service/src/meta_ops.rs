//! Stats, usage, overview, views, refs, config, version, routing and store
//! stats operations.
use axe_core::{attention, bot, channels, db, flow, refs, routine, usage};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

/// Request body for `usage.ingest`.
#[derive(Serialize, Deserialize)]
pub struct UsageIngest {
    pub items: Vec<usage::IngestItem>,
}

pub static STATS_HISTORY: Op = Op {
    id: "stats.history",
    kind: OpKind::Read,
    summary: "Show historical task and run counts",
    http: Route {
        method: "GET",
        path: "/api/stats/history",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(db::stats_history(&call.host.conn(true))?),
};

pub static STATS_COST: Op = Op {
    id: "stats.cost",
    kind: OpKind::Read,
    summary: "Show token and cost usage statistics",
    http: Route {
        method: "GET",
        path: "/api/stats/cost",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let now = routine::now();
        let bound = |name, default: &str| {
            let s = call.req.query(name).unwrap_or(default);
            flow::parse_bound(s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
        };
        let (since, until) = (bound("since", "30d")?, bound("until", "0s")?);
        let step_days = match call.req.query("step_days") {
            None => None,
            Some(s) => {
                let days = s
                    .parse::<i64>()
                    .ok()
                    .filter(|d| {
                        *d > 0 && (until - since).max(0) / (d * 86_400) < usage::MAX_SERIES_BUCKETS
                    })
                    .ok_or_else(|| ServiceError::bad_request(format!("invalid step_days: {s}")))?;
                Some(days)
            }
        };
        let tz = match call.req.query("tz") {
            None => None,
            Some(s) => Some(
                s.parse::<chrono_tz::Tz>()
                    .map_err(|_| ServiceError::bad_request(format!("invalid tz: {s}")))?,
            ),
        };
        let breakdown = call.req.query("breakdown");
        if let Some(b) = breakdown.filter(|b| !usage::BREAKDOWNS.contains(b)) {
            return Err(ServiceError::bad_request(format!("invalid breakdown: {b}")));
        }
        let query = usage::CostQuery {
            label: call
                .req
                .query("label")
                .or_else(|| call.req.query("project")),
            owner: call.req.query("owner"),
            source: call.req.query("source"),
            bot: call.req.query("bot"),
            routine: call.req.query("routine"),
            agent: call.req.query("agent"),
            workload: call.req.query("workload"),
            goal: call.req.query("goal"),
            model: call.req.query("model"),
            breakdown,
            options: call.req.flag("options"),
            tz,
        };
        // The range as asked: `7d` stays one key while its seconds move.
        let key = format!(
            "{:?} {:?} {step_days:?} {query:?}",
            call.req.query("since"),
            call.req.query("until"),
        );
        let conn = call.host.conn(true);
        Reply::ok(call.host.cost_cache().report(&conn, key, until, || {
            usage::cost_stats(&conn, since, until, step_days, &query)
        })?)
    },
};

pub static STATS_ATTENTION: Op = Op {
    id: "stats.attention",
    kind: OpKind::Read,
    summary: "Show owner attention and escalation statistics",
    http: Route {
        method: "GET",
        path: "/api/stats/attention",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let now = routine::now();
        let bound = |name, default: &str| {
            let s = call.req.query(name).unwrap_or(default);
            flow::parse_bound(s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
        };
        let (since, until) = (bound("since", "30d")?, bound("until", "0s")?);
        if since >= until {
            return Err(ServiceError::bad_request("since must be before until"));
        }
        let step_days = match call.req.query("step_days") {
            None => None,
            Some(s) => Some(
                s.parse::<i64>()
                    .ok()
                    .filter(|d| {
                        *d > 0 && (until - since) / (d * 86_400) < usage::MAX_SERIES_BUCKETS
                    })
                    .ok_or_else(|| ServiceError::bad_request(format!("invalid step_days: {s}")))?,
            ),
        };
        let tz = match call.req.query("tz") {
            None => None,
            Some(s) => Some(
                s.parse::<chrono_tz::Tz>()
                    .map_err(|_| ServiceError::bad_request(format!("invalid tz: {s}")))?,
            ),
        };
        let heatmap_days = match call.req.query("heatmap_days") {
            None => None,
            Some(s) => Some(
                s.parse::<i64>()
                    .ok()
                    .filter(|d| (1..=attention::MAX_HEATMAP_DAYS).contains(d))
                    .ok_or_else(|| {
                        ServiceError::bad_request(format!("invalid heatmap_days: {s}"))
                    })?,
            ),
        };
        let conn = call.host.conn(true);
        let query = attention::Query {
            since,
            until,
            step_days,
            tz,
            owner: channels::telegram_owner(&conn)?,
            bot: call.req.query("bot").filter(|b| !b.is_empty()),
            now,
            heatmap_days,
        };
        Reply::ok(attention::stats(&conn, &query)?)
    },
};

pub static STATS_FLOW: Op = Op {
    id: "stats.flow",
    kind: OpKind::Read,
    summary: "Show task flow and throughput statistics for a label",
    http: Route {
        method: "GET",
        path: "/api/stats/flow",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let now = routine::now();
        let label = call
            .req
            .query("label")
            .or_else(|| call.req.query("project"))
            .ok_or_else(|| ServiceError::bad_request("label is required"))?;
        let bound = |name, default: &str| {
            let s = call.req.query(name).unwrap_or(default);
            flow::parse_bound(s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
        };
        let q = flow::Query {
            label,
            since: bound("since", "14d")?,
            until: bound("until", "0s")?,
            workload: call.req.query("workload"),
            origin: call.req.query("origin"),
        };
        if let Some(o) = q.origin.filter(|o| !flow::ORIGINS.contains(o)) {
            return Err(ServiceError::bad_request(format!("invalid origin: {o}")));
        }
        Reply::ok(flow::stats(&call.host.conn(true), &q)?)
    },
};

pub static USAGE_CATALOG: Op = Op {
    id: "usage.catalog",
    kind: OpKind::Read,
    summary: "List runs awaiting usage backfill",
    http: Route {
        method: "GET",
        path: "/api/usage/catalog",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(usage::catalog(&call.host.conn(true))?),
};

pub static USAGE_INGEST: Op = Op {
    id: "usage.ingest",
    kind: OpKind::Write,
    summary: "Ingest parsed run usage items",
    http: Route {
        method: "POST",
        path: "/api/usage/ingest",
    },
    legacy: &[],
    cli: None,
    perm: "usage.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: |call| {
        let batch: UsageIngest = call.req.json()?;
        let changed = usage::ingest(&mut call.host.conn(false), &batch.items)
            .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
        Reply::ok(json!({ "changed": changed }))
    },
};

pub static OVERVIEW: Op = Op {
    id: "meta.overview",
    kind: OpKind::Read,
    summary: "Show instance overview with admission and bot summaries",
    http: Route {
        method: "GET",
        path: "/api/overview",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let (overview, bots) = {
            let conn = call.host.conn(true);
            let overview = db::overview(&conn)?;
            let bots = bot::list(&conn)?
                .iter()
                .map(bot::summary)
                .collect::<Vec<_>>();
            (overview, bots)
        };
        let mut v =
            serde_json::to_value(overview).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
        v["admission"] = call.host.admission_view();
        v["bots"] = json!(bots);
        Reply::ok(v)
    },
};

pub static VIEW: Op = Op {
    id: "meta.view",
    kind: OpKind::Read,
    summary: "Render a named owner view",
    http: Route {
        method: "GET",
        path: "/api/views/{view}",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let view = call.req.param("view");
        let bot = call.req.query("bot").unwrap_or("");
        let arg = call.req.query("arg").unwrap_or("");
        let text = call.host.owner_view(view, bot, arg)?;
        Reply::ok(json!({"view": view, "text": text}))
    },
};

pub static REFS: Op = Op {
    id: "meta.refs",
    kind: OpKind::Read,
    summary: "Resolve a batch of preview refs for the caller",
    http: Route {
        method: "GET",
        path: "/api/refs",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let ids: Vec<String> = call
            .req
            .query("ids")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if ids.is_empty() {
            return Err(ServiceError::bad_request(
                "ids: one or more KIND:ID, comma-separated",
            ));
        }
        if ids.len() > refs::RESOLVE_CAP {
            return Err(ServiceError::bad_request(format!(
                "ids: at most {} refs per request",
                refs::RESOLVE_CAP
            )));
        }
        let who = {
            let conn = call.host.conn(true);
            call.caller
                .chat_principal(&conn, None, None)
                .unwrap_or_default()
        };
        let resolved = call
            .host
            .resolve_refs(&who, call.caller.checked.as_ref(), &ids)?;
        Reply::ok(json!({"refs": resolved}))
    },
};

pub static SEARCH: Op = Op {
    id: "meta.search",
    kind: OpKind::Read,
    summary: "Search bots, tasks, docs and blobs by normalized substring metadata",
    http: Route {
        method: "GET",
        path: "/api/search",
    },
    legacy: &[],
    cli: None,
    perm: "chat.member",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let q = call.req.query("q").unwrap_or_default().to_string();
        let kinds = match call.req.query("kinds") {
            Some(raw) if !raw.trim().is_empty() => {
                let mut parsed = Vec::new();
                for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    let k = axe_core::search::SearchKind::parse(part).ok_or_else(|| {
                        ServiceError::bad_request(format!(
                            "kinds: unknown kind {part:?} (expected bot, task, doc, blob)"
                        ))
                    })?;
                    if !parsed.contains(&k) {
                        parsed.push(k);
                    }
                }
                parsed
            }
            _ => axe_core::search::SearchKind::ALL.to_vec(),
        };
        let scope_chat_id = match call.req.query("scope") {
            Some(raw) if !raw.trim().is_empty() => {
                let trimmed = raw.trim();
                let id_s = trimmed.strip_prefix("chat:").ok_or_else(|| {
                    ServiceError::bad_request(format!("scope: expected chat:<id>, got {trimmed:?}"))
                })?;
                let id = id_s.parse::<i64>().map_err(|_| {
                    ServiceError::bad_request(format!("scope: invalid chat id {id_s:?}"))
                })?;
                Some(id)
            }
            _ => None,
        };
        let limit = match call.req.query("limit") {
            Some(raw) if !raw.trim().is_empty() => {
                let n = raw.trim().parse::<usize>().map_err(|_| {
                    ServiceError::bad_request(format!(
                        "limit: expected positive integer, got {raw:?}"
                    ))
                })?;
                Some(n)
            }
            _ => None,
        };
        let cursor = call.req.query("cursor").map(str::to_string);
        let who = {
            let conn = call.host.conn(true);
            call.caller
                .chat_principal(&conn, None, None)
                .unwrap_or_default()
        };
        let resp = call.host.search(
            &who,
            call.caller.checked.as_ref(),
            &q,
            &kinds,
            scope_chat_id,
            limit,
            cursor.as_deref(),
        )?;
        Reply::ok(resp)
    },
};

pub static CONFIG: Op = Op {
    id: "meta.config",
    kind: OpKind::Read,
    summary: "Show server configuration and paths",
    http: Route {
        method: "GET",
        path: "/api/config",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.server_config()?),
};

pub static VERSION: Op = Op {
    id: "meta.version",
    kind: OpKind::Read,
    summary: "Show server version, protocol levels and capabilities",
    http: Route {
        method: "GET",
        path: "/api/version",
    },
    legacy: &[],
    cli: None,
    perm: "meta.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.server_version()),
};

pub static ROUTING: Op = Op {
    id: "meta.routing",
    kind: OpKind::Read,
    summary: "Show effective harness and runtime routing",
    http: Route {
        method: "GET",
        path: "/api/routing",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.server_routing()?),
};

pub static OPS: Op = Op {
    id: "meta.ops",
    kind: OpKind::Read,
    summary: "Discover operations visible to the caller",
    http: Route {
        method: "GET",
        path: "/api/meta/ops",
    },
    legacy: &[],
    cli: None,
    perm: "meta.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let conn = call.host.conn(true);
        let catalog = crate::catalog::for_caller(&conn, call.caller, call.req.query("outlet"))?;
        Reply::ok(catalog)
    },
};

pub static STORE_STATS: Op = Op {
    id: "store.stats",
    kind: OpKind::Read,
    summary: "Show blob and doc store totals",
    http: Route {
        method: "GET",
        path: "/api/store/stats",
    },
    legacy: &[],
    cli: None,
    perm: "doc.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.store_stats()?),
};
