//! Thin stdio Model Context Protocol (MCP) server (`axe mcp`).
//!
//! Derives `tools/list` and `tools/call` from the live server's
//! `GET /api/meta/ops?outlet=mcp` catalog and executes every tool call through
//! the configured axe server's canonical HTTP route (`Service::dispatch`) with
//! the CLI's configured credentials. Never accesses the local database or runs
//! with an implicit owner identity.
//!
//! Stdout carries newline-delimited JSON-RPC 2.0 protocol messages only;
//! diagnostics go to stderr.
use std::io::{self, BufRead, Write};

use anyhow::Result;
use axe_core::client::{Client, ClientError};
use axe_service::catalog::{Catalog, OpDescriptor};
use serde_json::{json, Map, Value};

use crate::call;

/// Latest MCP protocol revision supported by `axe mcp`.
pub const PROTOCOL_VERSION: &str = "2025-11-25";

/// MCP protocol revisions accepted during `initialize` version negotiation,
/// newest first.
pub const SUPPORTED_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// Runs the MCP server over process stdin/stdout until EOF.
pub fn serve_stdio(client: &Client) -> Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    serve_io(client, stdin.lock(), stdout.lock())
}

/// Runs the MCP server over arbitrary line-oriented JSON-RPC streams.
pub fn serve_io<R: BufRead, W: Write>(client: &Client, mut reader: R, mut writer: W) -> Result<()> {
    let mut state = Session::new();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            // Clean EOF shutdown.
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(reply) = state.handle_line(client, trimmed) {
            let encoded = serde_json::to_string(&reply)?;
            writer.write_all(encoded.as_bytes())?;
            writer.write_all(b"\n")?;
            writer.flush()?;
        }
    }
    Ok(())
}

struct Session {
    protocol_version: &'static str,
    catalog: Option<Catalog>,
}

impl Session {
    fn new() -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            catalog: None,
        }
    }

    fn supports_output_schema(&self) -> bool {
        matches!(self.protocol_version, "2025-11-25" | "2025-06-18")
    }

    fn handle_line(&mut self, client: &Client, line: &str) -> Option<Value> {
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                return Some(rpc_error(Value::Null, -32700, format!("parse error: {e}")));
            }
        };

        let Some(obj) = msg.as_object() else {
            return Some(rpc_error(
                Value::Null,
                -32600,
                "invalid request: expected JSON object",
            ));
        };

        let id = obj.get("id").cloned();
        let is_notification = id.is_none();

        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            if is_notification {
                return None;
            }
            return Some(rpc_error(
                id.unwrap_or(Value::Null),
                -32600,
                "invalid request: jsonrpc must be \"2.0\"",
            ));
        }

        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            if is_notification {
                return None;
            }
            return Some(rpc_error(
                id.unwrap_or(Value::Null),
                -32600,
                "invalid request: missing method",
            ));
        };

        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

        // Notifications produce no response on stdout.
        if is_notification {
            match method {
                "notifications/initialized" | "notifications/cancelled" => {}
                other if other.starts_with("notifications/") => {}
                _ => {}
            }
            return None;
        }

        let id = id.unwrap_or(Value::Null);
        let resp = match method {
            "initialize" => self.handle_initialize(&params),
            "ping" => Ok(json!({})),
            "tools/list" => self.handle_tools_list(client),
            "tools/call" => self.handle_tools_call(client, &params),
            _ => Err((-32601, format!("method not found: {method}"))),
        };

        Some(match resp {
            Ok(result) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result,
            }),
            Err((code, message)) => rpc_error(id, code, message),
        })
    }

    fn handle_initialize(&mut self, params: &Value) -> std::result::Result<Value, (i64, String)> {
        let requested = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(PROTOCOL_VERSION);
        self.protocol_version = SUPPORTED_VERSIONS
            .iter()
            .copied()
            .find(|v| *v == requested)
            .unwrap_or(PROTOCOL_VERSION);
        Ok(json!({
            "protocolVersion": self.protocol_version,
            "capabilities": {
                "tools": {
                    "listChanged": false
                }
            },
            "serverInfo": {
                "name": "axe",
                "version": axe_core::version::VERSION
            }
        }))
    }

    fn refresh_catalog(&mut self, client: &Client) -> std::result::Result<&Catalog, (i64, String)> {
        let catalog = call::fetch_catalog(client, Some("mcp"))
            .map_err(|e| (-32000, format!("failed to load operation catalog: {e:#}")))?;
        self.catalog = Some(catalog);
        Ok(self.catalog.as_ref().unwrap())
    }

    fn handle_tools_list(&mut self, client: &Client) -> std::result::Result<Value, (i64, String)> {
        let include_output = self.supports_output_schema();
        let catalog = self.refresh_catalog(client)?;
        let tools: Vec<Value> = catalog
            .ops
            .iter()
            .filter_map(|op| op.mcp_tool(include_output))
            .filter_map(|tool| serde_json::to_value(tool).ok())
            .collect();
        Ok(json!({ "tools": tools }))
    }

    fn find_tool(
        &mut self,
        client: &Client,
        name: &str,
    ) -> std::result::Result<OpDescriptor, (i64, String)> {
        if self.catalog.is_none() {
            let _ = self.refresh_catalog(client)?;
        }
        if let Some(op) = self.catalog.as_ref().and_then(|c| {
            c.ops
                .iter()
                .find(|o| o.outlets.mcp && o.mcp_name.as_deref() == Some(name))
                .cloned()
        }) {
            return Ok(op);
        }
        Err((-32602, format!("unknown tool: {name}")))
    }

    fn handle_tools_call(
        &mut self,
        client: &Client,
        params: &Value,
    ) -> std::result::Result<Value, (i64, String)> {
        let Some(name) = params
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Err((-32602, "missing required string parameter: name".into()));
        };

        let args = match params.get("arguments") {
            None | Some(Value::Null) => Value::Object(Map::new()),
            Some(v @ Value::Object(_)) => v.clone(),
            Some(_) => {
                return Err((-32602, "parameter 'arguments' must be a JSON object".into()));
            }
        };

        let op = self.find_tool(client, name)?;
        let include_output = self.supports_output_schema();

        match call::execute_op(client, &op, &args) {
            Ok(val) => {
                let text = serde_json::to_string(&val).unwrap_or_else(|_| val.to_string());
                let mut result = Map::new();
                result.insert("content".into(), json!([{ "type": "text", "text": text }]));
                if include_output {
                    result.insert("structuredContent".into(), op.mcp_structured_content(&val));
                }
                Ok(Value::Object(result))
            }
            Err(err) => {
                // Preserve structured ServiceError payload (code, error,
                // missing_perm, blocked_by, owner, policy) as a tool error
                // result (`isError: true`).
                let text = if let Some(ce) = err.downcast_ref::<ClientError>() {
                    if let Some(body) = &ce.body {
                        serde_json::to_string(body).unwrap_or_else(|_| ce.message.clone())
                    } else {
                        ce.message.clone()
                    }
                } else {
                    format!("{err:#}")
                };
                Ok(json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": true
                }))
            }
        }
    }
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into()
        }
    })
}
// scratch
