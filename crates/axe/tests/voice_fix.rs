//! Voice correction (task 3329; store doc harvis/docs/decisions/axe-stt-options.md
//! rev 4): one wake-keyed voice path for Telegram and `axe_chat`
//! (`voice.rs`), the bot's durable glossary (`bots.glossary`, v43), and the
//! correction run on the bot's runtime with the harness's built-in model,
//! falling back to the raw transcript on any failure (`voice_fix.rs`).
//! The end-to-end runs with the flag off and on are in `telegram.rs`.
use std::path::Path;
use std::time::Duration;

use axe::bot::{self, NewBot, NewMessage};
use axe::db::{self, Actor};
use axe::messaging::{self as chat, NewChat, Post};
use axe::transcribe::{Transcript, MARK, MARK_CORRECTED};
use axe::voice::{self, Audio};
use rusqlite::Connection;
use serde_json::{json, Value};

const T0: i64 = 1_800_000_000;

fn new_bot(name: &str) -> NewBot {
    NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: "I".into(),
        conduct: "C".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![],
    }
}

fn rig() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    (dir, c)
}

fn tg(id: i64, direction: &str, kind: &str, text: &str) -> NewMessage {
    NewMessage {
        direction: direction.into(),
        chat_id: 42,
        message_id: id,
        kind: kind.into(),
        text: text.into(),
        ..Default::default()
    }
}

fn claim_ctx(c: &mut Connection, key: &str, now_ms: i64) -> bot::Claimed {
    let tx = c.transaction().unwrap();
    let r = bot::claim_context_ms(&tx, "b", Some(key), None, "bot:x", "d", "g", now_ms)
        .unwrap()
        .expect("a claim");
    tx.commit().unwrap();
    r
}

fn flags(c: &Connection, table: &str, id: i64) -> Value {
    let f: String = c
        .query_row(
            &format!("SELECT flags FROM {table} WHERE id=?1"),
            [id],
            |r| r.get(0),
        )
        .unwrap();
    serde_json::from_str(&f).unwrap()
}

fn corrected(raw: &str, fixed: &str) -> Transcript {
    Transcript {
        text: Some(raw.into()),
        engine: "e".into(),
        corrected: Some(fixed.into()),
        correction: Some(voice::Correction {
            harness: "claude-code".into(),
            runtime: "claude-1".into(),
            model: "claude-haiku-5-5".into(),
            effort: "low".into(),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Telegram voice notes and `axe_chat` audio attachments take the same
/// entry points, keyed on the wake: is it voice, where its audio is, the
/// context before it, where its transcript is stored, and the prompt line.
#[test]
fn one_wake_keyed_voice_path_serves_telegram_and_axe_chat() {
    let (_d, mut c) = rig();
    // Telegram: a text, the bot's reply, a system ack (skipped), the voice.
    bot::record_message(
        &mut c,
        &Actor::new("owner"),
        "b",
        &tg(1, "in", "text", "deploy it"),
        T0,
    )
    .unwrap();
    let mut ack = tg(2, "out", "text", "Transcribing…");
    ack.flags = json!({"system": true});
    bot::record_message(&mut c, &Actor::new("bot:b"), "b", &ack, T0 + 1).unwrap();
    bot::record_message(
        &mut c,
        &Actor::new("bot:b"),
        "b",
        &tg(3, "out", "text", "on the VM?"),
        T0 + 2,
    )
    .unwrap();
    let (vmsg, _) = bot::record_message(
        &mut c,
        &Actor::new("owner"),
        "b",
        &tg(4, "in", "voice", ""),
        T0 + 3,
    )
    .unwrap();
    let tgc = claim_ctx(&mut c, "telegram:42", (T0 + 60) * 1000);
    let voices = axe::dispatch::voice_wakes(&tgc);
    assert_eq!(voices.len(), 1);
    let tv = &voices[0];
    assert_eq!((tv.message, tv.telegram), (vmsg, true));
    assert_eq!(
        voice::audio(&c, "b", tv.wake).unwrap(),
        Audio::Telegram { message: vmsg }
    );
    assert_eq!(
        voice::context(&c, tgc.run, tv.wake).unwrap(),
        ["deploy it", "on the VM?"]
    );

    // axe_chat: an audio attachment on a direct chat message.
    let ch = chat::create(
        &mut c,
        &chat::NoopSink,
        "owner",
        &NewChat {
            title: None,
            with: vec!["bot:b".into()],
            bot_wake: None,
        },
        T0,
    )
    .unwrap();
    let post = |c: &mut Connection, text: &str, attachments: Value, at: i64| {
        chat::post(
            c,
            &chat::NoopSink,
            "owner",
            ch.id,
            &Post {
                text: text.into(),
                attachments: serde_json::from_value(attachments).unwrap(),
                client: "headless_cli".into(),
                ..Post::default()
            },
            at * 1000,
        )
        .unwrap()
        .id
    };
    let sha = "a".repeat(64);
    post(&mut c, "the cluster", json!([]), T0 + 100);
    let audio = json!([{"sha256": sha, "name": "voice.ogg", "mime": "audio/ogg", "size": 10}]);
    let cmsg = post(&mut c, "", audio, T0 + 101);
    let chc = claim_ctx(&mut c, &format!("axe_chat:{}", ch.id), (T0 + 160) * 1000);
    let voices = axe::dispatch::voice_wakes(&chc);
    assert_eq!(voices.len(), 1);
    let cv = &voices[0];
    assert_eq!((cv.message, cv.telegram), (cmsg, false));
    assert_eq!(
        voice::audio(&c, "b", cv.wake).unwrap(),
        Audio::Blob {
            sha256: sha.clone(),
            mime: "audio/ogg".into()
        }
    );
    assert_eq!(
        voice::context(&c, chc.run, cv.wake).unwrap(),
        ["the cluster"]
    );

    // Storing: the same call for both; each lands on its own source row.
    voice::set_transcript(&c, tgc.run, tv.wake, &corrected("ask clo", "ask Claude")).unwrap();
    voice::set_transcript(&c, chc.run, cv.wake, &corrected("the gcpvn", "the GCP VM")).unwrap();
    assert_eq!(
        flags(&c, "bot_messages", vmsg)["transcript"]["text"],
        "ask clo"
    );
    assert_eq!(
        flags(&c, "bot_messages", vmsg)["transcript"]["corrected"],
        "ask Claude"
    );
    let cf = flags(&c, "chat_messages", cmsg);
    assert_eq!(cf["transcript"]["text"], "the gcpvn");
    assert_eq!(cf["transcript"]["correction"]["model"], "claude-haiku-5-5");
    // A wake of another run, or one that is not voice, is refused.
    assert!(voice::set_transcript(&c, chc.run, tv.wake, &corrected("x", "y")).is_err());
    let text_wake = chc
        .wakes
        .iter()
        .find(|w| w.message.as_ref().is_some_and(|m| m.id != cmsg))
        .unwrap()
        .id;
    assert!(voice::set_transcript(&c, chc.run, text_wake, &corrected("x", "y")).is_err());
    assert!(voice::audio(&c, "b", text_wake).is_err());

    // The prompt line is the same for both channels: the corrected text.
    let lines: Vec<String> = bot::wakes(&c, "b", false, 50)
        .unwrap()
        .iter()
        .filter(|w| w.message.as_ref().is_some_and(voice::is_voice))
        .map(bot::wake_line)
        .collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].contains(&format!("{MARK_CORRECTED} ask Claude")),
        "{}",
        lines[0]
    );
    assert!(
        lines[1].contains(&format!("{MARK_CORRECTED} the GCP VM")),
        "{}",
        lines[1]
    );
}

/// A chat audio message queued for a live run is listed for the node's
/// mid-run transcription with its wake and the bot's glossary, and a hook
/// leaves it until its transcript is stored, as a Telegram voice note.
#[test]
fn chat_audio_queued_mid_run_is_held_then_transcribed_like_telegram_voice() {
    let (_d, mut c) = rig();
    bot::edit(
        &mut c,
        &Actor::new("human"),
        "b",
        &bot::Edit {
            glossary: Some("DeepSeek".into()),
            ..Default::default()
        },
        "test",
        &|_| Ok(()),
    )
    .unwrap();
    let ch = chat::create(
        &mut c,
        &chat::NoopSink,
        "owner",
        &NewChat {
            title: None,
            with: vec!["bot:b".into()],
            bot_wake: None,
        },
        T0,
    )
    .unwrap();
    let post = |c: &mut Connection, attachments: Value, at: i64| {
        chat::post(
            c,
            &chat::NoopSink,
            "owner",
            ch.id,
            &Post {
                text: "hi".into(),
                attachments: serde_json::from_value(attachments).unwrap(),
                client: "headless_cli".into(),
                ..Post::default()
            },
            at * 1000,
        )
        .unwrap()
        .id
    };
    post(&mut c, json!([]), T0 + 1);
    let key = format!("axe_chat:{}", ch.id);
    let run = claim_ctx(&mut c, &key, (T0 + 60) * 1000);
    let audio = json!([{"sha256": "b".repeat(64), "name": "v.ogg", "mime": "audio/ogg"}]);
    let cmsg = post(&mut c, audio, T0 + 70);
    let q = bot::queued_voices(&c, "d", "g").unwrap();
    assert_eq!(q.len(), 1, "{q:?}");
    assert_eq!((q[0].run, q[0].message), (run.run, cmsg));
    assert_eq!(q[0].glossary, "DeepSeek");
    let take = |c: &mut Connection| {
        bot::inbox(
            c,
            &Actor::new("bot:b"),
            "b",
            Some(run.run),
            true,
            Some("post-tool"),
            None,
            T0 + 80,
        )
        .unwrap()
        .wakes
        .len()
    };
    assert_eq!(take(&mut c), 0, "held without a transcript");
    voice::set_transcript(&c, run.run, q[0].wake, &corrected("hi", "hi")).unwrap();
    assert!(bot::queued_voices(&c, "d", "g").unwrap().is_empty());
    assert_eq!(take(&mut c), 1);
}

/// The glossary is the bot's: set with `axe bot set --glossary-file`, shown
/// by `axe bot show`, kept across a runtime swap, a new session and a
/// rename, capped, and cleared by an empty file.
#[test]
fn the_glossary_is_durable_across_runtime_swaps_sessions_and_renames() {
    let (_d, mut c) = rig();
    let human = Actor::new("human");
    let set = |c: &mut Connection, e: bot::Edit| bot::edit(c, &human, "b", &e, "test", &|_| Ok(()));
    set(
        &mut c,
        bot::Edit {
            glossary: Some("DeepSeek\nSQLite".into()),
            ..Default::default()
        },
    )
    .unwrap();
    // The runtime swap: the session ends, the glossary stays.
    set(
        &mut c,
        bot::Edit {
            agent: Some("codex-1".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let b = bot::get(&c, "b").unwrap();
    assert_eq!(b.agent, "codex-1");
    assert_eq!(b.glossary, "DeepSeek\nSQLite");
    let kind: String = c
        .query_row(
            "SELECT kind FROM bot_events WHERE kind='glossary' ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kind, "glossary");
    // A claim (a new session) carries it to the node.
    bot::record_message(
        &mut c,
        &Actor::new("owner"),
        "b",
        &tg(1, "in", "text", "x"),
        T0 + 2,
    )
    .unwrap();
    let cl = claim_ctx(&mut c, "telegram:42", (T0 + 60) * 1000);
    assert_eq!(cl.bot.glossary, "DeepSeek\nSQLite");
    bot::finish(&c, cl.run, Some(0), "exit", None, None, T0 + 61).unwrap();
    bot::rename(&mut c, &human, "b", "b2", "test", Some("msg #1")).unwrap();
    assert_eq!(bot::get(&c, "b2").unwrap().glossary, "DeepSeek\nSQLite");
    // Capped; empty clears.
    let big = bot::Edit {
        glossary: Some("x".repeat(bot::GLOSSARY_CAP + 1)),
        ..Default::default()
    };
    assert!(bot::edit(&mut c, &human, "b2", &big, "t", &|_| Ok(())).is_err());
    let clear = bot::Edit {
        glossary: Some(String::new()),
        ..Default::default()
    };
    bot::edit(&mut c, &human, "b2", &clear, "t", &|_| Ok(())).unwrap();
    assert_eq!(bot::get(&c, "b2").unwrap().glossary, "");
}

/// `axe bot glossary add|rm` (task 3332): one term per line, appended
/// unless a line already is it (case-sensitive), removed by exact line,
/// other lines kept as they were; no change is no event; not together with
/// a whole replacement.
#[test]
fn glossary_terms_are_added_and_removed_one_at_a_time() {
    let (_d, mut c) = rig();
    let human = Actor::new("human");
    let edit = |c: &mut Connection, add: &[&str], rm: &[&str]| {
        let e = bot::Edit {
            glossary_add: add.iter().map(|t| t.to_string()).collect(),
            glossary_rm: rm.iter().map(|t| t.to_string()).collect(),
            ..Default::default()
        };
        bot::edit(c, &human, "b", &e, "test", &|_| Ok(())).map(|b| b.glossary)
    };
    let events = |c: &Connection| -> i64 {
        c.query_row(
            "SELECT count(*) FROM bot_events WHERE kind='glossary'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        edit(&mut c, &["Neon", " Opus "], &[]).unwrap(),
        "Neon\nOpus\n"
    );
    // Idempotent; case-sensitive.
    assert_eq!(edit(&mut c, &["Neon"], &[]).unwrap(), "Neon\nOpus\n");
    assert_eq!(events(&c), 1);
    assert_eq!(
        edit(&mut c, &["neon", "axe cloud"], &[]).unwrap(),
        "Neon\nOpus\nneon\naxe cloud\n"
    );
    assert_eq!(
        edit(&mut c, &[], &["neon", "absent"]).unwrap(),
        "Neon\nOpus\naxe cloud\n"
    );
    assert_eq!(
        edit(&mut c, &[], &["absent"]).unwrap(),
        "Neon\nOpus\naxe cloud\n"
    );
    assert_eq!(events(&c), 3);
    // A file-set glossary keeps its other lines as they were.
    let file = bot::Edit {
        glossary: Some("DeepSeek\nSQLite".into()),
        ..Default::default()
    };
    bot::edit(&mut c, &human, "b", &file, "t", &|_| Ok(())).unwrap();
    assert_eq!(
        edit(&mut c, &["Neon"], &["SQLite"]).unwrap(),
        "DeepSeek\nNeon\n"
    );
    assert_eq!(edit(&mut c, &[], &["DeepSeek", "Neon"]).unwrap(), "");
    // Bad terms; replace and add together.
    assert!(edit(&mut c, &[""], &[]).is_err());
    assert!(edit(&mut c, &["a\nb"], &[]).is_err());
    let both = bot::Edit {
        glossary: Some("x".into()),
        glossary_add: vec!["y".into()],
        ..Default::default()
    };
    assert!(bot::edit(&mut c, &human, "b", &both, "t", &|_| Ok(())).is_err());
    // Capped like a file.
    let big = vec!["x".repeat(bot::GLOSSARY_CAP + 1)];
    let e = bot::Edit {
        glossary_add: big,
        ..Default::default()
    };
    assert!(bot::edit(&mut c, &human, "b", &e, "t", &|_| Ok(())).is_err());
}

/// A fake harness CLI at `<dir>/<bin>` running `body` (sh), its runtime
/// `rt` in a registry, and the [`axe::voice_fix::Fixer`] for it.
fn fixer(dir: &Path, bin: &str, body: &str, timeout: Duration) -> axe::voice_fix::Fixer {
    use std::os::unix::fs::PermissionsExt;
    let bindir = dir.join("bin");
    std::fs::create_dir_all(&bindir).unwrap();
    let prog = bindir.join(bin);
    std::fs::write(&prog, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&prog, std::fs::Permissions::from_mode(0o755)).unwrap();
    let rts = dir.join("runtimes");
    std::fs::create_dir_all(rts.join("rt")).unwrap();
    std::fs::write(
        rts.join("rt").join("runtime.toml"),
        format!(
            "agent = \"x\"\nprobe = []\nlogin_dir = {:?}\n",
            dir.join("login").display().to_string()
        ),
    )
    .unwrap();
    let cfg = axe::config::Config::parse(&format!(
        "[agents.x]\ncmd = [{:?}, \"{{prompt}}\"]\nsession = \"preset\"\n\n[runtimes]\ndir = {:?}\n",
        prog.display().to_string(),
        rts.display().to_string()
    ))
    .unwrap();
    let reg = axe::runtime::Registry::load(&cfg).unwrap();
    axe::voice_fix::Fixer {
        runtime: reg.get("rt").unwrap().clone(),
        program: prog.display().to_string(),
        glossary: "DeepSeek".into(),
        timeout,
    }
}

fn raw(text: &str) -> Transcript {
    Transcript {
        text: Some(text.into()),
        engine: "e".into(),
        ..Default::default()
    }
}

/// With the flag on, the correction runs on the bot's runtime with the
/// harness's built-in model and effort, no tools and no session, and gets
/// the rules, the product glossary, the bot's glossary and the context.
#[test]
fn the_correction_runs_with_the_harness_default_and_the_glossary() {
    let dir = tempfile::tempdir().unwrap();
    let args = dir.path().join("args");
    let f = fixer(
        dir.path(),
        "claude",
        &format!(
            "for a; do printf '%s\\n' \"$a\"; done > {:?}\nprintf '%s\\n' \"$CLAUDE_CONFIG_DIR\" >> {:?}\n\
             echo '{{\"type\":\"result\",\"is_error\":false,\"result\":\"ask Claude on the GCP VM\",\"total_cost_usd\":0.0001,\"usage\":{{\"input_tokens\":420,\"output_tokens\":9}}}}'",
            args.display().to_string(),
            args.display().to_string()
        ),
        Duration::from_secs(10),
    );
    assert_eq!(f.runtime.harness, "claude-code");
    let mut t = raw("ask clo on the gcpvn");
    f.fix(&mut t, &["deploy it".into()]);
    assert_eq!(t.corrected.as_deref(), Some("ask Claude on the GCP VM"));
    assert_eq!(t.text.as_deref(), Some("ask clo on the gcpvn"), "raw kept");
    let c = t.correction.clone().unwrap();
    assert_eq!(
        (
            c.harness.as_str(),
            c.runtime.as_str(),
            c.model.as_str(),
            c.effort.as_str()
        ),
        ("claude-code", "rt", "claude-haiku-5-5", "low")
    );
    assert_eq!(
        (c.input_tokens, c.output_tokens, c.cost_usd),
        (Some(420), Some(9), Some(0.0001))
    );
    assert!(c.error.is_none());
    let seen = std::fs::read_to_string(&args).unwrap();
    let lines: Vec<&str> = seen.lines().collect();
    for w in ["-p", "--no-session-persistence", "--safe-mode", "json"] {
        assert!(lines.contains(&w), "{w}: {seen}");
    }
    let after = |flag: &str| lines[lines.iter().position(|l| *l == flag).unwrap() + 1];
    assert_eq!(after("--model"), "claude-haiku-5-5");
    assert_eq!(after("--effort"), "low");
    assert_eq!(after("--tools"), "");
    assert!(seen.contains("Fix only words that are likely mis-recognitions"));
    assert!(seen.contains("Antigravity, OpenCode"), "product glossary");
    assert!(
        seen.contains("This bot's glossary:\nDeepSeek"),
        "bot glossary"
    );
    assert!(seen.contains("- deploy it"), "context");
    assert!(seen.contains("<transcript>\nask clo on the gcpvn\n</transcript>"));
    // The runtime's own login, as its bot runs get.
    assert!(
        seen.contains(&dir.path().join("login").display().to_string()),
        "{seen}"
    );
    assert!(axe::transcribe::prompt_text(&json!({"transcript": t}), "")
        .unwrap()
        .starts_with(MARK_CORRECTED));
}

/// Any failure keeps the raw transcript and says why: an error result, a
/// crash, garbage, an answer that is no minimal edit, and a run past the
/// timeout (killed). A harness with no built-in default runs nothing.
#[test]
fn a_failed_correction_falls_back_to_the_raw_transcript() {
    let cases = [
        (
            "echo '{\"type\":\"result\",\"is_error\":true,\"result\":\"Not logged in\"}'; exit 1",
            "Not logged in",
        ),
        ("echo boom >&2; exit 3", "boom"),
        ("echo not-json", "not a JSON result"),
        (
            "echo '{\"type\":\"result\",\"is_error\":false,\"result\":\"\"}'",
            "empty answer",
        ),
        ("sleep 5", "timed out"),
    ];
    for (body, why) in cases {
        let dir = tempfile::tempdir().unwrap();
        let f = fixer(dir.path(), "claude", body, Duration::from_secs(1));
        let mut t = raw("ask clo");
        let started = std::time::Instant::now();
        f.fix(&mut t, &[]);
        assert!(started.elapsed() < Duration::from_secs(4), "{body}");
        assert!(t.corrected.is_none(), "{body}");
        let c = t.correction.clone().unwrap();
        assert!(
            c.error.as_deref().unwrap_or("").contains(why),
            "{body}: {c:?}"
        );
        let line = axe::transcribe::prompt_text(&json!({"transcript": t}), "").unwrap();
        assert_eq!(line, format!("{MARK} ask clo"), "{body}");
        assert_eq!(
            axe::transcribe::ack_text(&json!({"transcript": t})).unwrap(),
            "Transcript: ask clo"
        );
    }
    // A failed transcription is not corrected.
    let dir = tempfile::tempdir().unwrap();
    let f = fixer(dir.path(), "claude", "exit 0", Duration::from_secs(1));
    let mut t = Transcript {
        error: Some("could not fetch".into()),
        ..Default::default()
    };
    f.fix(&mut t, &[]);
    assert!(t.correction.is_none());
    // OpenCode: no built-in default, so no run and no correction record.
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("ran");
    let f = fixer(
        dir.path(),
        "opencode",
        &format!("touch {:?}", marker.display().to_string()),
        Duration::from_secs(1),
    );
    assert_eq!(f.runtime.harness, "opencode");
    let mut t = raw("ask clo");
    f.fix(&mut t, &[]);
    assert!(t.correction.is_none() && t.corrected.is_none());
    assert!(!marker.exists());
}
