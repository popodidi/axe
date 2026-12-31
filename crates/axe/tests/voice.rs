//! One wake-keyed voice path for Telegram voice notes and `axe_chat`
//! audio attachments (`voice.rs`): where a wake's audio is, where its
//! transcript is stored, and the prompt line.

use axe::bot::{self, NewBot, NewMessage};
use axe::db::{self, Actor};
use axe::messaging::{self as chat, NewChat, Post};
use axe::transcribe::{Transcript, MARK};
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

fn raw(text: &str) -> Transcript {
    Transcript {
        text: Some(text.into()),
        engine: "e".into(),
        ..Default::default()
    }
}

/// Telegram voice notes and `axe_chat` audio attachments take the same
/// entry points, keyed on the wake: is it voice, where its audio is, where
/// its transcript is stored, and the prompt line.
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

    // Storing: the same call for both; each lands on its own source row.
    voice::set_transcript(&c, tgc.run, tv.wake, &raw("ask Claude")).unwrap();
    voice::set_transcript(&c, chc.run, cv.wake, &raw("the GCP VM")).unwrap();
    assert_eq!(
        flags(&c, "bot_messages", vmsg)["transcript"]["text"],
        "ask Claude"
    );
    let cf = flags(&c, "chat_messages", cmsg);
    assert_eq!(cf["transcript"]["text"], "the GCP VM");
    // A wake of another run, or one that is not voice, is refused.
    assert!(voice::set_transcript(&c, chc.run, tv.wake, &raw("x")).is_err());
    let text_wake = chc
        .wakes
        .iter()
        .find(|w| w.message.as_ref().is_some_and(|m| m.id != cmsg))
        .unwrap()
        .id;
    assert!(voice::set_transcript(&c, chc.run, text_wake, &raw("x")).is_err());
    assert!(voice::audio(&c, "b", text_wake).is_err());

    // The prompt line is the same for both channels.
    let lines: Vec<String> = bot::wakes(&c, "b", false, 50)
        .unwrap()
        .iter()
        .filter(|w| w.message.as_ref().is_some_and(voice::is_voice))
        .map(bot::wake_line)
        .collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].contains(&format!("{MARK} ask Claude")),
        "{}",
        lines[0]
    );
    assert!(
        lines[1].contains(&format!("{MARK} the GCP VM")),
        "{}",
        lines[1]
    );
}

/// A chat audio message queued for a live run is listed for the node's
/// mid-run transcription with its wake, and a hook
/// leaves it until its transcript is stored, as a Telegram voice note.
#[test]
fn chat_audio_queued_mid_run_is_held_then_transcribed_like_telegram_voice() {
    let (_d, mut c) = rig();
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
    let audio = json!([{"sha256": "b".repeat(64), "name": "voice.ogg", "mime": "audio/ogg"}]);
    let cmsg = post(&mut c, audio, T0 + 70);
    let q = bot::queued_voices(&c, "d", "g").unwrap();
    assert_eq!(q.len(), 1, "{q:?}");
    assert_eq!((q[0].run, q[0].message), (run.run, cmsg));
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
    voice::set_transcript(&c, run.run, q[0].wake, &raw("hi")).unwrap();
    assert!(bot::queued_voices(&c, "d", "g").unwrap().is_empty());
    assert_eq!(take(&mut c), 1);
}

/// Which audio attachments are voice input, by the Rust check and by the
/// SQL: what the apps record (Opus in WebM or Ogg), not any audio file. A
/// file reaches the bot at once, with the text typed beside it.
#[test]
fn an_audio_file_in_a_chat_is_an_attachment_and_a_recording_is_voice() {
    let cases = [
        ("memo.wav", "audio/wav", false),
        ("voice.m4a", "audio/mp4", false),
        ("song.mp3", "audio/mpeg", false),
        ("song.ogg", "audio/ogg", false),
        // Axe Desktop 0.12, the release that sent its recordings.
        ("voice-1800000000000.webm", "audio/webm;codecs=opus", true),
        ("voice-1800000000000.webm", "audio/webm", true),
        ("clip.webm", "audio/webm; codecs=opus", true),
        ("voice.ogg", "audio/ogg", true),
        ("clip.ogg", "Audio/Ogg;codecs=Opus", true),
    ];
    let mut wrong = Vec::new();
    for (name, mime, want) in cases {
        let (_d, mut c) = rig();
        let new = NewChat {
            title: None,
            with: vec!["bot:b".into()],
            bot_wake: None,
        };
        let ch = chat::create(&mut c, &chat::NoopSink, "owner", &new, T0).unwrap();
        let post = |c: &mut Connection, attachments: Value, at: i64| {
            let p = Post {
                text: "please listen".into(),
                attachments: serde_json::from_value(attachments).unwrap(),
                client: "headless_cli".into(),
                ..Post::default()
            };
            chat::post(c, &chat::NoopSink, "owner", ch.id, &p, at * 1000).unwrap();
        };
        post(&mut c, json!([]), T0 + 1);
        let key = format!("axe_chat:{}", ch.id);
        let run = claim_ctx(&mut c, &key, (T0 + 60) * 1000).run;
        let file = json!([{"sha256": "b".repeat(64), "name": name, "mime": mime}]);
        post(&mut c, file, T0 + 70);

        let sql = !bot::queued_voices(&c, "d", "g").unwrap().is_empty();
        let wakes = bot::wakes(&c, "b", false, 50).unwrap();
        let wake = wakes
            .iter()
            .find(|w| {
                let m = w.message.as_ref();
                m.is_some_and(|m| m.attachments[0]["name"] == name)
            })
            .unwrap();
        let rust = voice::is_voice(wake.message.as_ref().unwrap());
        let audio = voice::audio(&c, "b", wake.id).is_ok();
        let stored = voice::set_transcript(&c, run, wake.id, &raw("hi")).is_ok();
        if [sql, rust, audio, stored] != [want; 4] {
            wrong.push(format!(
                "{name} {mime}: sql={sql} rust={rust} audio={audio} stored={stored}"
            ));
        }
        if want {
            continue;
        }
        // Nothing holds it back: the live run's hook takes it whole.
        let me = Actor::new("bot:b");
        let hook = Some("post-tool");
        let got = bot::inbox(&mut c, &me, "b", Some(run), true, hook, None, T0 + 80).unwrap();
        let lines: Vec<String> = got.wakes.iter().map(bot::wake_line).collect();
        if !(lines.len() == 1
            && lines[0].contains("please listen")
            && lines[0].contains(name)
            && !lines[0].contains("voice message"))
        {
            wrong.push(format!("{name}: the bot got {lines:?}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}
