//! Wire compatibility of node- and CLI-facing responses (design 2.2).
//!
//! `fixtures/wire_compat.json` holds the server's responses, as of the
//! oldest protocol level it serves (`version::MIN_PROTOCOL`, for a node's
//! requests `version::MIN_NODE_PROTOCOL`), to the requests a node or CLI at
//! that level sends. Two checks:
//! - the current server still answers each request with every field, of the
//!   same JSON type, that the golden has: a node or CLI at `min_protocol`
//!   decodes it. Renaming or dropping a field (task 3108: `RunRecord.project`)
//!   fails here; keep the old field (expand) and bump `PROTOCOL` instead;
//! - each golden decodes into today's client structs: a new client field
//!   needs `#[serde(default)]`.
//!
//! Regenerate with `AXE_BLESS=1 cargo test -p axe-os --test wire_compat`. A
//! bless that drops a golden field is refused unless its minimum was
//! raised past the golden's level (a contract release,
//! `docs/user/guides/development.md`).
mod common;

use axe::{bot, db, runtime_config, version};
use common::{Server, TOKEN};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

fn golden_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/wire_compat.json")
}

/// A request as a protocol-0 client sends it: no `x-axe-protocol`.
fn call(srv: &Server, method: &str, path: &str, body: Option<Value>) -> Value {
    let req = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"));
    let resp = match body {
        Some(b) => req.send_json(b),
        None => req.call(),
    };
    resp.unwrap_or_else(|e| panic!("{method} {path}: {e}"))
        .into_json()
        .unwrap()
}

/// Every node- and CLI-facing response the golden covers, by name, from a
/// fresh server driven through one task's claim, run and finish.
fn responses() -> Map<String, Value> {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "wire",
        "--detail",
        "golden",
    ]);
    let mut out = Map::new();
    let reg = call(
        &srv,
        "POST",
        "/api/dispatcher/register",
        Some(json!({"protocol":axe::version::PROTOCOL,"id":"n1","generation":""})),
    );
    let generation = reg["generation"].clone();
    out.insert("register".into(), reg);
    let op = |name: &str, op: &str, body: Value| -> Value {
        let v = call(
            &srv,
            "POST",
            "/api/dispatcher/operation",
            Some(json!({"dispatcher":"n1","generation":generation,
                "operation_id":format!("wire-{name}"),"op":op,"body":body})),
        );
        v
    };
    out.insert(
        "op claim".into(),
        op(
            "claim",
            "claim",
            common::dispatched_at(
                &srv.db,
                "n1",
                "claim",
                json!({"task":1,"claim":"dispatch:w","max_runs":3}),
            ),
        ),
    );
    out.insert(
        "op session".into(),
        op("session", "session", json!({"task":1})),
    );
    out.insert(
        "op events".into(),
        op("events", "events", json!({"task":1})),
    );
    out.insert("op task".into(), op("task", "task", json!({"task":1})));
    out.insert(
        "op runtime_layers".into(),
        op("layers", "runtime_layers", json!({"task":1})),
    );
    let session = json!({"agent":"a","session_id":"s1","resume_count":0});
    let run = op(
        "prepare",
        "prepare",
        json!({"task":1,"claim":"dispatch:w","agent":"a","mode":"fresh",
            "session_id":"s1","log":"/wire/log","session":session}),
    );
    out.insert("op prepare".into(), run.clone());
    op("started", "started", json!({"run":run}));
    out.insert(
        "op finish".into(),
        op(
            "finish",
            "finish",
            json!({"run":run,"code":0,"resumed":false,"note":"wire","event":{}}),
        ),
    );
    out.insert(
        "log-catalog".into(),
        call(
            &srv,
            "POST",
            "/api/dispatcher/log-catalog",
            Some(json!({"id":"n1","generation":generation})),
        ),
    );
    out.insert(
        "GET /api/tasks".into(),
        call(&srv, "GET", "/api/tasks", None),
    );
    out.insert(
        "GET /api/tasks/1".into(),
        call(&srv, "GET", "/api/tasks/1", None),
    );
    out.insert(
        "GET /api/tasks/states".into(),
        call(&srv, "GET", "/api/tasks/states?ids=1,2", None),
    );
    out.insert(
        "GET /api/tasks/1/events".into(),
        call(&srv, "GET", "/api/tasks/1/events", None),
    );
    out.insert(
        "GET /api/runtimes".into(),
        call(&srv, "GET", "/api/runtimes", None),
    );
    // The node job reply is passed through to the CLI. Exercise the real
    // write with a separate node so the legacy registration above stays put.
    let work = tempfile::tempdir().unwrap();
    let test = Server::start(work.path());
    let home = work.path().join("runtimes/claude-2");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("runtime.toml"),
        "harness = 'claude-code'\nprobe = []\n",
    )
    .unwrap();
    let _worker = test.dispatcher(&[], &[]);
    let start = std::time::Instant::now();
    while test.get("/api/runtimes")["can_set_display_name"] != true {
        assert!(start.elapsed().as_secs() < 30);
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    out.insert(
        "POST /api/runtimes/{name}/name".into(),
        call(
            &test,
            "POST",
            "/api/runtimes/claude-2/name",
            Some(json!({"display_name":"Team"})),
        ),
    );
    out.insert(
        "GET /api/version".into(),
        call(&srv, "GET", "/api/version", None),
    );
    out
}

/// Whether only a node asks for the response `name`.
fn of_node(name: &str) -> bool {
    name == "register" || name == "log-catalog" || name.starts_with("op ")
}

/// Where `now` stops answering what a client decoded from `golden`: a
/// missing field or one whose JSON type changed. A null golden value takes
/// anything; an array's golden items each need a matching item.
fn gaps(path: &str, golden: &Value, now: &Value, out: &mut Vec<String>) {
    match (golden, now) {
        (Value::Null, _) => {}
        (Value::Object(g), Value::Object(n)) => {
            for (k, gv) in g {
                match n.get(k) {
                    Some(nv) => gaps(&format!("{path}.{k}"), gv, nv, out),
                    None if gv.is_null() => {}
                    None => out.push(format!("{path}.{k}: missing")),
                }
            }
        }
        (Value::Array(g), Value::Array(n)) => {
            for (i, gv) in g.iter().enumerate() {
                let covered = n.iter().any(|nv| {
                    let mut sub = Vec::new();
                    gaps("", gv, nv, &mut sub);
                    sub.is_empty()
                });
                if !covered {
                    match n.get(i) {
                        Some(nv) => gaps(&format!("{path}[{i}]"), gv, nv, out),
                        None => out.push(format!("{path}[{i}]: no matching item")),
                    }
                }
            }
        }
        (Value::Bool(_), Value::Bool(_))
        | (Value::String(_), Value::String(_))
        | (Value::Number(_), Value::Number(_)) => {}
        (g, n) => out.push(format!("{path}: was {}, now {}", kind(g), kind(n))),
    }
}

fn kind(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "a bool",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

/// Decodes each golden into the struct its client reads it as.
fn decode(name: &str, v: &Value) -> Result<(), String> {
    fn as_<T: serde::de::DeserializeOwned>(v: &Value) -> Result<(), String> {
        serde_json::from_value::<T>(v.clone())
            .map(drop)
            .map_err(|e| e.to_string())
    }
    match name {
        "register" => {
            as_::<String>(&v["generation"])?;
            as_::<bot::ServerInfo>(&v["server"])
        }
        "op claim" => as_::<db::Claim>(v),
        "op session" => as_::<Option<db::Session>>(v),
        "op events" | "GET /api/tasks/1/events" => as_::<Vec<db::Event>>(v),
        "op task" | "GET /api/tasks/1" => as_::<db::Task>(v),
        "op runtime_layers" => as_::<runtime_config::Layers>(v),
        "op prepare" => as_::<i64>(v),
        "op finish" => as_::<Value>(v),
        "log-catalog" => as_::<Vec<db::RunRecord>>(v),
        "GET /api/tasks" => as_::<Vec<db::Task>>(v),
        "GET /api/tasks/states" => as_::<db::TaskStates>(v),
        "GET /api/runtimes" | "POST /api/runtimes/{name}/name" => as_::<Value>(v),
        "GET /api/version" => as_::<version::Version>(v),
        other => Err(format!("no client struct named for golden {other:?}")),
    }
}

#[test]
fn responses_keep_what_clients_at_min_protocol_decode() {
    let now = responses();
    let path = golden_path();
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_default())
        .unwrap_or(json!({"min_protocol": version::MIN_PROTOCOL, "responses": {}}));
    let level = golden["min_protocol"].as_u64().unwrap() as u32;
    let node_level = golden["min_node_protocol"].as_u64().unwrap_or(level.into()) as u32;
    let min_of = |name: &str| match of_node(name) {
        true => (node_level, version::MIN_NODE_PROTOCOL),
        false => (level, version::MIN_PROTOCOL),
    };
    let empty = Map::new();
    let old = golden["responses"].as_object().unwrap_or(&empty);
    let mut problems = Vec::new();
    for (name, g) in old {
        match now.get(name) {
            Some(n) => gaps(name, g, n, &mut problems),
            None => problems.push(format!("{name}: no longer answered")),
        }
    }
    if std::env::var_os("AXE_BLESS").is_some() {
        // A problem starts with its response's name.
        let kept: Vec<&String> = problems
            .iter()
            .filter(|p| {
                let name = old.keys().filter(|k| p.starts_with(k.as_str())).max();
                let (was, min) = min_of(name.expect("a golden's name"));
                min <= was
            })
            .collect();
        assert!(
            kept.is_empty(),
            "refusing to bless: these break clients the server still serves (MIN_PROTOCOL = {}, \
             MIN_NODE_PROTOCOL = {}); keep the old fields, or raise the minimum in a contract \
             release:\n{kept:#?}",
            version::MIN_PROTOCOL,
            version::MIN_NODE_PROTOCOL,
        );
        let bless = json!({"min_protocol": version::MIN_PROTOCOL,
            "min_node_protocol": version::MIN_NODE_PROTOCOL, "responses": now});
        std::fs::write(&path, serde_json::to_string_pretty(&bless).unwrap() + "\n").unwrap();
        return;
    }
    assert_eq!(
        (level, node_level),
        (version::MIN_PROTOCOL, version::MIN_NODE_PROTOCOL),
        "the golden is for protocols {level} and {node_level} (nodes); a minimum changed: \
         bless it (AXE_BLESS=1)"
    );
    assert!(
        problems.is_empty(),
        "responses changed in a way clients at protocol {level} cannot decode; keep the old \
         fields (expand) and bump PROTOCOL, or raise MIN_PROTOCOL in a contract release:\n{}",
        problems.join("\n")
    );
    for name in now.keys() {
        assert!(
            old.contains_key(name),
            "{name}: not in the golden; bless it (AXE_BLESS=1)"
        );
    }
    for (name, g) in old {
        if let Err(e) = decode(name, g) {
            panic!("golden {name} no longer decodes into its client struct: {e}");
        }
    }
}

/// The check itself: the field task 3108 lost (`RunRecord.project`) is a
/// gap, a new field is not, and a null golden value takes anything.
#[test]
fn a_dropped_or_retyped_field_is_a_gap() {
    let golden = json!([{"id": 1, "project": "p", "note": null}]);
    let mut out = Vec::new();
    gaps(
        "log-catalog",
        &golden,
        &json!([{"id": 1, "labels": []}]),
        &mut out,
    );
    assert_eq!(out, ["log-catalog[0].project: missing"]);
    out.clear();
    gaps(
        "x",
        &json!({"a": 1, "b": {"c": "s"}}),
        &json!({"a": "1", "b": {"c": "s", "d": 2}}),
        &mut out,
    );
    assert_eq!(out, ["x.a: was a number, now a string"]);
    out.clear();
    gaps(
        "x",
        &json!({"a": null, "b": [1]}),
        &json!({"a": {"z": 1}, "b": [2, 3]}),
        &mut out,
    );
    assert!(out.is_empty(), "{out:?}");
}

#[test]
fn optional_model_limits_preserve_old_runtime_reports() {
    use axe::runtime::Health;
    let old = json!({"state":"ok","quota":{"window":"seven_day","utilization":0.35}});
    let health: Health = serde_json::from_value(old.clone()).unwrap();
    assert!(health.model_limits.is_empty());
    assert_eq!(serde_json::to_value(health).unwrap(), old);
    let mut new = old.clone();
    new["model_limits"] =
        json!([{"model":"Fable","utilization":1.0,"held":true,"resets_at":4000000000i64}]);
    #[derive(serde::Deserialize)]
    struct Legacy {
        state: String,
        quota: Value,
    }
    let view = |r: Value| {
        axe::runtime::view(&json!({"report_age_seconds":0,"runtimes":{"managed":true,"list":[r]}}))
            ["runtimes"][0]
            .clone()
    };
    assert!(axe::runtime::listed_limits(&view(old.clone())).is_empty());
    assert_eq!(
        axe::runtime::listed_limits(&view(new.clone()))[0].model,
        "Fable"
    );
    let legacy: Legacy = serde_json::from_value(view(new)).unwrap();
    assert_eq!(legacy.state, "ok");
    assert_eq!(legacy.quota, old["quota"]);
}

#[test]
fn display_names_are_optional_and_old_clients_keep_the_id() {
    use axe_core::{routing::Routing, runtime};
    let old = json!({"name":"claude-2","harness":"claude-code","state":"ok"});
    let view = |row: Value, supported: bool| {
        let mut report = json!({"list":[row], "managed":true});
        if supported {
            report["display_names"] = json!(true);
        }
        runtime::view(&json!({"runtimes": report, "report_age_seconds":0}))
    };
    let v = view(old.clone(), false);
    assert_eq!(v["can_set_display_name"], false);
    assert_eq!(Routing::build(&v, &[], &[]).display("claude-2"), "Claude 2");
    let mut new = old;
    new["display_name"] = json!("Claude team@example.com");
    let v = view(new, true);
    assert_eq!(v["can_set_display_name"], true);
    assert_eq!(
        Routing::build(&v, &[], &[]).display("claude-2"),
        "Claude team@example.com"
    );
    #[derive(serde::Deserialize)]
    struct LegacyRow {
        name: String,
        harness: String,
        state: String,
    }
    let row: LegacyRow = serde_json::from_value(v["runtimes"][0].clone()).unwrap();
    assert_eq!(axe_core::routing::display(&row.name), "Claude 2");
    assert_eq!(
        (row.harness.as_str(), row.state.as_str()),
        ("claude-code", "ok")
    );
}
