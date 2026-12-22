//! Model-based test of `axe_chat` (store docs
//! harvis/docs/decisions/axe-chat-channel.md §4.3, §7.3 and
//! harvis/docs/decisions/axe-desktop-app.md §3.2, §6.2.A): random sequences
//! of owner messages, echo-bot replies, bot floods, idempotent retries,
//! threads, button presses, group attempts, owner writes to a bot-to-bot
//! chat, clock moves and live user-scoped readers that subscribe, catch
//! up, take events, lose events (a `4000` resync) and reconnect, run
//! against the real SQLite implementation (`messaging.rs`) beside a small
//! reference model. Every step checks the invariants:
//!
//! - an owner message is never limited or throttled: it has `hops = 0` and
//!   wakes every bot member of its chat, even while a pair cools down;
//! - a message at the hop cap wakes nobody, so bot-to-bot reply chains
//!   always end: after any sequence, echo bots answering every wake go
//!   quiet within a bounded number of rounds;
//! - no pair of bots exchanges more than `PAIR_WINDOW_MAX` wakes in a chat
//!   in any sliding minute, nor more than `PAIR_HOUR_MAX` in an hour;
//! - a bot's message repeating its previous `REPEAT_MAX - 1` (normalized)
//!   wakes no bot; a bot never wakes itself; a bot never wakes one it may
//!   not reach;
//! - a bot posts at most `BOT_RATE_PER_MINUTE` messages in any minute, and
//!   is refused (`RateLimited`) only when it has;
//! - a retry with the same idempotency key posts nothing new;
//! - a bot-to-bot chat is a two-member `direct` chat without the owner:
//!   the owner always reads it and is always refused (`Forbidden`, a 403)
//!   a post, a press or a new thread there;
//! - a chat never has more than two members: creating one with two others
//!   or adding a third member always fails with the groups-disabled error;
//!   the owner has at most one unarchived direct chat per bot (`pair`);
//! - threads are one layer: opening one on a thread always fails (a 400,
//!   not a 403), and a message has at most one thread (opening it again
//!   returns the same chat);
//! - a press is stored once per idempotency key, as a `button` message
//!   replying to the pressed message, and only for a button it has;
//! - a live user-scoped reader (`Feed`) subscribed before its catch-up sees
//!   each message of every chat it may see after its cursor exactly once,
//!   in strict id order, whatever events it lost before reconnecting with
//!   its last id; it never gets a message of a chat it may not see; at
//!   the end, what it got is every visible message after where it first
//!   started.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 1000).
//! `the_protocol_handshake_keeps_its_invariants` covers protocol 2: the
//! level a client header names, the 426 rule and `capabilities[]`.
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;

use axe_core::bot::{self, NewBot};
use axe_core::db::{self, Actor, Forbidden};
use axe_core::iam;
use axe_core::messaging::{
    self as chat, Chain, CoreEvent, EventSink, Feed, NewChat, NoReach, Post, RateLimited,
};
use axe_core::version;
use proptest::prelude::*;
use rusqlite::{params, Connection};

const T0: i64 = 1_900_000_000;
const BOTS: [&str; 3] = ["a", "b", "c"];
const WORDS: [&str; 5] = ["ping", "pong", "status", "done", "why"];
/// Readers: the owner (sees every chat), bot `a` and bot `c`.
const READERS: [&str; 3] = ["owner", "bot:a", "bot:c"];
/// The rig's chats, by index into [`Rig::chats`].
const AB: usize = 0;
const OA: usize = 1;
const OC: usize = 2;

#[derive(Debug, Clone)]
enum Action {
    /// The owner writes to its chat with `a` (0) or `c` (1).
    Owner { chat: usize, word: usize },
    /// Bot `BOTS[i]` answers every wake it has: the same text (an echo),
    /// or a new one.
    Echo { bot: usize, echo: bool },
    /// Bot `BOTS[i]` writes `n` messages to its first chat unprompted.
    Flood { bot: usize, n: usize, word: usize },
    /// A sender retries a post with the same idempotency key.
    Retry { bot: Option<usize> },
    /// The clock moves on, milliseconds.
    Advance(i64),
    /// Reader `i` subscribes (fresh, or after its last message: a resync
    /// that lost every event since its last one, as a `4000` close).
    Subscribe { reader: usize, fresh: bool },
    /// Reader `i` reads what it missed (the catch-up after subscribing).
    Start(usize),
    /// Reader `i` takes its next event.
    Step(usize),
    /// Someone opens a thread on the `pick`th message of chat `chat`
    /// (any chat, threads included), then writes in it.
    Thread {
        chat: usize,
        pick: usize,
        by_owner: bool,
    },
    /// Someone atomically posts a root message and starts a thread on chat `chat`
    /// (optionally retrying with the same idempotency key).
    StartThread {
        chat: usize,
        word: usize,
        by_owner: bool,
        retry: bool,
    },
    /// Bot `a` posts buttons to the owner; the owner presses one (maybe
    /// twice with one key), and tries a press on the bot-to-bot chat.
    Press { twice: bool },
    /// The owner tries to write to the bot-to-bot chat.
    OwnerOnB2b,
    /// Someone tries a group: a chat with two others, or a third member.
    Group { add: bool },
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        5 => (prop_oneof![4 => Just(0usize), 1 => Just(1usize)], 0..5usize)
            .prop_map(|(chat, word)| Action::Owner { chat, word }),
        10 => (0..3usize, any::<bool>()).prop_map(|(bot, echo)| Action::Echo { bot, echo }),
        1 => (0..3usize, 1..30usize, 0..5usize)
            .prop_map(|(bot, n, word)| Action::Flood { bot, n, word }),
        1 => proptest::option::of(0..3usize).prop_map(|bot| Action::Retry { bot }),
        3 => prop_oneof![8 => 1..3_000i64, 1 => 30_000..90_000i64, 1 => 600_000..2_000_000i64]
            .prop_map(Action::Advance),
        1 => (0..3usize, any::<bool>()).prop_map(|(reader, fresh)| Action::Subscribe { reader, fresh }),
        2 => (0..3usize).prop_map(Action::Start),
        4 => (0..3usize).prop_map(Action::Step),
        2 => (0..8usize, 0..50usize, any::<bool>())
            .prop_map(|(chat, pick, by_owner)| Action::Thread { chat, pick, by_owner }),
        2 => (0..8usize, 0..5usize, any::<bool>(), any::<bool>()).prop_map(
            |(chat, word, by_owner, retry)| Action::StartThread {
                chat,
                word,
                by_owner,
                retry,
            },
        ),
        1 => any::<bool>().prop_map(|twice| Action::Press { twice }),
        1 => Just(Action::OwnerOnB2b),
        1 => any::<bool>().prop_map(|add| Action::Group { add }),
    ]
}

/// Keeps every event for the rig to hand to the subscribed readers.
#[derive(Default)]
struct Sink(Mutex<Vec<CoreEvent>>);

impl EventSink for Sink {
    fn emit(&self, ev: CoreEvent) {
        self.0.lock().unwrap().push(ev);
    }
}

/// A stored message as the model keeps it.
#[derive(Debug, Clone)]
struct Msg {
    id: i64,
    chat: i64,
    sender: String,
    text: String,
    hops: i64,
    woke: Vec<String>,
    at: i64,
}

/// A live user-scoped reader.
struct Reader {
    who: &'static str,
    /// Its events since it subscribed; `None`: not subscribed.
    queue: Option<VecDeque<CoreEvent>>,
    /// Its cursor once started.
    feed: Option<Feed>,
    /// Where it first started, and every message id it got since.
    base: Option<i64>,
    got: Vec<i64>,
}

struct Rig {
    conn: Connection,
    sink: Sink,
    now_ms: i64,
    /// The bot-to-bot chat of a and b, the owner's chat with a, and with c
    /// ([`AB`], [`OA`], [`OC`]), then threads as they open.
    chats: Vec<i64>,
    /// Each chat's members.
    members: BTreeMap<i64, Vec<String>>,
    /// Each thread's root.
    roots: BTreeMap<i64, i64>,
    msgs: BTreeMap<i64, Msg>,
    readers: Vec<Reader>,
    /// Posts each bot made (ms), for the write rate.
    posts: BTreeMap<String, Vec<i64>>,
    keys: u64,
    _dir: tempfile::TempDir,
}

fn owner() -> iam::Ctx {
    iam::Ctx {
        principal: iam::OWNER.into(),
        ..iam::Ctx::default()
    }
}

fn is_forbidden(e: &anyhow::Error) -> bool {
    e.downcast_ref::<Forbidden>().is_some()
}

impl Rig {
    fn new() -> Rig {
        // Each case starts from a copy of one migrated database (opening a
        // fresh one runs every migration: most of a case's time).
        static TEMPLATE: std::sync::OnceLock<(tempfile::TempDir, std::path::PathBuf)> =
            std::sync::OnceLock::new();
        let (_, template) = TEMPLATE.get_or_init(|| {
            let d = tempfile::tempdir().unwrap();
            let p = d.path().join("template.db");
            let c = db::open(&p).unwrap();
            c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
            drop(c);
            (d, p)
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        std::fs::copy(template, &path).unwrap();
        let mut conn = db::open(&path).unwrap();
        // A throwaway database: no fsync per commit.
        conn.execute_batch("PRAGMA synchronous=OFF").unwrap();
        for n in BOTS {
            let nb: NewBot = serde_json::from_value(serde_json::json!({"name": n})).unwrap();
            bot::create(&mut conn, &Actor::new("human"), &nb, T0).unwrap();
        }
        conn.execute("DELETE FROM bot_wakes", []).unwrap();
        // a and b reach each other; c is owner-only.
        for (from, to) in [("a", "b"), ("b", "a")] {
            iam::grant(
                &conn,
                &owner(),
                &iam::By::system(),
                &format!("bot:{from}"),
                false,
                "bot.reach",
                &format!("bot:{to}"),
                None,
                T0,
            )
            .unwrap();
        }
        let sink = Sink::default();
        let new = |conn: &mut Connection, who: &str, with: &[&str]| {
            chat::create(
                conn,
                &sink,
                who,
                &NewChat {
                    title: None,
                    with: with.iter().map(|s| s.to_string()).collect(),
                    bot_wake: None,
                },
                T0,
            )
        };
        // The bot-to-bot chat, as `axe chat send b` from a opens it.
        let ab = chat::pair(&mut conn, &sink, "bot:a", "b", T0).unwrap();
        assert_eq!(ab.kind, chat::DIRECT);
        let oa = chat::pair(&mut conn, &sink, "owner", "a", T0).unwrap().id;
        let oc = new(&mut conn, "owner", &["bot:c"]).unwrap().id;
        // a may not open a chat with c (c is owner-only to other bots).
        let e = new(&mut conn, "bot:a", &["bot:c"]).unwrap_err();
        assert!(e.downcast_ref::<NoReach>().is_some(), "{e:#}");
        sink.0.lock().unwrap().clear();
        let mut members = BTreeMap::new();
        members.insert(ab.id, vec!["bot:a".to_string(), "bot:b".into()]);
        members.insert(oa, vec!["bot:a".to_string(), "owner".into()]);
        members.insert(oc, vec!["bot:c".to_string(), "owner".into()]);
        let rig = Rig {
            conn,
            sink,
            now_ms: T0 * 1000,
            chats: vec![ab.id, oa, oc],
            members,
            roots: BTreeMap::new(),
            msgs: BTreeMap::new(),
            readers: READERS
                .iter()
                .map(|who| Reader {
                    who,
                    queue: None,
                    feed: None,
                    base: None,
                    got: Vec::new(),
                })
                .collect(),
            posts: BTreeMap::new(),
            keys: 0,
            _dir: dir,
        };
        rig.check_chats();
        rig
    }

    /// The bot members of chat `chat`.
    fn bots_of(&self, chat: i64) -> Vec<String> {
        self.members[&chat]
            .iter()
            .filter(|m| m.starts_with("bot:"))
            .cloned()
            .collect()
    }

    fn sees(&self, who: &str, chat: i64) -> bool {
        who == "owner" || self.members[&chat].iter().any(|m| m == who)
    }

    /// Every chat as stored matches the model: two members, a bot-to-bot
    /// chat without the owner, threads off a direct chat; the owner has
    /// one direct chat per bot.
    fn check_chats(&self) {
        for c in chat::list(&self.conn, "owner", None, true).unwrap() {
            let mut ms: Vec<String> = c.members.iter().map(|m| m.principal.clone()).collect();
            ms.sort();
            assert_eq!(ms, self.members[&c.id], "members of chat {}", c.id);
            assert_eq!(ms.len(), 2, "chat {} is a group: {ms:?}", c.id);
            match c.kind.as_str() {
                chat::DIRECT => assert!(c.parent_chat_id.is_none()),
                chat::THREAD => {
                    let parent = c.parent_chat_id.unwrap();
                    assert_eq!(c.root_message_id, self.roots.get(&c.id).copied());
                    let p = chat::get(&self.conn, "owner", parent).unwrap();
                    assert_eq!(p.kind, chat::DIRECT, "a thread off a thread");
                }
                k => panic!("chat {} kind {k}", c.id),
            }
        }
        let direct_with = |b: &str| {
            chat::list(&self.conn, "owner", Some(b), false)
                .unwrap()
                .iter()
                .filter(|c| {
                    c.kind == chat::DIRECT && c.members.iter().any(|m| m.principal == "owner")
                })
                .count()
        };
        assert_eq!(direct_with("a"), 1);
        assert_eq!(direct_with("c"), 1);
        // The owner reads the bot-to-bot chat, and is not in it.
        let ab = chat::get(&self.conn, "owner", self.chats[AB]).unwrap();
        assert!(!ab.members.iter().any(|m| m.principal == "owner"));
        chat::read(&self.conn, "owner", ab.id, None, None, 5).unwrap();
    }

    /// Hands the committed events to the subscribed readers.
    fn fan_out(&mut self) {
        let evs = std::mem::take(&mut *self.sink.0.lock().unwrap());
        for r in &mut self.readers {
            if let Some(q) = r.queue.as_mut() {
                q.extend(evs.iter().cloned());
            }
        }
    }

    /// Stores a message the rig made in the model, then checks it.
    fn record(&mut self, who: &str, chat: i64, m: &chat::ChatMessage, text: &str) {
        let woke: Vec<String> = m.flags["woke"]
            .as_array()
            .map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect())
            .unwrap_or_default();
        self.msgs.insert(
            m.id,
            Msg {
                id: m.id,
                chat,
                sender: who.into(),
                text: text.into(),
                hops: m.hops,
                woke,
                at: self.now_ms,
            },
        );
        self.check_message(m.id);
    }

    fn post(
        &mut self,
        who: &str,
        chat: i64,
        text: &str,
        reply_to: Option<i64>,
        key: Option<String>,
    ) -> anyhow::Result<chat::ChatMessage> {
        self.post_in(who, chat, text, reply_to, key, Chain::Latest)
    }

    fn post_in(
        &mut self,
        who: &str,
        chat: i64,
        text: &str,
        reply_to: Option<i64>,
        key: Option<String>,
        chain: Chain,
    ) -> anyhow::Result<chat::ChatMessage> {
        let r = chat::post_from(
            &mut self.conn,
            &self.sink,
            who,
            chat,
            &Post {
                text: text.into(),
                reply_to,
                idempotency_key: key,
                client: "headless_cli".into(),
                ..Post::default()
            },
            self.now_ms,
            chain,
        );
        self.fan_out();
        let bot = who.starts_with("bot:");
        let recent = self.posts.get(who).map_or(0, |p| {
            p.iter().filter(|t| **t > self.now_ms - 60_000).count() as i64
        });
        match &r {
            Ok(m) if !self.msgs.contains_key(&m.id) => {
                assert!(
                    self.members[&chat].iter().any(|x| x == who),
                    "a non-member posted"
                );
                assert!(
                    !bot || recent < chat::BOT_RATE_PER_MINUTE,
                    "{who} over its rate"
                );
                if bot {
                    self.posts.entry(who.into()).or_default().push(self.now_ms);
                }
                let m = m.clone();
                self.record(who, chat, &m, text);
            }
            Ok(_) => {}
            Err(e) if is_forbidden(e) => {
                assert!(!self.members[&chat].iter().any(|x| x == who), "{e:#}");
            }
            Err(e) => {
                let rl = e
                    .downcast_ref::<RateLimited>()
                    .unwrap_or_else(|| panic!("only a rate refusal: {e:#}"));
                assert!(bot, "the owner is never limited");
                assert_eq!(recent, chat::BOT_RATE_PER_MINUTE, "refused below the rate");
                assert!((1..=60).contains(&rl.retry_after), "{rl:?}");
            }
        }
        r
    }

    /// The invariants of a message just posted.
    fn check_message(&self, id: i64) {
        let m = &self.msgs[&id];
        let woken: Vec<String> = self
            .conn
            .prepare(
                "SELECT 'bot:'||b.name FROM bot_wakes w JOIN bots b ON b.id=w.bot_id
                 WHERE w.chat_message_ref=?1 ORDER BY b.name",
            )
            .unwrap()
            .query_map([id], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let mut woke = m.woke.clone();
        woke.sort();
        assert_eq!(woken, woke, "flags.woke is what was queued: {m:?}");
        assert!(!woke.contains(&m.sender), "a bot woke itself: {m:?}");
        if m.sender == "owner" {
            // Never throttled, always a fresh chain, every bot woken.
            assert_eq!(m.hops, 0, "{m:?}");
            assert_eq!(
                woke,
                self.bots_of(m.chat),
                "owner message not delivered: {m:?}"
            );
            return;
        }
        if m.hops >= chat::MAX_HOPS {
            assert!(woke.is_empty(), "a capped message woke someone: {m:?}");
        }
        for w in &woke {
            // Only a and b reach each other.
            assert!(
                (m.sender == "bot:a" && w == "bot:b") || (m.sender == "bot:b" && w == "bot:a"),
                "{m:?}"
            );
        }
        let own: Vec<&Msg> = self
            .msgs
            .values()
            .filter(|x| x.chat == m.chat && x.sender == m.sender && x.id < m.id)
            .collect();
        let n = chat::REPEAT_MAX - 1;
        if own.len() >= n
            && own[own.len() - n..]
                .iter()
                .all(|x| chat::normalize(&x.text) == chat::normalize(&m.text))
        {
            assert!(woke.is_empty(), "a repeat woke someone: {m:?}");
        }
        // The pair caps hold over the window ending at this message.
        for w in &woke {
            let pair = |x: &&Msg| {
                x.chat == m.chat
                    && ((x.sender == m.sender && x.woke.contains(w))
                        || (&x.sender == w && x.woke.contains(&m.sender)))
            };
            let within = |ms: i64| {
                self.msgs
                    .values()
                    .filter(pair)
                    .filter(|x| x.at > m.at - ms && x.id <= m.id)
                    .count() as i64
            };
            assert!(
                within(60_000) <= chat::PAIR_WINDOW_MAX,
                "pair minute: {m:?}"
            );
            assert!(within(3_600_000) <= chat::PAIR_HOUR_MAX, "pair hour: {m:?}");
        }
    }

    /// Bot `name`'s undelivered wakes: (wake, target_chat, message, is_thread_root), taken.
    fn take_wakes(&mut self, name: &str) -> Vec<(i64, i64, i64, bool)> {
        let w: Vec<(i64, i64, i64, bool)> = self
            .conn
            .prepare(
                "SELECT w.id, COALESCE(c.chat_id, m.chat_id), m.id,
                        CASE WHEN c.chat_id IS NOT NULL AND c.chat_id<>m.chat_id THEN 1 ELSE 0 END
                 FROM bot_wakes w
                 JOIN bots b ON b.id=w.bot_id
                 LEFT JOIN bot_contexts c ON c.id=w.context_id
                 JOIN chat_messages m ON m.id=w.chat_message_ref
                 WHERE b.name=?1 AND w.run_id IS NULL ORDER BY w.id",
            )
            .unwrap()
            .query_map([name], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for (id, _, _, _) in &w {
            self.conn
                .execute("DELETE FROM bot_wakes WHERE id=?1", [id])
                .unwrap();
        }
        w
    }

    /// Bot `BOTS[bot]` answers its wakes, one reply per chat to the newest.
    /// Returns how many it answered.
    fn echo(&mut self, bot: usize, echo: bool) -> usize {
        let name = BOTS[bot];
        let mut last: BTreeMap<i64, (i64, bool)> = BTreeMap::new();
        for (_, chat, msg, is_root) in self.take_wakes(name) {
            last.insert(chat, (msg, is_root));
        }
        for (&chat, &(msg, is_root)) in &last {
            let text = if echo {
                self.msgs
                    .get(&msg)
                    .map_or_else(|| "pressed".to_string(), |m| m.text.clone())
            } else {
                format!("{name} on {msg} {}", msg % 7)
            };
            let reply_to = if is_root { None } else { Some(msg) };
            let _ = self.post(&format!("bot:{name}"), chat, &text, reply_to, None);
        }
        last.len()
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Owner { chat, word } => {
                let chat = self.chats[if chat == 0 { OA } else { OC }];
                self.post("owner", chat, WORDS[word], None, None).unwrap();
            }
            Action::Echo { bot, echo } => {
                self.echo(bot, echo);
            }
            Action::Flood { bot, n, word } => {
                let who = format!("bot:{}", BOTS[bot]);
                let chat = if bot == 2 {
                    self.chats[OC]
                } else {
                    self.chats[AB]
                };
                for _ in 0..n {
                    let _ = self.post_in(&who, chat, WORDS[word], None, None, Chain::Fresh);
                    self.now_ms += 100;
                }
            }
            Action::Retry { bot } => {
                let (who, chat) = match bot {
                    None => ("owner".to_string(), self.chats[OA]),
                    Some(2) => ("bot:c".to_string(), self.chats[OC]),
                    Some(b) => (format!("bot:{}", BOTS[b]), self.chats[AB]),
                };
                self.keys += 1;
                let key = format!("k{}", self.keys);
                let before = self.msgs.len();
                if let Ok(first) = self.post(&who, chat, "retry me", None, Some(key.clone())) {
                    let again = self
                        .post(&who, chat, "retry me", None, Some(key))
                        .expect("a retry of a stored post is answered");
                    assert_eq!(again.id, first.id);
                    assert_eq!(self.msgs.len(), before + 1, "a retry posted again");
                }
            }
            Action::Advance(ms) => self.now_ms += ms,
            Action::Subscribe { reader, fresh } => {
                let r = &mut self.readers[reader];
                if fresh {
                    // A new client: drops what it had.
                    r.base = None;
                    r.got.clear();
                }
                // Every event since the last one it took is lost.
                r.queue = Some(VecDeque::new());
                r.feed = None;
            }
            Action::Start(reader) => self.start(reader),
            Action::Step(reader) => self.step(reader),
            Action::Thread {
                chat,
                pick,
                by_owner,
            } => self.thread(chat, pick, by_owner),
            Action::StartThread {
                chat,
                word,
                by_owner,
                retry,
            } => self.start_thread(chat, word, by_owner, retry),
            Action::Press { twice } => self.press(twice),
            Action::OwnerOnB2b => {
                let ab = self.chats[AB];
                let e = self
                    .post("owner", ab, "hello bots", None, None)
                    .unwrap_err();
                assert!(is_forbidden(&e), "{e:#}");
                assert!(!chat::read(&self.conn, "owner", ab, None, None, 500)
                    .unwrap()
                    .iter()
                    .any(|m| m.sender == "owner"));
            }
            Action::Group { add } => {
                let e = if add {
                    chat::add_member(
                        &mut self.conn,
                        &self.sink,
                        "owner",
                        self.chats[OA],
                        "bot:c",
                        T0,
                    )
                    .unwrap_err()
                } else {
                    chat::create(
                        &mut self.conn,
                        &self.sink,
                        "owner",
                        &NewChat {
                            with: vec!["bot:a".into(), "bot:c".into()],
                            ..NewChat::default()
                        },
                        T0,
                    )
                    .unwrap_err()
                };
                assert!(e.to_string().contains(chat::GROUPS_DISABLED), "{e:#}");
                assert!(!is_forbidden(&e), "a group is a 400: {e:#}");
                self.fan_out();
            }
        }
        if matches!(
            a,
            Action::Thread { .. } | Action::Group { .. } | Action::OwnerOnB2b
        ) {
            self.check_chats();
        }
    }

    /// Opens (or reopens) a thread on the `pick`th message of chat
    /// `chats[chat % n]`, as the owner or as a bot member of it, then has
    /// a member write in it.
    fn thread(&mut self, chat: usize, pick: usize, by_owner: bool) {
        let c = self.chats[chat % self.chats.len()];
        let ids: Vec<i64> = self
            .msgs
            .values()
            .filter(|m| m.chat == c)
            .map(|m| m.id)
            .collect();
        if ids.is_empty() {
            return;
        }
        let root = ids[pick % ids.len()];
        let who = if by_owner {
            "owner".to_string()
        } else {
            self.bots_of(c)[0].clone()
        };
        let existing = self
            .roots
            .iter()
            .find(|(_, r)| **r == root)
            .map(|(t, _)| *t);
        let r = chat::thread(&mut self.conn, &self.sink, &who, c, root, T0);
        self.fan_out();
        if self.roots.contains_key(&c) {
            // One layer: always a 400, never a 403 or a thread.
            let e = r.unwrap_err();
            assert!(!is_forbidden(&e), "{e:#}");
            assert!(e.to_string().contains("one layer"), "{e:#}");
            return;
        }
        let member = self.members[&c].contains(&who);
        let thread = match (r, existing) {
            (Ok((t, new)), Some(id)) => {
                assert!(!new);
                assert_eq!(t.id, id, "a second thread on one message");
                id
            }
            (Ok((t, new)), None) => {
                assert!(new && member, "{who} opened a thread on chat {c}");
                assert_eq!(t.kind, chat::THREAD);
                assert_eq!(t.parent_chat_id, Some(c));
                self.members.insert(t.id, self.members[&c].clone());
                self.roots.insert(t.id, root);
                self.chats.push(t.id);
                // The parent's read shows it.
                let m = chat::message(&self.conn, "owner", c, root).unwrap();
                assert_eq!(m.thread.unwrap().chat_id, t.id);
                t.id
            }
            (Err(e), None) => {
                assert!(!member && is_forbidden(&e), "{e:#}");
                return;
            }
            (Err(e), Some(_)) => panic!("an existing thread refused to {who}: {e:#}"),
        };
        let writer = self.members[&thread]
            .iter()
            .find(|m| **m == who)
            .or_else(|| self.members[&thread].first())
            .unwrap()
            .clone();
        let _ = self.post(&writer, thread, &format!("in thread {thread}"), None, None);
    }

    /// Atomically posts a root message and opens its thread on `chats[chat % n]`,
    /// asserting one-layer enforcement, zero parent-context wakes, durable thread
    /// wake, and idempotency on retry.
    fn start_thread(&mut self, chat: usize, word: usize, by_owner: bool, retry: bool) {
        let c = self.chats[chat % self.chats.len()];
        let who = if by_owner {
            "owner".to_string()
        } else {
            self.bots_of(c)[0].clone()
        };
        let key = format!("st-{}-{}-{c}-{word}", self.now_ms, self.msgs.len());
        let text = WORDS[word];
        let p = Post {
            text: text.into(),
            idempotency_key: Some(key.clone()),
            client: "axe_desktop_app".into(),
            ..Post::default()
        };
        let parent_wakes_before: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM bot_wakes w
                 JOIN bot_contexts ctx ON ctx.id=w.context_id
                 WHERE ctx.chat_id=?1",
                [c],
                |r| r.get(0),
            )
            .unwrap();
        let r = chat::post_and_thread(&mut self.conn, &self.sink, &who, c, &p, None, self.now_ms);
        self.fan_out();
        if self.roots.contains_key(&c) {
            let e = r.unwrap_err();
            assert!(!is_forbidden(&e), "{e:#}");
            assert!(e.to_string().contains("one layer"), "{e:#}");
            return;
        }
        let member = self.members[&c].contains(&who);
        match r {
            Ok((started, new)) => {
                assert!(new && member, "{who} started a thread on chat {c}");
                assert_eq!(started.message.chat_id, c);
                assert_eq!(started.thread.kind, chat::THREAD);
                assert_eq!(started.thread.parent_chat_id, Some(c));
                assert_eq!(started.thread.root_message_id, Some(started.message.id));
                if who.starts_with("bot:") {
                    self.posts.entry(who.clone()).or_default().push(self.now_ms);
                }
                self.members
                    .insert(started.thread.id, self.members[&c].clone());
                self.roots.insert(started.thread.id, started.message.id);
                self.chats.push(started.thread.id);
                self.record(&who, c, &started.message, text);
                // Zero new wakes in the parent chat context.
                let parent_wakes_after: i64 = self
                    .conn
                    .query_row(
                        "SELECT COUNT(*) FROM bot_wakes w
                         JOIN bot_contexts ctx ON ctx.id=w.context_id
                         WHERE ctx.chat_id=?1",
                        [c],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    parent_wakes_before, parent_wakes_after,
                    "post_and_thread must never wake the parent chat context"
                );
                // Every wake created for this root message MUST belong to the thread context.
                let wake_chats: Vec<i64> = self
                    .conn
                    .prepare(
                        "SELECT ctx.chat_id FROM bot_wakes w
                         JOIN bot_contexts ctx ON ctx.id=w.context_id
                         WHERE w.chat_message_ref=?1",
                    )
                    .unwrap()
                    .query_map([started.message.id], |r| r.get(0))
                    .unwrap()
                    .collect::<rusqlite::Result<_>>()
                    .unwrap();
                for wc in &wake_chats {
                    assert_eq!(
                        *wc, started.thread.id,
                        "wake landed in chat {wc} instead of thread {}",
                        started.thread.id
                    );
                }
                if retry {
                    let (again, new2) = chat::post_and_thread(
                        &mut self.conn,
                        &self.sink,
                        &who,
                        c,
                        &p,
                        Some("Should Not Overwrite"),
                        self.now_ms,
                    )
                    .unwrap();
                    self.fan_out();
                    assert!(!new2);
                    assert_eq!(again.message.id, started.message.id);
                    assert_eq!(again.thread.id, started.thread.id);
                    assert_eq!(again.thread.title, started.thread.title);
                }
            }
            Err(e) if is_forbidden(&e) => {
                assert!(!member, "{e:#}");
            }
            Err(e) => {
                let _rl = e
                    .downcast_ref::<RateLimited>()
                    .unwrap_or_else(|| panic!("unexpected start_thread error: {e:#}"));
                assert!(who.starts_with("bot:"));
            }
        }
    }

    /// Bot a posts buttons to the owner; the owner presses one.
    fn press(&mut self, twice: bool) {
        let oa = self.chats[OA];
        let Ok(m) = chat::post(
            &mut self.conn,
            &self.sink,
            "bot:a",
            oa,
            &Post {
                text: "approve?".into(),
                buttons: vec![("Yes".into(), "yes".into()), ("No".into(), "no".into())],
                client: "headless_cli".into(),
                ..Post::default()
            },
            self.now_ms,
        ) else {
            self.fan_out();
            return;
        };
        self.fan_out();
        self.posts
            .entry("bot:a".into())
            .or_default()
            .push(self.now_ms);
        self.record("bot:a", oa, &m, "approve?");
        // A button the message does not have: a 400.
        let e = chat::press(
            &mut self.conn,
            &self.sink,
            "owner",
            oa,
            m.id,
            "maybe",
            "axe_desktop_app",
            "",
            None,
            self.now_ms,
            Chain::Latest,
        )
        .unwrap_err();
        assert!(
            !is_forbidden(&e) && e.to_string().contains("no button"),
            "{e:#}"
        );
        self.keys += 1;
        let key = Some(format!("p{}", self.keys));
        let mut first = None;
        for _ in 0..if twice { 2 } else { 1 } {
            let p = chat::press(
                &mut self.conn,
                &self.sink,
                "owner",
                oa,
                m.id,
                "yes",
                "axe_desktop_app",
                "",
                key.clone(),
                self.now_ms,
                Chain::Latest,
            )
            .unwrap();
            self.fan_out();
            assert_eq!(p.kind, "button");
            assert_eq!(p.reply_to, Some(m.id));
            assert_eq!(p.flags["press"]["data"], "yes");
            assert_eq!(p.flags["press"]["label"], "Yes");
            match first {
                None => {
                    first = Some(p.id);
                    self.record("owner", oa, &p, "yes");
                }
                Some(id) => assert_eq!(p.id, id, "a retried press stored twice"),
            }
        }
        // The owner may not press in the bot-to-bot chat.
        if let Some(x) = self.msgs.values().find(|x| x.chat == self.chats[AB]) {
            let e = chat::press(
                &mut self.conn,
                &self.sink,
                "owner",
                self.chats[AB],
                x.id,
                "yes",
                "axe_desktop_app",
                "",
                None,
                self.now_ms,
                Chain::Latest,
            )
            .unwrap_err();
            assert!(is_forbidden(&e), "{e:#}");
        }
    }

    /// The catch-up of a subscribed reader: from its last message, or for
    /// a fresh one from a cursor somewhere in the history (or none).
    fn start(&mut self, i: usize) {
        let who = self.readers[i].who;
        let ids: Vec<i64> = self
            .msgs
            .values()
            .filter(|m| self.sees(who, m.chat))
            .map(|m| m.id)
            .collect();
        let r = &mut self.readers[i];
        if r.queue.is_none() || r.feed.is_some() {
            return;
        }
        let after = match (r.got.last(), r.base) {
            (Some(&last), _) => Some(last),
            (None, Some(b)) => Some(b),
            // A fresh client: from the middle, from the start, or live.
            (None, None) => match ids.len() % 3 {
                0 => None,
                1 => Some(0),
                _ => Some(ids[ids.len() / 2]),
            },
        };
        let mut f = Feed::start(&self.conn, r.who, after).unwrap();
        if r.base.is_none() {
            r.base = Some(f.last());
        }
        Self::pull_all(&self.conn, r, &mut f);
        r.feed = Some(f);
        self.check_reader(i);
    }

    fn pull_all(conn: &Connection, r: &mut Reader, f: &mut Feed) {
        loop {
            let page = f.pull(conn).unwrap();
            for v in &page {
                assert_eq!(v["type"], "message");
                assert_eq!(v["chat_id"], v["message"]["chat_id"], "{v}");
                r.got.push(v["message"]["id"].as_i64().unwrap());
            }
            if (page.len() as i64) < chat::READ_CAP {
                break;
            }
        }
    }

    fn step(&mut self, i: usize) {
        let r = &mut self.readers[i];
        let (Some(q), Some(mut f)) = (r.queue.as_mut(), r.feed.take()) else {
            return;
        };
        let Some(ev) = q.pop_front() else {
            r.feed = Some(f);
            return;
        };
        let mut frames = Vec::new();
        if f.wants_pull(&ev) {
            Self::pull_all(&self.conn, r, &mut f);
        } else {
            frames = f.on(&self.conn, &ev).unwrap();
        }
        r.feed = Some(f);
        let who = r.who;
        for v in frames {
            let c = v["chat_id"].as_i64().expect("every frame names its chat");
            if v["type"] == "chat_removed" {
                continue;
            }
            assert!(self.sees(who, c), "{who} got a frame of chat {c}: {v}");
            if self.roots.contains_key(&c) {
                assert!(
                    v["parent_chat_id"].is_i64() || v["type"] == "thread_created",
                    "{v}"
                );
            }
        }
        self.check_reader(i);
    }

    fn check_reader(&self, i: usize) {
        let r = &self.readers[i];
        assert!(
            r.got.windows(2).all(|w| w[0] < w[1]),
            "{} got messages out of order or twice: {:?}",
            r.who,
            r.got
        );
        for id in &r.got {
            let c = self.msgs[id].chat;
            assert!(
                self.sees(r.who, c),
                "{} got message {id} of chat {c}",
                r.who
            );
        }
    }

    /// Every reader takes its events; then each has every visible message
    /// after its base. Then echo bots answer every wake until none is left,
    /// which happens within a bounded number of rounds.
    fn drain(&mut self) {
        self.check_chats();
        for i in 0..self.readers.len() {
            self.start(i);
            while self.readers[i]
                .queue
                .as_ref()
                .is_some_and(|q| !q.is_empty())
            {
                self.step(i);
            }
            let r = &self.readers[i];
            if let (Some(base), Some(_)) = (r.base, &r.feed) {
                let want: Vec<i64> = self
                    .msgs
                    .values()
                    .filter(|m| self.sees(r.who, m.chat) && m.id > base)
                    .map(|m| m.id)
                    .collect();
                assert_eq!(r.got, want, "{} has gaps or extras", r.who);
            }
        }
        // Termination: past the rate limit's minute, echo bots answering
        // everything run out of wakes within the hop cap (two bots, one
        // reply per chat each round: every round deepens the chain).
        self.now_ms += 61_000;
        let mut rounds = 0;
        loop {
            let mut answered = 0;
            for b in 0..BOTS.len() {
                answered += self.echo(b, false);
            }
            if answered == 0 {
                break;
            }
            rounds += 1;
            assert!(
                rounds <= chat::MAX_HOPS as usize + 1,
                "bot replies did not stop: {rounds} rounds"
            );
            self.now_ms += 500;
        }
    }
}

fn run(actions: &[Action]) {
    let mut rig = Rig::new();
    for a in actions {
        rig.apply(a);
    }
    rig.drain();
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1000)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn the_chat_model_and_user_feed_keep_their_invariants(
        actions in proptest::collection::vec(action(), 1..100),
    ) {
        run(&actions);
    }

    /// Protocol 2: a client's header names its level (missing is 0, junk is
    /// no level); a client below `min_protocol` gets the 426 body naming
    /// both; the version a server publishes carries every capability and
    /// its blob limit, which a client reads back from `capabilities[]`.
    #[test]
    fn the_protocol_handshake_keeps_its_invariants(
        header in proptest::option::of(prop_oneof![
            (0u32..6).prop_map(|n| n.to_string()),
            (0u32..6).prop_map(|n| format!(" {n} ")),
            Just(String::new()),
            "[a-z-]{1,4}",
        ]),
        min in 0u32..4,
        max_blob in 1u64..(1 << 34),
    ) {
        let level = version::client_protocol(header.as_deref());
        match header.as_deref().map(str::trim) {
            None | Some("") => prop_assert_eq!(level, Some(0)),
            Some(h) => prop_assert_eq!(level, h.parse().ok()),
        }
        if let Some(l) = level.filter(|l| *l < min) {
            let body = version::UpgradeRequired { client: l, min_protocol: min }.body();
            prop_assert_eq!(&body["code"], "upgrade_required");
            prop_assert_eq!(body["client_protocol"].as_u64(), Some(u64::from(l)));
            prop_assert_eq!(body["min_protocol"].as_u64(), Some(u64::from(min)));
            prop_assert_eq!(body["protocol"].as_u64(), Some(u64::from(version::PROTOCOL)));
        }
        let v = version::server_version(min, max_blob);
        prop_assert_eq!(v.protocol, version::PROTOCOL);
        prop_assert_eq!(version::PROTOCOL, 4);
        prop_assert_eq!(v.min_protocol, min);
        prop_assert_eq!(v.min_node_protocol, min.max(version::MIN_NODE_PROTOCOL));
        for c in version::CAPABILITIES {
            prop_assert!(v.capabilities.iter().any(|x| x == c), "{c} missing");
        }
        let blob: Vec<u64> = v
            .capabilities
            .iter()
            .filter_map(|c| c.strip_prefix("max_blob_bytes:")?.parse().ok())
            .collect();
        prop_assert_eq!(blob, vec![max_blob]);
        prop_assert_eq!(v.max_blob_bytes, Some(max_blob));
        // Over the wire and back, as a client reads it.
        let back: version::Version =
            serde_json::from_value(serde_json::to_value(&v).unwrap()).unwrap();
        prop_assert_eq!(back, v);
    }
}

/// The guard's layers fire where the model says, in one scripted run on the
/// bot-to-bot chat: the pair cooldown at the 11th wake in a minute, the
/// owner still waking a in its own chat during it, the hourly budget at the
/// 31st, a third identical message waking no one, and the 61st bot message
/// in a minute refused.
#[test]
fn each_guard_layer_fires_at_its_limit() {
    let mut rig = Rig::new();
    let ab = rig.chats[AB];
    let flags = |rig: &Rig, id: i64| -> serde_json::Value {
        let s: String = rig
            .conn
            .query_row(
                "SELECT flags FROM chat_messages WHERE id=?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        serde_json::from_str(&s).unwrap()
    };
    // Each round a starts a chain (as a task run would: `Chain::Fresh`),
    // waking b. Ten pair wakes in the minute, then cooldown.
    let mut last = 0;
    for i in 0..11 {
        let m = rig
            .post_in(
                "bot:a",
                ab,
                &format!("a {}", "x".repeat(i + 1)),
                None,
                None,
                Chain::Fresh,
            )
            .unwrap();
        rig.take_wakes("b");
        last = m.id;
        rig.now_ms += 1000;
    }
    let f = flags(&rig, last);
    assert_eq!(f["throttled"], "pair_cooldown", "{f}");
    assert_eq!(f["suppressed"], serde_json::json!(["bot:b"]));
    // The owner still wakes a, in its own chat.
    let o = rig
        .post("owner", rig.chats[OA], "still there?", None, None)
        .unwrap();
    assert_eq!(flags(&rig, o.id)["woke"], serde_json::json!(["bot:a"]));
    rig.take_wakes("a");
    // A minute later the window has room again; the hour fills at 30.
    let mut throttled = Vec::new();
    for i in 0..35 {
        rig.now_ms += 7_000;
        let m = rig
            .post_in(
                "bot:b",
                ab,
                &format!("b {}", "y".repeat(i + 1)),
                None,
                None,
                Chain::Fresh,
            )
            .unwrap();
        rig.take_wakes("a");
        rig.take_wakes("b");
        throttled.push(flags(&rig, m.id)["throttled"].clone());
    }
    // 10 in the first minute, then one every 7 s: the 31st in the hour is
    // over budget (and the hour is not over yet).
    assert!(
        throttled.contains(&serde_json::json!("pair_budget")),
        "{throttled:?}"
    );
    let woke = throttled.iter().filter(|t| t.is_null()).count();
    assert_eq!(woke + 10, chat::PAIR_HOUR_MAX as usize, "{throttled:?}");
    // Repetition: a's third identical message (digits aside) wakes no one.
    rig.now_ms += 3_600_000;
    for i in 0..3 {
        let m = rig
            .post_in(
                "bot:a",
                ab,
                &format!("Same thing {i}"),
                None,
                None,
                Chain::Fresh,
            )
            .unwrap();
        let f = flags(&rig, m.id);
        if i < 2 {
            assert_eq!(f["woke"], serde_json::json!(["bot:b"]), "{f}");
        } else {
            assert_eq!(f["throttled"], "repetition", "{f}");
        }
        rig.take_wakes("a");
        rig.take_wakes("b");
    }
    // The write rate: 60 a minute, then a 429 with a retry time.
    rig.now_ms += 61_000;
    let d = rig.chats[OC];
    for i in 0..chat::BOT_RATE_PER_MINUTE {
        rig.post("bot:c", d, &format!("n{i}"), None, None).unwrap();
    }
    let e = rig.post("bot:c", d, "one more", None, None).unwrap_err();
    let rl = e.downcast_ref::<RateLimited>().unwrap();
    assert_eq!(rl.retry_after, 60);
    // The owner has no limit.
    for _ in 0..70 {
        rig.post("owner", d, "owner", None, None).unwrap();
    }
}
