//! A bot lives on one node and uses only that node's runtimes (task 3574,
//! store doc harvis/docs/decisions/axe-principal-isolation.md §3.3, §3.6):
//! `bot add` picks the only node and needs `--node` with several; a
//! primary, backup or bot-owned rule is checked against the runtimes the
//! bot's own node reports, when set and on a move, and `axe rule explain`
//! shows the node and what it lacks. Two nodes report different runtimes
//! here (no node process: `node_isolation.rs` runs real ones).
mod common;

use common::{key_for, Server, TOKEN};
use serde_json::{json, Value};

/// Registers node `id` and reports `list` as its runtimes.
fn report(s: &Server, id: &str, list: Value) {
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", s.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let reg = post(
        "/api/dispatcher/register",
        json!({"protocol":axe::version::PROTOCOL,"id": id, "generation": ""}),
    );
    post(
        "/api/dispatcher/admission",
        json!({"id": id, "generation": reg["generation"],
            "admission": {"runtimes": {"managed": true, "list": list}}}),
    );
}

fn rt(name: &str, harness: &str) -> Value {
    json!({"name": name, "harness": harness, "agent": name.split('-').next().unwrap(),
        "default_login": true, "state": "ok", "healthy": true, "until": null,
        "out_of_credit": false, "quota": null, "in_use": 0, "providers": []})
}

/// `axe bot add` of bot `name` on `agent`; (success, stdout + stderr).
fn add(
    s: &Server,
    dir: &std::path::Path,
    name: &str,
    agent: &str,
    node: Option<&str>,
) -> (bool, String) {
    let spec = dir.join(format!("{name}.json"));
    std::fs::write(
        &spec,
        json!({"name": name, "agent": agent, "identity": "I", "conduct": "C"}).to_string(),
    )
    .unwrap();
    let mut args = vec!["bot", "add", "--file", spec.to_str().unwrap()];
    if let Some(n) = node {
        args.extend(["--node", n]);
    }
    out(s.run(&args))
}

fn out(o: std::process::Output) -> (bool, String) {
    (
        o.status.success(),
        format!(
            "{}{}",
            String::from_utf8_lossy(&o.stdout),
            String::from_utf8_lossy(&o.stderr)
        ),
    )
}

#[test]
fn a_bot_uses_only_its_own_nodes_runtimes() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());

    // One node: a bot added with no node lives there.
    report(
        &s,
        "a",
        json!([rt("claude-1", "claude-code"), rt("codex-1", "codex")]),
    );
    let (ok, o) = add(&s, dir.path(), "x", "claude-1", None);
    assert!(ok, "{o}");
    assert!(s.ok(&["bot", "show", "x"]).contains("node: node:a"));

    // Two nodes: a new bot names its node.
    report(&s, "b", json!([rt("codex-2", "codex")]));
    let (ok, o) = add(&s, dir.path(), "y", "codex-2", None);
    assert!(!ok, "{o}");
    assert!(o.contains("2 nodes (a, b)") && o.contains("--node"), "{o}");
    let (ok, o) = add(&s, dir.path(), "y", "codex-2", Some("default"));
    assert!(!ok && o.contains("not default"), "{o}");
    // Its runtime must be one its node has; the error names the node and
    // what it has.
    let (ok, o) = add(&s, dir.path(), "y", "claude-1", Some("b"));
    assert!(!ok, "{o}");
    assert!(
        o.contains("bot y: unknown runtime \"claude-1\": node b has only codex-2 (codex)"),
        "{o}"
    );
    let (ok, o) = add(&s, dir.path(), "y", "codex-2", Some("b"));
    assert!(ok, "{o}");
    assert!(s.ok(&["bot", "show", "y"]).contains("node: node:b"));

    // Primary and backup: checked against the bot's own node.
    let set = |args: &[&str]| {
        let mut a = vec!["bot", "set"];
        a.extend(args);
        a.extend(["--why", "t"]);
        out(s.run(&a))
    };
    let (ok, o) = set(&["x", "--backup", "codex-2"]);
    assert!(!ok, "{o}");
    assert!(
        o.contains("node a has only claude-1 (claude-code), codex-1 (codex)"),
        "{o}"
    );
    let (ok, o) = set(&["x", "--backup", "codex-1"]);
    assert!(ok, "{o}");
    let (ok, o) = set(&["y", "--agent", "claude-1"]);
    assert!(!ok && o.contains("node b has only codex-2 (codex)"), "{o}");
    // A move keeps its runtimes only when the new node has them.
    let (ok, o) = set(&["x", "--node", "b"]);
    assert!(!ok, "{o}");
    assert!(
        o.contains("bot x: unknown runtime \"claude-1\": node b"),
        "{o}"
    );
    assert!(s.ok(&["bot", "show", "x"]).contains("node: node:a"));
    let (ok, o) = set(&["x", "--node", "b", "--agent", "codex-2", "--backup", "none"]);
    assert!(ok, "{o}");
    let shown = s.ok(&["bot", "show", "x"]);
    assert!(
        shown.contains("node: node:b") && shown.contains("agent: codex-2"),
        "{shown}"
    );
    let (ok, o) = set(&["x", "--node", "default"]);
    assert!(!ok && o.contains("not default"), "{o}");

    // A bot's own rule: only harnesses its node serves.
    let rule = |who: &str, uses: &[&str]| -> (u16, Value) {
        let uses: Vec<Value> = uses
            .iter()
            .map(|u| serde_json::to_value(axe::rule::Use::rule_entry(u)).unwrap())
            .collect();
        let r = ureq::post(&format!("{}/api/rules", s.url))
            .set("Authorization", &format!("Bearer {}", key_for(&s.db, who)))
            .send_json(json!({"rule": {"match": {"owner": who}, "use": uses}}));
        match r {
            Ok(r) => (r.status(), r.into_json().unwrap()),
            Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap()),
            Err(e) => panic!("{e}"),
        }
    };
    let (st, v) = rule("bot:y", &["claude-code"]);
    assert_eq!(st, 403, "{v}");
    let e = v["error"].as_str().unwrap();
    assert!(
        e.contains("no runtime of node b serves claude-code; it has only codex-2 (codex)"),
        "{e}"
    );
    let (st, v) = rule("bot:y", &["codex"]);
    assert_eq!(st, 200, "{v}");
    let (st, v) = rule("bot:y", &["codex-1"]);
    assert_eq!(st, 403, "{v}");
    let (st, v) = rule("bot:y", &["codex-2"]);
    assert_eq!(st, 200, "{v}");
    let (ok, o) = out(s.run(&[
        "task", "add", "--owner", "bot:y", "--title", "pin", "--agent", "codex-1",
    ]));
    assert!(!ok && o.contains("unknown agent"), "{o}");

    // Resolution: `rule explain` names the node and what it cannot serve.
    let shown = s.ok(&["rule", "explain", "--bot", "y"]);
    assert!(shown.contains("node: b (runtimes: codex-2)"), "{shown}");
    s.ok(&["rule", "add", "--match", "label=w", "--use", "claude-code"]);
    let t = s.ok(&[
        "task", "add", "--title", "w", "--owner", "bot:y", "--label", "w",
    ]);
    let id = t
        .split_whitespace()
        .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
        .unwrap()
        .to_string();
    let shown = s.ok(&["rule", "explain", "--task", &id]);
    assert!(shown.contains("node: b (runtimes: codex-2)"), "{shown}");
    assert!(shown.contains("not on this node: claude-code"), "{shown}");
    let v = s.get(&format!("/api/runtime-config?task={id}"));
    assert_eq!(v["node"], "node:b", "{v}");
    assert_eq!(v["on_node"]["missing"], json!(["claude-code"]), "{v}");

    // The runtimes view lists a runtime's bot uses on its own node only.
    let view = s.get("/api/runtimes?node=a");
    let claude = &view["runtimes"][0];
    assert_eq!(claude["name"], "claude-1", "{view}");
    assert!(!claude.to_string().contains("\"y\""), "{view}");
}

#[test]
fn label_runtime_checks_shared_entries_across_nodes_and_scoped_entries_on_target() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    report(&s, "a", json!([rt("claude-1", "claude-code")]));
    report(&s, "b", json!([rt("codex-1", "codex")]));
    for (bot, node, runtime) in [("ops", "a", "claude-1"), ("worker", "b", "codex-1")] {
        let (ok, text) = add(&s, dir.path(), bot, runtime, Some(node));
        assert!(ok, "{text}");
    }
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "label.runtime",
        "--on",
        "label:docs",
    ]);
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "bot.runtime",
        "--on",
        "bot:worker",
    ]);
    let rule = |target: bool, entry: &str| {
        let mut args = vec!["rule", "add", "--match", "label=docs", "--use", entry];
        if target {
            args.extend(["--match", "owner=bot:worker"]);
        }
        out(s.run_as("bot:ops", &args))
    };
    for (target, entry, expected) in [
        (false, "codex", true),
        (false, "a/codex-1", false),
        (false, "b/codex-1", true),
        (true, "claude-code", false),
        (true, "a/claude-1", false),
        (true, "b/codex-1", true),
    ] {
        let (ok, text) = rule(target, entry);
        assert_eq!(ok, expected, "{target} {entry}: {text}");
    }
}
