//! Bots on runtimes whose hooks run inside their own process: the node
//! writes the inbox hook adapter for each run and points the CLI at it
//! (`harness::Harness::hook_plugin`, `bot::hook_plugin`).
mod common;

use std::path::Path;

use common::{Server, TOKEN};
use serde_json::{json, Value};

/// Fake CLI: records its arguments (NUL-separated) and the inline OpenCode
/// config per bot run.
const FAKE: &str = r#"#!/bin/sh
for a in "$@"; do printf '%s\0' "$a"; done > "$BOTTEST_OUT/args-$AXE_BOT_RUN"
printf '%s' "$OPENCODE_CONFIG_CONTENT" > "$BOTTEST_OUT/opencode-config-$AXE_BOT_RUN"
"#;

fn rig(dir: &Path, agent: &str, harness: &str) -> Server {
    use std::os::unix::fs::PermissionsExt as _;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join(agent);
    std::fs::write(&fake, FAKE).unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let cfg = format!(
        r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[worktrees]

[agents.{agent}]
harness = "{harness}"
cmd = ["{fake}", "run", "-s", "ses_{{session_id}}", "{{prompt}}"]
resume_cmd = ["{fake}", "run", "-s", "ses_{{session_id}}", "{{prompt}}"]
session = "preset"
"#,
        ws = ws.display(),
        logs = dir.join("logs").display(),
        fake = fake.display(),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    let srv = Server::start_with(dir, &path, Some(TOKEN), &[], &[]);
    let f = dir.join("bot.json");
    std::fs::write(
        &f,
        json!({"name":"b","labels":["a"],"agent":agent}).to_string(),
    )
    .unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    srv.ok(&["bot", "resume", "b"]);
    let out = dir.join("out").display().to_string();
    let o = srv.dispatcher(&["--once"], &[("BOTTEST_OUT", &out)]).wait();
    assert!(o.status.success(), "{o:?}");
    srv
}

/// An OpenCode bot run loads the inbox plugin from inline config, beside
/// its system prompt; the plugin calls this axe binary with `--format text`.
#[test]
fn an_opencode_bot_run_loads_the_inbox_plugin() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let _srv = rig(dir, "opencode", "opencode");
    let config: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("out/opencode-config-1")).unwrap())
            .unwrap();
    let bot_dir = dir.join("logs/bots/b");
    assert_eq!(
        config,
        json!({
            "instructions": [bot_dir.join("1.system.md")],
            "plugins": [bot_dir.join("opencode-plugin")],
        })
    );
    let plugin = std::fs::read_to_string(bot_dir.join("opencode-plugin/server.js")).unwrap();
    let axe = serde_json::to_string(env!("CARGO_BIN_EXE_axe")).unwrap();
    assert!(plugin.contains(&format!("const AXE = {axe}\n")), "{plugin}");
    for hook in ["pre-tool", "post-tool", "stop"] {
        assert!(plugin.contains(&format!("take(\"{hook}\")")), "{hook}");
    }
    assert!(plugin.contains(r#""--format", "text""#), "{plugin}");
}

/// A Pi bot run loads the inbox extension with `-e`, after its appended
/// system prompt; the extension calls this axe binary with `--format text`.
#[test]
fn a_pi_bot_run_loads_the_inbox_extension() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let _srv = rig(dir, "pi", "pi");
    let raw = std::fs::read(dir.join("out/args-1")).unwrap();
    let args: Vec<String> = String::from_utf8(raw)
        .unwrap()
        .split_terminator('\0')
        .map(String::from)
        .collect();
    let bot_dir = dir.join("logs/bots/b");
    let ext = bot_dir.join("pi-extension.js").display().to_string();
    let system = bot_dir.join("1.system.md").display().to_string();
    let at = args
        .iter()
        .position(|a| a == "--append-system-prompt")
        .unwrap();
    assert_eq!(args[at + 1..at + 4], [system, "-e".into(), ext.clone()]);
    assert!(
        args.last().unwrap().starts_with("Run 1 (fresh)"),
        "{args:?}"
    );
    let source = std::fs::read_to_string(&ext).unwrap();
    let axe = serde_json::to_string(env!("CARGO_BIN_EXE_axe")).unwrap();
    assert!(source.contains(&format!("const AXE = {axe}\n")), "{source}");
    for hook in ["pre-tool", "post-tool", "stop"] {
        assert!(source.contains(&format!("take(\"{hook}\")")), "{hook}");
    }
    assert!(source.contains(r#""--format", "text""#), "{source}");
}

/// An Antigravity bot run gets the inbox hooks as workspace hooks,
/// `.agents/hooks.json` in its run folder (so task runs on the same
/// runtime home get none): `PreToolUse`, `PreInvocation` and `Stop`, each
/// this axe binary with `--format agy`.
#[test]
fn an_antigravity_bot_run_gets_workspace_hooks() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let _srv = rig(dir, "antigravity", "antigravity");
    let hooks: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join("ws/.runs/bot-b/.agents/hooks.json")).unwrap(),
    )
    .unwrap();
    let axe = env!("CARGO_BIN_EXE_axe");
    let cmd = |kind: &str| {
        json!({"type":"command","timeout":30,
            "command":format!("'{axe}' bot inbox --take --hook {kind} --format agy")})
    };
    assert_eq!(
        hooks,
        json!({"axe-inbox":{
            "PreToolUse":[{"matcher":"*","hooks":[cmd("pre-tool")]}],
            "PreInvocation":[cmd("post-tool")],
            "Stop":[cmd("stop")],
        }})
    );
}
