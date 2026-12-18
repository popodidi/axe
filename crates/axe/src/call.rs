//! Live operation discovery (`GET /api/meta/ops`), deterministic HTTP argument
//! mapping, and `axe call` CLI execution.
//!
//! Shared by both `axe call` and `axe mcp` so both clients validate catalog
//! routes, map path/query/body arguments identically, and always send requests
//! to the configured axe server with the caller's credentials (never to a
//! catalog-supplied external origin).
use std::collections::BTreeSet;
use std::io::Read;

use anyhow::{bail, Context, Result};
use axe_core::client::Client;
use axe_service::catalog::{Catalog, OpDescriptor, RouteDescriptor};
use axe_service::encode_segment;
use serde_json::{Map, Value};

/// A validated, ready-to-send HTTP request derived from a live [`OpDescriptor`].
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedCall {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Option<Value>,
}

/// Fetches the caller-scoped catalog from `GET /api/meta/ops`.
pub fn fetch_catalog(client: &Client, outlet: Option<&str>) -> Result<Catalog> {
    let query: Vec<(&str, &str)> = outlet.map(|o| vec![("outlet", o)]).unwrap_or_default();
    client.get(axe_service::ops::meta::OPS.http.path, &query)
}

/// Refuses any catalog-supplied route that is not a canonical same-origin
/// `/api/...` path with a known HTTP method.
///
/// Prevents a malicious or malformed catalog from redirecting credentials to an
/// external origin, injecting query/fragment/header characters, or traversing
/// outside `/api/`.
pub fn validate_catalog_route(route: &RouteDescriptor) -> Result<()> {
    if !matches!(
        route.method.as_str(),
        "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
    ) {
        bail!(
            "refusing catalog route with unsupported HTTP method {:?}",
            route.method
        );
    }
    let path = route.path.as_str();
    if !path.starts_with("/api/") {
        bail!("refusing catalog route outside /api/: {path:?}");
    }
    if path.contains("://")
        || path.contains("//")
        || path.contains('?')
        || path.contains('#')
        || path.contains('@')
        || path.contains('\\')
        || path.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        bail!("refusing malformed or cross-origin catalog path: {path:?}");
    }
    for seg in path.trim_start_matches('/').split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            bail!("refusing catalog path with invalid segment {seg:?}: {path:?}");
        }
        if let Some(inner) = seg.strip_prefix('{') {
            let Some(name) = inner.strip_suffix('}') else {
                bail!("refusing catalog path with unclosed parameter {seg:?}: {path:?}");
            };
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                bail!("refusing catalog path with invalid parameter {name:?}: {path:?}");
            }
        } else if seg.contains('{') || seg.contains('}') {
            bail!("refusing catalog path with partial template segment {seg:?}: {path:?}");
        }
    }
    Ok(())
}

/// Maps a flat JSON object of arguments onto an operation's canonical HTTP
/// path parameters, query string, and JSON request body.
pub fn prepare_http_call(op: &OpDescriptor, args: &Value) -> Result<PreparedCall> {
    validate_catalog_route(&op.http)?;

    let empty = Map::new();
    let map = match args {
        Value::Null => &empty,
        Value::Object(m) => m,
        _ => bail!(
            "arguments for {:?} must be a JSON object, got {}",
            op.id,
            json_kind(args)
        ),
    };

    // 1. Substitute `{name}` path segments in order (percent-encoded).
    let mut consumed_path = BTreeSet::new();
    let mut path = String::new();
    for seg in op.http.path.trim_start_matches('/').split('/') {
        path.push('/');
        if let Some(name) = seg.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            let val = map.get(name).filter(|v| !v.is_null()).with_context(|| {
                format!(
                    "missing required path parameter {:?} for operation {:?}",
                    name, op.id
                )
            })?;
            let raw = scalar_to_string(val)
                .with_context(|| format!("path parameter {:?} for operation {:?}", name, op.id))?;
            if raw.is_empty() {
                bail!(
                    "path parameter {:?} for operation {:?} must not be empty",
                    name,
                    op.id
                );
            }
            path.push_str(&encode_segment(&raw));
            consumed_path.insert(name.to_string());
        } else {
            path.push_str(seg);
        }
    }

    // 2. Route declared query params (and for GET, all remaining keys) to the query string.
    let declared_query: BTreeSet<&str> = op.query_params.iter().map(String::as_str).collect();
    let is_get = op.http.method == "GET";
    let mut query = Vec::new();
    let mut body_map = Map::new();

    for (k, v) in map {
        if consumed_path.contains(k) {
            continue;
        }
        if is_get || declared_query.contains(k.as_str()) {
            push_query_value(&mut query, k, v, &op.id)?;
        } else {
            body_map.insert(k.clone(), v.clone());
        }
    }

    let body = if is_get {
        None
    } else {
        Some(Value::Object(body_map))
    };

    Ok(PreparedCall {
        method: op.http.method.clone(),
        path,
        query,
        body,
    })
}

/// Executes `op` against `client`'s configured server using `args`.
pub fn execute_op(client: &Client, op: &OpDescriptor, args: &Value) -> Result<Value> {
    let prepared = prepare_http_call(op, args)?;
    let query_refs: Vec<(&str, &str)> = prepared
        .query
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    client.request_json(&prepared.method, &prepared.path, &query_refs, prepared.body)
}

/// CLI entrypoint for `axe call`.
pub fn run_call(
    client: &Client,
    op_id: Option<&str>,
    list: bool,
    json_arg: Option<&str>,
) -> Result<()> {
    if list {
        if let Some(op) = op_id {
            bail!("--list cannot be combined with an operation id ({op:?})");
        }
        let as_json = match json_arg {
            None => false,
            Some("") => true,
            Some(other) => {
                bail!("--list takes --json as a flag without a value (got {other:?})")
            }
        };
        let catalog = fetch_catalog(client, Some("call"))?;
        if as_json {
            println!("{}", serde_json::to_string_pretty(&catalog)?);
        } else {
            print_catalog_table(&catalog);
        }
        return Ok(());
    }

    let op_id = op_id.context("operation id is required (or pass --list)")?;
    if !op_id.contains('.') || op_id.starts_with('.') || op_id.ends_with('.') {
        bail!("invalid operation id {op_id:?}: expected <noun>.<verb> (run `axe call --list` to discover available operations)");
    }

    let args = parse_json_arg(json_arg)?;
    let catalog = fetch_catalog(client, Some("call"))?;
    let op = catalog
        .ops
        .iter()
        .find(|o| o.id == op_id)
        .with_context(|| {
            format!(
                "unknown or unavailable operation {op_id:?} (run `axe call --list` to see operations visible to your credential)"
            )
        })?;
    let result = execute_op(client, op, &args)?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

fn parse_json_arg(json_arg: Option<&str>) -> Result<Value> {
    let raw = match json_arg {
        None | Some("") => return Ok(Value::Object(Map::new())),
        Some("-") => {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .context("reading --json arguments from stdin")?;
            if buf.trim().is_empty() {
                return Ok(Value::Object(Map::new()));
            }
            buf
        }
        Some(s) => s.to_string(),
    };
    let val: Value = serde_json::from_str(&raw).context("invalid --json argument")?;
    if !val.is_object() {
        bail!(
            "invalid --json argument: expected a JSON object, got {}",
            json_kind(&val)
        );
    }
    Ok(val)
}

fn print_catalog_table(catalog: &Catalog) {
    if catalog.ops.is_empty() {
        println!("no operations available");
        return;
    }
    let id_w = catalog
        .ops
        .iter()
        .map(|o| o.id.len())
        .max()
        .unwrap_or(10)
        .max(2);
    let route_w = catalog
        .ops
        .iter()
        .map(|o| o.http.method.len() + 1 + o.http.path.len())
        .max()
        .unwrap_or(12)
        .max(5);
    for op in &catalog.ops {
        let route = format!("{} {}", op.http.method, op.http.path);
        println!("{:<id_w$}  {:<route_w$}  {}", op.id, route, op.summary);
    }
}

fn scalar_to_string(val: &Value) -> Result<String> {
    match val {
        Value::String(s) => Ok(s.clone()),
        Value::Number(n) => Ok(n.to_string()),
        Value::Bool(b) => Ok(b.to_string()),
        _ => bail!(
            "must be a string, number, or boolean (got {})",
            json_kind(val)
        ),
    }
}

fn push_query_value(
    out: &mut Vec<(String, String)>,
    key: &str,
    val: &Value,
    op_id: &str,
) -> Result<()> {
    match val {
        Value::Null => Ok(()),
        Value::String(s) => {
            out.push((key.to_string(), s.clone()));
            Ok(())
        }
        Value::Number(n) => {
            out.push((key.to_string(), n.to_string()));
            Ok(())
        }
        Value::Bool(b) => {
            out.push((key.to_string(), if *b { "true" } else { "false" }.to_string()));
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                let s = scalar_to_string(item).with_context(|| {
                    format!("query parameter {key:?} element for operation {op_id:?}")
                })?;
                out.push((key.to_string(), s));
            }
            Ok(())
        }
        Value::Object(_) => bail!(
            "query parameter {key:?} for operation {op_id:?} must be a scalar or array of scalars, got object"
        ),
    }
}

fn json_kind(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axe_service::catalog::{Outlets, ToolAnnotations};
    use serde_json::json;

    fn sample_op(method: &str, path: &str, query_params: &[&str]) -> OpDescriptor {
        OpDescriptor {
            id: "widget.test".into(),
            kind: "write".into(),
            summary: "Test op".into(),
            http: RouteDescriptor {
                method: method.into(),
                path: path.into(),
            },
            cli: None,
            outlets: Outlets {
                api: true,
                cli: false,
                call: true,
                mcp: true,
            },
            path_params: vec![],
            query_params: query_params.iter().map(|s| (*s).to_string()).collect(),
            mcp_name: Some("widget_test".into()),
            annotations: ToolAnnotations {
                title: "widget.test".into(),
                read_only_hint: false,
                destructive_hint: false,
                idempotent_hint: false,
                open_world_hint: false,
            },
            input_schema: json!({"type": "object"}),
            output_schema: json!({"type": "object"}),
        }
    }

    #[test]
    fn path_encoding_query_and_body_mapping() {
        let op = sample_op("POST", "/api/widgets/{name}/items/{id}", &["dry_run"]);
        let prepared = prepare_http_call(
            &op,
            &json!({
                "name": "a/b c",
                "id": 42,
                "dry_run": true,
                "title": "hello",
                "tags": ["x", "y"]
            }),
        )
        .unwrap();
        assert_eq!(prepared.method, "POST");
        assert_eq!(prepared.path, "/api/widgets/a%2Fb%20c/items/42");
        assert_eq!(
            prepared.query,
            vec![("dry_run".to_string(), "true".to_string())]
        );
        assert_eq!(
            prepared.body,
            Some(json!({"title": "hello", "tags": ["x", "y"]}))
        );
    }

    #[test]
    fn get_maps_all_non_path_args_to_query() {
        let op = sample_op("GET", "/api/widgets/{id}", &[]);
        let prepared = prepare_http_call(
            &op,
            &json!({
                "id": "w1",
                "label": ["a", "b"],
                "all": true,
                "ignored": null
            }),
        )
        .unwrap();
        assert_eq!(prepared.path, "/api/widgets/w1");
        assert_eq!(prepared.body, None);
        assert!(prepared
            .query
            .contains(&("label".to_string(), "a".to_string())));
        assert!(prepared
            .query
            .contains(&("label".to_string(), "b".to_string())));
        assert!(prepared
            .query
            .contains(&("all".to_string(), "true".to_string())));
        assert!(!prepared.query.iter().any(|(k, _)| k == "ignored"));
    }

    #[test]
    fn refuses_malicious_cross_origin_and_traversal_routes() {
        for bad in [
            "https://evil.example/api/tasks",
            "http://127.0.0.1:9999/api/tasks",
            "//evil.example/api/tasks",
            "/api/../etc/passwd",
            "/api/tasks?admin=1",
            "/api/tasks#frag",
            "/api/tasks\r\nX-Inject: 1",
            "/other/route",
            "/api/tasks/{bad param}",
        ] {
            let route = RouteDescriptor {
                method: "GET".into(),
                path: bad.into(),
            };
            assert!(
                validate_catalog_route(&route).is_err(),
                "expected refusal for {bad:?}"
            );
        }
    }
}
