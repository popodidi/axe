//! Selection rules end to end: the one-time import of `[defaults]`/`[[rule]]`,
//! specificity and priority at claim, fallback down a rule's `use` list, the
//! model and effort arguments, the runtime label, and the edit log.
mod common;

use axe::db;
use common::{Server, TOKEN};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Agents that finish their task, standing in for the two harnesses.
const AGENTS: &str = r#"
[agents.claude]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "claude-code"
bot_args = []

[agents.codex]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "codex"
"#;

fn config(dir: &Path, projects: &[&str], body: &str) -> PathBuf {
    let ws = dir.join("ws");
    for p in projects {
        std::fs::create_dir_all(ws.join(p)).unwrap();
    }
    let path = dir.join("config.toml");
    std::fs::write(
        &path,
        format!(
            "workspace_root = {ws:?}\nlog_dir = {logs:?}\npoll_seconds = 1\n[pool]\ntotal = 8\n{body}",
            ws = ws.display().to_string(),
            logs = dir.join("logs").display().to_string(),
        ),
    )
    .unwrap();
    path
}

fn add(s: &Server, args: &[&str]) -> i64 {
    let mut a = vec!["task", "add", "--owner", common::OWNER, "--title", "t"];
    a.extend_from_slice(args);
    s.ok(&a).trim().parse().unwrap()
}

fn dispatch_once(s: &Server) -> String {
    let out = s.dispatcher(&["--once"], &[]).wait();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8_lossy(&out.stderr).into_owned()
}

/// The `run_start` bodies of task `id`, oldest first.
fn starts(s: &Server, id: i64) -> Vec<Value> {
    let c = db::open(&s.db).unwrap();
    db::events(&c, id)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == "run_start")
        .map(|e| serde_json::from_str(e.body.as_deref().unwrap()).unwrap())
        .collect()
}

fn rules(s: &Server) -> Vec<Value> {
    serde_json::from_str(&s.ok(&["rule", "list", "--json"])).unwrap()
}

fn log(s: &Server) -> Vec<Value> {
    serde_json::from_str(&s.ok(&["rule", "log", "--json"])).unwrap()
}

#[test]
fn import_keeps_selection_and_runs_once() {
    let d = tempfile::tempdir().unwrap();
    let toml = format!(
        r#"{AGENTS}
[defaults]
agents = ["claude"]
strategy = "fixed"
max_runs = 20

[[rule]]
match = {{ project = "b" }}
agents = ["codex"]

[[rule]]
match = {{ project = "c" }}
agents = ["codex"]

[[rule]]
match = {{ project = "c" }}
agents = ["claude", "codex"]

[[rule]]
match = {{ project = "a" }}
max_runs = 3
"#
    );
    let cfg_path = config(d.path(), &["a", "b", "c", "d"], &toml);
    let s = Server::start_with(d.path(), &cfg_path, Some(TOKEN), &[], &[]);
    let tasks: Vec<(&str, i64)> = ["a", "b", "c", "d"]
        .into_iter()
        .map(|p| (p, add(&s, &["--project", p])))
        .collect();
    let stderr = dispatch_once(&s);
    assert!(stderr.contains("imported config rules once"), "{stderr}");
    assert!(stderr.contains("agents picked by stored rules"), "{stderr}");

    // Every task runs on the agent the config would have picked.
    for (project, id) in &tasks {
        let want = match *project {
            "b" => "codex",
            _ => "claude",
        };
        let start = &starts(&s, *id)[0];
        assert_eq!(start["agent"], want, "project {project}: {start}");
        assert!(
            start["rule"].as_str().unwrap().starts_with("rule:"),
            "{start}"
        );
        let t = db::get_task(&db::open(&s.db).unwrap(), *id).unwrap();
        assert_eq!(t.state, "done");
        assert_eq!(t.labels, [project.to_string(), format!("runtime:{want}")]);
    }

    // The imported rows: the default, then each [[rule]] with agents, in
    // file order as priority (the max_runs-only rule is not selection).
    let got: Vec<(String, Vec<String>, i64)> = rules(&s)
        .iter()
        .map(|r| {
            (
                r["match"]["label"]
                    .as_str()
                    .unwrap_or("default")
                    .to_string(),
                r["use"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|u| u["harness"].as_str().unwrap().to_string())
                    .collect(),
                r["priority"].as_i64().unwrap(),
            )
        })
        .collect();
    let v = |h: &[&str]| h.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        got,
        [
            ("c".to_string(), v(&["claude-code", "codex"]), 3),
            ("c".to_string(), v(&["codex"]), 2),
            ("b".to_string(), v(&["codex"]), 1),
            ("default".to_string(), v(&["claude-code"]), 0),
        ]
    );

    // A second start imports nothing again.
    let stderr = dispatch_once(&s);
    assert!(!stderr.contains("imported config rules once"), "{stderr}");
    assert_eq!(rules(&s).len(), 4);
    let kinds: Vec<String> = log(&s)
        .iter()
        .map(|e| e["kind"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        kinds,
        ["import", "imported", "imported", "imported", "imported"]
    );

    // Bots keep their own agent: no imported rule names a bot.
    let c = db::open(&s.db).unwrap();
    let stored = axe::rule::list(&c).unwrap();
    let bot = axe::rule::Subject {
        bot: Some("any".into()),
        ..Default::default()
    };
    assert_eq!(axe::rule::select(&stored, &bot), None);
}

/// The legacy config path is gone (P9): a node whose `[defaults]`/`[[rule]]`
/// agent lists stored rules cannot express refuses to start, names the fix
/// and claims nothing.
#[test]
fn config_that_rules_cannot_express_refuses_to_start() {
    // Two agents share one harness: a harness-only rule cannot tell them
    // apart; a round-robin list has no stored-rule equivalent.
    let shared = format!(
        r#"{AGENTS}
[agents.other]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done"]
harness = "claude-code"

[[rule]]
match = {{ project = "a" }}
agents = ["other"]
"#
    );
    let round_robin = format!(
        r#"{AGENTS}
[defaults]
agents = ["claude", "codex"]
strategy = "round_robin"
"#
    );
    for (toml, reason) in [
        (shared, "share harness claude-code"),
        (round_robin, "[defaults] uses strategy round_robin"),
    ] {
        let d = tempfile::tempdir().unwrap();
        let cfg = config(d.path(), &["a"], &toml);
        let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);
        let id = add(&s, &["--project", "a"]);
        let out = s.dispatcher(&["--once"], &[]).wait();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "{stderr}");
        assert!(stderr.contains("refusing to start"), "{stderr}");
        assert!(stderr.contains(reason), "{stderr}");
        assert!(
            stderr.contains("remove `agents` and `strategy` from [defaults] and [[rule]]"),
            "{stderr}"
        );
        assert!(starts(&s, id).is_empty());
        assert!(rules(&s).is_empty());
        let t = db::get_task(&db::open(&s.db).unwrap(), id).unwrap();
        assert_eq!((t.state.as_str(), t.runs), ("pending", 0));
    }
}

#[test]
fn stored_rules_pick_by_specificity_priority_and_fall_back() {
    let d = tempfile::tempdir().unwrap();
    // Only a claude-code agent: every codex entry falls through.
    let toml = r#"
[agents.claude]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "claude-code"
"#;
    let cfg = config(d.path(), &["x", "y", "z", "w"], toml);
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);
    let rule = |args: &[&str]| {
        let mut a = vec!["rule", "add"];
        a.extend_from_slice(args);
        s.ok(&a)
    };
    rule(&["--default", "--use", "claude-code"]);
    rule(&[
        "--match",
        "label=x",
        "--use",
        "codex:gpt-5:high",
        "--use",
        "claude-code:opus:high",
    ]);
    rule(&[
        "--match",
        "label=x",
        "--match",
        "workload=prod-bug",
        "--use",
        "claude-code:sonnet:low",
    ]);
    rule(&[
        "--match",
        "label=y",
        "--use",
        "claude-code::max",
        "--priority",
        "5",
    ]);
    rule(&["--match", "label=y", "--use", "claude-code::low"]);
    rule(&["--match", "label=z", "--use", "codex"]);
    let out = s.run(&["rule", "add", "--use", "claude-code"]);
    assert!(!out.status.success(), "a rule needs --match or --default");
    let out = s.run(&["rule", "add", "--default", "--use", "claude"]);
    assert!(
        !out.status.success(),
        "harness names are claude-code and codex"
    );

    let fallback = add(&s, &["--project", "x"]);
    let specific = add(&s, &["--project", "x", "--workload", "prod-bug"]);
    let priority = add(&s, &["--project", "w", "--label", "y"]);
    let nothing = add(&s, &["--project", "z"]);
    let default = add(&s, &["--project", "w"]);
    let stderr = dispatch_once(&s);
    assert!(stderr.contains("agents picked by stored rules"), "{stderr}");

    let args = |id: i64| -> (String, Vec<String>) {
        let st = &starts(&s, id)[0];
        let cmd: Vec<String> = st["cmd"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_str().unwrap().to_string())
            .collect();
        // sh -c <script> sh <spliced args...> <prompt>
        (
            st["use"].as_str().unwrap_or("").to_string(),
            cmd[4..cmd.len() - 1].to_vec(),
        )
    };
    let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        args(fallback),
        (
            "claude-code:opus:high".into(),
            v(&["--model", "opus", "--effort", "high"])
        )
    );
    assert_eq!(
        args(specific),
        (
            "claude-code:sonnet:low".into(),
            v(&["--model", "sonnet", "--effort", "low"])
        )
    );
    assert_eq!(
        args(priority),
        ("claude-code::max".into(), v(&["--effort", "max"]))
    );
    assert_eq!(args(default), ("claude-code".into(), v(&[])));

    // No entry of the rule has an agent: the claim escalates with what was tried.
    let c = db::open(&s.db).unwrap();
    let t = db::get_task(&c, nothing).unwrap();
    assert_eq!(t.state, "escalated");
    let note = db::events(&c, nothing)
        .unwrap()
        .into_iter()
        .rev()
        .find_map(|e| e.body.filter(|b| b.contains("no configured agent")));
    assert!(note.unwrap().contains("(codex)"));
    for id in [fallback, specific, priority, default] {
        assert_eq!(db::get_task(&c, id).unwrap().state, "done");
    }

    // Rules added first: the node's import skips its own rows.
    let import = log(&s).into_iter().find(|e| e["kind"] == "import").unwrap();
    assert_eq!(import["body"]["skipped"], "rules already stored");
    assert_eq!(rules(&s).len(), 6);
}

#[test]
fn edits_are_logged_with_their_actor() {
    let d = tempfile::tempdir().unwrap();
    let s = Server::start(d.path());
    let out = s.ok(&[
        "rule",
        "add",
        "--match",
        "bot=ops",
        "--use",
        "claude-code:sonnet:medium",
        "--actor",
        "owner",
    ]);
    let id: i64 = out
        .strip_prefix("rule ")
        .and_then(|r| r.split_whitespace().next())
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        out.contains("match bot=ops use claude-code:sonnet:medium"),
        "{out}"
    );
    let list = s.ok(&["rule", "list"]);
    assert!(
        list.contains(&format!("#{id} priority 0 match bot=ops")),
        "{list}"
    );
    s.ok(&["rule", "rm", &id.to_string()]);
    assert!(!s.run(&["rule", "rm", &id.to_string()]).status.success());
    assert!(s.ok(&["rule", "list"]).contains("no rules"));
    let log = log(&s);
    let got: Vec<(&str, &str, i64)> = log
        .iter()
        .map(|e| {
            (
                e["kind"].as_str().unwrap(),
                e["actor"].as_str().unwrap(),
                e["rule_id"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(got, [("removed", "human", id), ("added", "owner", id)]);
    assert_eq!(log[0]["body"]["use"][0]["model"], "sonnet");
    let text = s.ok(&["rule", "log"]);
    assert!(text.contains(&format!("removed rule {id}")), "{text}");
}

/// A `use` list stored on a task or its routine is the most specific input
/// of the same resolver: its entries are walked first, the matched rule's
/// stay as fallbacks, runs record the source, and `axe rule explain` shows it.
#[test]
fn task_and_routine_use_lists_go_first_with_rule_fallbacks() {
    let d = tempfile::tempdir().unwrap();
    // Only a claude-code agent: a codex entry falls through to the next.
    let toml = r#"
[agents.claude]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "claude-code"
"#;
    let cfg = config(d.path(), &["x"], toml);
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);
    s.ok(&["rule", "add", "--default", "--use", "claude-code:opus"]);

    let own = add(
        &s,
        &[
            "--project",
            "x",
            "--use",
            "codex:gpt-5",
            "--use",
            "claude-code:sonnet:low",
        ],
    );
    let out_of_use = add(&s, &["--project", "x", "--use", "codex:gpt-5:high"]);
    let cleared = add(&s, &["--project", "x", "--use", "claude-code::max"]);
    s.ok(&["task", "set", &cleared.to_string(), "--no-use"]);
    assert!(!s
        .run(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--title",
            "t",
            "--project",
            "x",
            "--use",
            "claude"
        ])
        .status
        .success());

    let explain = s.ok(&["rule", "explain", "--task", &out_of_use.to_string()]);
    assert!(
        explain.contains("use layer: task use (codex:gpt-5:high)")
            && explain.contains("rule: rule:1 (default)")
            && explain.contains("use: codex:gpt-5:high, claude-code:opus"),
        "{explain}"
    );
    let explain = s.ok(&["rule", "explain", "--task", &cleared.to_string()]);
    assert!(!explain.contains("use layer"), "{explain}");

    // A routine's list reaches the tasks it creates, unless a task sets its own.
    let tpl = d.path().join("routine.json");
    std::fs::write(
        &tpl,
        r#"{"name":"r","project":"x","cron":"0 9 * * *","title":"rt","detail":"d"}"#,
    )
    .unwrap();
    let r: Value = serde_json::from_str(&s.ok(&[
        "routine",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        tpl.to_str().unwrap(),
        "--use",
        "claude-code::max",
    ]))
    .unwrap();
    let rid = r["id"].as_i64().unwrap().to_string();
    assert_eq!(r["use"], serde_json::json!(["claude-code::max"]));
    let v: Value =
        serde_json::from_str(&s.ok(&["routine", "trigger", &rid, "--key", "k"])).unwrap();
    let routine_task = v["task_id"].as_i64().unwrap();
    let explain = s.ok(&["rule", "explain", "--task", &routine_task.to_string()]);
    assert!(
        explain.contains(&format!("use layer: routine {rid} use (claude-code::max)")),
        "{explain}"
    );

    dispatch_once(&s);
    let run = |id: i64| starts(&s, id)[0].clone();
    assert_eq!(run(own)["use"], "claude-code:sonnet:low");
    assert_eq!(
        run(own)["rule"],
        "task use (codex:gpt-5, claude-code:sonnet:low) > rule:1 (default)"
    );
    // Its only entry has no runtime: the rule's entry runs it.
    assert_eq!(run(out_of_use)["use"], "claude-code:opus");
    assert_eq!(run(cleared)["use"], "claude-code:opus");
    assert_eq!(run(routine_task)["use"], "claude-code::max");
    let c = db::open(&s.db).unwrap();
    for id in [own, out_of_use, cleared, routine_task] {
        assert_eq!(db::get_task(&c, id).unwrap().state, "done", "task {id}");
    }
    // The task log records the list like workload and goal.
    let kinds: Vec<_> = db::events(&c, cleared)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == "use")
        .map(|e| e.to_value)
        .collect();
    assert_eq!(kinds, [Some("claude-code::max".to_string()), None]);
}

/// A legacy `--agent` pin keeps precedence over `--use` until explicitly
/// cleared; clearing it via `axe task set --no-agent` (or `PATCH /api/tasks/{id}`
/// with `{"clear_agent": true}`) lets `--use` select Antigravity while
/// preserving spec, notes, approvals, dependencies, owner and escalation state.
#[test]
fn clearing_legacy_agent_pin_unblocks_antigravity_use_and_preserves_task_state() {
    let d = tempfile::tempdir().unwrap();
    let toml = r#"
[agents.claude]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "claude-code"

[agents.antigravity]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "antigravity"
"#;
    let cfg = config(d.path(), &["x"], toml);
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);

    // 1. Precedence retained when pin is not cleared.
    let still_pinned = add(
        &s,
        &[
            "--agent",
            "claude",
            "--use",
            "antigravity:gemini-4-neon-medium",
        ],
    );
    let explain_before = s.ok(&["rule", "explain", "--task", &still_pinned.to_string()]);
    assert!(
        explain_before.contains("runtime: claude (task agent)"),
        "{explain_before}"
    );
    dispatch_once(&s);
    assert_eq!(starts(&s, still_pinned)[0]["agent"], "claude");

    // 2. Escalated legacy-pinned task with spec, note, approval, and prerequisite.
    let prereq = add(&s, &["--state", "blocked"]);
    let spec = "## Outcome\nKeep spec intact\n\n## Verify\n- check 1";
    let pinned: i64 = s
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--title",
            "legacy pinned task",
            "--detail",
            spec,
            "--agent",
            "claude",
            "--use",
            "antigravity:gemini-4-neon-medium",
            "--label",
            "qa",
            "--blocked-by",
            &prereq.to_string(),
            "--state",
            "escalated",
        ])
        .trim()
        .parse()
        .unwrap();
    s.ok(&["task", "note", &pinned.to_string(), "check evidence"]);
    s.ok(&[
        "task",
        "approve",
        &pinned.to_string(),
        "--sha",
        "abc1234",
        "--scope",
        "prod",
    ]);
    s.ok(&[
        "task",
        "escalate",
        &pinned.to_string(),
        "--blocked",
        "quota exhausted",
        "--resolver",
        "owner: switch harness",
        "--resume",
        "after pin clear",
        "--class",
        "runtime",
    ]);

    let explain_pinned = s.ok(&["rule", "explain", "--task", &pinned.to_string()]);
    assert!(
        explain_pinned.contains("runtime: claude (task agent)")
            && explain_pinned.contains("use layer: task use (antigravity:gemini-4-neon-medium)"),
        "{explain_pinned}"
    );

    // Clear the legacy pin via CLI; must not resume or alter unrelated fields.
    s.ok(&["task", "set", &pinned.to_string(), "--no-agent"]);

    let c = db::open(&s.db).unwrap();
    let t = db::get_task(&c, pinned).unwrap();
    assert_eq!(t.agent, None);
    assert_eq!(t.state, "escalated", "clearing pin must not resume task");
    assert_eq!(t.title, "legacy pinned task");
    assert_eq!(t.detail, spec);
    assert_eq!(t.owner.as_deref(), Some(common::OWNER));
    assert_eq!(t.labels, vec!["qa"]);
    assert_eq!(t.deps.blocked_by.len(), 1);
    assert_eq!(t.deps.blocked_by[0].id, prereq);
    assert_eq!(
        db::current_uses(&c, pinned)
            .unwrap()
            .map(|u| axe::rule::join_uses(&u)),
        Some("antigravity:gemini-4-neon-medium".to_string())
    );
    let events = db::events(&c, pinned).unwrap();
    let agent_events: Vec<_> = events.iter().filter(|e| e.kind == "agent").collect();
    assert_eq!(agent_events.len(), 1);
    assert_eq!(agent_events[0].from_value.as_deref(), Some("claude"));
    assert_eq!(agent_events[0].to_value, None);
    assert!(events.iter().any(|e| e.kind == "approval"));
    assert!(events
        .iter()
        .any(|e| e.kind == "note" && e.body.as_deref() == Some("check evidence")));
    assert!(events
        .iter()
        .any(|e| e.kind == "escalation_class" && e.to_value.as_deref() == Some("runtime")));
    assert!(
        !events.iter().any(|e| e.kind == "edit"),
        "clearing pin must not write a spec edit event"
    );

    // Clearing again is an idempotent no-op (no duplicate audit event).
    s.ok(&["task", "set", &pinned.to_string(), "--no-agent"]);
    let agent_events_after = db::events(&c, pinned)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == "agent")
        .count();
    assert_eq!(agent_events_after, 1);

    let explain_cleared = s.ok(&["rule", "explain", "--task", &pinned.to_string()]);
    assert!(
        !explain_cleared.contains("runtime: claude")
            && !explain_cleared.contains("(task agent)")
            && explain_cleared.contains("use layer: task use (antigravity:gemini-4-neon-medium)"),
        "{explain_cleared}"
    );

    // Satisfy prerequisite and explicitly resume: Antigravity now runs it.
    s.ok(&["task", "done", &prereq.to_string(), "--note", "ready"]);
    s.ok(&["task", "set", &pinned.to_string(), "--state", "pending"]);
    dispatch_once(&s);
    let run = &starts(&s, pinned)[0];
    assert_eq!(run["agent"], "antigravity");
    assert_eq!(run["use"], "antigravity:gemini-4-neon-medium");
    assert_eq!(db::get_task(&c, pinned).unwrap().state, "done");
}

/// Clearing a legacy agent pin enforces both owned-work isolation (unauthorized
/// bots cannot edit another bot's task) and live-claim protection (refused while
/// `in_progress` under a node claim).
#[test]
fn clearing_legacy_agent_pin_enforces_ownership_and_live_claim() {
    let d = tempfile::tempdir().unwrap();
    let toml = r#"
[agents.claude]
cmd = ["sh", "-c", "true", "sh", "{prompt}"]
harness = "claude-code"

[agents.antigravity]
cmd = ["sh", "-c", "true", "sh", "{prompt}"]
harness = "antigravity"
"#;
    let cfg = config(d.path(), &["x"], toml);
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);
    common::seed_bot(&s.db, "other");
    let owner_key = common::key_for(&s.db, common::OWNER);
    let other_key = common::key_for(&s.db, "bot:other");

    let id = add(
        &s,
        &[
            "--agent",
            "claude",
            "--use",
            "antigravity:gemini-4-neon-medium",
        ],
    );
    let url = format!("{}/api/tasks/{id}", s.url);

    // Unauthorized bot is refused (403) and leaves the task untouched.
    let err = ureq::patch(&url)
        .set("Authorization", &format!("Bearer {other_key}"))
        .send_json(serde_json::json!({"clear_agent": true}))
        .unwrap_err();
    match err {
        ureq::Error::Status(403, _) => {}
        other => panic!("expected 403 for unauthorized bot, got {other}"),
    }
    let mut c = db::open(&s.db).unwrap();
    assert_eq!(
        db::get_task(&c, id).unwrap().agent.as_deref(),
        Some("claude")
    );

    // Live node claim blocks clearing via both API and CLI.
    assert!(matches!(
        db::claim(
            &mut c,
            &db::Actor::new("dispatcher"),
            "dispatch:live",
            Some(5)
        )
        .unwrap(),
        db::Claim::Claimed(_)
    ));
    let err = ureq::patch(&url)
        .set("Authorization", &format!("Bearer {owner_key}"))
        .send_json(serde_json::json!({"clear_agent": true}))
        .unwrap_err();
    match err {
        ureq::Error::Status(400, resp) => {
            assert!(resp.into_string().unwrap().contains("node claim"));
        }
        other => panic!("expected 400 for live node claim, got {other}"),
    }
    let cli_out = s.run(&["task", "set", &id.to_string(), "--no-agent"]);
    assert!(!cli_out.status.success());
    assert!(
        String::from_utf8_lossy(&cli_out.stderr).contains("node claim"),
        "{cli_out:?}"
    );
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(t.agent.as_deref(), Some("claude"));
    assert_eq!(t.state, "in_progress");

    // Once escalated (not live-claimed), the owning bot can clear its own pin
    // without resuming the task, and the audit event records the owning bot.
    s.ok(&["task", "set", &id.to_string(), "--state", "escalated"]);
    let resp: Value = ureq::patch(&url)
        .set("Authorization", &format!("Bearer {owner_key}"))
        .send_json(serde_json::json!({"clear_agent": true}))
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(resp["changed"], true);
    assert_eq!(resp["task"]["agent"], Value::Null);
    assert_eq!(resp["task"]["state"], "escalated");

    let events = db::events(&c, id).unwrap();
    let agent_event = events.iter().find(|e| e.kind == "agent").unwrap();
    assert_eq!(agent_event.actor, common::OWNER);
    assert_eq!(agent_event.from_value.as_deref(), Some("claude"));
    assert_eq!(agent_event.to_value, None);
}

/// A routine with a legacy Claude pin and model/effort profile keeps running
/// unoverridden occurrences on Claude with that profile, while an occurrence
/// that clears the pin and sets an explicit task `--use` launches the exact
/// requested model and effort (proving both `run_start.use` and `run_start.cmd`).
#[test]
fn task_use_overrides_routine_legacy_model_and_effort_for_that_occurrence_only() {
    let d = tempfile::tempdir().unwrap();
    let toml = r#"
[agents.claude]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "claude-code"

[agents.antigravity]
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done", "sh", "{prompt}"]
harness = "antigravity"
"#;
    let cfg = config(d.path(), &["x"], toml);
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &[]);
    // Global default rule also exists; routine profile and task override sit above it.
    s.ok(&["rule", "add", "--default", "--use", "claude-code:opus:high"]);

    let tpl = d.path().join("routine.json");
    std::fs::write(
        &tpl,
        r#"{
            "name": "legacy-qa",
            "labels": ["x"],
            "cron": "0 9 * * *",
            "title": "scheduled check",
            "detail": "run check",
            "agent": "claude",
            "model": "claude-sonnet-5-5",
            "effort": "low"
        }"#,
    )
    .unwrap();
    let r: Value = serde_json::from_str(&s.ok(&[
        "routine",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        tpl.to_str().unwrap(),
    ]))
    .unwrap();
    let rid = r["id"].as_i64().unwrap().to_string();

    let trigger = |key: &str| -> i64 {
        let v: Value =
            serde_json::from_str(&s.ok(&["routine", "trigger", &rid, "--key", key])).unwrap();
        v["task_id"].as_i64().unwrap()
    };

    // Occurrence 1: no override -> keeps legacy Claude pin + routine model/effort.
    let unoverridden = trigger("k1");
    // Occurrence 2: explicit occurrence-only override to Antigravity Neon (no effort).
    let neon = trigger("k2");
    s.ok(&[
        "task",
        "set",
        &neon.to_string(),
        "--no-agent",
        "--use",
        "antigravity:gemini-4-neon-medium",
    ]);
    // Occurrence 3: explicit occurrence-only override with both model and effort.
    let claude_opus = trigger("k3");
    s.ok(&[
        "task",
        "set",
        &claude_opus.to_string(),
        "--no-agent",
        "--use",
        "claude-code:opus:high",
    ]);

    dispatch_once(&s);

    let cmd_of = |run: &Value| -> Vec<String> {
        run["cmd"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    };

    // Occurrence 1 kept the routine's legacy agent, model and effort.
    let run1 = &starts(&s, unoverridden)[0];
    assert_eq!(run1["agent"], "claude");
    assert_eq!(run1["use"], "claude-code:claude-sonnet-5-5:low");
    let cmd1 = cmd_of(run1);
    assert!(
        cmd1.windows(2)
            .any(|w| w == ["--model", "claude-sonnet-5-5"]),
        "{cmd1:?}"
    );
    assert!(
        cmd1.windows(2).any(|w| w == ["--effort", "low"]),
        "{cmd1:?}"
    );

    // Occurrence 2 launched Antigravity with the requested Neon model and no
    // leaked legacy Claude model or effort from the routine template.
    let run2 = &starts(&s, neon)[0];
    assert_eq!(run2["agent"], "antigravity");
    assert_eq!(run2["use"], "antigravity:gemini-4-neon-medium");
    let cmd2 = cmd_of(run2);
    assert!(
        cmd2.windows(2)
            .any(|w| w == ["--model", "gemini-4-neon-medium"]),
        "{cmd2:?}"
    );
    assert!(
        !cmd2.iter().any(|a| a.contains("claude-sonnet-5-5")),
        "routine legacy model must not leak: {cmd2:?}"
    );
    assert!(
        !cmd2.iter().any(|a| a == "--effort"),
        "routine legacy effort must not leak: {cmd2:?}"
    );

    // Occurrence 3 honored explicit task model + effort over routine profile.
    let run3 = &starts(&s, claude_opus)[0];
    assert_eq!(run3["agent"], "claude");
    assert_eq!(run3["use"], "claude-code:opus:high");
    let cmd3 = cmd_of(run3);
    assert!(
        cmd3.windows(2).any(|w| w == ["--model", "opus"]),
        "{cmd3:?}"
    );
    assert!(
        cmd3.windows(2).any(|w| w == ["--effort", "high"]),
        "{cmd3:?}"
    );

    // Routine definition and subsequent unoverridden occurrences are preserved.
    let shown: Value = serde_json::from_str(&s.ok(&["routine", "show", &rid])).unwrap();
    assert_eq!(shown["agent"], "claude");
    assert_eq!(shown["model"], "claude-sonnet-5-5");
    assert_eq!(shown["effort"], "low");

    let later = trigger("k4");
    dispatch_once(&s);
    let run4 = &starts(&s, later)[0];
    assert_eq!(run4["agent"], "claude");
    assert_eq!(run4["use"], "claude-code:claude-sonnet-5-5:low");
}
