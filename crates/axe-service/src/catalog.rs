//! Live operation catalog (`GET /api/meta/ops`), caller-scoped filtering,
//! JSON Schema descriptors, and MCP tool projections derived from [`crate::OPS`].
use std::collections::BTreeSet;

use axe_core::iam;
use axe_core::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::{Caller, Class, Op, OpKind, ServiceError, OPS};

/// Version of the `GET /api/meta/ops` catalog response shape.
pub const CATALOG_VERSION: u32 = 1;

/// Operations excluded from the MCP tool outlet (`outlets.mcp == false`).
///
/// These are either meta-discovery itself (MCP has `tools/list`), interactive
/// pairing/login flows that mint one-time browser/Desktop credentials,
/// cryptographic sealed-form/sealed-message payloads that require client-side
/// P-256 sealing, or internal node/usage maintenance operations.
pub const MCP_EXCLUDED: &[&str] = &[
    "meta.ops",
    "form.submit",
    "bot.tg_send_sealed",
    "web.login-link",
    "token.pair",
    "usage.ingest",
    "node.reconcile",
    "telemetry.max",
];

/// Operations whose execution interacts with external systems beyond axe's own
/// store (`ToolAnnotations.openWorldHint == true`).
pub const OPEN_WORLD_OPS: &[&str] = &[
    "bot.tg_send",
    "bot.tg_edit",
    "bot.tg_pin",
    "bot.tg_unpin",
    "bot.tg_react",
    "bot.tg_delete",
    "bot.tg_typing",
    "bot.channel_connect",
    "bot.channel_set",
    "bot.channel_pair",
    "form.ask",
    "tunnel.add",
    "tunnel.extend",
    "repo.set",
];

/// Reads whose JSON reply the server may compress for a client that accepts
/// it (`crates/axe-server/src/server/compress.rs`): long lists and series.
///
/// An allow-list, because the length of a compressed reply tells something
/// about its content (BREACH): a reply that holds a secret next to text
/// someone else may choose must stay plain, and an operation nobody listed
/// here does. So keep out anything that carries, or may quote, a
/// credential: tokens, IAM, sealed forms, runtime logins, chat and Telegram
/// messages (login links), run, service and node logs, a service's
/// environment, tunnels, signed blob links and the server's config.
pub const COMPRESSED: &[&str] = &[
    "ask.list",
    "blob.list",
    "bot.list",
    "bot.runs",
    "bot.show",
    "doc.attachments",
    "doc.comments",
    "doc.diff",
    "doc.list",
    "doc.log",
    "doc.show",
    "goal.list",
    "goal.log",
    "goal.show",
    "meta.ops",
    "meta.refs",
    "node.list",
    "node.metrics",
    "node.show",
    "node.tunnels",
    "pin.list",
    "routine.list",
    "routine.log",
    "routine.show",
    "routine.tasks",
    "rule.list",
    "rule.log",
    "run.list",
    "session.list",
    "stats.attention",
    "stats.cost",
    "stats.flow",
    "stats.history",
    "task.list",
    "task.log",
    "task.show",
    "task.states",
    "usage.catalog",
];

/// Valid outlet filter values for `GET /api/meta/ops?outlet=...`.
pub const OUTLETS: &[&str] = &["api", "cli", "call", "mcp"];

/// Response payload of `GET /api/meta/ops`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Catalog {
    pub version: u32,
    pub ops: Vec<OpDescriptor>,
}

/// One operation in the live discovery catalog.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpDescriptor {
    /// Stable operation id (`<noun>.<verb>`, e.g. `task.list`).
    pub id: String,
    /// Operation kind: `"read"`, `"write"`, or `"destructive"`.
    pub kind: String,
    /// One-line description.
    pub summary: String,
    /// Canonical HTTP route (always under `/api/`).
    pub http: RouteDescriptor,
    /// Compiled CLI noun and verb (`["task", "list"]`), when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli: Option<[String; 2]>,
    /// Outlets where this operation is advertised.
    pub outlets: Outlets,
    /// Path parameter names in route order (matching `{name}` segments).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path_params: Vec<String>,
    /// Query parameter names accepted on the canonical route.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub query_params: Vec<String>,
    /// MCP tool name (`<noun>_<verb>`), when `outlets.mcp` is true.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_name: Option<String>,
    /// MCP `ToolAnnotations` derived from `OpKind` and operation metadata.
    pub annotations: ToolAnnotations,
    /// JSON Schema (2020-12) for the flat input object (path + query + body).
    pub input_schema: Value,
    /// JSON Schema (2020-12) for the JSON response body.
    pub output_schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RouteDescriptor {
    pub method: String,
    pub path: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Outlets {
    pub api: bool,
    pub cli: bool,
    pub call: bool,
    pub mcp: bool,
}

/// MCP `ToolAnnotations` derived from [`OpKind`] and operation metadata.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    pub title: String,
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub idempotent_hint: bool,
    pub open_world_hint: bool,
}

/// MCP `Tool` entry emitted by `tools/list`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    pub annotations: ToolAnnotations,
}

/// Canonical MCP tool name for an operation id (`<noun>.<verb>` -> `<noun>_<verb>`).
pub fn mcp_tool_name(op_id: &str) -> String {
    op_id.replace('.', "_")
}

/// Derives `Outlets` for `op`.
pub fn outlets_of(op: &Op) -> Outlets {
    Outlets {
        api: true,
        cli: op.cli.is_some(),
        call: true,
        mcp: !MCP_EXCLUDED.contains(&op.id),
    }
}

/// Derives MCP `ToolAnnotations` from `op.kind`, `op.http.method`, and `OPEN_WORLD_OPS`.
pub fn annotations_of(op: &Op) -> ToolAnnotations {
    let open_world_hint = OPEN_WORLD_OPS.contains(&op.id);
    match op.kind {
        OpKind::Read => ToolAnnotations {
            title: op.id.to_string(),
            read_only_hint: true,
            destructive_hint: false,
            idempotent_hint: true,
            open_world_hint: false,
        },
        OpKind::Write => ToolAnnotations {
            title: op.id.to_string(),
            read_only_hint: false,
            destructive_hint: false,
            idempotent_hint: op.http.method == "PUT",
            open_world_hint,
        },
        OpKind::Destructive => ToolAnnotations {
            title: op.id.to_string(),
            read_only_hint: false,
            destructive_hint: true,
            idempotent_hint: false,
            open_world_hint,
        },
    }
}

/// Path parameters declared in `op.http.path` (`{name}` segments), in order.
pub fn path_params_of(op: &Op) -> Vec<String> {
    op.http
        .segments()
        .filter_map(|seg| seg.strip_prefix('{').and_then(|s| s.strip_suffix('}')))
        .map(str::to_string)
        .collect()
}

/// Query parameters accepted on `op`'s canonical route.
///
/// Non-GET operations declare their query parameters explicitly here so
/// `axe call` and `axe mcp` route them to the query string rather than the JSON
/// body. GET operations also forward any non-path argument as a query parameter.
pub fn query_params_of(op: &Op) -> &'static [&'static str] {
    match op.id {
        // Non-GET operations that accept query parameters.
        "runtimes.rm" => &["pending"],
        "stt.rm" => &["force"],
        "doc.rm" => &["detach"],
        "doc.comment_rm" => &["reply"],
        "rc.set" | "rc.do" | "rc.run" | "rc.ask" => &["timeout_ms", "reason"],
        // GET operations with well-known query parameters.
        "meta.ops" => &["outlet"],
        "telemetry.max" => &["activity"],
        "task.list" => &[
            "state", "owner", "label", "repo", "node", "goal", "routine", "all", "limit", "fields",
            "q", "since",
        ],
        "task.log" => &["limit", "before", "after"],
        "rule.list" => &["owner", "label", "repo", "goal", "bot", "workload"],
        "rule.log" => &["limit", "before"],
        "rule.explain" => &["task", "bot", "channel", "context"],
        "goal.list" => &["state", "owner", "label", "all"],
        "goal.show" => &["trajectory"],
        "goal.log" => &["limit", "before"],
        "routine.list" => &["owner", "label", "all"],
        "routine.log" => &["limit", "before"],
        "doc.list" => &["prefix"],
        "doc.show" => &["path", "version", "have"],
        "doc.log" => &["path"],
        "doc.diff" => &["path", "from", "to"],
        "doc.attachments" => &["scope"],
        "doc.comments" => &["path", "state", "version"],
        "blob.list" => &["refs"],
        "service.list" => &["owner", "kind", "label", "all"],
        "service.log" => &["lines"],
        "tunnel.list" => &["all"],
        "tunnel.show" => &["limit"],
        "ask.list" => &["since", "until", "label", "bot", "kind", "unrated"],
        "ask.stats" => &["since", "until", "label", "bot", "kind"],
        "ask.retro" => &["since", "until", "label", "bot", "limit"],
        "form.list" => &["target", "state"],
        "iam.list" => &["principal", "perm", "resource"],
        "token.list" => &["kind", "all"],
        "bot.list" => &["all", "label"],
        "bot.log" => &["limit", "before"],
        "bot.activity" => &["limit", "before"],
        "bot.inbox" => &["take", "run", "undelivered"],
        "bot.runs" => &[
            "bot", "context", "live", "since", "until", "before", "limit",
        ],
        "bot.run_log" => &["offset", "limit", "tail"],
        "bot.board" => &["since"],
        "bot.channel_events" => &["limit"],
        "bot.tg_history" => &["chat", "limit", "before"],
        "chat.list" => &["bot", "archived", "q", "cursor"],
        "chat.log" => &["limit", "before", "after"],
        "chat.thread" => &["limit", "before"],
        "rc.show" => &["paths", "reason", "timeout_ms"],
        "node.list" => &["all"],
        "node.logs" => &["lines"],
        "node.metrics" | "node.tunnels" => &["range"],
        "run.list" => &["task", "live", "since", "until", "before", "limit"],
        "run.log" => &["offset", "limit", "tail"],
        "session.list" => &["limit"],
        "stats.cost" => &[
            "since",
            "until",
            "step_days",
            "tz",
            "label",
            "owner",
            "source",
            "bot",
            "routine",
            "agent",
            "workload",
            "goal",
            "model",
            "breakdown",
            "options",
        ],
        "stats.attention" => &["since", "until", "step_days", "tz", "bot", "heatmap_days"],
        "stats.flow" => &["label", "since", "until", "workload", "origin"],
        "meta.view" => &["bot", "arg"],
        "meta.refs" | "task.states" => &["ids"],
        "inbox.list" => &["before", "archived"],
        "inbox.show" => &["group", "before", "archived"],
        "notification.list" => &["principal", "unread", "limit", "before"],
        "subscription.list" => &["principal"],
        _ => &[],
    }
}

/// Required query parameters on GET operations.
fn required_query_params(op_id: &str) -> &'static [&'static str] {
    match op_id {
        "doc.show" | "doc.log" | "doc.diff" | "doc.comments" => &["path"],
        "stats.flow" => &["label"],
        "inbox.show" => &["group"],
        "meta.refs" | "task.states" => &["ids"],
        _ => &[],
    }
}

/// Operations whose JSON response is a top-level JSON array rather than a JSON
/// object.
fn returns_array(op_id: &str) -> bool {
    matches!(
        op_id,
        "rule.list"
            | "rule.log"
            | "repo.list"
            | "task.list"
            | "task.log"
            | "goal.list"
            | "goal.log"
            | "routine.list"
            | "routine.tasks"
            | "routine.log"
            | "doc.list"
            | "doc.log"
            | "doc.attachments"
            | "doc.comments"
            | "blob.list"
            | "service.list"
            | "tunnel.list"
            | "ask.list"
            | "ask.recs"
            | "form.list"
            | "iam.list"
            | "iam.audit_wakes"
            | "token.list"
            | "bot.access"
            | "bot.list"
            | "bot.contexts"
            | "bot.log"
            | "bot.activity"
            | "bot.wakes"
            | "bot.runs"
            | "bot.schedules"
            | "bot.subscriptions"
            | "bot.board_items"
            | "bot.board_views"
            | "bot.channels"
            | "bot.channel_list"
            | "bot.channel_events"
            | "bot.tg_history"
            | "chat.list"
            | "chat.log"
            | "chat.members"
            | "rc.list"
            | "node.list"
            | "runtimes.list"
            | "subscription.list"
            | "notification.list"
            | "notification.sinks"
            | "owner.identities"
            | "run.list"
            | "session.list"
            | "usage.catalog"
    )
}

fn input_schema_of(op: &Op, path_params: &[String], query_params: &[String]) -> Value {
    let mut properties = Map::new();
    let mut required: Vec<Value> = Vec::new();
    let mut seen_req: BTreeSet<&str> = BTreeSet::new();

    for p in path_params {
        properties.insert(
            p.clone(),
            json!({
                "type": "string",
                "description": format!("Path parameter `{p}`")
            }),
        );
        if seen_req.insert(p.as_str()) {
            required.push(Value::String(p.clone()));
        }
    }

    for q in query_params {
        properties.entry(q.clone()).or_insert_with(|| {
            json!({
                "type": "string",
                "description": format!("Query parameter `{q}`")
            })
        });
    }

    for rq in required_query_params(op.id) {
        properties.entry((*rq).to_string()).or_insert_with(|| {
            json!({
                "type": "string",
                "description": format!("Query parameter `{rq}`")
            })
        });
        if seen_req.insert(rq) {
            required.push(Value::String((*rq).to_string()));
        }
    }

    let mut schema = Map::new();
    schema.insert("type".into(), Value::String("object".into()));
    schema.insert("properties".into(), Value::Object(properties));
    if !required.is_empty() {
        schema.insert("required".into(), Value::Array(required));
    }
    schema.insert("additionalProperties".into(), Value::Bool(true));
    Value::Object(schema)
}

fn output_schema_of(op: &Op) -> Value {
    if op.id == "meta.ops" {
        return json!({
            "type": "object",
            "properties": {
                "version": { "type": "integer" },
                "ops": {
                    "type": "array",
                    "items": { "type": "object" }
                }
            },
            "required": ["version", "ops"]
        });
    }
    if returns_array(op.id) {
        json!({
            "type": "array",
            "items": { "type": "object" }
        })
    } else {
        json!({
            "type": "object",
            "additionalProperties": true
        })
    }
}

/// Builds the [`OpDescriptor`] for `op`.
pub fn describe(op: &Op) -> OpDescriptor {
    let kind = match op.kind {
        OpKind::Read => "read",
        OpKind::Write => "write",
        OpKind::Destructive => "destructive",
    };
    let outlets = outlets_of(op);
    let path_params = path_params_of(op);
    let query_params: Vec<String> = query_params_of(op)
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let input_schema = input_schema_of(op, &path_params, &query_params);
    let output_schema = output_schema_of(op);
    OpDescriptor {
        id: op.id.to_string(),
        kind: kind.to_string(),
        summary: op.summary.to_string(),
        http: RouteDescriptor {
            method: op.http.method.to_string(),
            path: op.http.path.to_string(),
        },
        cli: op.cli.map(|[n, v]| [n.to_string(), v.to_string()]),
        outlets,
        path_params,
        query_params,
        mcp_name: outlets.mcp.then(|| mcp_tool_name(op.id)),
        annotations: annotations_of(op),
        input_schema,
        output_schema,
    }
}

impl OpDescriptor {
    /// Returns the MCP `Tool` definition if this operation is exposed on MCP.
    ///
    /// When `include_output_schema` is true (MCP protocol >= `2025-06-18`),
    /// emits a root-object `outputSchema` (wrapping non-object HTTP responses
    /// under `{"result": ...}` to conform to the MCP specification).
    pub fn mcp_tool(&self, include_output_schema: bool) -> Option<McpTool> {
        if !self.outlets.mcp {
            return None;
        }
        let name = self
            .mcp_name
            .clone()
            .unwrap_or_else(|| mcp_tool_name(&self.id));
        let output_schema = include_output_schema.then(|| self.mcp_output_schema());
        Some(McpTool {
            name,
            description: self.summary.clone(),
            input_schema: self.input_schema.clone(),
            output_schema,
            annotations: self.annotations.clone(),
        })
    }

    /// Root-object MCP `outputSchema` corresponding to [`Self::output_schema`].
    pub fn mcp_output_schema(&self) -> Value {
        if self.output_schema.get("type").and_then(Value::as_str) == Some("object") {
            self.output_schema.clone()
        } else {
            json!({
                "type": "object",
                "properties": {
                    "result": self.output_schema
                },
                "required": ["result"]
            })
        }
    }

    /// Shapes a successful JSON HTTP response into MCP `structuredContent`
    /// conforming to [`Self::mcp_output_schema`].
    pub fn mcp_structured_content(&self, response: &Value) -> Value {
        if self.output_schema.get("type").and_then(Value::as_str) == Some("object")
            && response.is_object()
        {
            response.clone()
        } else {
            json!({ "result": response })
        }
    }

    /// Whether `self` matches the optional `outlet` filter (`api`, `cli`, `call`, `mcp`).
    pub fn matches_outlet(&self, outlet: Option<&str>) -> bool {
        match outlet {
            None => true,
            Some("api") => self.outlets.api,
            Some("cli") => self.outlets.cli,
            Some("call") => self.outlets.call,
            Some("mcp") => self.outlets.mcp,
            Some(_) => false,
        }
    }
}

/// Full unfiltered catalog of every operation in [`OPS`].
pub fn all() -> Catalog {
    Catalog {
        version: CATALOG_VERSION,
        ops: OPS.iter().map(|op| describe(op)).collect(),
    }
}

/// Whether `caller` may discover `op` in `GET /api/meta/ops`.
///
/// Filtering hides operations the caller has no permission to invoke so
/// protected metadata is not leaked. Resource-specific ownership and
/// security checks still run on execution in [`crate::Service::dispatch`];
/// visibility never grants authorization.
pub fn op_visible(conn: &Connection, caller: &Caller, op: &Op) -> Result<bool, ServiceError> {
    let Some(ctx) = &caller.checked else {
        return Ok(true);
    };
    let own = iam::acts_as(conn, ctx)
        .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;

    let mut permitted = iam::check(conn, ctx, op.perm, "*")
        .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
    if !permitted && op.resource_of.is_some() {
        if let Some(own_bot) = own.as_deref() {
            permitted = iam::check(conn, ctx, op.perm, own_bot)
                .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
        }
    }
    if !permitted {
        return Ok(caller.node && crate::node_access::NODE_OPS.contains(&op.id));
    }

    // Unconditional caller-class exclusions that can never succeed for this caller.
    if op.id == "token.pair" && !caller.owner {
        return Ok(false);
    }
    if op.id == "task.approve" && (caller.node || ctx.principal == iam::AGENT) {
        return Ok(false);
    }
    if op.id.starts_with("chat.") && caller.ops {
        return Ok(false);
    }
    if op.id.starts_with("bot.channel_")
        && op.class == Some(Class::Security)
        && caller.owned_work_gated()
    {
        return Ok(false);
    }

    Ok(true)
}

/// Caller-scoped catalog for `GET /api/meta/ops`, optionally filtered by `outlet`.
pub fn for_caller(
    conn: &Connection,
    caller: &Caller,
    outlet: Option<&str>,
) -> Result<Catalog, ServiceError> {
    let outlet = outlet.filter(|o| !o.is_empty());
    if let Some(o) = outlet {
        if !OUTLETS.contains(&o) {
            return Err(ServiceError::bad_request(format!(
                "invalid outlet {o:?} (expected one of: {})",
                OUTLETS.join(", ")
            )));
        }
    }
    let mut ops = Vec::new();
    for op in OPS {
        if !op_visible(conn, caller, op)? {
            continue;
        }
        let desc = describe(op);
        if desc.matches_outlet(outlet) {
            ops.push(desc);
        }
    }
    Ok(Catalog {
        version: CATALOG_VERSION,
        ops,
    })
}
