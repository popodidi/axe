//! Per-context bot runtime (store doc harvis/docs/decisions/axe-chat-channel.md
//! §4, P3): the v39 -> v40 migration moves each bot's session into its
//! Telegram chat's context, and a real server and node run two contexts of
//! one bot at once with a fake Claude Code: each run's hook takes only its
//! own context's wakes, `stop`/`reset --context` touch only the target, and
//! two runs rewriting the shared notes from the same revision get one clean
//! CAS error.
mod common;

use std::path::Path;
use std::time::{Duration, Instant};

use axe::bot;
use axe::db::{self, Actor};
use common::{Server, BIN, TOKEN};
use rusqlite::params;
use serde_json::{json, Value};

/// A bot that had a session and a Telegram chat before v40, with queued and
/// delivered wakes and a live run, migrates into contexts: the session goes
/// to `telegram:<chat>` (its home), the live run holds that slot, message
/// wakes go to their chat, other wakes to the home context; a bot with no
/// messages gets its session in `background`. Opening again (also after
/// lowering to 39) changes nothing, and the migrated session resumes.
#[test]
fn v39_bots_migrate_into_contexts_and_resume_their_session() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v39.db");
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(include_str!("fixtures/schema-v39.sql"))
            .unwrap();
        c.execute_batch(
            "PRAGMA user_version=39;
             INSERT INTO bots (id, name, agent, state, session_agent, session_id, resume_count,
               failures, created_at, updated_at)
             VALUES (1,'cos','claude','active','claude','S1',4,0,'2026-12-01T00:00:00Z','x'),
                    (2,'quiet','claude','active','claude','S2',1,0,'2026-12-01T00:00:00Z','x');
             INSERT INTO bot_messages (id, bot_id, direction, chat_id, message_id, kind, text, at)
             VALUES (10,1,'in',42,1,'text','hello','2026-12-10T00:00:00Z'),
                    (11,1,'out',42,2,'text','hi','2026-12-10T00:00:01Z'),
                    (12,1,'in',42,3,'text','queued','2026-12-10T00:01:00Z');
             INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher,
               generation, started_at, ended_at)
             VALUES (1,1,'claude','resume','S1','c1','d','g','2026-12-10T00:00:00Z',
                     '2026-12-10T00:00:30Z'),
                    (2,1,'claude','resume','S1','c2','d','g','2026-12-10T00:02:00Z',NULL),
                    (3,2,'claude','fresh','S2','c3','d','g','2026-12-09T00:00:00Z',
                     '2026-12-09T00:00:10Z');
             INSERT INTO bot_wakes (id, bot_id, kind, key, message_ref, body, due_at, created_at,
               actor, run_id, delivered_via)
             VALUES (1,1,'message','msg:10',10,'','2026-12-10T00:00:00Z','2026-12-10T00:00:00Z',
                     'owner',1,'prompt'),
                    (2,1,'message','msg:12',12,'','2026-12-10T00:01:00Z','2026-12-10T00:01:00Z',
                     'owner',NULL,NULL),
                    (3,1,'wake','wake:k',NULL,'follow up','2026-12-10T00:01:00Z',
                     '2026-12-10T00:01:00Z','bot:cos',NULL,NULL),
                    (4,2,'wake','wake:q',NULL,'later','2026-12-09T00:00:00Z',
                     '2026-12-09T00:00:00Z','human',NULL,NULL);",
        )
        .unwrap();
    }
    // (bot, key, session, resume count, live run) of every context.
    type Row = (i64, String, Option<String>, i64, Option<i64>);
    let contexts =
        |c: &rusqlite::Connection| -> Vec<Row> {
            c.prepare(
            "SELECT bot_id, context_key, session_id, resume_count, live_run_id FROM bot_contexts
             ORDER BY bot_id, context_key",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
        };
    let wake_ctx = |c: &rusqlite::Connection| -> Vec<(i64, String)> {
        c.prepare(
            "SELECT w.id, x.context_key FROM bot_wakes w JOIN bot_contexts x ON x.id=w.context_id
             ORDER BY w.id",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    };
    let c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 54);
    let want = vec![
        (1, "background".to_string(), None, 0, None),
        (
            1,
            "telegram:42".to_string(),
            Some("S1".to_string()),
            4,
            Some(2),
        ),
        (2, "background".to_string(), Some("S2".to_string()), 1, None),
    ];
    assert_eq!(contexts(&c), want);
    let tg = "telegram:42".to_string();
    assert_eq!(
        wake_ctx(&c),
        [
            (1, tg.clone()),
            (2, tg.clone()),
            (3, tg.clone()),
            (4, "background".to_string())
        ]
    );
    let cos = bot::get(&c, "cos").unwrap();
    assert_eq!(cos.home_context.as_deref(), Some("telegram:42"));
    assert_eq!(cos.session_id.as_deref(), Some("S1"));
    assert_eq!(
        (cos.max_concurrent_runs, cos.notes_rev, cos.live_runs),
        (3, 0, 1)
    );
    assert_eq!(bot::get(&c, "quiet").unwrap().home_context, None);
    let runs: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_runs WHERE context_id IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(runs, 0);
    // A database lowered to 39 (a v39 binary writes wakes with no context)
    // upgrades again in place: nothing duplicated, the new wake joins a context.
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor)
         VALUES (1,'wake','wake:v39','x','2026-12-10T00:01:00Z','2026-12-10T00:01:00Z','human')",
        [],
    )
    .unwrap();
    c.pragma_update(None, "user_version", 39).unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(contexts(&c), want);
    assert_eq!(wake_ctx(&c).len(), 5);
    // The live run ends; the next claim resumes S1 in the Telegram chat with
    // its queued message and the follow-up.
    bot::finish(&c, 2, Some(0), "exit", None, None, 1_900_000_000).unwrap();
    let tx = c.transaction().unwrap();
    let got = bot::claim(&tx, "cos", None, "c4", "d", "g", 1_900_000_000)
        .unwrap()
        .unwrap();
    tx.commit().unwrap();
    assert_eq!(got.context.as_deref(), Some("telegram:42"));
    assert_eq!(got.mode, "resume");
    assert_eq!(got.session.unwrap().session_id, "S1");
    let mut ids: Vec<i64> = got.wakes.iter().map(|w| w.id).collect();
    ids.sort();
    assert_eq!(ids, [2, 3, 5]);
    // A new owner message in another chat is its own context and runs at
    // once beside it.
    let m = bot::NewMessage {
        direction: "in".into(),
        chat_id: 77,
        message_id: 9,
        kind: "text".into(),
        text: "other chat".into(),
        ..Default::default()
    };
    bot::record_message(&mut c, &Actor::new("owner"), "cos", &m, 1_900_000_000).unwrap();
    let tx = c.transaction().unwrap();
    let other = bot::claim(&tx, "cos", None, "c5", "d", "g", 1_900_000_001)
        .unwrap()
        .unwrap();
    tx.commit().unwrap();
    assert_eq!(other.context.as_deref(), Some("telegram:77"));
    assert_eq!(other.mode, "fresh");
    assert!(
        other
            .other_contexts
            .as_deref()
            .is_some_and(|l| l.contains("telegram:42 (running")),
        "{:?}",
        other.other_contexts
    );
    assert!(bot::render_prompt(&other, false).contains("[other contexts: telegram:42 (running"));
    let n: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_runs WHERE ended_at IS NULL AND bot_id=1",
            params![],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 2);
}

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

/// A real database copy (`AXE_MIGRATION_DB`, e.g. a read-only backup of a
/// live server's) migrates to v40: every bot keeps its session (and resume
/// count) in a context, the home one when it has a Telegram chat; every run
/// and wake has a context; no context holds an ended run; each bot's next
/// claim resumes its session. Works on a copy; never on the file given.
/// `AXE_MIGRATION_DB=/path/axe.db cargo test --test bot_contexts -- --ignored`
#[test]
#[ignore = "needs AXE_MIGRATION_DB, a copy of a real database"]
fn a_real_database_copy_migrates_into_contexts() {
    let src = std::env::var("AXE_MIGRATION_DB").expect("AXE_MIGRATION_DB");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("axe.db");
    std::fs::copy(&src, &path).unwrap();
    type Before = (
        i64,
        String,
        Option<String>,
        Option<String>,
        i64,
        Option<i64>,
    );
    let before: Vec<Before> = {
        let c = rusqlite::Connection::open(&path).unwrap();
        let rows = c
            .prepare(
                "SELECT b.id, b.name, b.session_agent, b.session_id, b.resume_count,
               (SELECT chat_id FROM bot_messages m WHERE m.bot_id=b.id AND m.direction='in'
                ORDER BY m.id DESC LIMIT 1)
             FROM bots b ORDER BY b.id",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        rows
    };
    let started = Instant::now();
    let mut c = db::open(&path).unwrap();
    eprintln!("migrated {} bots in {:?}", before.len(), started.elapsed());
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 54);
    for (id, name, agent, session, resumes, chat) in &before {
        let home = chat.map_or("background".to_string(), |c| format!("telegram:{c}"));
        let row: (Option<String>, Option<String>, i64) = c
            .query_row(
                "SELECT session_agent, session_id, resume_count FROM bot_contexts
                 WHERE bot_id=?1 AND context_key=?2",
                params![id, home],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (agent.clone(), session.clone(), *resumes),
            "{name} {home}"
        );
        let b = bot::get(&c, name).unwrap();
        assert_eq!(b.home_context, chat.map(|_| home.clone()), "{name}");
        assert_eq!(b.session_id, *session, "{name}");
        eprintln!("{name}: {home} session={session:?} resumes={resumes}");
    }
    for (what, sql) in [
        (
            "runs",
            "SELECT COUNT(*) FROM bot_runs WHERE context_id IS NULL",
        ),
        (
            "wakes",
            "SELECT COUNT(*) FROM bot_wakes WHERE context_id IS NULL",
        ),
        (
            "slots",
            "SELECT COUNT(*) FROM bot_contexts c WHERE live_run_id IS NOT NULL AND NOT EXISTS
               (SELECT 1 FROM bot_runs r WHERE r.id=c.live_run_id AND r.ended_at IS NULL)",
        ),
        (
            "bots without background",
            "SELECT COUNT(*) FROM bots b WHERE NOT EXISTS (SELECT 1 FROM bot_contexts c
               WHERE c.bot_id=b.id AND c.context_key='background')",
        ),
    ] {
        let n: i64 = c.query_row(sql, [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "{what}");
    }
    // Each active bot's home context resumes its session on its next claim
    // (a wake is added there; rolled back).
    for (_, name, _, session, _, _) in &before {
        let b = bot::get(&c, name).unwrap();
        if b.state != "active" || b.live_runs > 0 {
            continue;
        }
        let home = b.home_context.clone().unwrap_or("background".into());
        let tx = c.transaction().unwrap();
        let ctx = axe::bot_context::find(&tx, b.id, &home).unwrap().unwrap();
        tx.execute(
            "INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor, context_id)
             VALUES (?1,'wake','wake:migration-check','x','2000-01-01T00:00:00Z',
               '2000-01-01T00:00:00Z','human',?2)",
            params![b.id, ctx],
        )
        .unwrap();
        let got = bot::claim_context_ms(
            &tx,
            name,
            Some(&home),
            None,
            "check",
            "d",
            "g",
            axe::remote::epoch() * 1000,
        )
        .unwrap()
        .unwrap();
        assert_eq!(got.context.as_deref(), Some(home.as_str()), "{name}");
        assert_eq!(
            got.session.as_ref().map(|s| s.session_id.clone()),
            session.clone(),
            "{name} resumes its session"
        );
        tx.rollback().unwrap();
    }
    drop(c);
    // Opening again changes nothing.
    let count = |c: &rusqlite::Connection| -> i64 {
        c.query_row("SELECT COUNT(*) FROM bot_contexts", [], |r| r.get(0))
            .unwrap()
    };
    let c = db::open(&path).unwrap();
    let n = count(&c);
    c.pragma_update(None, "user_version", 39).unwrap();
    drop(c);
    assert_eq!(count(&db::open(&path).unwrap()), n);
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
