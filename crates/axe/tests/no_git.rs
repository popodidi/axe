//! axe on a machine without a `git` program, as a new Mac is until Apple's
//! developer tools are installed: the server starts and keeps docs, and a bot
//! without repositories runs. Only work with a repository asks for `git`.
mod common;

use std::os::unix::fs::{symlink, PermissionsExt as _};
use std::path::Path;

use common::{Server, TOKEN};
use serde_json::json;

/// A `PATH` folder with every program of this machine but `git`.
fn path_without_git(dir: &Path) -> String {
    let bin = dir.join("path");
    std::fs::create_dir_all(&bin).unwrap();
    for d in std::env::split_paths(&std::env::var_os("PATH").unwrap()) {
        for e in std::fs::read_dir(d).into_iter().flatten().flatten() {
            if !e.file_name().to_string_lossy().starts_with("git") {
                // The first folder of `PATH` that has a name wins.
                let _ = symlink(e.path(), bin.join(e.file_name()));
            }
        }
    }
    let path = bin.display().to_string();
    let git = std::process::Command::new("sh")
        .args(["-c", "command -v git"])
        .env("PATH", &path)
        .output()
        .unwrap();
    assert!(!git.status.success(), "{git:?}");
    path
}

#[test]
fn a_server_and_a_bot_need_no_git() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = path_without_git(dir);
    let agent = dir.join("codex");
    std::fs::write(
        &agent,
        "#!/bin/sh\n\
         echo ran >> \"$OUT\"\n\
         echo '{\"type\":\"thread.started\",\"thread_id\":\"t1\"}'\n\
         echo '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}'\n",
    )
    .unwrap();
    std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::create_dir_all(dir.join("ws")).unwrap();
    let config = dir.join("config.toml");
    std::fs::write(
        &config,
        format!(
            "workspace_root = \"{ws}\"\nlog_dir = \"{logs}\"\npoll_seconds = 1\n\
             [worktrees]\n\
             [agents.codex]\ncmd = [\"{codex}\", \"exec\", \"{{prompt}}\"]\n\
             session = \"jsonl:thread_id\"\n",
            ws = dir.join("ws").display(),
            logs = dir.join("logs").display(),
            codex = agent.display(),
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir, &config, Some(TOKEN), &[], &[("PATH", &path)]);
    let ok = |args: &[&str]| {
        let out = srv.cli(args).env("PATH", &path).output().unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    };

    // A doc is written, read, listed, compared and removed.
    let file = dir.join("doc.md");
    let file = file.to_str().unwrap();
    for text in ["one\n", "two\n"] {
        std::fs::write(file, text).unwrap();
        ok(&["doc", "set", "notes/a.md", file]);
    }
    assert_eq!(ok(&["doc", "show", "notes/a.md"]), "two\n");
    assert!(ok(&["doc", "list"]).contains("notes/a.md"));
    let versions = ok(&["doc", "log", "notes/a.md", "--json"]);
    let versions: serde_json::Value = serde_json::from_str(&versions).unwrap();
    assert_eq!(versions.as_array().unwrap().len(), 2, "{versions}");
    let diff = ok(&["doc", "diff", "notes/a.md"]);
    assert!(diff.contains("-one\n+two\n"), "{diff}");
    ok(&["doc", "attach", "notes/a.md", "owner:bot:b"]);

    // A bot without repositories runs, with that doc.
    let bot = dir.join("bot.json");
    let bot_json = json!({"name": "b", "labels": ["a"], "agent": "codex",
        "identity": "I", "conduct": "C"});
    std::fs::write(&bot, bot_json.to_string()).unwrap();
    ok(&["bot", "add", "--file", bot.to_str().unwrap()]);
    let out = dir.join("out").display().to_string();
    let node = || {
        let env = [("PATH", path.as_str()), ("OUT", out.as_str())];
        let o = srv.dispatcher(&["--once"], &env).wait();
        assert!(o.status.success(), "{o:?}");
    };
    node();
    assert_eq!(std::fs::read_to_string(&out).unwrap(), "ran\n");
    assert_eq!(srv.get("/api/bots/b")["session_id"], "t1");

    // A task with a repository says what is missing.
    ok(&["repo", "set", "demo", "https://example.invalid/demo.git"]);
    let task = [
        "task", "add", "--title", "t", "--agent", "codex", "--detail", "s", "--repo", "demo",
        "--owner", "bot:b",
    ];
    ok(&task);
    node();
    let log = ok(&["task", "log", "1", "--full"]);
    assert!(log.contains(axe_core::git::MISSING), "{log}");
    assert_eq!(std::fs::read_to_string(&out).unwrap(), "ran\n");
}
