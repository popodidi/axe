//! `axe_chat` P4 (store doc harvis/docs/decisions/axe-chat-channel.md §2,
//! §4.3, §6, §9, §12): the core (`messaging`) over a real database, the
//! REST API and CLIs with `[experimental] axe_chat` off and on, the
//! per-run protocol synthesis, and a real server and node running two
//! `axe_chat` threads and one Telegram chat of one bot at once with a fake
//! Claude Code.
mod common;

use std::path::Path;
use std::time::{Duration, Instant};

use axe::bot::{self, NewBot, NewMessage};
use axe::db::{self, Actor};
use axe::messaging::{self as chat, ChatEdit, Collector, CoreEvent, MessageEdit, NewChat, Post};
use common::{Server, BIN, TOKEN};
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

/// A database with bots `a` and `b`, their creation wakes gone.
fn rig() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    for n in ["a", "b"] {
        bot::create(&mut c, &Actor::new("human"), &new_bot(n), T0).unwrap();
    }
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    (dir, c)
}

fn post(c: &mut Connection, who: &str, chat: i64, text: &str, at_ms: i64) -> i64 {
    chat::post(
        c,
        &chat::NoopSink,
        who,
        chat,
        &Post {
            text: text.into(),
            ..Post::default()
        },
        at_ms,
    )
    .unwrap()
    .id
}

/// Queued (undelivered) wakes per context key of bot `name`.
fn queued(c: &Connection, name: &str) -> Vec<(String, i64)> {
    c.prepare(
        "SELECT x.context_key, COUNT(*) FROM bot_wakes w JOIN bot_contexts x ON x.id=w.context_id
         JOIN bots b ON b.id=w.bot_id WHERE b.name=?1 AND w.run_id IS NULL
         GROUP BY x.context_key ORDER BY x.context_key",
    )
    .unwrap()
    .query_map([name], |r| Ok((r.get(0)?, r.get(1)?)))
    .unwrap()
    .collect::<rusqlite::Result<_>>()
    .unwrap()
}

fn claim(c: &mut Connection, name: &str, key: &str, now_ms: i64) -> Option<bot::Claimed> {
    let tx = c.transaction().unwrap();
    let r = bot::claim_context_ms(
        &tx,
        name,
        Some(key),
        None,
        &format!("bot:{key}:{now_ms}"),
        "d",
        "g",
        now_ms,
    )
    .unwrap();
    tx.commit().unwrap();
    r
}

fn new_chat(c: &mut Connection, who: &str, with: &[&str], wake: Option<&str>) -> chat::Chat {
    chat::create(
        c,
        &chat::NoopSink,
        who,
        &NewChat {
            title: None,
            with: with.iter().map(|s| s.to_string()).collect(),
            bot_wake: wake.map(str::to_string),
        },
        T0,
    )
    .unwrap()
}

/// A direct chat wakes its bot on every message, in the bot's own
/// `axe_chat:<id>` context, debounced like a Telegram burst; a group chat
/// wakes a bot only on `@name` or a reply to it; nobody is woken by its own
/// message; and bot replies stop waking anyone at the hop cap.
#[test]
fn messages_wake_bot_members_by_the_chat_policy_in_their_own_context() {
    let (_d, mut c) = rig();
    let direct = new_chat(&mut c, "owner", &["bot:a"], None);
    assert_eq!(
        (direct.kind.as_str(), direct.policy.bot_wake.as_str()),
        ("direct", "all")
    );
    post(&mut c, "owner", direct.id, "one", T0 * 1000);
    post(&mut c, "owner", direct.id, "two", T0 * 1000 + 200);
    let key = format!("axe_chat:{}", direct.id);
    assert_eq!(queued(&c, "a"), [(key.clone(), 2)]);
    // One burst: both due together, 500 ms after the last.
    let due: Vec<String> = c
        .prepare("SELECT DISTINCT due_at FROM bot_wakes WHERE run_id IS NULL")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(due, [bot::ts_ms(T0 * 1000 + 700)]);
    // The bot's reply wakes nobody (the owner is no bot; never itself).
    post(&mut c, "bot:a", direct.id, "hi", T0 * 1000 + 300);
    assert_eq!(queued(&c, "a"), [(key, 2)]);

    let group = new_chat(&mut c, "owner", &["a", "b"], None);
    assert_eq!(
        (group.kind.as_str(), group.policy.bot_wake.as_str()),
        ("group", "mention")
    );
    let gkey = format!("axe_chat:{}", group.id);
    post(&mut c, "owner", group.id, "nobody named", T0 * 1000);
    assert!(!queued(&c, "b").iter().any(|(k, _)| *k == gkey));
    let asked = post(&mut c, "owner", group.id, "@b please", T0 * 1000);
    assert_eq!(queued(&c, "b"), [(gkey.clone(), 1)]);
    assert!(!queued(&c, "a").iter().any(|(k, _)| *k == gkey));
    // `@bb` is not `@b`.
    post(&mut c, "owner", group.id, "@bb x", T0 * 1000);
    assert_eq!(queued(&c, "b"), [(gkey.clone(), 1)]);
    // A reply to b's message wakes b; b's reply to a wakes a.
    let from_b = chat::post(
        &mut c,
        &chat::NoopSink,
        "bot:b",
        group.id,
        &Post {
            text: "answer".into(),
            reply_to: Some(asked),
            ..Post::default()
        },
        T0 * 1000,
    )
    .unwrap();
    assert_eq!(from_b.hops, 1);
    chat::post(
        &mut c,
        &chat::NoopSink,
        "bot:a",
        group.id,
        &Post {
            text: "re".into(),
            reply_to: Some(from_b.id),
            ..Post::default()
        },
        T0 * 1000,
    )
    .unwrap();
    assert_eq!(queued(&c, "b"), [(gkey.clone(), 2)]);
    // Bots answering each other: at the hop cap the message is stored but
    // wakes nobody; the owner starts a new chain.
    chat::set(
        &mut c,
        &chat::NoopSink,
        "owner",
        group.id,
        &ChatEdit {
            bot_wake: Some("all".into()),
            ..ChatEdit::default()
        },
        T0,
    )
    .unwrap();
    let mut last = None;
    for i in 0..6 {
        let who = if i % 2 == 0 { "bot:a" } else { "bot:b" };
        last = Some(
            chat::post(
                &mut c,
                &chat::NoopSink,
                who,
                group.id,
                &Post {
                    text: format!("ping {i}"),
                    ..Post::default()
                },
                T0 * 1000,
            )
            .unwrap(),
        );
    }
    let last = last.unwrap();
    assert!(last.hops >= chat::MAX_HOPS, "{last:?}");
    assert_eq!(last.flags["hop_capped"], true);
    let capped_wakes: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_wakes WHERE chat_message_ref=?1",
            [last.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(capped_wakes, 0);
    let owner = chat::post(
        &mut c,
        &chat::NoopSink,
        "owner",
        group.id,
        &Post {
            text: "stop".into(),
            ..Post::default()
        },
        T0 * 1000,
    )
    .unwrap();
    assert_eq!(owner.hops, 0);
    let woke: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_wakes WHERE chat_message_ref=?1",
            [owner.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(woke, 2);
}

/// Membership is the authorization unit: a bot sees and posts only in its
/// chats, adds a bot only with `bot.reach` on it, and edits or deletes only
/// its own messages; the owner sees every chat. Every change reaches the
/// event sink after it commits.
#[test]
fn members_only_and_events_after_commit() {
    let (_d, mut c) = rig();
    let sink = Collector::default();
    let ch = chat::create(
        &mut c,
        &sink,
        "owner",
        &NewChat {
            title: Some("Release".into()),
            with: vec!["bot:a".into()],
            bot_wake: None,
        },
        T0,
    )
    .unwrap();
    assert_eq!(sink.take(), [CoreEvent::ChatChanged { chat: ch.id }]);
    // b is no member: the chat does not exist for it.
    let e = chat::read(&c, "bot:b", ch.id, None, None, 10).unwrap_err();
    assert!(format!("{e:#}").contains("not found"), "{e:#}");
    assert!(chat::list(&c, "bot:b", None, false).unwrap().is_empty());
    assert_eq!(chat::list(&c, "bot:a", None, false).unwrap().len(), 1);
    // a may not pull b in: b is owner-only to other bots.
    let e = chat::create(
        &mut c,
        &sink,
        "bot:a",
        &NewChat {
            with: vec!["bot:b".into()],
            ..NewChat::default()
        },
        T0,
    )
    .unwrap_err();
    assert!(e.downcast_ref::<db::Forbidden>().is_some(), "{e:#}");
    // A bot's own chat with the owner is fine.
    let mine = chat::create(&mut c, &sink, "bot:a", &NewChat::default(), T0).unwrap();
    assert_eq!(mine.kind, "direct");
    let members: Vec<&str> = mine.members.iter().map(|m| m.principal.as_str()).collect();
    assert!(members.contains(&"owner") && members.contains(&"bot:a"));
    sink.take();
    let m = chat::post(
        &mut c,
        &sink,
        "owner",
        ch.id,
        &Post {
            text: "hello".into(),
            ..Post::default()
        },
        T0 * 1000,
    )
    .unwrap()
    .id;
    assert_eq!(
        sink.take().first(),
        Some(&CoreEvent::MessagePosted { chat: ch.id, id: m })
    );
    // Edit and delete: own messages only; reactions: any member.
    let edit = |c: &mut Connection, who: &str, e: MessageEdit| {
        chat::change(c, &sink, who, ch.id, m, &e, T0)
    };
    let e = edit(
        &mut c,
        "bot:a",
        MessageEdit {
            text: Some("x".into()),
            ..MessageEdit::default()
        },
    )
    .unwrap_err();
    assert!(e.downcast_ref::<db::Forbidden>().is_some());
    let r = edit(
        &mut c,
        "bot:a",
        MessageEdit {
            react: Some("👍".into()),
            ..MessageEdit::default()
        },
    )
    .unwrap();
    assert_eq!(r.flags["reactions"]["bot:a"], "👍");
    let r = edit(
        &mut c,
        "owner",
        MessageEdit {
            text: Some("hello, edited".into()),
            ..MessageEdit::default()
        },
    )
    .unwrap();
    assert_eq!(r.text, "hello, edited");
    assert!(r.flags["edited_at"].is_string());
    let r = edit(
        &mut c,
        "owner",
        MessageEdit {
            delete: true,
            ..MessageEdit::default()
        },
    )
    .unwrap();
    assert_eq!((r.text.as_str(), &r.flags["deleted"]), ("", &json!(true)));
    // A deleted message's queued wake is gone.
    assert!(queued(&c, "a").is_empty(), "{:?}", queued(&c, "a"));
    let evs = sink.take();
    assert_eq!(
        evs.last(),
        Some(&CoreEvent::MessageDeleted { chat: ch.id, id: m })
    );
    // Read cursors move forward only.
    let n = post(&mut c, "owner", ch.id, "again", T0 * 1000);
    assert_eq!(
        chat::mark_read(&mut c, &sink, "bot:a", ch.id, n).unwrap(),
        n
    );
    assert_eq!(
        chat::mark_read(&mut c, &sink, "bot:a", ch.id, 1).unwrap(),
        n
    );
    // Archived: kept and readable, closed to posts.
    chat::set(
        &mut c,
        &sink,
        "owner",
        ch.id,
        &ChatEdit {
            archived: Some(true),
            ..ChatEdit::default()
        },
        T0,
    )
    .unwrap();
    assert!(chat::post(
        &mut c,
        &sink,
        "owner",
        ch.id,
        &Post {
            text: "late".into(),
            ..Post::default()
        },
        T0 * 1000
    )
    .is_err());
    assert_eq!(
        chat::read(&c, "owner", ch.id, None, None, 10)
            .unwrap()
            .len(),
        2
    );
    assert!(chat::list(&c, "owner", None, false)
        .unwrap()
        .iter()
        .all(|x| x.id != ch.id));
    // A renamed bot keeps its chats.
    bot::rename(
        &mut c,
        &Actor::new("human"),
        "a",
        "a2",
        "test",
        Some("msg #1"),
    )
    .unwrap();
    assert_eq!(chat::list(&c, "bot:a2", None, true).unwrap().len(), 2);
}

/// One bot, three conversations: two `axe_chat` chats and a Telegram chat
/// are three contexts, each claimed on its own (its wakes only), sharing
/// one brain; a claim moves the bot's read cursor past what it took.
#[test]
fn two_chats_and_telegram_are_three_contexts_of_one_brain() {
    let (_d, mut c) = rig();
    let one = new_chat(&mut c, "owner", &["bot:a"], None);
    let two = new_chat(&mut c, "owner", &["bot:a"], None);
    let m1 = post(&mut c, "owner", one.id, "in one", T0 * 1000);
    post(&mut c, "owner", two.id, "in two", T0 * 1000);
    bot::record_message(
        &mut c,
        &Actor::new("owner"),
        "a",
        &NewMessage {
            direction: "in".into(),
            chat_id: 42,
            message_id: 1,
            kind: "text".into(),
            text: "on telegram".into(),
            ..Default::default()
        },
        T0,
    )
    .unwrap();
    let later = T0 * 1000 + 60_000;
    let k1 = format!("axe_chat:{}", one.id);
    let k2 = format!("axe_chat:{}", two.id);
    let r1 = claim(&mut c, "a", &k1, later).unwrap();
    let r2 = claim(&mut c, "a", &k2, later).unwrap();
    let r3 = claim(&mut c, "a", "telegram:42", later).unwrap();
    let texts = |r: &bot::Claimed| -> Vec<String> {
        r.wakes
            .iter()
            .map(|w| w.message.as_ref().unwrap().text.clone())
            .collect()
    };
    assert_eq!(texts(&r1), ["in one"]);
    assert_eq!(texts(&r2), ["in two"]);
    assert_eq!(texts(&r3), ["on telegram"]);
    assert_eq!(r1.context.as_deref(), Some(k1.as_str()));
    assert_eq!(r1.chat_title.as_deref(), Some("a"));
    assert_eq!(r1.wakes[0].message.as_ref().unwrap().chat, Some(one.id));
    let p1 = bot::render_prompt(&r1, false);
    assert!(p1.contains(&format!("[message #{m1} ")), "{p1}");
    assert!(p1.contains("`axe chat log --limit 20`"), "{p1}");
    // Each run's other-contexts line names the two other live runs.
    let others = r3.other_contexts.clone().unwrap();
    assert!(
        others.contains(&k1) && others.contains(&k2) && others.contains("running"),
        "{others}"
    );
    // Shared brain: one notebook, whatever the context.
    bot::append_notes(&mut c, &Actor::new("bot:a"), "a", "from one").unwrap();
    bot::append_notes(&mut c, &Actor::new("bot:a"), "a", "from tg").unwrap();
    let notes = bot::get(&c, "a").unwrap().notes;
    assert!(
        notes.contains("from one") && notes.contains("from tg"),
        "{notes}"
    );
    // The claim moved a's read cursor in chat one to the message it took.
    let a = chat::get(&c, "bot:a", one.id).unwrap();
    let cursor = a
        .members
        .iter()
        .find(|m| m.principal == "bot:a")
        .unwrap()
        .read_seq;
    assert_eq!(cursor, m1);
    assert_eq!(a.status, "working");
}

/// 100 owner messages in one batch render as 20 lines and one summary line
/// pointing at `axe chat log`; owner messages come before other wakes.
#[test]
fn a_big_batch_renders_twenty_lines_and_a_pointer() {
    let (_d, mut c) = rig();
    let ch = new_chat(&mut c, "owner", &["bot:a"], None);
    let key = format!("axe_chat:{}", ch.id);
    bot::add_wake(&mut c, &Actor::new("human"), "a", T0, "self note", None, T0).unwrap();
    let id = bot::id_of(&c, "a").unwrap().unwrap();
    let ctx = axe::bot_context::ensure(&c, id, &key).unwrap();
    c.execute(
        "UPDATE bot_wakes SET context_id=?1 WHERE chat_message_ref IS NULL",
        [ctx],
    )
    .unwrap();
    let ids: Vec<i64> = (0..100)
        .map(|i| post(&mut c, "owner", ch.id, &format!("m{i}"), T0 * 1000 + i))
        .collect();
    let r = claim(&mut c, "a", &key, T0 * 1000 + 60_000).unwrap();
    assert_eq!(r.wakes.len(), 101);
    let p = bot::render_prompt(&r, true);
    let lines: Vec<&str> = p.lines().filter(|l| l.starts_with("- ")).collect();
    assert_eq!(lines.len(), 22, "{p}");
    assert!(lines[0].contains("] m0"), "{p}");
    assert!(lines[19].contains("] m19"), "{p}");
    assert!(lines[20].contains("self note"), "{p}");
    assert_eq!(
        lines[21],
        format!(
            "- chat {}: 80 more messages since #{}, read with `axe chat log {} --after {}`",
            ch.id, ids[19], ch.id, ids[19]
        )
    );
    // The hook renders the same cap.
    let inbox = bot::Inbox {
        wakes: r.wakes.clone(),
        ..bot::Inbox::default()
    };
    let hook = bot::hook_text("post-tool", &inbox).unwrap();
    assert_eq!(hook.lines().filter(|l| l.starts_with("- ")).count(), 22);
}

fn facts(axe_chat: bool, telegram: bool, home: Option<&str>) -> bot::Facts {
    let server = bot::ServerInfo {
        axe_chat,
        ..bot::ServerInfo::default()
    };
    let mut b = bot::Facts::all_on();
    b.server = server;
    b.telegram = telegram;
    b.retro = telegram;
    b.home_context = home.map(str::to_string);
    b
}

fn system(f: &bot::Facts) -> String {
    let (_d, c) = rig();
    let b = bot::get(&c, "a").unwrap();
    bot::system_prompt(&b, f, &[])
}

/// §6.2: each run's protocol carries the full block of its own channel and
/// a one-line pointer to the other one; a channel the bot lacks is omitted;
/// with `axe_chat` off the protocol is what it was, in every context.
#[test]
fn the_protocol_is_synthesized_per_context() {
    const TG: &str = "## Talking to the owner (Telegram)";
    const CHAT: &str = "## Talking to the owner (axe_chat)";
    const TO_TG: &str = "Other channel available: telegram (paired).";
    const TO_CHAT: &str = "Other channel available: axe_chat.";
    // Off: identical with or without a context, Telegram as before.
    let before = system(&facts(false, true, None));
    for ctx in [None, Some("telegram:42"), Some("background")] {
        let s = system(&facts(false, true, None).in_context(ctx, None));
        assert_eq!(s, before, "{ctx:?}");
    }
    assert!(before.contains(TG) && !before.contains("axe_chat"));
    let no_tg = system(&facts(false, false, None));
    assert!(!no_tg.contains(TG) && !no_tg.contains("axe chat"));
    // On, an axe_chat context: the chat block, a pointer to Telegram.
    let s = system(&facts(true, true, None).in_context(Some("axe_chat:7"), Some("Release")));
    assert!(s.contains(CHAT), "{s}");
    assert!(
        s.contains("Current channel: axe_chat (chat 7 \"Release\")"),
        "{s}"
    );
    assert!(s.contains("`axe chat send 'text'`"), "{s}");
    assert!(s.contains(TO_TG), "{s}");
    assert!(!s.contains(TG), "{s}");
    let block = s.split(CHAT).nth(1).unwrap();
    let lines = block.lines().filter(|l| !l.trim().is_empty()).count();
    assert!((5..=20).contains(&lines), "{lines}: {block}");
    // No Telegram on the bot: no Telegram at all.
    let s = system(&facts(true, false, None).in_context(Some("axe_chat:7"), None));
    assert!(s.contains(CHAT) && !s.contains(TO_TG) && !s.contains(TG));
    assert!(!s.contains("axe bot tg") && !s.contains("axe tg"), "{s}");
    // On, a Telegram context: Telegram's block, a pointer to axe_chat.
    let s = system(&facts(true, true, None).in_context(Some("telegram:42"), None));
    assert!(
        s.contains(TG) && s.contains(TO_CHAT) && !s.contains(CHAT),
        "{s}"
    );
    // On, background: the home channel's block.
    let s = system(&facts(true, true, Some("axe_chat:3")).in_context(Some("background"), None));
    assert!(s.contains(CHAT) && !s.contains(TG), "{s}");
    assert!(
        s.contains("Current context: background (no active chat)"),
        "{s}"
    );
    assert!(s.contains("`axe chat send 3 'text'`"), "{s}");
    let s = system(&facts(true, true, Some("telegram:42")).in_context(Some("background"), None));
    assert!(
        s.contains(TG) && s.contains(TO_CHAT) && !s.contains(CHAT),
        "{s}"
    );
}

const CHAT_CONFIG: &str = "[experimental]\naxe_chat = true\n";

fn start(dir: &Path, config: &str) -> Server {
    let path = dir.join("config.toml");
    std::fs::write(&path, config).unwrap();
    Server::start_with(dir, &path, Some(TOKEN), &[], &[])
}

fn status(srv: &Server, method: &str, path: &str) -> u16 {
    let r = match method {
        "GET" => srv.request(path).call(),
        _ => ureq::request(method, &format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(json!({})),
    };
    match r {
        Ok(r) => r.status(),
        Err(ureq::Error::Status(s, _)) => s,
        Err(e) => panic!("{e}"),
    }
}

fn add_bot(srv: &Server, dir: &Path, name: &str) -> Value {
    let f = dir.join(format!("{name}.json"));
    std::fs::write(&f, json!({"name": name}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    srv.get(&format!("/api/bots/{name}"))
}

/// Flag off: every chat route is 404, `axe chat` says how to turn it on,
/// a new bot gets no chat, setup keeps the Telegram step, the node is told
/// `axe_chat` is off, and `axe tg` and its `axe bot tg` alias both work.
#[test]
fn with_the_flag_off_nothing_changes() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    for (m, p) in [
        ("GET", "/api/chats"),
        ("POST", "/api/chats"),
        ("GET", "/api/chats/1"),
        ("PATCH", "/api/chats/1"),
        ("GET", "/api/chats/1/messages"),
        ("POST", "/api/chats/1/messages"),
        ("POST", "/api/chats/1/read"),
        ("GET", "/api/chats/1/members"),
        ("POST", "/api/chats/1/members"),
    ] {
        assert_eq!(status(&srv, m, p), 404, "{m} {p}");
    }
    let o = srv.run(&["chat", "list"]);
    assert!(!o.status.success());
    let err = String::from_utf8_lossy(&o.stderr);
    assert!(err.contains("[experimental] axe_chat = true"), "{err}");
    let b = add_bot(&srv, dir.path(), "b");
    assert!(b["home_context"].is_null(), "{b}");
    let conn = Connection::open(&srv.db).unwrap();
    let chats: i64 = conn
        .query_row("SELECT COUNT(*) FROM chats", [], |r| r.get(0))
        .unwrap();
    assert_eq!(chats, 0);
    let setup = srv.get("/api/setup");
    let channel = setup["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "channel")
        .unwrap()
        .clone();
    assert_eq!(channel["state"], "todo", "{channel}");
    assert_eq!(
        channel["detail"], "connect Telegram to a bot (optional)",
        "{channel}"
    );
    // Both Telegram spellings parse and reach the same route.
    for cmd in [&["tg"][..], &["bot", "tg"][..]] {
        let mut args = cmd.to_vec();
        args.extend(["--bot", "b", "log"]);
        let o = srv.run(&args);
        let err = String::from_utf8_lossy(&o.stderr);
        assert!(!err.contains("unrecognized subcommand"), "{args:?}: {err}");
    }
    let help = srv.ok(&["tg", "--help"]);
    assert!(help.contains("send-file") && help.contains("pin"), "{help}");
    let help = srv.ok(&["bot", "tg", "--help"]);
    assert!(help.contains("send-file"), "{help}");
    let help = srv.ok(&["bot", "--help"]);
    assert!(!help.contains("\n  tg "), "the alias is hidden: {help}");
    // The node learns the flag on register (`bot::ServerInfo::axe_chat`).
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"id": "n1", "generation": "g1"}))
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(reg["server"]["axe_chat"], false, "{reg}");
}

/// Flag on: a new bot gets a direct chat with the owner as its home
/// context, setup counts it as the channel, and `axe chat` works end to end
/// through the API (new, send, log, edit, react, rm, file, show, members,
/// set, archive, list).
#[test]
fn with_the_flag_on_axe_chat_works_through_the_cli() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), CHAT_CONFIG);
    let b = add_bot(&srv, dir.path(), "b");
    assert_eq!(b["home_context"], "axe_chat:1", "{b}");
    add_bot(&srv, dir.path(), "c");
    let setup = srv.get("/api/setup");
    let channel = setup["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "channel")
        .unwrap()
        .clone();
    assert_eq!(channel["state"], "done", "{channel}");
    let list = srv.ok(&["chat", "list"]);
    assert_eq!(list.lines().count(), 2, "{list}");
    assert!(list.contains("bot:b") && list.contains("direct"), "{list}");
    // A group with both bots; owner writes, b answers as itself.
    let made = srv.ok(&[
        "chat", "new", "--with", "bot:b,c", "--title", "Ops", "--json",
    ]);
    let g: Value = serde_json::from_str(&made).unwrap();
    assert_eq!(g["kind"], "group");
    assert_eq!(g["policy"]["bot_wake"], "mention");
    let gid = g["id"].as_i64().unwrap().to_string();
    let sent = srv.ok(&["chat", "send", &gid, "@b status?"]);
    assert!(sent.starts_with("sent #"), "{sent}");
    let first: i64 = sent
        .trim_start_matches("sent #")
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let f = dir.path().join("report.txt");
    std::fs::write(&f, "all green\n").unwrap();
    let as_b = |args: &[&str]| {
        let o = srv
            .cli(args)
            .env("AXE_ACTOR", "bot:b")
            .env("AXE_BOT", "b")
            .env("AXE_BOT_CONTEXT", format!("axe_chat:{gid}"))
            .output()
            .unwrap();
        assert!(o.status.success(), "{args:?}: {o:?}");
        String::from_utf8_lossy(&o.stdout).into_owned()
    };
    let reply = as_b(&[
        "chat",
        "send",
        "green",
        "--reply-to",
        &first.to_string(),
        "--file",
        f.to_str().unwrap(),
    ]);
    let mine: i64 = reply
        .trim_start_matches("sent #")
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    as_b(&["chat", "edit", &mine.to_string(), "green (edited)"]);
    srv.ok(&["chat", "react", &gid, &mine.to_string(), "👍"]);
    let got = as_b(&[
        "chat",
        "file",
        &mine.to_string(),
        "--out",
        dir.path().to_str().unwrap(),
    ]);
    assert_eq!(std::fs::read_to_string(got.trim()).unwrap(), "all green\n");
    let log = srv.ok(&["chat", "log", &gid]);
    assert!(log.contains("owner: @b status?"), "{log}");
    assert!(
        log.contains("bot:b re #") && log.contains("[files: report.txt]"),
        "{log}"
    );
    assert!(log.contains("(edited): green (edited)"), "{log}");
    assert!(log.contains("👍 owner"), "{log}");
    // b may not edit the owner's message; the owner may delete b's.
    let o = srv
        .cli(&["chat", "edit", &gid, &first.to_string(), "x"])
        .env("AXE_ACTOR", "bot:b")
        .output()
        .unwrap();
    assert!(!o.status.success());
    srv.ok(&["chat", "rm", &gid, &mine.to_string()]);
    let log = srv.ok(&["chat", "log", &gid, "--after", &first.to_string()]);
    assert!(log.contains("(deleted)"), "{log}");
    // Members, settings, archive.
    let members = srv.ok(&["chat", "members", &gid, "rm", "bot:c"]);
    assert!(!members.contains("bot:c"), "{members}");
    srv.ok(&["chat", "members", &gid, "add", "c"]);
    let shown = srv.ok(&["chat", "set", &gid, "--title", "Ops 2", "--bot-wake", "all"]);
    assert!(
        shown.contains("Ops 2") && shown.contains("wake=all"),
        "{shown}"
    );
    let shown = srv.ok(&["chat", "show", &gid]);
    assert!(shown.contains("bot:c (member)"), "{shown}");
    srv.ok(&["chat", "archive", &gid]);
    assert_eq!(srv.ok(&["chat", "list"]).lines().count(), 2);
    assert_eq!(srv.ok(&["chat", "list", "--archived"]).lines().count(), 3);
    // A bot sees only its own chats.
    let o = srv
        .cli(&["chat", "list", "--json"])
        .env("AXE_ACTOR", "bot:c")
        .output()
        .unwrap();
    let theirs: Value = serde_json::from_slice(&o.stdout).unwrap();
    assert_eq!(theirs.as_array().unwrap().len(), 1, "{theirs}");
    // The node learns the flag on register (`bot::ServerInfo::axe_chat`).
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"id": "n1", "generation": "g1"}))
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(reg["server"]["axe_chat"], true, "{reg}");
}

/// Fake Claude Code: records its context and system prompt path, waits for
/// `go`, takes its inbox through the post-tool hook, appends to the shared
/// notes, answers in its channel (`axe chat send` with the chat from its
/// context; Telegram has no gateway here, so it only records), then exits.
const FAKE_CLAUDE: &str = r#"#!/bin/sh
O="$BOTTEST_OUT"; R="$AXE_BOT_RUN"
printf '%s' "$AXE_BOT_CONTEXT" > "$O/ctx-$R"
touch "$O/started-$R"
i=0; while [ ! -f "$O/go" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
"$AXE_TEST_BIN" bot inbox --take --hook post-tool > "$O/hook-$R" 2>&1
"$AXE_TEST_BIN" bot notes append --text "seen in $AXE_BOT_CONTEXT" > /dev/null 2>&1
case "$AXE_BOT_CONTEXT" in
  axe_chat:*) "$AXE_TEST_BIN" chat send "reply from $AXE_BOT_CONTEXT" > "$O/reply-$R" 2>&1 ;;
esac
touch "$O/took-$R"
"#;

fn node_server(dir: &Path) -> Server {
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

{CHAT_CONFIG}"#,
        ws = dir.join("ws").display(),
        logs = dir.join("logs").display(),
        runtimes = dir.join("runtimes").display(),
        bin = bin.display(),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    // No Telegram network: the channel row below never polls anyone.
    Server::start_with(
        dir,
        &path,
        Some(TOKEN),
        &[],
        &[("AXE_TELEGRAM_API_BASE", "http://127.0.0.1:9")],
    )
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

/// The P4 exit check (§13): the owner opens two `axe_chat` threads with one
/// bot and writes to it on Telegram; a real node runs the three contexts at
/// once. Each run gets its own channel's protocol, its hook takes only its
/// own context's messages, its reply lands in its own chat, and all three
/// write one shared notebook.
#[test]
fn two_axe_chat_threads_and_a_telegram_chat_run_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let srv = node_server(dir.path());
    let out = dir.path().join("out");
    let outs = out.display().to_string();
    let env = [("BOTTEST_OUT", outs.as_str()), ("AXE_TEST_BIN", BIN)];
    let o = srv.dispatcher(&["--once"], &env).wait();
    assert!(o.status.success(), "{o:?}");
    let f = dir.path().join("bot.json");
    std::fs::write(&f, json!({"name":"b","agent":"claude-1"}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let made = srv.ok(&["chat", "new", "--with", "b", "--title", "Release", "--json"]);
    let two: i64 = serde_json::from_str::<Value>(&made).unwrap()["id"]
        .as_i64()
        .unwrap();
    let one = 1;
    {
        let mut conn = Connection::open(&srv.db).unwrap();
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        // Only the three conversations: no creation wake in background.
        conn.execute("DELETE FROM bot_wakes", []).unwrap();
        // The bot is paired on Telegram (as the gateway would record it).
        conn.execute(
            "INSERT INTO channels (bot_id, kind, state, created_at, updated_at)
             VALUES ((SELECT id FROM bots WHERE name='b'),'telegram','active','x','x')",
            [],
        )
        .unwrap();
        bot::record_message(
            &mut conn,
            &Actor::new("owner"),
            "b",
            &NewMessage {
                direction: "in".into(),
                chat_id: 42,
                message_id: 1,
                kind: "text".into(),
                text: "tg-first".into(),
                ..Default::default()
            },
            axe::remote::epoch(),
        )
        .unwrap();
    }
    srv.ok(&["chat", "send", "1", "one-first"]);
    srv.ok(&["chat", "send", &two.to_string(), "two-first"]);
    // The bursts' 500 ms quiet is over before the node's one pass.
    std::thread::sleep(Duration::from_millis(700));
    let node = srv.dispatcher(&["--once"], &env);
    wait_for("three live runs", || files(&out, "started-").len() == 3);
    let ctx = files(&out, "ctx-");
    let mut keys: Vec<String> = ctx.iter().map(|(_, c)| c.clone()).collect();
    keys.sort();
    let (k1, k2) = (format!("axe_chat:{one}"), format!("axe_chat:{two}"));
    assert_eq!(
        keys,
        [k1.clone(), k2.clone(), "telegram:42".into()],
        "{ctx:?}"
    );
    let run_of = |k: &str| ctx.iter().find(|(_, c)| c == k).unwrap().0;
    // While all three run, one more message per conversation.
    srv.ok(&["chat", "send", "1", "one-late"]);
    srv.ok(&["chat", "send", &two.to_string(), "two-late"]);
    {
        let mut conn = Connection::open(&srv.db).unwrap();
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        bot::record_message(
            &mut conn,
            &Actor::new("owner"),
            "b",
            &NewMessage {
                direction: "in".into(),
                chat_id: 42,
                message_id: 2,
                kind: "text".into(),
                text: "tg-late".into(),
                ..Default::default()
            },
            axe::remote::epoch(),
        )
        .unwrap();
    }
    std::fs::write(out.join("go"), "").unwrap();
    wait_for("three hooks", || files(&out, "took-").len() == 3);
    let hooks = files(&out, "hook-");
    let hook = |k: &str| {
        hooks
            .iter()
            .find(|(r, _)| *r == run_of(k))
            .unwrap()
            .1
            .clone()
    };
    for (k, mine, others) in [
        (k1.as_str(), "one-late", ["two-late", "tg-late"]),
        (k2.as_str(), "two-late", ["one-late", "tg-late"]),
        ("telegram:42", "tg-late", ["one-late", "two-late"]),
    ] {
        let h = hook(k);
        assert!(h.contains(mine), "{k}: {h}");
        for o in others {
            assert!(!h.contains(o), "{k} took {o}: {h}");
        }
    }
    let o = node.wait();
    assert!(o.status.success(), "{o:?}");
    // Replies landed in their own chats, from the bot.
    for (chat, k) in [(one, &k1), (two, &k2)] {
        let log = srv.ok(&["chat", "log", &chat.to_string()]);
        assert!(log.contains(&format!("bot:b: reply from {k}")), "{log}");
        let other = if chat == one { &k2 } else { &k1 };
        assert!(!log.contains(&format!("reply from {other}")), "{log}");
    }
    // One brain: all three wrote the same notebook.
    let b: Value = srv.get("/api/bots/b");
    let notes = b["notes"].as_str().unwrap();
    for k in [&k1, &k2, &"telegram:42".to_string()] {
        assert!(notes.contains(&format!("seen in {k}")), "{notes}");
    }
    // Each run's system prompt is its own channel's (§6.2).
    let sys = |k: &str| {
        std::fs::read_to_string(
            dir.path()
                .join("logs/bots/b")
                .join(format!("{}.system.md", run_of(k))),
        )
        .unwrap()
    };
    let s1 = sys(&k1);
    assert!(
        s1.contains("Current channel: axe_chat (chat 1 \"b\")"),
        "{s1}"
    );
    assert!(
        s1.contains("Other channel available: telegram (paired)."),
        "{s1}"
    );
    assert!(!s1.contains("## Talking to the owner (Telegram)"), "{s1}");
    let s2 = sys(&k2);
    assert!(
        s2.contains(&format!(
            "Current channel: axe_chat (chat {two} \"Release\")"
        )),
        "{s2}"
    );
    let st = sys("telegram:42");
    assert!(st.contains("## Talking to the owner (Telegram)"), "{st}");
    assert!(st.contains("Other channel available: axe_chat."), "{st}");
    assert!(!st.contains("## Talking to the owner (axe_chat)"), "{st}");
    // Three contexts, all idle again.
    let contexts: Value = srv.get("/api/bots/b/contexts");
    let mut ks: Vec<String> = contexts
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["context_key"].as_str().unwrap().to_string())
        .collect();
    ks.sort();
    assert!(ks.contains(&k1) && ks.contains(&k2) && ks.contains(&"telegram:42".to_string()));
}
