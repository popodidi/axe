//! Runtimes (`runtime.rs`): a registry of harness + login on the node.
//! The least-used healthy runtime runs a task, a stored session resumes on its
//! own runtime (sessions from before runtimes resolve to the runtime adopting
//! the default login), an unhealthy runtime is skipped for the next `use`
//! entry or holds the task, a failure class marks the runtime, and the
//! heartbeat carries no login directory or secret.
mod common;

use std::path::{Path, PathBuf};

use axe::db;
use axe::harness_cli::{copy_program, write_script};
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// Fake CLI: logs `<task or bot> <mode> <runtime env>` to `$RT_OUT/calls`
/// and its `PATH` to `$RT_OUT/path`, then, per files in `$RT_OUT`: `fail` names a log to print before exit 1,
/// `pending` leaves the task waiting an hour (its session stays), `sleep` waits a
/// second; otherwise the task is done.
const AGENT: &str = r#"
out="$RT_OUT"
printf '%s %s %s %s\n' "${AXE_TASK:-bot:$AXE_BOT}" "$1" "${CLAUDE_CONFIG_DIR:-default}" "${CODEX_HOME:-default}" >> "$out/calls"
printf '%s\n' "$PATH" > "$out/path"
[ -e "$out/hook" ] && sh "$out/hook"
[ -e "$out/sleep" ] && sleep 1
if [ -e "$out/fail" ]; then cat "$(cat "$out/fail")"; exit 1; fi
[ -n "$AXE_BOT" ] && exit 0
if [ -e "$out/pending" ]; then "$AXE_BIN" task set "$AXE_TASK" --state pending --not-before +1h --note again; else "$AXE_BIN" task set "$AXE_TASK" --state done; fi
"#;

struct Rig {
    dir: tempfile::TempDir,
    srv: Server,
}

impl Rig {
    /// `runtimes`: (name, runtime.toml body, state.json body). "" is a
    /// runtime checked before (`{"state":"ok"}`), "-" one never checked
    /// (no state.json).
    fn new(runtimes: &[(&str, &str, &str)]) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let ws = d.join("ws");
        std::fs::create_dir_all(ws.join("p")).unwrap();
        std::fs::create_dir_all(d.join("out")).unwrap();
        let reg = d.join("runtimes");
        for (name, toml, state) in runtimes {
            let rd = reg.join(name);
            std::fs::create_dir_all(&rd).unwrap();
            // Never the real CLI's login check: it may pass on a host that has one.
            let probe = if toml.contains("probe") {
                ""
            } else {
                "probe = [\"false\"]\n"
            };
            std::fs::write(rd.join("runtime.toml"), format!("{toml}{probe}")).unwrap();
            match *state {
                "-" => {}
                "" => std::fs::write(rd.join("state.json"), r#"{"state":"ok"}"#).unwrap(),
                s => std::fs::write(rd.join("state.json"), s).unwrap(),
            }
        }
        let q = |s: &str| serde_json::to_string(s).unwrap();
        let cfg = format!(
            r#"workspace_root = {ws}
log_dir = {logs}
poll_seconds = 1
[pool]
total = 8

[runtimes]
dir = {reg}

[agents.claude]
cmd = ["sh", "-c", {agent}, "sh", "fresh", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["sh", "-c", {agent}, "sh", "resume", "{{session_id}}", "{{prompt}}"]
session = "preset"
harness = "claude-code"
bot_args = []

[agents.codex]
cmd = ["sh", "-c", {agent}, "sh", "fresh", "{{prompt}}"]
session = "none"
harness = "codex"

[agents.antigravity]
cmd = ["sh", "-c", {agent}, "sh", "fresh", "{{prompt}}"]
session = "none"
harness = "antigravity"
"#,
            ws = q(&ws.display().to_string()),
            logs = q(&d.join("logs").display().to_string()),
            reg = q(&reg.display().to_string()),
            agent = q(AGENT),
        );
        let path = d.join("config.toml");
        std::fs::write(&path, cfg).unwrap();
        // The node runs `agy usage` after an Antigravity run: never the host's.
        let agy = d.join("bin/agy");
        std::fs::create_dir_all(d.join("bin")).unwrap();
        write_script(&agy, "#!/bin/sh\nexit 1\n");
        let srv = Server::start_with(d, &path, Some(TOKEN), &[], &[]);
        Rig { dir, srv }
    }

    fn out(&self) -> PathBuf {
        self.dir.path().join("out")
    }

    fn add(&self) -> i64 {
        self.srv
            .ok(&["task", "add", "--owner", common::OWNER, "--title", "t"])
            .trim()
            .parse()
            .unwrap()
    }

    fn dispatch(&self) -> String {
        let out = self.out().display().to_string();
        let path = format!(
            "{}:{}",
            self.dir.path().join("bin").display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let w = self
            .srv
            .dispatcher(&["--once"], &[("RT_OUT", &out), ("PATH", &path)])
            .wait();
        assert!(w.status.success(), "{w:?}");
        String::from_utf8_lossy(&w.stderr).into_owned()
    }

    fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.out().join("calls"))
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    }

    fn task(&self, id: i64) -> db::Task {
        db::get_task(&db::open(&self.srv.db).unwrap(), id).unwrap()
    }

    fn starts(&self, id: i64) -> Vec<Value> {
        db::events(&db::open(&self.srv.db).unwrap(), id)
            .unwrap()
            .into_iter()
            .filter(|e| e.kind == "run_start")
            .map(|e| serde_json::from_str(e.body.as_deref().unwrap()).unwrap())
            .collect()
    }

    fn state(&self, name: &str) -> Value {
        let p = self
            .dir
            .path()
            .join("runtimes")
            .join(name)
            .join("state.json");
        serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap()
    }

    fn set_state(&self, name: &str, state: &str) {
        let p = self
            .dir
            .path()
            .join("runtimes")
            .join(name)
            .join("state.json");
        std::fs::write(p, state).unwrap();
    }

    /// Makes a waiting task ready now.
    fn wake(&self, id: i64) {
        db::open(&self.srv.db)
            .unwrap()
            .execute("UPDATE tasks SET not_before=NULL WHERE id=?1", [id])
            .unwrap();
    }

    fn set_rule(&self, uses: &[&str]) {
        let mut a = vec!["rule", "add", "--default"];
        for u in uses {
            a.extend(["--use", u]);
        }
        self.srv.ok(&a);
    }
}

fn fixture(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/failures")
        .join(name)
        .display()
        .to_string()
}

const CLAUDE: &str = "harness = \"claude-code\"\n";
const CODEX: &str = "harness = \"codex\"\n";
const ANTIGRAVITY: &str = "harness = \"antigravity\"\n";
const NEEDS_LOGIN: &str = r#"{"state":"needs_login"}"#;
const LIMITED: &str = r#"{"state":"limited","until":4000000000}"#;

fn claude_on(dir: &str) -> String {
    format!(
        "{CLAUDE}login_dir = {}\n",
        serde_json::to_string(dir).unwrap()
    )
}

fn two_codex(second: &str) -> Rig {
    let login = tempfile::tempdir().unwrap();
    let rig = Rig::new(&[
        ("codex-1", CODEX, ""),
        (
            "codex-2",
            &format!("{CODEX}login_dir = {:?}\n", login.path()),
            second,
        ),
        ("claude-1", CLAUDE, ""),
    ]);
    rig.dispatch(); // report the registry before adding an exact target
    rig
}

/// The first tuple line of `axe rule explain` output `shown`.
fn first_tuple(shown: &str) -> &str {
    shown
        .lines()
        .skip_while(|l| !l.trim_start().starts_with("tuples:"))
        .nth(1)
        .unwrap_or_default()
}

#[test]
fn rule_prefers_the_named_runtime_and_uses_its_harness_arguments() {
    let rig = two_codex("");
    rig.set_rule(&["codex-2:gpt-6.3-astra:high", "codex-1:other", "claude-code"]);
    let id = rig.add();
    let shown = rig.srv.ok(&["rule", "explain", "--task", &id.to_string()]);
    // Its tuples in rule order: the named runtime first.
    assert!(
        first_tuple(&shown).contains("/codex-2 (")
            && first_tuple(&shown).contains("from codex-2:gpt-6.3-astra:high"),
        "{shown}"
    );
    rig.dispatch();
    let start = &rig.starts(id)[0];
    assert_eq!(start["runtime"], "codex-2", "{start}");
    assert_eq!(start["harness"], "codex");
    let cmd = start["cmd"].as_array().unwrap();
    assert!(
        cmd.windows(2)
            .any(|a| a == [json!("-m"), json!("gpt-6.3-astra")]),
        "{start}"
    );
    assert!(
        cmd.contains(&json!("model_reasoning_effort=\"high\"")),
        "{start}"
    );

    rig.set_rule(&["codex"]);
    let id = rig.add();
    let shown = rig.srv.ok(&["rule", "explain", "--task", &id.to_string()]);
    // A harness entry stands for each of its runtimes on the node.
    assert!(
        shown.contains("/codex-1 (")
            && shown.contains("/codex-2 (")
            && shown.contains("from codex"),
        "{shown}"
    );
    rig.dispatch();
    assert_eq!(
        rig.starts(id)[0]["runtime"],
        "codex-1",
        "harness ties still go by name"
    );
}

#[test]
fn limited_runtime_skips_to_the_next_entry_with_its_own_model() {
    let rig = two_codex(LIMITED);
    rig.set_rule(&["codex-2:first", "codex-1:second", "claude-code"]);
    let id = rig.add();
    let shown = rig.srv.ok(&["rule", "explain", "--task", &id.to_string()]);
    assert!(
        shown.contains("/codex-2 (out: limited)") && !shown.contains("/codex-1 (out"),
        "{shown}"
    );
    rig.dispatch();
    let start = &rig.starts(id)[0];
    assert_eq!(start["runtime"], "codex-1");
    assert_eq!(start["use"], "codex:second");

    // A healthy sibling must never take the named entry.
    rig.set_rule(&["codex-2:first", "claude-code"]);
    let id = rig.add();
    rig.dispatch();
    assert_eq!(rig.starts(id)[0]["runtime"], "claude-1");

    // With no next entry, last-resort failover also excludes Codex siblings.
    rig.set_state("codex-2", NEEDS_LOGIN);
    rig.set_rule(&["codex-2"]);
    let id = rig.add();
    rig.dispatch();
    assert_eq!(rig.starts(id)[0]["runtime"], "claude-1");
}

#[test]
fn task_agent_accepts_a_reported_runtime_and_rules_reject_unknown_targets() {
    let rig = two_codex("");
    for target in ["codex-missing", "codex-2:deepseek/deepseek-flash"] {
        let out = rig.srv.run(&["rule", "add", "--default", "--use", target]);
        assert!(!out.status.success(), "{target}");
    }
    rig.set_rule(&["codex-1:first", "codex-2:second"]);
    let id = rig.srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "pin",
        "--agent",
        "codex-2",
    ]);
    rig.dispatch();
    let start = &rig.starts(id.trim().parse().unwrap())[0];
    assert_eq!(start["runtime"], "codex-2");
    assert_eq!(start["use"], "codex:second");
}

#[test]
fn least_used_healthy_runtime_runs_each_task_on_its_own_login() {
    let d = tempfile::tempdir().unwrap();
    let two = d.path().join("claude-2-login").display().to_string();
    // claude-1 adopts the CLI's default login in place: nothing is set.
    let rig = Rig::new(&[
        (
            "claude-1",
            &format!("{CLAUDE}login_dir = \"~/.claude\"\n"),
            "",
        ),
        ("claude-2", &claude_on(&two), ""),
        ("codex-1", CODEX, ""),
    ]);
    std::fs::write(rig.out().join("sleep"), "").unwrap();
    let (a, b) = (rig.add(), rig.add());
    let stderr = rig.dispatch();
    assert!(
        stderr.contains("axe node: runtimes claude-1 (claude-code, ok), claude-2 (claude-code, ok), codex-1 (codex, ok)"),
        "{stderr}"
    );
    let mut calls = rig.calls();
    calls.sort();
    assert_eq!(
        calls,
        [
            format!("{a} fresh default default"),
            format!("{b} fresh {two} default"),
        ],
        "the second task goes to the runtime with no live run"
    );
    for (id, name) in [(a, "claude-1"), (b, "claude-2")] {
        let t = rig.task(id);
        assert_eq!(t.state, "done");
        assert_eq!(t.labels, [format!("runtime:{name}")]);
        let s = &rig.starts(id)[0];
        assert_eq!(
            (&s["agent"], &s["runtime"], &s["harness"]),
            (&json!(name), &json!(name), &json!("claude-code")),
            "{s}"
        );
        let runs = rig.srv.get(&format!("/api/runs?task={id}"));
        assert_eq!(runs[0]["agent"], name, "the run records its runtime");
    }
}

#[test]
fn unhealthy_runtimes_are_skipped_for_the_next_use_entry_or_hold_the_task() {
    let rig = Rig::new(&[
        ("claude-1", CLAUDE, NEEDS_LOGIN),
        (
            "claude-2",
            &claude_on(&tempfile::tempdir().unwrap().path().display().to_string()),
            LIMITED,
        ),
        ("codex-1", CODEX, ""),
    ]);
    rig.set_rule(&["claude-code", "codex"]);
    let a = rig.add();
    rig.dispatch();
    assert_eq!(rig.calls(), [format!("{a} fresh default default")]);
    assert_eq!(rig.task(a).labels, ["runtime:codex-1"]);
    assert_eq!(rig.starts(a)[0]["use"], "codex");

    // No healthy runtime of any use entry: the task waits, run refunded.
    rig.set_rule(&["claude-code"]);
    let b = rig.add();
    rig.dispatch();
    let t = rig.task(b);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0), "{t:?}");
    assert!(t.not_before.is_some(), "{t:?}");
    let why = t.wait_reason.as_deref().unwrap_or_default();
    assert!(
        why.starts_with("No runtime this task may use is ready: "),
        "{why}"
    );
    assert!(rig.starts(b).is_empty());
    let log = rig.srv.ok(&["task", "log", &b.to_string()]);
    assert!(log.contains("held for a healthy runtime"), "{log}");
    assert!(log.contains("claude-1 needs_login"), "{log}");

    // No healthy runtime at all: nothing is claimed.
    rig.set_state("codex-1", r#"{"state":"degraded","until":4000000000}"#);
    let c = rig.add();
    let stderr = rig.dispatch();
    assert!(
        stderr.contains("claims held: no healthy runtime"),
        "{stderr}"
    );
    let t = rig.task(c);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0));
}

#[test]
fn a_stored_session_resumes_on_its_own_runtime() {
    let d = tempfile::tempdir().unwrap();
    let two = d.path().join("claude-2-login").display().to_string();
    let rig = Rig::new(&[
        ("claude-1", CLAUDE, LIMITED),
        ("claude-2", &claude_on(&two), ""),
    ]);
    std::fs::write(rig.out().join("pending"), "").unwrap();
    let id = rig.add();
    rig.dispatch();
    // claude-1 is healthy again and least used by name, but the session is claude-2's.
    rig.set_state("claude-1", r#"{"state":"ok"}"#);
    std::fs::remove_file(rig.out().join("pending")).unwrap();
    rig.wake(id);
    rig.dispatch();
    assert_eq!(
        rig.calls(),
        [
            format!("{id} fresh {two} default"),
            format!("{id} resume {two} default")
        ]
    );
    let s = &rig.starts(id)[1];
    assert_eq!(
        (&s["mode"], &s["agent"]),
        (&json!("resume"), &json!("claude-2")),
        "{s}"
    );
    let t = rig.task(id);
    assert_eq!(
        t.state,
        "done",
        "{}",
        rig.srv.ok(&["task", "log", &id.to_string()])
    );

    // A session from before runtimes names its agent: it ran on the default
    // login, so it resumes on the runtime that adopts it.
    let legacy = rig.add();
    let c = db::open(&rig.srv.db).unwrap();
    let s = db::Session {
        agent: "claude".into(),
        session_id: "legacy-session".into(),
        resume_count: 0,
    };
    db::save_session(&c, legacy, &s).unwrap();
    rig.dispatch();
    let s = &rig.starts(legacy)[0];
    assert_eq!(
        (&s["mode"], &s["agent"]),
        (&json!("resume"), &json!("claude-1")),
        "{s}"
    );
    assert_eq!(s["session_id"], "legacy-session");
}

#[test]
fn compatible_task_uses_and_a_changed_rule_keep_the_session() {
    let rig = Rig::new(&[("claude-1", CLAUDE, ""), ("codex-1", CODEX, "")]);
    let (inherited, list, model, effort) = (rig.add(), rig.add(), rig.add(), rig.add());
    std::fs::write(rig.out().join("pending"), "").unwrap();
    rig.dispatch();

    // Codex would win a fresh pick for both the rule and the list.
    rig.set_rule(&["codex"]);
    let set = |id: i64, entries: &[&str]| {
        let id = id.to_string();
        let mut args = vec!["task", "set", id.as_str()];
        for &entry in entries {
            args.extend(["--use", entry]);
        }
        rig.srv.ok(&args);
    };
    set(list, &["codex", "claude-code"]);
    set(model, &["claude-code:opus"]);
    set(effort, &["claude-code::high"]);
    std::fs::remove_file(rig.out().join("pending")).unwrap();
    for id in [inherited, list, model, effort] {
        rig.wake(id);
    }
    rig.dispatch();
    for id in [inherited, list, model, effort] {
        let runs = rig.starts(id);
        assert_eq!(runs[1]["mode"], "resume");
        assert_eq!(runs[1]["agent"], "claude-1");
        assert_eq!(runs[1]["session_id"], runs[0]["session_id"]);
    }
    assert_eq!(rig.starts(model)[1]["use"], "claude-code:opus");
    assert_eq!(rig.starts(effort)[1]["use"], "claude-code::high");
}

#[test]
fn unavailable_task_use_waits_instead_of_resuming_an_excluded_session() {
    let rig = Rig::new(&[("claude-1", CLAUDE, ""), ("codex-1", CODEX, LIMITED)]);
    std::fs::write(rig.out().join("pending"), "").unwrap();
    let id = rig.add();
    rig.dispatch();
    assert_eq!(rig.starts(id)[0]["agent"], "claude-1");

    // Neither the override nor its rule fallback has a healthy runtime.
    rig.set_rule(&["codex"]);
    rig.srv
        .ok(&["task", "set", &id.to_string(), "--use", "codex"]);
    rig.wake(id);
    rig.dispatch();
    assert_eq!(rig.starts(id).len(), 1);
    let task = rig.task(id);
    assert_eq!(task.state, "pending");
    assert!(task.not_before.is_some());
}

#[test]
fn a_bot_session_from_before_runtimes_still_resumes() {
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    let f = rig.out().join("bot.json");
    let bot =
        json!({"name":"b","labels":["p"],"agent":"claude","identity":"I","conduct":"C","notes":""});
    std::fs::write(&f, bot.to_string()).unwrap();
    rig.srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let c = db::open(&rig.srv.db).unwrap();
    c.execute(
        "UPDATE bot_contexts SET session_agent='claude', session_id='old-bot-session'
         WHERE context_key='background' AND bot_id=(SELECT id FROM bots WHERE name='b')",
        [],
    )
    .unwrap();
    rig.dispatch();
    assert_eq!(rig.calls(), ["bot:b resume default default"]);
    let b = rig.srv.get("/api/bots/b");
    assert_eq!(
        (&b["session_agent"], &b["session_id"]),
        (&json!("claude-1"), &json!("old-bot-session"))
    );
}

#[test]
fn failed_model_limit_retries_the_next_model_on_the_same_login() {
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    rig.set_rule(&["claude-code:fable", "claude-code:opus"]);
    let id = rig.add();
    let log = rig.out().join("quota.jsonl");
    std::fs::write(&log, r#"{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"seven_day_overage_included","status":"rejected","resetsAt":4000000000,"usageScopes":{"claimed":{"usage_scope":"one","utilization":1}}}}
{"type":"result","is_error":true,"api_error":"usage_limit_reached","result":"limit"}"#).unwrap();
    std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
    rig.dispatch();
    assert_eq!(rig.state("claude-1")["state"], "ok");
    assert!(rig.task(id).not_before.is_none());
    let shown = rig.srv.ok(&["rule", "explain", "--task", &id.to_string()]);
    assert!(shown.contains("Fable out until"), "{shown}");
    let listed = rig.srv.ok(&["runtimes", "list"]);
    assert!(
        listed.contains("Fable out until") && listed.contains("100% used"),
        "{listed}"
    );
    std::fs::remove_file(rig.out().join("fail")).unwrap();
    rig.dispatch();
    assert_eq!(rig.starts(id)[1]["use"], "claude-code:opus");
    assert_eq!(rig.task(id).state, "done");
}

/// One report can reject the model and an account window. The account's own
/// reset is missing here, so the whole login gets the default hold, not the
/// model's reset.
#[test]
fn an_account_rejection_beside_a_model_limit_holds_the_login() {
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    rig.set_rule(&["claude-code:fable", "claude-code:opus"]);
    let id = rig.add();
    let log = rig.out().join("quota.jsonl");
    std::fs::write(&log, r#"{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"seven_day_overage_included","status":"rejected","resetsAt":4000000000,"unifiedWindows":{"five_hour":{"status":"rejected","utilization":1}},"usageScopes":{"claimed":{"usage_scope":"one","utilization":1}}}}
{"type":"result","is_error":true,"api_error":"usage_limit_reached","result":"limit"}"#).unwrap();
    std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
    rig.dispatch();
    let state = rig.state("claude-1");
    assert_eq!(state["state"], "limited", "{state}");
    let hold = state["until"].as_i64().unwrap() - axe::remote::epoch();
    assert!((3000..=3600).contains(&hold), "{state}");
    let task = rig.task(id);
    assert_eq!(task.state, "pending");
    assert!(!task.not_before.unwrap().starts_with("2096-"));
}

/// A pinned runtime is out for longer than the model hold of its sibling.
#[test]
fn an_unhealthy_pin_waits_for_a_siblings_model_reset() {
    let dir = tempfile::tempdir().unwrap();
    let rig = Rig::new(&[
        ("claude-1", CLAUDE, LIMITED),
        (
            "claude-2",
            &claude_on(dir.path().to_str().unwrap()),
            r#"{"state":"ok","model_limits":{"scope:one":{"model":"Fable","held":true,"resets_at":3000000000}}}"#,
        ),
        ("codex-1", CODEX, ""),
    ]);
    rig.set_rule(&["claude-code:fable"]);
    rig.dispatch(); // the server learns the runtime names
    let id_arg = rig.srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "t",
        "--agent",
        "claude-1",
    ]);
    let id_arg = id_arg.trim();
    let id: i64 = id_arg.parse().unwrap();
    rig.dispatch();
    let task = rig.task(id);
    let log = rig.srv.ok(&["task", "log", id_arg]);
    assert_eq!((task.state.as_str(), task.runs), ("pending", 0), "{log}");
    assert!(task.not_before.unwrap().starts_with("2065-"), "{log}");
    assert!(log.contains("claude-2 Fable out until"), "{log}");
}

#[test]
fn all_model_choices_held_wait_for_the_first_reset() {
    let held = r#"{"state":"ok","model_limits":{"scope:one":{"model":"Fable","held":true,"resets_at":4000000000}}}"#;
    let dir = tempfile::tempdir().unwrap();
    let rig = Rig::new(&[
        ("claude-1", CLAUDE, held),
        (
            "claude-2",
            &claude_on(dir.path().to_str().unwrap()),
            &held.replace("4000000000", "3000000000"),
        ),
        ("codex-1", CODEX, ""),
    ]);
    rig.set_rule(&["claude-code:fable"]);
    let id = rig.add();
    rig.dispatch();
    let task = rig.task(id);
    assert_eq!((task.state.as_str(), task.runs), ("pending", 0));
    assert!(task.not_before.unwrap().starts_with("2065-"));
    assert!(rig.calls().is_empty());
    let log = rig.srv.ok(&["task", "log", &id.to_string()]);
    assert!(log.contains("Fable out until"), "{log}");
}

#[test]
fn quota_retry_uses_only_a_healthy_configured_alternative() {
    for (uses, pinned, codex_state, retry) in [
        (true, false, "", true),
        (false, false, "", false),
        (true, true, "", false),
        (true, false, LIMITED, false),
    ] {
        let rig = Rig::new(&[("claude-1", CLAUDE, ""), ("codex-1", CODEX, codex_state)]);
        rig.set_rule(if uses {
            &["claude-code", "codex:gpt-5:high"]
        } else {
            &["claude-code"]
        });
        let id = if pinned {
            rig.srv
                .ok(&[
                    "task",
                    "add",
                    "--owner",
                    common::OWNER,
                    "--title",
                    "t",
                    "--agent",
                    "claude",
                ])
                .trim()
                .parse()
                .unwrap()
        } else {
            rig.add()
        };
        let log = rig.out().join("quota.jsonl");
        let quota = std::fs::read_to_string(fixture("claude-usage-limit.jsonl")).unwrap();
        std::fs::write(&log, quota.replace("1793340000", "4000000000")).unwrap();
        std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
        rig.dispatch();
        let task = rig.task(id);
        assert_eq!((task.state.as_str(), task.runs), ("pending", 0));
        assert_eq!(rig.state("claude-1")["until"], 4000000000i64);
        assert_eq!(task.not_before.is_none(), retry, "{task:?}");
        std::fs::remove_file(rig.out().join("fail")).unwrap();
        rig.dispatch();
        rig.dispatch();
        let starts = rig.starts(id);
        assert_eq!(starts.len(), if retry { 2 } else { 1 });
        assert_eq!(rig.calls().len(), starts.len());
        assert_eq!(starts[0]["runtime"], "claude-1");
        assert!(starts[0]["session_id"].is_string());
        assert_eq!(rig.state("claude-1")["state"], "limited");
        let task = rig.task(id);
        if retry {
            assert_eq!((task.state.as_str(), task.runs), ("done", 1));
            assert_eq!(starts[1]["worktree"], starts[0]["worktree"]);
            assert_eq!(starts[1]["runtime"], "codex-1");
            assert_eq!(starts[1]["mode"], "fresh");
            assert!(starts[1]["session_id"].is_null());
            assert_eq!(starts[1]["use"], "codex:gpt-5:high");
            let args = starts[1]["cmd"].as_array().unwrap();
            assert!(args
                .windows(4)
                .any(|args| args == ["-m", "gpt-5", "-c", "model_reasoning_effort=\"high\""]));
        } else {
            assert_eq!((task.state.as_str(), task.runs), ("pending", 0));
            assert!(task.not_before.unwrap().starts_with("2096-"));
        }
    }
}

/// Every run fails as `agy` does on a used-up plan that resets in 13 h 5 min.
fn fail_on_antigravity_quota(rig: &Rig) {
    let error = "Individual quota reached. Please upgrade your subscription to increase \
                 your limits. Resets in 13h5m0s.";
    let agy = json!({"short_error": format!("RESOURCE_EXHAUSTED (code 429): {error}"),
        "status": "RESOURCE_EXHAUSTED", "error_code": 429, "retryable": true});
    let result = json!({"event": "result", "result": {"conversation_id": "c-1",
        "status": "ERROR", "response": "", "error": error}});
    let log = rig.out().join("agy.jsonl");
    std::fs::write(&log, format!("AGY_ERROR: {agy}\n{result}\n")).unwrap();
    std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
}

fn unix_now() -> i64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs() as i64
}

/// `name` is limited by its quota until 13 h 5 min after `before`..now.
fn assert_limited_until_reset(rig: &Rig, name: &str, before: i64) {
    let s = rig.state(name);
    assert_eq!(s["state"], "limited", "{s}");
    assert_eq!(s["last_failure"]["class"], "quota_exhausted", "{s}");
    let reset = 13 * 3600 + 5 * 60;
    let until = s["until"].as_i64().unwrap();
    // A file's time may read a tick before the clock.
    assert!(
        (before + reset - 1..=unix_now() + reset).contains(&until),
        "{s}"
    );
}

#[test]
fn a_task_leaves_a_used_up_antigravity_runtime_after_one_try() {
    let rig = Rig::new(&[("antigravity-1", ANTIGRAVITY, ""), ("codex-1", CODEX, "")]);
    rig.set_rule(&["antigravity", "codex"]);
    fail_on_antigravity_quota(&rig);
    let id = rig.add();
    let before = unix_now();
    rig.dispatch();
    assert_limited_until_reset(&rig, "antigravity-1", before);
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0), "{t:?}");
    assert!(t.not_before.is_none(), "ready at once: {t:?}");

    std::fs::remove_file(rig.out().join("fail")).unwrap();
    rig.dispatch();
    let on: Vec<Value> = rig
        .starts(id)
        .iter()
        .map(|s| s["runtime"].clone())
        .collect();
    assert_eq!(on, ["antigravity-1", "codex-1"]);
    assert_eq!(rig.task(id).state, "done");
}

#[test]
fn a_bot_without_a_backup_keeps_its_wakes_until_its_quota_resets() {
    let rig = Rig::new(&[("antigravity-1", ANTIGRAVITY, ""), ("codex-1", CODEX, "")]);
    rig.dispatch(); // the node reports its runtimes
    let f = rig.out().join("bot.json");
    let bot = json!({"name":"b","labels":["p"],"agent":"antigravity-1"});
    std::fs::write(&f, bot.to_string()).unwrap();
    rig.srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "before the reset"]);
    fail_on_antigravity_quota(&rig);
    let before = unix_now();
    rig.dispatch();
    assert_limited_until_reset(&rig, "antigravity-1", before);
    assert_eq!(rig.calls().len(), 1);
    let queued = || rig.srv.get("/api/bots/b")["queued"].as_i64().unwrap();
    let kept = queued();
    assert!(kept > 0);

    // Its wakes are due again, but the runtime is empty: no run.
    let due = || {
        db::open(&rig.srv.db)
            .unwrap()
            .execute(
                "UPDATE bot_wakes SET due_at='2026-01-01T00:00:00Z' WHERE run_id IS NULL",
                [],
            )
            .unwrap();
    };
    std::fs::remove_file(rig.out().join("fail")).unwrap();
    due();
    rig.dispatch();
    assert_eq!(rig.calls().len(), 1, "no try before the reset");
    assert_eq!(queued(), kept);

    // The reset passes: one run takes them.
    let mut s = rig.state("antigravity-1");
    s["until"] = json!(unix_now() - 1);
    rig.set_state("antigravity-1", &s.to_string());
    due();
    rig.dispatch();
    assert_eq!(rig.state("antigravity-1")["state"], "ok");
    assert_eq!(rig.calls().len(), 2);
    assert_eq!(queued(), 0);
    let prompt = rig.dir.path().join("logs/bots/b/2.prompt.md");
    let prompt = std::fs::read_to_string(prompt).unwrap();
    assert!(prompt.contains("before the reset"), "{prompt}");
}

#[test]
fn failure_classes_mark_the_runtime_and_card_once() {
    let rig = Rig::new(&[("claude-1", CLAUDE, ""), ("codex-1", CODEX, "")]);
    rig.set_rule(&["claude-code"]);
    std::fs::write(rig.out().join("fail"), fixture("claude-usage-limit.jsonl")).unwrap();
    let id = rig.add();
    let stderr = rig.dispatch();
    let s = rig.state("claude-1");
    assert_eq!(s["state"], "limited", "{s}");
    assert!(s["until"].as_i64().unwrap() > 1_700_000_000, "{s}");
    assert_eq!(s["last_failure"]["class"], "quota_exhausted");
    // The server took the card (no Telegram here: not sent, but not retried).
    assert!(
        stderr.contains("runtime claude-1 turned limited: card"),
        "{stderr}"
    );
    assert_eq!(s["alerted"], "limited");
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0), "not escalated");

    // An expired login needs a new one; a probe that fails keeps it so.
    rig.set_state("claude-1", r#"{"state":"ok"}"#);
    std::fs::write(rig.out().join("fail"), fixture("claude-auth-expired.jsonl")).unwrap();
    rig.wake(id);
    rig.dispatch();
    let s = rig.state("claude-1");
    assert_eq!(
        (&s["state"], &s["alerted"]),
        (&json!("needs_login"), &json!("needs_login")),
        "{s}"
    );
    assert_eq!(rig.task(id).state, "pending");

    // Codex failures mark codex runtimes.
    rig.set_rule(&["codex"]);
    std::fs::write(rig.out().join("fail"), fixture("codex-at-capacity.jsonl")).unwrap();
    rig.wake(id);
    rig.dispatch();
    let s = rig.state("codex-1");
    assert_eq!(
        (&s["state"], &s["last_failure"]["class"]),
        (&json!("degraded"), &json!("provider_unavailable")),
        "{s}"
    );
}

fn claude_api_key_and_codex() -> Rig {
    let rig = Rig::new(&[("claude-1", CLAUDE, ""), ("codex-1", CODEX, "")]);
    let login = rig.dir.path().join("runtimes/claude-1/login");
    std::fs::create_dir_all(&login).unwrap();
    std::fs::write(login.join("ANTHROPIC_API_KEY"), "sk-ant-api03-dummy").unwrap();
    rig
}

/// A 402 (an Anthropic-shaped provider's "insufficient balance") puts the
/// runtime out of credit: limited with no end, one card, the task moves;
/// the view shows it with the runtime's meter from its login (an API key:
/// spend).
#[test]
fn a_402_puts_the_runtime_out_of_credit_with_one_card() {
    let rig = claude_api_key_and_codex();
    rig.set_rule(&["claude-code"]);
    let log = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/claude-provider/deepseek-402.jsonl");
    std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
    let id = rig.add();
    let stderr = rig.dispatch();
    let s = rig.state("claude-1");
    assert_eq!(
        (
            &s["state"],
            &s["until"],
            &s["alerted"],
            &s["last_failure"]["class"]
        ),
        (
            &json!("limited"),
            &Value::Null,
            &json!("out_of_credit"),
            &json!("out_of_credit")
        ),
        "{s}"
    );
    assert!(
        stderr.contains("runtime claude-1 turned limited: card"),
        "{stderr}"
    );
    assert_eq!(rig.task(id).state, "pending", "not escalated");
    // It does not lapse: the next pass fails the task over to Codex.
    assert!(rig.task(id).not_before.is_none());
    std::fs::remove_file(rig.out().join("fail")).unwrap();
    rig.dispatch();
    let starts = rig.starts(id);
    assert_eq!(starts.len(), 2, "{starts:?}");
    assert_eq!(starts[1]["runtime"], "codex-1");
    assert_eq!(
        starts[1]["rule"], "rule:1 (default) failover (claude-1 limited)",
        "{starts:?}"
    );
    assert_eq!(rig.state("claude-1")["state"], "limited");

    let v = rig.srv.get("/api/runtimes");
    let list = v["runtimes"].as_array().unwrap();
    let claude = &list[0];
    assert_eq!(
        (
            &claude["out_of_credit"],
            &claude["healthy"],
            &claude["meter"]
        ),
        (&json!(true), &json!(false), &json!("spend")),
        "{claude}"
    );
    assert!(claude["spend_7d"].is_f64(), "{claude}");
    assert_eq!(list[1]["meter"], "window");
    assert!(list[1].get("spend_7d").is_none(), "{}", list[1]);
    let shown = rig.srv.ok(&["runtimes", "list"]);
    assert!(
        shown.contains("claude-1 (claude-code): out of credit"),
        "{shown}"
    );
}

/// Both runs see the same empty key before the node sends the card.
/// The very next pass must take the same task and wakes, without a manual wake.
#[test]
fn a_claude_billing_error_moves_the_task_and_bot_to_the_next_runtime() {
    let rig = claude_api_key_and_codex();
    rig.dispatch();
    rig.set_rule(&["claude-1", "codex-1"]);
    let id = rig.add();
    let f = rig.out().join("bot.json");
    let bot = json!({"name":"b","labels":["p"],"agent":"claude-1"});
    std::fs::write(&f, bot.to_string()).unwrap();
    rig.srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    rig.srv.ok(&[
        "bot", "set", "b", "--backup", "codex-1", "--why", "fallback",
    ]);
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "keep this wake"]);
    std::fs::write(
        rig.out().join("fail"),
        fixture("claude-billing-error.jsonl"),
    )
    .unwrap();
    let stderr = rig.dispatch();
    let s = rig.state("claude-1");
    assert_eq!(s["state"], "limited", "{s}");
    assert!(s["until"].is_null());
    assert_eq!(s["alerted"], "out_of_credit");
    assert_eq!(s["last_failure"]["class"], "out_of_credit");
    assert_eq!(
        stderr
            .matches("runtime claude-1 turned limited: card")
            .count(),
        1,
        "{stderr}"
    );
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0));
    assert!(t.not_before.is_none(), "{t:?}");
    let b = rig.srv.get("/api/bots/b");
    assert_eq!(b["state"], "active");
    assert_eq!(b["failures"], 0);
    let runs = rig.srv.get("/api/bot-runs?bot=b");
    assert_eq!(runs[0]["agent"], "claude-1");
    assert_eq!(runs[0]["stop_reason"], "api_error");

    std::fs::remove_file(rig.out().join("fail")).unwrap();
    let stderr = rig.dispatch();
    assert!(!stderr.contains("runtime claude-1 turned limited: card"));
    assert_eq!(rig.state("claude-1")["state"], "limited");
    let starts = rig.starts(id);
    assert_eq!(starts[0]["runtime"], "claude-1");
    assert_eq!(starts[1]["runtime"], "codex-1");
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("done", 1));
    let runs = rig.srv.get("/api/bot-runs?bot=b");
    assert_eq!(runs[0]["agent"], "codex-1", "{runs}");
    let prompt = std::fs::read_to_string(rig.dir.path().join("logs/bots/b/2.prompt.md")).unwrap();
    assert!(prompt.contains("keep this wake"), "{prompt}");
    assert_eq!(rig.srv.get("/api/bots/b")["queued"], 0);
}

#[test]
fn a_runtime_whose_login_fails_in_a_run_needs_login_and_refunds_the_run() {
    // A task run: refunded and held, the runtime needs a login, one card.
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    std::fs::write(
        rig.out().join("fail"),
        fixture("claude-not-logged-in.jsonl"),
    )
    .unwrap();
    let id = rig.add();
    let stderr = rig.dispatch();
    let s = rig.state("claude-1");
    assert_eq!(
        (&s["state"], &s["alerted"], &s["last_failure"]["class"]),
        (
            &json!("needs_login"),
            &json!("needs_login"),
            &json!("auth_invalid")
        ),
        "{s}"
    );
    assert_eq!(
        stderr
            .matches("runtime claude-1 turned needs_login: card")
            .count(),
        1,
        "{stderr}"
    );
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0), "{t:?}");

    // A bot run: an API error, not a failure; the bot stays active.
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    std::fs::write(
        rig.out().join("fail"),
        fixture("claude-not-logged-in.jsonl"),
    )
    .unwrap();
    let f = rig.out().join("bot.json");
    let bot =
        json!({"name":"b","labels":["p"],"agent":"claude","identity":"I","conduct":"C","notes":""});
    std::fs::write(&f, bot.to_string()).unwrap();
    rig.srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let stderr = rig.dispatch();
    assert_eq!(rig.calls(), ["bot:b fresh default default"]);
    let runs = rig.srv.get("/api/bot-runs?bot=b");
    assert_eq!(runs[0]["stop_reason"], "api_error", "{runs}");
    let b = rig.srv.get("/api/bots/b");
    assert_eq!(
        (&b["state"], &b["failures"]),
        (&json!("active"), &json!(0)),
        "{b}"
    );
    assert_eq!(rig.state("claude-1")["state"], "needs_login");
    assert!(
        stderr.contains("runtime claude-1 turned needs_login: card"),
        "{stderr}"
    );
}

#[test]
fn a_login_probe_that_passes_makes_the_runtime_ok_again() {
    let rig = Rig::new(&[(
        "claude-1",
        &format!("{CLAUDE}probe = [\"true\"]\n"),
        NEEDS_LOGIN,
    )]);
    let id = rig.add();
    // Claims are held until the probe, started and collected on later ticks, passes.
    let out = rig.out().display().to_string();
    let worker = rig.srv.dispatcher(&[], &[("RT_OUT", &out)]);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while rig.task(id).state != "done" && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    drop(worker);
    assert_eq!(rig.state("claude-1")["state"], "ok");
    assert_eq!(rig.task(id).state, "done");
}

/// A runtime never checked (no state.json) takes no run before its login
/// probe, the CLI's own `codex login status`, passes: without a login it
/// shows "not logged in" and holds its task; once logged in it runs.
#[test]
fn a_never_checked_codex_runtime_runs_only_after_its_login_probe_passes() {
    // No `probe` line, so the default `codex login status` is checked (the
    // word keeps the rig from adding its failing one).
    let toml = format!("{CODEX}# default probe: codex login status\n");
    let rig = Rig::new(&[("codex-1", &toml, "-")]);
    let bin = rig.dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join("codex");
    write_script(
        &fake,
        "#!/bin/sh\n[ \"$1 $2\" = \"login status\" ] || exit 2\n\
         [ -e \"$RT_OUT/loggedin\" ] && { echo 'Logged in using ChatGPT'; exit 0; }\n\
         echo 'Not logged in'; exit 1\n",
    );
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let out = rig.out().display().to_string();
    let id: i64 = rig
        .srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "t",
            "--agent",
            "codex",
        ])
        .trim()
        .parse()
        .unwrap();
    let wait = |what: &str, f: &dyn Fn() -> bool| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !f() {
            assert!(std::time::Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };

    // No login: the probe fails, nothing runs, no card.
    let worker = rig
        .srv
        .dispatcher(&[], &[("RT_OUT", &out), ("PATH", &path)]);
    wait("the probe", &|| {
        std::fs::read_to_string(rig.dir.path().join("runtimes/codex-1/probe.log"))
            .is_ok_and(|l| l.contains("Not logged in"))
    });
    wait("the report", &|| {
        rig.srv
            .ok(&["runtimes", "list"])
            .contains("codex-1 (codex): not logged in, 0 live")
    });
    std::thread::sleep(std::time::Duration::from_secs(2));
    worker.stop();
    assert!(rig.calls().is_empty(), "{:?}", rig.calls());
    let t = rig.task(id);
    assert_eq!((t.state.as_str(), t.runs), ("pending", 0), "{t:?}");

    // Logged in: the next node's first probe passes, the runtime is ok
    // (and saved), and the task runs.
    std::fs::write(rig.out().join("loggedin"), "").unwrap();
    let worker = rig
        .srv
        .dispatcher(&[], &[("RT_OUT", &out), ("PATH", &path)]);
    wait("the task", &|| rig.task(id).state == "done");
    drop(worker);
    let s = rig.state("codex-1");
    assert_eq!(s["state"], "ok", "{s}");
    assert!(s["login_at"].is_i64(), "{s}");
    assert_eq!(rig.calls().len(), 1, "{:?}", rig.calls());
}

#[test]
fn the_heartbeat_carries_state_and_quota_but_no_login_or_secret() {
    let d = tempfile::tempdir().unwrap();
    let secret_dir = d.path().join("secret-login-dir").display().to_string();
    let rig = Rig::new(&[
        (
            "claude-1",
            &format!("{}plan = \"max\"\n", claude_on(&secret_dir)),
            "",
        ),
        ("codex-1", CODEX, LIMITED),
    ]);
    // A run that reports its quota window.
    let log = rig.out().join("quota.jsonl");
    std::fs::write(
        &log,
        r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795323600,"rateLimitType":"seven_day","unifiedWindows":{"seven_day":{"utilization":0.25,"resetsAt":1795323600,"status":"allowed"}}}}
"#,
    )
    .unwrap();
    // The fake prints the log and exits 1 (a task error; the quota still counts).
    std::fs::write(rig.out().join("fail"), log.display().to_string()).unwrap();
    rig.add();
    rig.dispatch();
    std::fs::remove_file(rig.out().join("fail")).unwrap();

    let v = rig.srv.get("/api/runtimes");
    assert_eq!(v["managed"], true, "{v}");
    assert_eq!(v["stale"], false, "{v}");
    let list = v["runtimes"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    let keys = [
        "name",
        "harness",
        "plan",
        "state",
        "never_logged_in",
        "healthy",
        "until",
        "last_failure",
        "quota",
        // Provider key logins: ids and states, never a key.
        "providers",
        // The one meter its line shows (from its login) and whether it is
        // out of credit (limited with no end).
        "meter",
        "out_of_credit",
        "in_use",
        // The agent template, whether it adopts the CLI's default login and
        // whether it waits for its first login: names and flags, so the
        // server can show which bots use it (`uses`).
        "agent",
        "default_login",
        "pending",
        "uses",
        // The login methods the portal offers (`{method, label}` from the
        // harness table, task 2993): names, never a credential.
        "logins",
        // The providers whose key it takes (`{id, label, custom, console}`
        // from the provider table, task 3015): names and sites, never a key.
        "login_providers",
    ];
    for r in list {
        let mut got: Vec<&str> = r.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        got.sort();
        let mut want = keys.to_vec();
        want.sort();
        assert_eq!(got, want, "{r}");
    }
    // No credential: method names ("token", "setup-token token") aside.
    let mut bare = v.clone();
    for r in bare["runtimes"].as_array_mut().unwrap() {
        r.as_object_mut().unwrap().remove("logins");
    }
    let text = bare.to_string();
    assert!(!text.contains("secret-login-dir"), "{text}");
    assert!(!text.to_lowercase().contains("token"), "{text}");
    let claude = &list[0];
    assert_eq!(
        (&claude["name"], &claude["plan"], &claude["state"]),
        (&json!("claude-1"), &json!("max"), &json!("ok"))
    );
    assert_eq!(claude["quota"]["utilization"], 0.25, "{claude}");
    assert_eq!(claude["quota"]["window"], "seven_day");
    let codex = &list[1];
    assert_eq!(
        (&codex["state"], &codex["healthy"], &codex["until"]),
        (&json!("limited"), &json!(false), &json!(4000000000i64))
    );

    let shown = rig.srv.ok(&["runtimes", "list"]);
    assert!(
        shown.contains("claude-1 (claude-code): ok, plan max, 0 live, quota 25% of seven_day"),
        "{shown}"
    );
    assert!(
        shown.contains("codex-1 (codex): limited until 2096-"),
        "{shown}"
    );
}

#[test]
fn a_registry_that_shares_one_login_stops_the_node() {
    let d = tempfile::tempdir().unwrap();
    let reg = d.path().join("runtimes");
    for n in ["claude-1", "claude-2"] {
        std::fs::create_dir_all(reg.join(n)).unwrap();
        std::fs::write(reg.join(n).join("runtime.toml"), CLAUDE).unwrap();
    }
    let cfg = format!(
        "[runtimes]\ndir = {}\n",
        serde_json::to_string(&reg.display().to_string()).unwrap()
    );
    // The registry is the node's: the config still parses (the server and
    // the CLI never read the registry files), and the node refuses to start.
    axe::config::Config::parse(&cfg).unwrap();
    let path = d.path().join("config.toml");
    std::fs::write(&path, &cfg).unwrap();
    let srv = Server::start_with(d.path(), &path, Some(TOKEN), &[], &[]);
    let o = srv.dispatcher(&["--once"], &[]).wait();
    assert!(!o.status.success(), "{o:?}");
    let err = String::from_utf8_lossy(&o.stderr);
    assert!(
        err.contains("runtimes") && err.contains("share one claude-code login"),
        "{err}"
    );
}

/// Task 1933: a Claude runtime added from `/runtimes` (`Registry::create`,
/// as the node applies it) persists: a node started afterwards lists it and
/// picks it as well as the first, each on its own login; once removed, no
/// run goes to it.
#[test]
fn an_added_runtime_survives_a_restart_and_shares_the_work() {
    let rig = Rig::new(&[(
        "claude-1",
        &format!("{CLAUDE}login_dir = \"~/.claude\"\n"),
        "",
    )]);
    let cfg_path = rig.dir.path().join("config.toml");
    let cfg = axe::config::Config::parse(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    let mut reg = axe::runtime::Registry::load(&cfg).unwrap();
    assert_eq!(reg.create(&cfg, "claude-code").unwrap(), "claude-2");
    let home = rig
        .dir
        .path()
        .join("runtimes/claude-2/home")
        .display()
        .to_string();
    // It needs a login first: no run goes to it.
    let a = rig.add();
    let stderr = rig.dispatch();
    assert!(
        stderr.contains(
            "axe node: runtimes claude-1 (claude-code, ok), claude-2 (claude-code, needs_login)"
        ),
        "{stderr}"
    );
    assert_eq!(rig.calls(), [format!("{a} fresh default default")]);

    // Logged in (its check passed): both share the work.
    rig.set_state("claude-2", r#"{"state":"ok"}"#);
    std::fs::write(rig.out().join("sleep"), "").unwrap();
    let (b, c) = (rig.add(), rig.add());
    rig.dispatch();
    let mut logins: Vec<String> = rig.calls()[1..]
        .iter()
        .map(|l| l.split_once(' ').unwrap().1.to_string())
        .collect();
    logins.sort();
    assert_eq!(
        logins,
        [
            format!("fresh {home} default"),
            "fresh default default".to_string()
        ],
        "one of tasks {b} and {c} on each login"
    );

    // Removed while idle: the next node runs only on claude-1.
    let mut reg = axe::runtime::Registry::load(&cfg).unwrap();
    reg.remove("claude-2", 0).unwrap();
    let d = rig.add();
    let stderr = rig.dispatch();
    assert!(
        stderr.contains("axe node: runtimes claude-1 (claude-code, ok)\n"),
        "{stderr}"
    );
    assert_eq!(
        rig.calls().last().unwrap(),
        &format!("{d} fresh default default")
    );
}

/// Task 2366: Codex runs on its harness row's built-in agent, so a node
/// config with no `[agents.codex]` still adds and loads Codex runtimes.
#[test]
fn codex_runtimes_need_no_agent_entry() {
    let dir = tempfile::tempdir().unwrap();
    let reg_dir = dir.path().join("runtimes");
    std::fs::create_dir_all(&reg_dir).unwrap();
    let q = serde_json::to_string(&reg_dir.display().to_string()).unwrap();
    let cfg = axe::config::Config::parse(&format!("[runtimes]\ndir = {q}\n")).unwrap();
    // Add needs the CLI installed (task 2734): a stub `codex` on the PATH.
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    write_script(&bin.join("codex"), "#!/bin/sh\n");
    let mut reg = axe::runtime::Registry::load(&cfg).unwrap().with_path(&bin);
    assert_eq!(reg.create(&cfg, "codex").unwrap(), "codex-1");
    let toml = std::fs::read_to_string(reg_dir.join("codex-1/runtime.toml")).unwrap();
    assert!(toml.contains("agent = \"codex\""), "{toml}");
    let reg = axe::runtime::Registry::load(&cfg).unwrap();
    let rt = reg.get("codex-1").unwrap();
    assert_eq!((rt.harness.as_str(), rt.agent.as_str()), ("codex", "codex"));
    assert_eq!(rt.program(&cfg).unwrap(), "codex");

    // A runtime file naming no agent finds the built-in one too.
    std::fs::create_dir_all(reg_dir.join("codex-9")).unwrap();
    std::fs::write(reg_dir.join("codex-9/runtime.toml"), CODEX).unwrap();
    let reg = axe::runtime::Registry::load(&cfg).unwrap();
    assert_eq!(reg.get("codex-9").unwrap().agent, "codex");
}

/// The node an app starts (`Axe Edge.app/Contents/Resources/bin/axe`) puts
/// that app's bin directory first on every agent run's `PATH`, ahead of the
/// node's own harness CLIs and whatever `PATH` it was given (task 4217).
#[test]
fn an_app_bundled_node_puts_its_own_bin_dir_first_on_the_run_path() {
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    let id = rig.add();
    let bin = rig.dir.path().join("Axe Edge.app/Contents/Resources/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let axe = bin.join("axe");
    // A copy, not a link: a link resolves to the build outside the bundle.
    copy_program(Path::new(common::BIN), &axe);
    // Another `axe` earlier on the PATH the node was given loses too.
    let other = rig.dir.path().join("other-bin");
    std::fs::create_dir_all(&other).unwrap();
    let given = format!("{}:{}", other.display(), std::env::var("PATH").unwrap());
    let out = rig.out().display().to_string();
    let o = rig
        .srv
        .node_cmd(&axe, &["--once"], &[("RT_OUT", &out), ("PATH", &given)])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(rig.task(id).state, "done");
    let path = std::fs::read_to_string(rig.out().join("path")).unwrap();
    let dirs: Vec<PathBuf> = std::env::split_paths(path.trim()).collect();
    assert_eq!(dirs[0], bin.canonicalize().unwrap(), "{path}");
    assert_eq!(dirs.iter().filter(|d| **d == dirs[0]).count(), 1, "{path}");
    assert!(dirs.contains(&other), "{path}");
}

fn find_program(names: &[&str]) -> Option<PathBuf> {
    for candidate in names {
        let p = Path::new(candidate);
        if p.is_absolute() {
            if p.is_file() {
                return Some(p.to_path_buf());
            }
        } else if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                let full = dir.join(candidate);
                if full.is_file() {
                    return Some(full);
                }
            }
        }
    }
    None
}

/// An app-bundled node installs shell startup wrappers (`ZDOTDIR` and, when
/// set, `BASH_ENV`) so subshells keep the app's `Contents/Resources/bin`
/// ahead of directories prepended by user startup files, while preserving
/// existing `ZDOTDIR` and `BASH_ENV` values.
#[test]
fn app_bundled_node_installs_shell_path_wrappers_and_preserves_bash_env() {
    let rig = Rig::new(&[("claude-1", CLAUDE, "")]);
    let id = rig.add();
    let bin = rig.dir.path().join("Axe Edge.app/Contents/Resources/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let axe = bin.join("axe");
    copy_program(Path::new(common::BIN), &axe);

    let fake_cargo_bin = rig.dir.path().join("fake-cargo-bin");
    write_script(&fake_cargo_bin.join("axe"), "#!/bin/sh\necho OLD_AXE\n");
    write_script(
        &fake_cargo_bin.join("fake-cargo"),
        "#!/bin/sh\necho FAKE_CARGO_OK\n",
    );

    let user_zdotdir = rig.dir.path().join("user-zdotdir");
    std::fs::create_dir_all(&user_zdotdir).unwrap();
    let user_bash_env = rig.dir.path().join("user-bash-env.sh");
    std::fs::write(
        &user_bash_env,
        format!(
            "export PATH=\"{}:$PATH\"\nexport USER_BASH_ENV_RAN=1\n",
            fake_cargo_bin.display()
        ),
    )
    .unwrap();

    let bash = find_program(&["/bin/bash", "/usr/bin/bash", "bash"]);
    let hook = format!(
        r#"printf '%s\n%s\n%s\n' "$ZDOTDIR" "$_AXE_ORIG_ZDOTDIR" "$_AXE_PATH_PREFIX" > "$RT_OUT/shell_env"
if [ -n "{bash}" ]; then
  "{bash}" -c '"{bash}" -c '\''printf "%s\n%s\n%s\n%s\n" "$(command -v axe)" "$(axe --version)" "$(fake-cargo)" "$USER_BASH_ENV_RAN"'\''' > "$RT_OUT/bash_out"
fi
"#,
        bash = bash
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default()
    );
    std::fs::write(rig.out().join("hook"), hook).unwrap();

    let out = rig.out().display().to_string();
    let zdot = user_zdotdir.display().to_string();
    let benv = user_bash_env.display().to_string();
    let o = rig
        .srv
        .node_cmd(
            &axe,
            &["--once"],
            &[("RT_OUT", &out), ("ZDOTDIR", &zdot), ("BASH_ENV", &benv)],
        )
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(rig.task(id).state, "done");

    let env_out = std::fs::read_to_string(rig.out().join("shell_env")).unwrap();
    let lines: Vec<&str> = env_out.lines().collect();
    assert_eq!(lines.len(), 3, "{env_out}");
    let managed_zdotdir = PathBuf::from(lines[0]);
    assert_ne!(managed_zdotdir, user_zdotdir);
    for f in [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"] {
        assert!(managed_zdotdir.join(f).is_file(), "missing {f}");
    }
    assert_eq!(PathBuf::from(lines[1]), user_zdotdir);
    let prefix_dirs: Vec<PathBuf> = std::env::split_paths(lines[2]).collect();
    assert_eq!(prefix_dirs[0], bin.canonicalize().unwrap(), "{env_out}");

    if bash.is_some() {
        let bash_out = std::fs::read_to_string(rig.out().join("bash_out")).unwrap();
        let blines: Vec<&str> = bash_out.lines().collect();
        assert_eq!(blines.len(), 4, "{bash_out}");
        assert_eq!(
            PathBuf::from(blines[0]).canonicalize().unwrap(),
            axe.canonicalize().unwrap(),
            "{bash_out}"
        );
        assert_ne!(blines[1], "OLD_AXE", "{bash_out}");
        assert_eq!(blines[2], "FAKE_CARGO_OK", "{bash_out}");
        assert_eq!(blines[3], "1", "{bash_out}");
    }
}

/// When an agent spawns `zsh -c` (including nested `zsh -c 'zsh -c ...'`)
/// and `~/.zshenv` prepends `$HOME/.cargo/bin` containing an older `axe`,
/// `axe` still resolves to the node's bundled `Axe Edge.app/Contents/Resources/bin/axe`
/// while other tools in `$HOME/.cargo/bin` remain on `PATH`—for both shared-HOME
/// runtimes (`claude`) and isolated-HOME runtimes (`antigravity`, including
/// pre-existing symlinked `.zshenv`), as well as custom `ZDOTDIR`.
#[test]
fn zsh_subshell_keeps_nodes_axe_first_even_after_zshenv_prepends_cargo_bin() {
    let Some(zsh) = find_program(&["zsh", "/bin/zsh", "/usr/bin/zsh"]) else {
        eprintln!("skipping zsh regression test: zsh not installed on host");
        return;
    };

    // Exercise 1) shared HOME (claude), 2) isolated HOME via link_home with a
    // pre-existing symlinked .zshenv (antigravity), and 3) pre-existing custom ZDOTDIR.
    for case in ["shared_home", "isolated_home", "custom_zdotdir"] {
        let tmp_home = tempfile::tempdir().unwrap();
        let fake_home = tmp_home.path().join("home");
        let cargo_bin = fake_home.join(".cargo/bin");
        write_script(&cargo_bin.join("axe"), "#!/bin/sh\necho OLD_AXE\n");
        write_script(
            &cargo_bin.join("fake-cargo"),
            "#!/bin/sh\necho FAKE_CARGO_OK\n",
        );
        let zshenv_body = "export PATH=\"$HOME/.cargo/bin:$PATH\"\nexport USER_ZSHENV_RAN=1\n";
        let user_zshenv = fake_home.join(".zshenv");
        std::fs::write(&user_zshenv, zshenv_body).unwrap();

        let custom_zdotdir = tmp_home.path().join("custom-zdotdir");
        if case == "custom_zdotdir" {
            std::fs::create_dir_all(&custom_zdotdir).unwrap();
            std::fs::write(
                custom_zdotdir.join(".zshenv"),
                format!(
                    "export PATH=\"{}:$PATH\"\nexport USER_ZSHENV_RAN=custom\n",
                    cargo_bin.display()
                ),
            )
            .unwrap();
        }

        let isolated_login = tmp_home.path().join("rt-home");
        let runtime_toml = match case {
            "isolated_home" => {
                std::fs::create_dir_all(&isolated_login).unwrap();
                // Simulate a pre-existing v0.19 runtime home with a symlinked .zshenv.
                std::os::unix::fs::symlink(&user_zshenv, isolated_login.join(".zshenv")).unwrap();
                format!(
                    "{ANTIGRAVITY}login_dir = {}\n",
                    serde_json::to_string(&isolated_login.display().to_string()).unwrap()
                )
            }
            _ => CLAUDE.to_string(),
        };
        let rt_name = if case == "isolated_home" {
            "antigravity-1"
        } else {
            "claude-1"
        };
        let rig = Rig::new(&[(rt_name, &runtime_toml, "")]);
        let id = rig.add();

        let bin = rig.dir.path().join("Axe Edge.app/Contents/Resources/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let axe = bin.join("axe");
        copy_program(Path::new(common::BIN), &axe);

        let hook = format!(
            r#""{zsh}" -c 'printf "%s\n%s\n%s\n%s\n" "$(which axe)" "$(axe --version)" "$(fake-cargo)" "$USER_ZSHENV_RAN"' > "$RT_OUT/zsh_out"
"{zsh}" -c '"{zsh}" -c '\''printf "%s\n%s\n%s\n" "$(which axe)" "$(axe --version)" "$(fake-cargo)"'\''' > "$RT_OUT/zsh_nested_out"
"#,
            zsh = zsh.display()
        );
        std::fs::write(rig.out().join("hook"), hook).unwrap();

        let out = rig.out().display().to_string();
        let home_str = fake_home.display().to_string();
        let zdot_str = custom_zdotdir.display().to_string();
        let mut env_pairs = vec![("RT_OUT", out.as_str()), ("HOME", home_str.as_str())];
        if case == "custom_zdotdir" {
            env_pairs.push(("ZDOTDIR", zdot_str.as_str()));
        }

        let mut cmd = rig.srv.node_cmd(&axe, &["--once"], &env_pairs);
        if case != "custom_zdotdir" {
            cmd.env_remove("ZDOTDIR");
            cmd.env_remove("_AXE_ZDOTDIR");
            cmd.env_remove("_AXE_ORIG_ZDOTDIR");
        }
        let o = cmd.output().unwrap();
        assert!(
            o.status.success(),
            "case={case} stderr={}",
            String::from_utf8_lossy(&o.stderr)
        );
        assert_eq!(rig.task(id).state, "done", "case={case}");

        let expected_axe = axe.canonicalize().unwrap();
        let zsh_out = std::fs::read_to_string(rig.out().join("zsh_out")).unwrap();
        let lines: Vec<&str> = zsh_out.lines().collect();
        assert_eq!(lines.len(), 4, "case={case} zsh_out={zsh_out}");
        assert_eq!(
            PathBuf::from(lines[0]).canonicalize().unwrap(),
            expected_axe,
            "case={case} zsh_out={zsh_out}"
        );
        assert_ne!(lines[1], "OLD_AXE", "case={case} zsh_out={zsh_out}");
        assert_eq!(lines[2], "FAKE_CARGO_OK", "case={case} zsh_out={zsh_out}");
        let expected_ran = if case == "custom_zdotdir" {
            "custom"
        } else {
            "1"
        };
        assert_eq!(lines[3], expected_ran, "case={case} zsh_out={zsh_out}");

        let nested_out = std::fs::read_to_string(rig.out().join("zsh_nested_out")).unwrap();
        let nlines: Vec<&str> = nested_out.lines().collect();
        assert_eq!(nlines.len(), 3, "case={case} nested_out={nested_out}");
        assert_eq!(
            PathBuf::from(nlines[0]).canonicalize().unwrap(),
            expected_axe,
            "case={case} nested_out={nested_out}"
        );
        assert_ne!(nlines[1], "OLD_AXE", "case={case} nested_out={nested_out}");
        assert_eq!(
            nlines[2], "FAKE_CARGO_OK",
            "case={case} nested_out={nested_out}"
        );

        // User's real ~/.zshenv must never be mutated.
        assert_eq!(
            std::fs::read_to_string(&user_zshenv).unwrap(),
            zshenv_body,
            "case={case}"
        );
    }
}
