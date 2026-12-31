use axe::activity::{clip, from_log, from_text, line_activity, MAX_ACTIVITY};
use axe::log_format::LogFormat;

const CLAUDE: &str = include_str!("fixtures/claude-stream.jsonl");
const CODEX: &str = include_str!("fixtures/codex-exec.jsonl");

/// Activity after each prefix of the recorded stream, as the node sees it
/// while the log grows.
fn progression(format: LogFormat, fixture: &str) -> Vec<Option<String>> {
    let lines: Vec<&str> = fixture.lines().collect();
    (1..=lines.len())
        .map(|n| from_text(format, &lines[..n].join("\n")))
        .collect()
}

#[test]
fn claude_stream_json_activity() {
    let got = progression(LogFormat::Claude, CLAUDE);
    let s = |v: &str| Some(v.to_string());
    let says = s("says: The directory contains `claude.err`, `claude.jsonl`, and `note.txt`, and `note.txt` contains \"hello\".");
    let result = s("result: The directory contains `claude.err`, `claude.jsonl`, and `note.txt`, and `note.txt` contains \"hello\".");
    assert_eq!(
        got,
        [
            s("session started"),
            s("List files in current directory"),
            s("List files in current directory"), // tool result
            s("Read: /work/fixture/note.txt"),
            s("Read: /work/fixture/note.txt"),
            s("Read: /work/fixture/note.txt"), // thinking_tokens
            s("Read: /work/fixture/note.txt"),
            s("Read: /work/fixture/note.txt"), // empty thinking block
            says,
            result,
        ]
    );
}

#[test]
fn codex_json_activity() {
    let got = progression(LogFormat::Codex, CODEX);
    let s = |v: &str| Some(v.to_string());
    assert_eq!(
        got,
        [
            None,
            None,
            s("says: I’ll run `ls`, then read `note.txt`."),
            s("exec: ls"),
            s("exec: ls"),
            s("exec: cat note.txt"),
            s("exec: cat note.txt"),
            s("says: `note.txt` contains “hello”."),
            s("says: `note.txt` contains “hello”."), // turn.completed
        ]
    );
}

#[test]
fn partial_and_noise_lines_are_skipped() {
    let text = format!(
        "{}\nwarning: something on stderr\n{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_",
        CODEX.lines().nth(3).unwrap()
    );
    assert_eq!(
        from_text(LogFormat::Codex, &text).as_deref(),
        Some("exec: ls")
    );
    assert_eq!(from_text(LogFormat::Claude, ""), None);
}

#[test]
fn other_items_and_clipping() {
    // Each row's parser reads only its own CLI's items.
    let codex_item =
        r#"{"type":"item.started","item":{"type":"mcp_tool_call","server":"gh","tool":"search"}}"#;
    assert_eq!(line_activity(LogFormat::Claude, codex_item), None);
    let claude_item = r#"{"type":"system","subtype":"init"}"#;
    assert_eq!(line_activity(LogFormat::Codex, claude_item), None);
    let line = |v: &str| {
        line_activity(LogFormat::Codex, v).or_else(|| line_activity(LogFormat::Claude, v))
    };
    assert_eq!(
        line(r#"{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/a.rs","kind":"update"},{"path":"b","kind":"add"}]}}"#).as_deref(),
        Some("edit: src/a.rs (+1 more)")
    );
    assert_eq!(
        line(r#"{"type":"item.started","item":{"type":"mcp_tool_call","server":"gh","tool":"search"}}"#).as_deref(),
        Some("mcp: gh.search")
    );
    assert_eq!(
        line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[]}}]}}"#).as_deref(),
        Some("TodoWrite")
    );
    assert_eq!(
        line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"fn  main\n"}}]}}"#).as_deref(),
        Some("Grep: fn main")
    );
    let long = clip(&"é".repeat(200));
    assert_eq!(long.chars().count(), MAX_ACTIVITY + 1);
    assert!(long.ends_with('…'));
}

/// A step with a description reads as those words alone; one without keeps
/// its tool's name before the command or path.
#[test]
fn a_described_step_reads_as_its_description() {
    let input = |name: &str, input: serde_json::Value| {
        let line = serde_json::json!({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": name, "input": input}]}});
        line_activity(LogFormat::Claude, &line.to_string()).unwrap()
    };
    use serde_json::json;
    let shell = |description: serde_json::Value| {
        input(
            "Bash",
            json!({"command": "rg -n routes src", "description": description}),
        )
    };
    assert_eq!(shell(json!("Find the routes")), "Find the routes");
    for none in [json!(""), json!(" \n"), json!(null)] {
        assert_eq!(shell(none), "Bash: rg -n routes src");
    }
    assert_eq!(input("Bash", json!({"command": "ls"})), "Bash: ls");
    assert_eq!(
        input(
            "Task",
            json!({"prompt": "Read all of it", "description": "Review the docs"})
        ),
        "Review the docs"
    );
    assert_eq!(
        input("Read", json!({"file_path": "src/a.rs", "description": "x"})),
        "Read: src/a.rs"
    );
    let long = shell(json!("é".repeat(200)));
    assert_eq!(long.chars().count(), MAX_ACTIVITY + 1);

    let opencode = r#"{"type":"tool_use","part":{"tool":"bash","state":{"input":{"command":"ls src","description":"List the sources"}}}}"#;
    assert_eq!(
        line_activity(LogFormat::OpenCode, opencode).as_deref(),
        Some("List the sources")
    );
}

const HOOK_TRUST_NOTICE_LINE: &str = r#"{"type":"item.completed","item":{"id":"item_0","type":"error","message":"`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation."}}"#;

#[test]
fn codex_hook_trust_notice_is_omitted_from_activity_on_fresh_and_resumed_runs() {
    let s = |v: &str| Some(v.to_string());

    // Fresh Codex run: startup emits the hook-trust notice twice before turn.started,
    // then proceeds with normal useful activity.
    let fresh = [
        r#"{"type":"thread.started","thread_id":"00000000-0000-0000-0000-000000000001"}"#,
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"item.completed","item":{"id":"item_1","type":"error","message":"`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation."}}"#,
        r#"{"type":"turn.started"}"#,
        r#"{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Checking status now."}}"#,
        r#"{"type":"item.started","item":{"id":"item_3","type":"command_execution","command":"/bin/bash -lc 'echo ok'","status":"in_progress"}}"#,
        r#"{"type":"turn.completed"}"#,
    ]
    .join("\n");
    assert_eq!(
        progression(LogFormat::Codex, &fresh),
        [
            None,
            None,
            None,
            None,
            s("says: Checking status now."),
            s("exec: echo ok"),
            s("exec: echo ok"),
        ]
    );

    // Resumed Codex run: notice appears on resume (with or without prior activity)
    // and never surfaces as an error or clobbers previous useful activity.
    let resumed_start = [
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"turn.started"}"#,
        r#"{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc 'ls'","status":"in_progress"}}"#,
    ]
    .join("\n");
    assert_eq!(
        progression(LogFormat::Codex, &resumed_start),
        [None, None, s("exec: ls")]
    );

    let resumed_after_activity = [
        r#"{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Resuming work."}}"#,
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"/bin/bash -lc 'pwd'","status":"in_progress"}}"#,
    ]
    .join("\n");
    assert_eq!(
        progression(LogFormat::Codex, &resumed_after_activity),
        [
            s("says: Resuming work."),
            s("says: Resuming work."),
            s("exec: pwd"),
        ]
    );

    // Original diagnostic remains intact in the run log file and is not classified as a failure.
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("codex-hook-trust.jsonl");
    let startup_only = format!(
        "{}\n{}\n{}\n",
        r#"{"type":"thread.started","thread_id":"00000000-0000-0000-0000-000000000002"}"#,
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"turn.started"}"#,
    );
    std::fs::write(&log_path, &startup_only).unwrap();
    assert_eq!(from_log(LogFormat::Codex, &log_path), None);
    assert!(LogFormat::Codex.failure(&log_path).is_none());
    let raw = std::fs::read_to_string(&log_path).unwrap();
    assert!(raw.contains("--dangerously-bypass-hook-trust"));
    assert!(raw.contains(HOOK_TRUST_NOTICE_LINE));
}

#[test]
fn codex_config_warnings_are_not_activity_and_real_problems_are() {
    let item = |message: &str| {
        serde_json::json!({"type": "item.completed", "item": {"id": "item_0", "type": "error", "message": message, "severity": "warning"}})
            .to_string()
    };
    let deprecated = "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.";
    let started = r#"{"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"ls","status":"in_progress"}}"#;
    let run = [item(deprecated), item(deprecated)].join("\n");
    assert_eq!(from_text(LogFormat::Codex, &run), None);
    let run = [started, &item(deprecated), &item(deprecated)].join("\n");
    assert_eq!(
        from_text(LogFormat::Codex, &run).as_deref(),
        Some("exec: ls")
    );
    for notice in [
        "`[features].web_search` is deprecated because web search is enabled by default. (Remove it.)",
        "Under-development features enabled: foo. Under-development features are incomplete and may behave unpredictably.",
        "Ignored unsupported project-local config keys in /w/.codex/config.toml: notify.",
    ] {
        assert_eq!(line_activity(LogFormat::Codex, &item(notice)), None);
    }
    // Codex marks these as warnings too.
    for problem in [
        "Falling back from WebSockets to HTTPS transport. request timed out",
        "Hook PostToolUse failed: `foo` is deprecated",
    ] {
        assert_eq!(
            line_activity(LogFormat::Codex, &item(problem)),
            Some(format!("error: {problem}"))
        );
    }
}

#[test]
fn codex_real_errors_unrelated_hook_errors_and_fatal_failures_stay_visible() {
    // Normal real item error stays visible.
    let item_err = r#"{"type":"item.completed","item":{"id":"item_2","type":"error","message":"Model response failed: upstream timeout"}}"#;
    assert_eq!(
        line_activity(LogFormat::Codex, item_err).as_deref(),
        Some("error: Model response failed: upstream timeout")
    );

    // Unrelated hook error stays visible, even if it mentions hook or the flag with different text.
    let hook_err = r#"{"type":"item.completed","item":{"id":"item_3","type":"error","message":"Hook PostToolUse failed with exit code 1"}}"#;
    assert_eq!(
        line_activity(LogFormat::Codex, hook_err).as_deref(),
        Some("error: Hook PostToolUse failed with exit code 1")
    );
    let altered_flag_err = r#"{"type":"item.completed","item":{"id":"item_4","type":"error","message":"`--dangerously-bypass-hook-trust` is enabled. Hook execution failed."}}"#;
    assert_eq!(
        line_activity(LogFormat::Codex, altered_flag_err).as_deref(),
        Some("error: `--dangerously-bypass-hook-trust` is enabled. Hook execution failed.")
    );

    // Fatal run failure after the startup notice still surfaces in activity and failure parsing.
    let fatal_turn = [
        r#"{"type":"thread.started","thread_id":"00000000-0000-0000-0000-000000000003"}"#,
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"turn.started"}"#,
        r#"{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}"#,
    ]
    .join("\n");
    assert_eq!(
        from_text(LogFormat::Codex, &fatal_turn).as_deref(),
        Some("turn failed: Selected model is at capacity. Please try a different model.")
    );
    let dir = tempfile::tempdir().unwrap();
    let fatal_path = dir.path().join("codex-fatal.jsonl");
    std::fs::write(&fatal_path, &fatal_turn).unwrap();
    assert!(LogFormat::Codex.failure(&fatal_path).is_some());

    // Top-level error event also stays visible in activity and failure parsing.
    let top_err = [
        HOOK_TRUST_NOTICE_LINE,
        r#"{"type":"error","message":"Selected model is at capacity. Please try a different model."}"#,
    ]
    .join("\n");
    assert_eq!(
        from_text(LogFormat::Codex, &top_err).as_deref(),
        Some("error: Selected model is at capacity. Please try a different model.")
    );
    let top_err_path = dir.path().join("codex-top-err.jsonl");
    std::fs::write(&top_err_path, &top_err).unwrap();
    assert!(LogFormat::Codex.failure(&top_err_path).is_some());
}
