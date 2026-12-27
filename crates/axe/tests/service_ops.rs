//! The service layer's registry (`axe_service::OPS`) against every surface
//! derived from it: each operation is well formed (a unique id, a known
//! permission, a class and owned item that fit its kind), its HTTP method
//! matches its `OpKind`, the server mounts its routes, the CLI has its
//! command and `docs/user/reference/api.md` lists it.
//!
//! Two allowlists only ever shrink: legacy aliases whose method contradicts
//! their operation's kind ([`LEGACY_ALIASES`], until older clients are
//! gone), and the server's own route arms that no operation serves yet
//! ([`UNMIGRATED`]). A new route is an operation; a migrated route leaves
//! the list in the same change (the test fails until it does).
mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use axe::cli::Cli;
use axe_service::{Class, Op, OpKind, Route, OPS};
use clap::CommandFactory;

/// Legacy routes kept as aliases whose method does not match their
/// operation's kind: `"<op id> <METHOD> <path>"`.
const LEGACY_ALIASES: &[&str] = &["subscription.rm POST /api/subscriptions/remove"];

fn workspace() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

/// The ways `op` breaks the registry's rules (none: it is well formed).
fn violations(op: &Op) -> Vec<String> {
    let mut v = Vec::new();
    let id = op.id;
    if !axe_core::iam::PERMS.contains(&op.perm) {
        v.push(format!("{id}: unknown permission {:?}", op.perm));
    }
    if !op.kind.methods().contains(&op.http.method) {
        v.push(format!(
            "{id}: its route {} {} contradicts its kind {:?} (which takes {})",
            op.http.method,
            op.http.path,
            op.kind,
            op.kind.methods().join("|")
        ));
    }
    for r in op.legacy {
        let entry = format!("{id} {} {}", r.method, r.path);
        if !op.kind.methods().contains(&r.method) && !LEGACY_ALIASES.contains(&entry.as_str()) {
            v.push(format!(
                "{id}: legacy route {} {} contradicts its kind {:?} and is not in LEGACY_ALIASES",
                r.method, r.path, op.kind
            ));
        }
    }
    match (op.kind, op.class) {
        (OpKind::Read, Some(c)) => v.push(format!("{id}: a read has no class, not {c:?}")),
        (OpKind::Write | OpKind::Destructive, None) => {
            v.push(format!("{id}: a {:?} op declares its class", op.kind))
        }
        _ => {}
    }
    if (op.class == Some(Class::Work)) != op.work_of.is_some() {
        v.push(format!(
            "{id}: work_of is given exactly when its class is Work"
        ));
    }
    // A security op's gate (`Service::dispatch`): either no bot role holds
    // its permission, or it declares an explicit `security_check` for bot/run
    // callers (e.g. bot channels, sealed form target/sender).
    let bot = axe_core::iam::role_perms(axe_core::iam::ROLE_BOT).unwrap();
    if op.class == Some(Class::Security) && bot.contains(&op.perm) && op.security_check.is_none() {
        v.push(format!(
            "{id}: a security op needs a permission bots do not hold or an explicit security_check, not {}",
            op.perm
        ));
    }
    // A read-only role (`roles/stats.reader`) reaches reads only.
    let stats = axe_core::iam::role_perms(axe_core::iam::ROLE_STATS).unwrap();
    if op.kind != OpKind::Read && stats.contains(&op.perm) {
        v.push(format!(
            "{id}: a change needs more than {} (roles/stats.reader holds it)",
            op.perm
        ));
    }
    if let Some([noun, verb]) = op.cli {
        if id != format!("{noun}.{verb}") {
            v.push(format!("{id}: its CLI command is axe {noun} {verb}"));
        }
    }
    v
}

#[test]
fn every_op_is_well_formed() {
    let mut errors = Vec::new();
    let mut ids = BTreeSet::new();
    for op in OPS {
        if !ids.insert(op.id) {
            errors.push(format!("{}: id used twice", op.id));
        }
        let (noun, verb) = op.id.split_once('.').unwrap_or_default();
        if noun.is_empty() || verb.is_empty() {
            errors.push(format!("{}: an id is <noun>.<verb>", op.id));
        }
        errors.extend(violations(op));
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The kind guard itself: a destructive op on `POST`, a read on `DELETE`
/// and a write on `GET` are each refused.
#[test]
fn a_route_method_that_contradicts_the_kind_fails() {
    for (kind, method, class) in [
        (OpKind::Destructive, "POST", Some(Class::Security)),
        (OpKind::Read, "DELETE", None),
        (OpKind::Write, "GET", Some(Class::Security)),
    ] {
        let op = Op {
            http: Route {
                method,
                path: "/api/repos/{name}",
            },
            kind,
            class,
            ..fake(&axe_service::ops::repo::RM)
        };
        let v = violations(&op);
        assert!(
            v.iter().any(|e| e.contains("contradicts its kind")),
            "{kind:?} on {method}: {v:?}"
        );
    }
    assert!(violations(&axe_service::ops::repo::RM).is_empty());
}

/// A copy of `op`'s fields, to vary in a test.
fn fake(op: &Op) -> Op {
    Op {
        id: op.id,
        kind: op.kind,
        summary: op.summary,
        http: op.http,
        legacy: op.legacy,
        cli: op.cli,
        perm: op.perm,
        resource_of: op.resource_of,
        class: op.class,
        work_of: op.work_of,
        security_check: op.security_check,
        handler: op.handler,
    }
}

/// `path` with each `{param}` as `1`.
fn sample(r: &Route) -> Vec<String> {
    r.segments()
        .map(|s| if s.starts_with('{') { "1" } else { s }.to_string())
        .collect()
}

/// Every route resolves to its own operation, no two operations share one,
/// and every allowlisted alias still exists.
#[test]
fn every_route_resolves_to_its_op() {
    let mut seen = BTreeMap::new();
    let mut aliases = BTreeSet::new();
    for op in OPS {
        for r in op.routes() {
            let key = format!("{} {}", r.method, r.path);
            if let Some(other) = seen.insert(key.clone(), op.id) {
                panic!("{key}: served by both {other} and {}", op.id);
            }
            let p = sample(r);
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let found = axe_service::route(r.method, &p).map(|(o, _)| o.id);
            assert_eq!(found, Some(op.id), "{key}");
            aliases.insert(format!("{} {key}", op.id));
        }
    }
    for a in LEGACY_ALIASES {
        assert!(
            aliases.contains(*a),
            "LEGACY_ALIASES: {a} is no longer a route; drop it"
        );
    }
}

/// The server's `("METHOD", [...])` route arms, as `METHOD /a/x/b` (a
/// binding or `_` is `x`, alternatives their first, `..` nothing).
fn server_arms() -> BTreeSet<String> {
    let dir = workspace().join("crates/axe-server/src");
    let mut files = vec![dir.join("server.rs")];
    for e in std::fs::read_dir(dir.join("server")).unwrap() {
        let p = e.unwrap().path();
        // access.rs matches routes to check them, it serves none.
        if p.extension().is_some_and(|x| x == "rs") && !p.ends_with("access.rs") {
            files.push(p);
        }
    }
    let mut arms = BTreeSet::new();
    for f in files {
        let text = std::fs::read_to_string(&f).unwrap();
        let code = text.split("#[cfg(test)]").next().unwrap();
        let flat = code.split_whitespace().collect::<Vec<_>>().join(" ");
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            let open = format!("(\"{method}\", [");
            let mut rest = flat.as_str();
            while let Some(i) = rest.find(&open) {
                let body = &rest[i + open.len()..];
                let mut depth = 1;
                let mut end = 0;
                for (j, c) in body.char_indices() {
                    match c {
                        '[' => depth += 1,
                        ']' => {
                            depth -= 1;
                            if depth == 0 {
                                end = j;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                arms.insert(format!("{method} /{}", arm_path(&body[..end]).join("/")));
                rest = &body[end..];
            }
        }
    }
    assert!(arms.len() >= 15, "found only {} route arms", arms.len());
    arms
}

/// A pattern's sample path: `"api", "bots", name, action @ ("a" | "b"), ..`.
fn arm_path(pattern: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0;
    let mut item = String::new();
    for c in pattern.chars().chain([',']) {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            ',' if depth == 0 => {
                let it = item.trim().to_string();
                item.clear();
                if it.is_empty() || it == ".." {
                    continue;
                }
                out.push(it.split('"').nth(1).unwrap_or("x").to_string());
                continue;
            }
            _ => {}
        }
        item.push(c);
    }
    out
}

/// No server route arm serves what an operation does (an adapter does not
/// bypass the service layer), and every other arm is a known, unmigrated
/// route: the list only shrinks.
#[test]
fn the_server_serves_migrated_nouns_only_through_the_service() {
    let arms = server_arms();
    let mut errors = Vec::new();
    for arm in &arms {
        let (method, path) = arm.split_once(' ').unwrap();
        let p: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        if let Some((op, _)) = axe_service::route(method, &p) {
            errors.push(format!(
                "{arm}: a server route arm serves what {} does; route it through the service",
                op.id
            ));
        } else if !UNMIGRATED.contains(&arm.as_str()) {
            errors.push(format!(
                "{arm}: a new route is an operation of the service layer (crates/axe-service), \
                 not a server route arm"
            ));
        }
    }
    for u in UNMIGRATED {
        if !arms.contains(*u) {
            errors.push(format!(
                "UNMIGRATED: {u} is no longer a server route arm; drop it"
            ));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
    let server =
        std::fs::read_to_string(workspace().join("crates/axe-server/src/server.rs")).unwrap();
    assert!(
        server.contains("axe_service::route(&req.method, &path)"),
        "server.rs routes requests to the service layer"
    );
}

/// The `rc` relay (`crates/axe-service/src/rc_ops.rs`): reads take
/// `rc.read`, changes `rc.drive`, and its writes are collaboration (the
/// client is their gate, not the owned-work gate). The bot role holds both,
/// so removing one from a bot's role turns remote control off for it; the
/// stats reader and the node hold neither. `crates/axe/tests/rc.rs` runs
/// them against a connected client.
#[test]
fn the_rc_ops_take_their_own_perms() {
    let ids: Vec<&str> = OPS
        .iter()
        .filter(|op| op.id.starts_with("rc."))
        .map(|op| op.id)
        .collect();
    assert_eq!(
        ids,
        ["rc.list", "rc.show", "rc.set", "rc.do", "rc.run", "rc.ask", "rc.end"]
    );
    for op in OPS.iter().filter(|op| op.id.starts_with("rc.")) {
        let (perm, class) = match (op.id, op.kind) {
            ("rc.end", _) => ("rc.read", Some(Class::Collaboration)),
            (_, OpKind::Read) => ("rc.read", None),
            _ => ("rc.drive", Some(Class::Collaboration)),
        };
        assert_eq!((op.perm, op.class), (perm, class), "{}", op.id);
        assert!(op.http.path.starts_with("/api/rc/clients"), "{}", op.id);
    }
    let role = |r| axe_core::iam::role_perms(r).unwrap();
    for p in ["rc.read", "rc.drive"] {
        assert!(axe_core::iam::PERMS.contains(&p));
        assert!(role(axe_core::iam::ROLE_BOT).contains(&p));
        assert!(!role(axe_core::iam::ROLE_STATS).contains(&p));
        assert!(!role(axe_core::iam::ROLE_NODE).contains(&p));
    }
}

/// The server mounts every route of every operation: as the owner, none
/// answers "no route".
#[test]
fn the_server_mounts_every_route() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    for op in OPS {
        for r in op.routes() {
            let url = format!("{}/{}", srv.url, sample(r).join("/"));
            let req = ureq::request(r.method, &url)
                .set("Authorization", &format!("Bearer {}", common::TOKEN));
            let body: serde_json::Value = match req.send_string("{}") {
                Ok(resp) => resp.into_json().unwrap_or_default(),
                Err(ureq::Error::Status(_, resp)) => resp.into_json().unwrap_or_default(),
                Err(e) => panic!("{} {url}: {e}", r.method),
            };
            let err = body["error"].as_str().unwrap_or_default();
            assert!(
                !err.starts_with("no route"),
                "{} {}: not mounted ({err})",
                r.method,
                r.path
            );
        }
    }
}

/// Every operation with a CLI outlet has its `axe <noun> <verb>` command.
#[test]
fn every_cli_op_has_its_command() {
    let cli = Cli::command();
    for op in OPS {
        let Some([noun, verb]) = op.cli else {
            continue;
        };
        let found = cli
            .find_subcommand(noun)
            .and_then(|n| n.find_subcommand(verb));
        assert!(found.is_some(), "{}: no `axe {noun} {verb}`", op.id);
    }
}

/// `docs/user/reference/api.md` lists every operation: its id, its kind and
/// each of its routes on the operation's row.
#[test]
fn the_api_reference_lists_every_op() {
    let doc = std::fs::read_to_string(workspace().join("docs/user/reference/api.md")).unwrap();
    let mut errors = Vec::new();
    for op in OPS {
        let tag = format!("| `{}` |", op.id);
        let Some(row) = doc.lines().find(|l| l.starts_with(&tag)) else {
            errors.push(format!("{}: no row starting {tag}", op.id));
            continue;
        };
        let kind = format!("{:?}", op.kind);
        if !row.contains(&format!("| {kind} |")) {
            errors.push(format!("{}: its row does not say {kind}", op.id));
        }
        for r in op.routes() {
            let route = format!("`{} {}`", r.method, r.path);
            if !row.contains(&route) {
                errors.push(format!("{}: its row does not list {route}", op.id));
            }
        }
        if !row.contains(&format!("`{}`", op.perm)) {
            errors.push(format!("{}: its row does not name `{}`", op.id, op.perm));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The server's remaining route arms outside `axe_service`: explicit
/// transport, binary, unauthenticated-pairing/join and internal node-protocol
/// adapters only. Ordinary JSON operations must never appear here.
const UNMIGRATED: &[&str] = &[
    // Liveness probe (unauthenticated).
    "GET /healthz",
    // Binary blob upload/download and multipart Telegram upload.
    "GET /api/blobs/x",
    "POST /api/blobs",
    "POST /api/bots/x/tg/send-file",
    // Unauthenticated node join code exchange (code is its own credential).
    "POST /api/nodes/join",
    // Internal node / dispatcher protocol adapters.
    "GET /api/dispatcher",
    "POST /api/claim",
    "POST /api/dispatcher/admission",
    "POST /api/dispatcher/adopt-logs",
    "POST /api/dispatcher/log-catalog",
    "POST /api/dispatcher/operation",
    "POST /api/dispatcher/reconcile",
    "POST /api/dispatcher/recovery",
    "POST /api/dispatcher/register",
    "POST /api/dispatcher/runtime-alert",
    "POST /api/dispatcher/service-notice",
    "POST /api/dispatcher/service-token",
    "POST /api/dispatcher/upgrade",
];

/// Every `Op` in `OPS` has a well-formed catalog descriptor and MCP projection:
/// unique ids and MCP tool names, OpKind-derived ToolAnnotations, valid
/// input/output schemas covering every path parameter, explicit MCP outlet
/// exclusions, and zero binary/internal transport routes advertised.
#[test]
fn catalog_and_mcp_completeness_and_annotations() {
    use axe_service::catalog::{self, MCP_EXCLUDED, OPEN_WORLD_OPS};

    let cat = catalog::all();
    assert_eq!(cat.version, catalog::CATALOG_VERSION);
    assert_eq!(cat.ops.len(), OPS.len(), "catalog must match OPS 1:1");

    let op_ids: BTreeSet<&str> = OPS.iter().map(|o| o.id).collect();
    for excluded in MCP_EXCLUDED {
        assert!(
            op_ids.contains(excluded),
            "MCP_EXCLUDED contains unknown op {excluded:?}"
        );
    }
    for ow in OPEN_WORLD_OPS {
        assert!(
            op_ids.contains(ow),
            "OPEN_WORLD_OPS contains unknown op {ow:?}"
        );
    }

    let mut seen_ids = BTreeSet::new();
    let mut seen_mcp_names = BTreeSet::new();

    for (op, desc) in OPS.iter().zip(&cat.ops) {
        assert_eq!(desc.id, op.id);
        assert!(seen_ids.insert(desc.id.clone()), "duplicate id {}", desc.id);
        assert_eq!(desc.http.method, op.http.method);
        assert_eq!(desc.http.path, op.http.path);
        assert!(
            desc.http.path.starts_with("/api/"),
            "{}: canonical path must start with /api/",
            desc.id
        );
        assert!(
            axe::call::validate_catalog_route(&desc.http).is_ok(),
            "{}: canonical route failed client route validation",
            desc.id
        );

        // No binary/internal transport routes may ever appear in the catalog.
        let sample_arm = format!(
            "{} /{}",
            desc.http.method,
            desc.http
                .path
                .trim_start_matches('/')
                .split('/')
                .map(|s| if s.starts_with('{') { "x" } else { s })
                .collect::<Vec<_>>()
                .join("/")
        );
        assert!(
            !UNMIGRATED.contains(&sample_arm.as_str()),
            "{}: transport route {sample_arm} must not be in catalog",
            desc.id
        );

        // OpKind <-> ToolAnnotations contract.
        let ann = &desc.annotations;
        assert_eq!(ann.title, op.id);
        match op.kind {
            OpKind::Read => {
                assert!(ann.read_only_hint, "{}: Read must be readOnly", op.id);
                assert!(
                    !ann.destructive_hint,
                    "{}: Read must not be destructive",
                    op.id
                );
                assert!(ann.idempotent_hint, "{}: Read must be idempotent", op.id);
                assert!(
                    !ann.open_world_hint,
                    "{}: Read must not be openWorld",
                    op.id
                );
            }
            OpKind::Write => {
                assert!(!ann.read_only_hint, "{}: Write must not be readOnly", op.id);
                assert!(
                    !ann.destructive_hint,
                    "{}: Write must not be destructive",
                    op.id
                );
                assert_eq!(
                    ann.idempotent_hint,
                    op.http.method == "PUT",
                    "{}: Write idempotentHint must match PUT",
                    op.id
                );
                assert_eq!(
                    ann.open_world_hint,
                    OPEN_WORLD_OPS.contains(&op.id),
                    "{}: Write openWorldHint mismatch",
                    op.id
                );
            }
            OpKind::Destructive => {
                assert!(
                    !ann.read_only_hint,
                    "{}: Destructive must not be readOnly",
                    op.id
                );
                assert!(
                    ann.destructive_hint,
                    "{}: Destructive must be destructive",
                    op.id
                );
                assert!(
                    !ann.idempotent_hint,
                    "{}: Destructive must not be idempotent",
                    op.id
                );
            }
        }

        // Input schema must be an object with every `{param}` required.
        assert_eq!(desc.input_schema["type"], "object", "{}", desc.id);
        let props = desc.input_schema["properties"]
            .as_object()
            .expect("input_schema.properties must be an object");
        let req: BTreeSet<&str> = desc.input_schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .collect();
        for p in &desc.path_params {
            assert!(
                props.contains_key(p),
                "{}: path param {p:?} missing from input_schema.properties",
                desc.id
            );
            assert!(
                req.contains(p.as_str()),
                "{}: path param {p:?} missing from input_schema.required",
                desc.id
            );
        }

        // Output schema must declare a JSON type; MCP outputSchema is always object.
        assert!(
            matches!(
                desc.output_schema["type"].as_str(),
                Some("object" | "array")
            ),
            "{}: output_schema must be object or array",
            desc.id
        );
        assert_eq!(
            desc.mcp_output_schema()["type"],
            "object",
            "{}: MCP outputSchema must be root object",
            desc.id
        );

        // Outlet exclusions and unique MCP tool names.
        if MCP_EXCLUDED.contains(&op.id) {
            assert!(!desc.outlets.mcp, "{}: must be excluded from MCP", op.id);
            assert!(desc.mcp_name.is_none());
            assert!(desc.mcp_tool(true).is_none());
        } else {
            assert!(desc.outlets.mcp, "{}: must be exposed on MCP", op.id);
            let name = desc.mcp_name.as_deref().expect("mcp_name");
            assert!(
                seen_mcp_names.insert(name.to_string()),
                "duplicate MCP tool name {name:?} for {}",
                desc.id
            );
            let tool = desc.mcp_tool(true).expect("mcp_tool");
            assert_eq!(tool.name, name);
            assert_eq!(
                tool.output_schema.as_ref().unwrap()["type"],
                "object",
                "{}: MCP tool outputSchema must be object",
                desc.id
            );
        }
    }
}

/// Golden snapshot guard for `GET /api/meta/ops`; MCP `tools/list` is derived
/// from it ([`mcp_tools_are_the_catalog_converted`]).
/// Refresh intentionally with `AXE_BLESS=1 scripts/cargo_shared.sh test --locked --test service_ops`.
#[test]
fn catalog_golden() {
    use axe_service::catalog;

    let bless = std::env::var("AXE_BLESS").ok().as_deref() == Some("1");
    let fixtures = workspace().join("crates/axe/tests/fixtures");

    let cat = catalog::all();
    let cat_json = format!("{}\n", serde_json::to_string_pretty(&cat).unwrap());
    let cat_path = fixtures.join("service_catalog_golden.json");
    if bless {
        std::fs::write(&cat_path, &cat_json).unwrap();
    } else {
        let expected = std::fs::read_to_string(&cat_path).unwrap_or_else(|_| {
            panic!(
                "missing golden fixture {}; run AXE_BLESS=1 to generate",
                cat_path.display()
            )
        });
        assert_eq!(
            cat_json, expected,
            "service_catalog_golden.json drifted; refresh with AXE_BLESS=1 if intentional"
        );
    }
}

/// `tools/list` is the catalog's descriptors under MCP's own field names: a
/// non-object result is wrapped in `result`, and nothing else is dropped or
/// changed.
#[test]
fn mcp_tools_are_the_catalog_converted() {
    let cat = axe_service::catalog::all();
    let mut wrapped = 0;
    for op in cat.ops.iter().filter(|op| op.outlets.mcp) {
        let output = if op.output_schema["type"] == "object" {
            op.output_schema.clone()
        } else {
            wrapped += 1;
            serde_json::json!({"type": "object", "required": ["result"],
                "properties": {"result": op.output_schema}})
        };
        let mut want = serde_json::json!({
            "name": op.id.replace('.', "_"),
            "description": op.summary,
            "inputSchema": op.input_schema,
            "outputSchema": output,
            "annotations": serde_json::to_value(&op.annotations).unwrap(),
        });
        let tool = |out| serde_json::to_value(op.mcp_tool(out).unwrap()).unwrap();
        assert_eq!(tool(true), want, "{}", op.id);
        want.as_object_mut().unwrap().remove("outputSchema");
        assert_eq!(tool(false), want, "{}", op.id);
    }
    assert!(wrapped > 0, "no wrapped result checked");
}

/// Every operation has an id in the local activity log's fixed list, so it is
/// counted by name from its first release.
#[test]
fn every_operation_has_an_id_in_the_activity_log() {
    use axe_core::telemetry::names::OPS;
    let missing: Vec<&str> = axe_service::OPS
        .iter()
        .map(|op| op.id)
        .filter(|id| OPS.get(id).text() != *id)
        .collect();
    assert!(
        missing.is_empty(),
        "operations recorded as `other`: add each to OPS in crates/axe-core/src/telemetry/names.rs, \
         then refresh events.json (AXE_BLESS=1 cargo test -p axe-core telemetry): {missing:?}"
    );
    let unique: std::collections::BTreeSet<_> = OPS.items.iter().collect();
    assert_eq!(unique.len(), OPS.items.len(), "an id is listed twice");
}

/// What the server may compress is reads only, and none that carries or may
/// quote a credential: the length of a compressed reply tells about its
/// content. An entry this refuses needs a different answer, not a new
/// exception.
#[test]
fn compressed_replies_are_reads_without_secrets() {
    let secret_nouns = [
        "token",
        "iam",
        "form",
        "web",
        "chat",
        "runtimes",
        "service",
        "tunnel",
        "rc",
        "owner",
        "notification",
        "admission",
        "setup",
    ];
    let secret_ops = [
        "blob.resolve",
        "bot.access",
        "bot.activity",
        "bot.channel_events",
        "bot.run_log",
        "bot.tg_history",
        "bot.wakes",
        "meta.config",
        "node.logs",
        "run.log",
    ];
    let mut seen = BTreeSet::new();
    for id in axe_service::catalog::COMPRESSED {
        let op = axe_service::op(id).unwrap_or_else(|| panic!("{id}: no such operation"));
        assert_eq!(op.kind, OpKind::Read, "{id}");
        assert!(seen.insert(*id), "{id}: listed twice");
        let noun = id.split('.').next().unwrap();
        assert!(!secret_nouns.contains(&noun), "{id}");
        assert!(!secret_ops.contains(id), "{id}");
    }
    for id in secret_ops {
        assert!(axe_service::op(id).is_some(), "{id}: no such operation");
    }
}
