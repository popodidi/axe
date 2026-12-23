//! Per-context bot runtime (store doc harvis/docs/decisions/axe-chat-channel.md
//! §4, P3): a real server and node run two contexts of one bot at once with a
//! fake Claude Code: each run's hook takes only its own context's wakes,
//! `stop`/`reset --context` touch only the target, and two runs rewriting the
//! shared notes from the same revision get one clean CAS error.
mod common;

use std::path::Path;
use std::time::{Duration, Instant};

use common::{Server, BIN, TOKEN};
use serde_json::{json, Value};

/// Fake Claude Code: records its context, waits for `go`, takes its inbox
/// through the post-tool hook, rewrites the notes from revision 0, then
/// holds until `release` (or is stopped).
const FAKE_CLAUDE: &str = r#"#!/bin/sh
O="$BOTTEST_OUT"; R="$AXE_BOT_RUN"
printf '%s' "$AXE_BOT_CONTEXT" > "$O/ctx-$R"
touch "$O/started-$R"
i=0; while [ ! -f "$O/go" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
"$AXE_TEST_BIN" bot inbox --take --hook post-tool > "$O/hook-$R" 2>&1
echo "from $AXE_BOT_CONTEXT" | "$AXE_TEST_BIN" bot set --notes-file - --notes-rev 0 --why "run $R" > "$O/notes-$R" 2>&1
echo $? > "$O/notes-exit-$R"
touch "$O/took-$R"
i=0; while [ ! -f "$O/release" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
"#;

fn server(dir: &Path) -> Server {
    use std::os::unix::fs::PermissionsExt as _;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let p = bin.join("claude");
    std::fs::write(&p, FAKE_CLAUDE).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    let rt = dir.join("runtimes").join("claude-1");
    std::fs::create_dir_all(rt.join("home")).unwrap();
    std::fs::write(
        rt.join("runtime.toml"),
        format!(
            "harness = \"claude-code\"\nagent = \"claude\"\nlogin_dir = \"{}\"\nprobe = []\n",
            rt.join("home").display()
        ),
    )
    .unwrap();
    std::fs::write(rt.join("state.json"), json!({"state":"ok"}).to_string()).unwrap();
    std::fs::create_dir_all(dir.join("ws")).unwrap();
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let cfg = format!(
        r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[worktrees]

[runtimes]
dir = "{runtimes}"

[agents.claude]
cmd = ["{bin}/claude", "-p", "--session-id", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["{bin}/claude", "-p", "--resume", "{{session_id}}", "{{prompt}}"]
session = "preset"
harness = "claude-code"
"#,
        ws = dir.join("ws").display(),
        logs = dir.join("logs").display(),
        runtimes = dir.join("runtimes").display(),
        bin = bin.display(),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    Server::start_with(dir, &path, Some(TOKEN), &[], &[])
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(60);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn files(out: &Path, prefix: &str) -> Vec<(i64, String)> {
    let mut v: Vec<(i64, String)> = std::fs::read_dir(out)
        .unwrap()
        .filter_map(|e| {
            let name = e.unwrap().file_name().to_string_lossy().into_owned();
            let run: i64 = name.strip_prefix(prefix)?.parse().ok()?;
            Some((run, std::fs::read_to_string(out.join(&name)).unwrap()))
        })
        .collect();
    v.sort();
    v
}

#[test]
fn two_contexts_of_one_bot_run_at_once_without_cross_talk() {
    let dir = tempfile::tempdir().unwrap();
    let srv = server(dir.path());
    let out = dir.path().join("out");
    let outs = out.display().to_string();
    // The node reports its runtimes first: the server checks a bot's.
    let o = srv
        .dispatcher(
            &["--once"],
            &[("BOTTEST_OUT", &outs), ("AXE_TEST_BIN", BIN)],
        )
        .wait();
    assert!(o.status.success(), "{o:?}");
    let f = dir.path().join("bot.json");
    std::fs::write(&f, json!({"name":"b","agent":"claude-1"}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    srv.ok(&["bot", "wake", "b", "--now", "--note", "bg-first"]);
    srv.ok(&[
        "bot",
        "wake",
        "b",
        "--now",
        "--note",
        "tg-first",
        "--context",
        "telegram:42",
    ]);
    let node = srv.dispatcher(
        &["--once"],
        &[("BOTTEST_OUT", &outs), ("AXE_TEST_BIN", BIN)],
    );
    wait_for("two live runs", || files(&out, "started-").len() == 2);
    let ctx = files(&out, "ctx-");
    let keys: Vec<&str> = ctx.iter().map(|(_, c)| c.as_str()).collect();
    assert_eq!(keys, ["background", "telegram:42"], "{ctx:?}");
    let (bg_run, tg_run) = (ctx[0].0, ctx[1].0);
    let contexts: Value = srv.get("/api/bots/b/contexts");
    let live: Vec<(String, i64)> = contexts
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["context_key"].as_str().unwrap().to_string(),
                c["live_run"].as_i64().unwrap_or(0),
            )
        })
        .collect();
    assert!(live.contains(&("background".into(), bg_run)), "{live:?}");
    assert!(live.contains(&("telegram:42".into(), tg_run)), "{live:?}");
    // Each context has a name for people, and runs and wakes filter by it:
    // every one is in exactly one context.
    let label = |k: &str| {
        contexts
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["context_key"] == k)
            .unwrap()["label"]
            .clone()
    };
    assert_eq!(label("background"), "Background");
    assert_eq!(label("telegram:42"), "Owner Telegram chat");
    let ids = |v: &Value| -> Vec<i64> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_i64().unwrap())
            .collect()
    };
    let all: Value = srv.get("/api/bot-runs?bot=b");
    let tg: Value = srv.get("/api/bot-runs?bot=b&context=telegram:42");
    let bg: Value = srv.get("/api/bot-runs?bot=b&context=background");
    assert_eq!(ids(&tg), [tg_run], "{tg}");
    assert_eq!(ids(&bg), [bg_run], "{bg}");
    assert_eq!(tg[0]["context"], "telegram:42");
    assert_eq!(ids(&all).len(), 2, "{all}");
    let wakes: Value = srv.get("/api/bots/b/wakes");
    let tg_wakes: Value = srv.get("/api/bots/b/wakes?context=telegram:42");
    let bg_wakes: Value = srv.get("/api/bots/b/wakes?context=background");
    assert!(tg_wakes
        .as_array()
        .unwrap()
        .iter()
        .all(|w| w["context"] == "telegram:42"));
    assert!(bg_wakes
        .as_array()
        .unwrap()
        .iter()
        .all(|w| w["context"] == "background"));
    assert_eq!(
        ids(&tg_wakes).len() + ids(&bg_wakes).len(),
        ids(&wakes).len(),
        "{wakes}"
    );
    assert!(
        !ids(&tg_wakes).is_empty() && !ids(&bg_wakes).is_empty(),
        "{wakes}"
    );
    // While both run, one wake per context: each run's hook takes only its own.
    srv.ok(&["bot", "wake", "b", "--now", "--note", "bg-late"]);
    srv.ok(&[
        "bot", "wake", "b", "--now", "--note", "tg-late", "--tg", "42",
    ]);
    std::fs::write(out.join("go"), "").unwrap();
    wait_for("both hooks", || files(&out, "took-").len() == 2);
    let hooks: Vec<(i64, String)> = files(&out, "hook-");
    let hook = |run: i64| hooks.iter().find(|(r, _)| *r == run).unwrap().1.clone();
    assert!(hook(bg_run).contains("bg-late"), "{}", hook(bg_run));
    assert!(!hook(bg_run).contains("tg-late"), "{}", hook(bg_run));
    assert!(hook(tg_run).contains("tg-late"), "{}", hook(tg_run));
    assert!(!hook(tg_run).contains("bg-late"), "{}", hook(tg_run));
    // Both rewrote the notes from revision 0: one wins, one gets the CAS error.
    let exits: Vec<String> = files(&out, "notes-exit-")
        .into_iter()
        .map(|(_, e)| e.trim().to_string())
        .collect();
    let mut sorted = exits.clone();
    sorted.sort();
    assert_eq!(sorted, ["0", "1"], "{exits:?}");
    let notes = files(&out, "notes-");
    assert!(
        notes
            .iter()
            .any(|(_, t)| t.contains("changed since revision 0") && t.contains("--notes-rev 1")),
        "{notes:?}"
    );
    let b: Value = srv.get("/api/bots/b");
    assert_eq!(b["notes_rev"], 1);
    assert_eq!(b["live_runs"], 2);
    // Stop one context: only its run ends; the other keeps running.
    srv.ok(&["bot", "stop", "b", "--context", "telegram:42"]);
    wait_for("the Telegram run to stop", || {
        let r: Value = srv.get(&format!("/api/bot-runs/{tg_run}"));
        r["ended_at"].is_string()
    });
    let r: Value = srv.get(&format!("/api/bot-runs/{tg_run}"));
    assert_eq!(r["stop_reason"], "stop");
    let r: Value = srv.get(&format!("/api/bot-runs/{bg_run}"));
    assert!(r["ended_at"].is_null(), "{r}");
    // Reset one context: its session goes, the live one is refused.
    srv.ok(&["bot", "reset", "b", "--context", "telegram:42"]);
    let o = srv.run(&["bot", "reset", "b", "--context", "background"]);
    assert!(!o.status.success());
    assert!(String::from_utf8_lossy(&o.stderr).contains("has a live run"));
    let contexts: Value = srv.get("/api/bots/b/contexts");
    let session = |k: &str| {
        contexts
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["context_key"] == k)
            .unwrap()["session_id"]
            .clone()
    };
    assert!(session("telegram:42").is_null());
    let listed = srv.ok(&["bot", "contexts", "b"]);
    assert!(
        listed.contains("telegram:42") && listed.contains("background"),
        "{listed}"
    );
    std::fs::write(out.join("release"), "").unwrap();
    let o = node.wait();
    assert!(o.status.success(), "{o:?}");
    let r: Value = srv.get(&format!("/api/bot-runs/{bg_run}"));
    assert_eq!(r["stop_reason"], "exit");
}

/// Contexts are named for people from their key and, for an `axe_chat`
/// chat, its title or its other members.
#[test]
fn contexts_are_named_for_people() {
    let dir = tempfile::tempdir().unwrap();
    let c = axe::db::open(&dir.path().join("axe.db")).unwrap();
    let chat = |id: i64, title: &str, members: &[&str]| {
        c.execute(
            "INSERT INTO chats (id, title, kind, created_by, created_at, updated_at)
             VALUES (?1, ?2, 'direct', 'owner', '', '')",
            rusqlite::params![id, title],
        )
        .unwrap();
        for m in members {
            c.execute(
                "INSERT INTO chat_members (chat_id, principal, role, joined_at)
                 VALUES (?1, ?2, 'member', '')",
                rusqlite::params![id, m],
            )
            .unwrap();
        }
    };
    chat(1, "", &["bot:a", "bot:hlab-admin"]);
    chat(2, "", &["bot:a", "owner"]);
    chat(3, "Release crew", &["bot:a", "bot:b", "bot:c", "owner"]);
    chat(4, "", &["bot:a", "bot:b", "bot:c"]);
    chat(5, "hlab-admin", &["bot:a", "bot:hlab-admin"]);
    chat(6, "tn-cos", &["bot:a", "owner", "bot:tn-cos"]);
    let label = |k: &str| axe::bot_context::label(&c, "a", k).unwrap();
    assert_eq!(label("background"), "Background");
    assert_eq!(label("telegram:401"), "Owner Telegram chat");
    assert_eq!(label("telegram:-100"), "Telegram group -100");
    assert_eq!(label("axe_chat:1"), "Bot chat with hlab-admin");
    assert_eq!(label("axe_chat:2"), "Owner chat");
    assert_eq!(label("axe_chat:3"), "Release crew");
    assert_eq!(label("axe_chat:4"), "Group chat with bot:b, bot:c");
    assert_eq!(label("axe_chat:5"), "Bot chat with hlab-admin");
    assert_eq!(label("axe_chat:6"), "Bot chat with tn-cos");
    assert_eq!(label("axe_chat:9"), "Chat 9");
}
