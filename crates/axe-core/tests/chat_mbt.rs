//! Model-based test of the `axe_chat` bot-to-bot loop guard and the live
//! cursor (store doc harvis/docs/decisions/axe-chat-channel.md §4.3, §7.3,
//! §12 Tier 2, P5): random sequences of owner messages, echo-bot replies,
//! bot floods, idempotent retries, clock moves and live readers that
//! subscribe, catch up, take events and reconnect, run against the real
//! SQLite implementation (`messaging.rs`) beside a small reference model.
//! Every step checks the invariants:
//!
//! - an owner message is never limited or throttled: it has `hops = 0` and
//!   wakes every bot member of its chat, even while their pair cools down;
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
//! - a live reader (`Follow`) subscribed before its catch-up sees each
//!   message of its chat after its cursor exactly once, in strict id order:
//!   at the end, what it got is every message after where it first started.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 1000).
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;

use axe_core::bot::{self, NewBot};
use axe_core::db::{self, Actor};
use axe_core::iam;
use axe_core::messaging::{
    self as chat, CoreEvent, EventSink, Follow, NewChat, NoReach, Post, RateLimited,
};
use proptest::prelude::*;
use rusqlite::{params, Connection};

const T0: i64 = 1_900_000_000;
const BOTS: [&str; 3] = ["a", "b", "c"];
const WORDS: [&str; 5] = ["ping", "pong", "status", "done", "why"];
/// Readers: the owner and bot `a`, both on the group.
const READERS: [&str; 2] = ["owner", "bot:a"];

#[derive(Debug, Clone)]
enum Action {
    /// The owner writes to chat `CHATS[i]`.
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
    /// Reader `i` subscribes (fresh, or after its last message: a resync).
    Subscribe { reader: usize, fresh: bool },
    /// Reader `i` reads what it missed (the catch-up after subscribing).
    Start(usize),
    /// Reader `i` takes its next event.
    Step(usize),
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
        1 => (0..2usize, any::<bool>()).prop_map(|(reader, fresh)| Action::Subscribe { reader, fresh }),
        2 => (0..2usize).prop_map(Action::Start),
        4 => (0..2usize).prop_map(Action::Step),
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

/// A live reader of the group.
struct Reader {
    who: &'static str,
    /// Its events since it subscribed; `None`: not subscribed.
    queue: Option<VecDeque<CoreEvent>>,
    /// Its cursor once started.
    follow: Option<Follow>,
    /// Where it first started, and every message id it got since.
    base: Option<i64>,
    got: Vec<i64>,
}

struct Rig {
    conn: Connection,
    sink: Sink,
    now_ms: i64,
    /// The group (owner, a, b) and c's direct chat.
    chats: [i64; 2],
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
        let mut new = |with: &[&str]| {
            chat::create(
                &mut conn,
                &sink,
                "owner",
                &NewChat {
                    title: None,
                    with: with.iter().map(|s| s.to_string()).collect(),
                    bot_wake: Some("all".into()),
                },
                T0,
            )
        };
        let group = new(&["bot:a", "bot:b"]).unwrap().id;
        let direct = new(&["bot:c"]).unwrap().id;
        // c may join neither a group with a and b nor be pulled in by them.
        let e = new(&["bot:a", "bot:c"]).unwrap_err();
        assert!(e.downcast_ref::<NoReach>().is_some(), "{e:#}");
        let e = chat::add_member(&mut conn, &sink, "owner", group, "bot:c", T0).unwrap_err();
        let n = e
            .downcast_ref::<NoReach>()
            .expect("structured reach denial");
        assert!(n.resource == "bot:c" || n.principal == "bot:c", "{n:?}");
        sink.0.lock().unwrap().clear();
        Rig {
            conn,
            sink,
            now_ms: T0 * 1000,
            chats: [group, direct],
            msgs: BTreeMap::new(),
            readers: READERS
                .iter()
                .map(|who| Reader {
                    who,
                    queue: None,
                    follow: None,
                    base: None,
                    got: Vec::new(),
                })
                .collect(),
            posts: BTreeMap::new(),
            keys: 0,
            _dir: dir,
        }
    }

    /// The bot members of chat `chat`.
    fn bots_of(&self, chat: i64) -> Vec<String> {
        if chat == self.chats[0] {
            vec!["bot:a".into(), "bot:b".into()]
        } else {
            vec!["bot:c".into()]
        }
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

    fn post(
        &mut self,
        who: &str,
        chat: i64,
        text: &str,
        reply_to: Option<i64>,
        key: Option<String>,
    ) -> anyhow::Result<chat::ChatMessage> {
        let r = chat::post(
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
        );
        self.fan_out();
        let bot = who.starts_with("bot:");
        let recent = self.posts.get(who).map_or(0, |p| {
            p.iter().filter(|t| **t > self.now_ms - 60_000).count() as i64
        });
        match &r {
            Ok(m) if !self.msgs.contains_key(&m.id) => {
                assert!(
                    !bot || recent < chat::BOT_RATE_PER_MINUTE,
                    "{who} over its rate"
                );
                if bot {
                    self.posts.entry(who.into()).or_default().push(self.now_ms);
                }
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
            Ok(_) => {}
            Err(e) => {
                let rl = e
                    .downcast_ref::<RateLimited>()
                    .expect("only a rate refusal");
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

    /// Bot `name`'s undelivered wakes: (wake, chat, message), taken.
    fn take_wakes(&mut self, name: &str) -> Vec<(i64, i64, i64)> {
        let w: Vec<(i64, i64, i64)> = self
            .conn
            .prepare(
                "SELECT w.id, m.chat_id, m.id FROM bot_wakes w JOIN bots b ON b.id=w.bot_id
                 JOIN chat_messages m ON m.id=w.chat_message_ref
                 WHERE b.name=?1 AND w.run_id IS NULL ORDER BY w.id",
            )
            .unwrap()
            .query_map([name], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for (id, _, _) in &w {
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
        let mut last: BTreeMap<i64, i64> = BTreeMap::new();
        for (_, chat, msg) in self.take_wakes(name) {
            last.insert(chat, msg);
        }
        for (&chat, &msg) in &last {
            let text = if echo {
                self.msgs[&msg].text.clone()
            } else {
                format!("{name} on {} {}", self.msgs[&msg].text, msg % 7)
            };
            let _ = self.post(&format!("bot:{name}"), chat, &text, Some(msg), None);
        }
        last.len()
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Owner { chat, word } => {
                let chat = self.chats[chat];
                self.post("owner", chat, WORDS[word], None, None).unwrap();
            }
            Action::Echo { bot, echo } => {
                self.echo(bot, echo);
            }
            Action::Flood { bot, n, word } => {
                let who = format!("bot:{}", BOTS[bot]);
                let chat = if bot == 2 {
                    self.chats[1]
                } else {
                    self.chats[0]
                };
                for _ in 0..n {
                    let _ = self.post(&who, chat, WORDS[word], None, None);
                    self.now_ms += 100;
                }
            }
            Action::Retry { bot } => {
                let (who, chat) = match bot {
                    None => ("owner".to_string(), self.chats[0]),
                    Some(2) => ("bot:c".to_string(), self.chats[1]),
                    Some(b) => (format!("bot:{}", BOTS[b]), self.chats[0]),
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
                r.queue = Some(VecDeque::new());
                r.follow = None;
            }
            Action::Start(reader) => self.start(reader),
            Action::Step(reader) => self.step(reader),
        }
    }

    /// The catch-up of a subscribed reader: from its last message, or for
    /// a fresh one from a cursor somewhere in the history (or none).
    fn start(&mut self, i: usize) {
        let group = self.chats[0];
        let ids: Vec<i64> = self
            .msgs
            .values()
            .filter(|m| m.chat == group)
            .map(|m| m.id)
            .collect();
        let r = &mut self.readers[i];
        if r.queue.is_none() || r.follow.is_some() {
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
        let mut f = Follow::start(&self.conn, r.who, group, after).unwrap();
        if r.base.is_none() {
            r.base = Some(f.last());
        }
        loop {
            let page = f.pull(&self.conn).unwrap();
            r.got.extend(page.iter().map(|m| m.id));
            if (page.len() as i64) < chat::READ_CAP {
                break;
            }
        }
        r.follow = Some(f);
        Self::check_reader(r);
    }

    fn step(&mut self, i: usize) {
        let r = &mut self.readers[i];
        let (Some(q), Some(f)) = (r.queue.as_mut(), r.follow.as_mut()) else {
            return;
        };
        let Some(ev) = q.pop_front() else { return };
        if f.wants_pull(&ev) {
            loop {
                let page = f.pull(&self.conn).unwrap();
                r.got.extend(page.iter().map(|m| m.id));
                if (page.len() as i64) < chat::READ_CAP {
                    break;
                }
            }
        } else {
            f.on(&self.conn, &ev).unwrap();
        }
        Self::check_reader(r);
    }

    fn check_reader(r: &Reader) {
        assert!(
            r.got.windows(2).all(|w| w[0] < w[1]),
            "{} got messages out of order or twice: {:?}",
            r.who,
            r.got
        );
    }

    /// Every reader takes its events; then each has every group message
    /// after its base. Then echo bots answer every wake until none is left,
    /// which happens within a bounded number of rounds.
    fn drain(&mut self) {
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
            if let (Some(base), Some(_)) = (r.base, &r.follow) {
                let want: Vec<i64> = self
                    .msgs
                    .values()
                    .filter(|m| m.chat == self.chats[0] && m.id > base)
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
    fn the_loop_guard_and_live_cursor_keep_their_invariants(
        actions in proptest::collection::vec(action(), 1..100),
    ) {
        run(&actions);
    }
}

/// The guard's layers fire where the model says, in one scripted run: the
/// pair cooldown at the 11th wake in a minute, the owner still waking both
/// bots during it, the hourly budget at the 31st, a third identical
/// message waking no one, and the 61st bot message in a minute refused.
#[test]
fn each_guard_layer_fires_at_its_limit() {
    let mut rig = Rig::new();
    let g = rig.chats[0];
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
    // Each round: the owner starts a chain, a answers (waking b). Ten
    // pair wakes in the minute, then cooldown.
    let mut last = 0;
    for i in 0..11 {
        rig.post("owner", g, &format!("go {}", WORDS[i % 5]), None, None)
            .unwrap();
        rig.take_wakes("b");
        let m = rig
            .post("bot:a", g, &format!("a {}", "x".repeat(i + 1)), None, None)
            .unwrap();
        rig.take_wakes("a");
        last = m.id;
        rig.now_ms += 1000;
    }
    let f = flags(&rig, last);
    assert_eq!(f["throttled"], "pair_cooldown", "{f}");
    assert_eq!(f["suppressed"], serde_json::json!(["bot:b"]));
    // The owner still wakes both.
    let o = rig.post("owner", g, "still there?", None, None).unwrap();
    assert_eq!(
        flags(&rig, o.id)["woke"],
        serde_json::json!(["bot:a", "bot:b"])
    );
    rig.take_wakes("a");
    rig.take_wakes("b");
    // A minute later the window has room again; the hour fills at 30.
    let mut throttled = Vec::new();
    for i in 0..35 {
        rig.now_ms += 7_000;
        rig.post("owner", g, "again", None, None).unwrap();
        let m = rig
            .post("bot:b", g, &format!("b {}", "y".repeat(i + 1)), None, None)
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
    // Repetition: c's third identical message (digits aside) wakes no one;
    // c is alone with the owner, so check the flag on a's group instead.
    rig.now_ms += 3_600_000;
    for i in 0..3 {
        rig.post("owner", g, "say it", None, None).unwrap();
        let m = rig
            .post("bot:a", g, &format!("Same thing {i}"), None, None)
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
    let d = rig.chats[1];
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
