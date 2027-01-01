//! Model-based test of the owner's Inbox (`axe_core::notification::inbox`)
//! over the real database: tasks that are escalated, resumed and done,
//! services that fail and run again, bots that write in the owner's chats,
//! in a thread and to each other, chats that are muted, and reads from every
//! side: a group, all, one notification, the chat itself, a reply.
//!
//! After every step the list must be the model's: which groups, in which
//! order, what is new in each, what waits for the owner, the events each
//! carries; and the owner's read mark in every chat. So a read that names an
//! older event leaves what came later new, and a group and its chat never
//! disagree.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 80).

use std::collections::{BTreeMap, HashMap, HashSet};

use axe_core::bot;
use axe_core::db::{self, Actor, Changes, NewTask};
use axe_core::messaging::{self as chat, NewChat, NoopSink, Post};
use axe_core::notification;
use axe_core::notification::inbox::{self, ReadWhat};
use axe_core::service::{self, NewService, Status};
use axe_core::subscription::{self as sub, Change, Target};
use proptest::prelude::*;
use rusqlite::{Connection, OptionalExtension};
use serde_json::json;

const T0: i64 = 1_800_000_000;
const TASKS: usize = 2;
const SERVICES: [&str; 2] = ["feed", "pay"];
/// The chats of the rig: with `ada`, with `bo`, a thread in the first, and
/// the one between the two bots.
const CHATS: usize = 4;
const BETWEEN: usize = 3;

#[derive(Debug, Clone)]
enum Action {
    Task {
        task: usize,
        state: usize,
        owner: bool,
    },
    Fails {
        service: usize,
        times: u64,
    },
    Runs {
        service: usize,
    },
    Writes {
        chat: usize,
        who: usize,
    },
    Replies {
        chat: usize,
    },
    ReadsChat {
        chat: usize,
        back: usize,
    },
    ReadsOne {
        back: usize,
    },
    /// Group number `nth` of the log, up to the event `back` from its newest.
    ReadsGroup {
        nth: usize,
        back: usize,
    },
    ReadsAll {
        back: usize,
    },
    Mutes {
        chat: usize,
        on: bool,
    },
}

const STATES: [&str; 5] = ["pending", "in_progress", "blocked", "escalated", "done"];

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        6 => (0..TASKS, prop_oneof![3 => Just(3usize), 4 => 0usize..5], prop::bool::weighted(0.25))
            .prop_map(|(task, state, owner)| Action::Task { task, state, owner }),
        3 => (0..2usize, 1u64..4).prop_map(|(service, times)| Action::Fails { service, times }),
        2 => (0..2usize).prop_map(|service| Action::Runs { service }),
        8 => (0..CHATS, 0..2usize).prop_map(|(chat, who)| Action::Writes { chat, who }),
        1 => (0..BETWEEN).prop_map(|chat| Action::Replies { chat }),
        2 => (0..BETWEEN, 0..3usize).prop_map(|(chat, back)| Action::ReadsChat { chat, back }),
        1 => (0..4usize).prop_map(|back| Action::ReadsOne { back }),
        4 => (0..8usize, 0..4usize).prop_map(|(nth, back)| Action::ReadsGroup { nth, back }),
        1 => (0..5usize).prop_map(|back| Action::ReadsAll { back }),
        1 => (0..CHATS, any::<bool>()).prop_map(|(chat, on)| Action::Mutes { chat, on }),
    ]
}

#[derive(Debug, Clone)]
struct Event {
    id: i64,
    group: String,
    read: bool,
    escalated: bool,
    message: i64,
    times: i64,
}

struct Rig {
    conn: Connection,
    now: i64,
    tasks: Vec<(i64, String)>,
    states: BTreeMap<&'static str, &'static str>,
    started: i64,
    chats: Vec<i64>,
    /// Every message of each chat, and the owner's read mark in it.
    messages: Vec<Vec<i64>>,
    marks: Vec<i64>,
    muted: [bool; CHATS],
    log: Vec<Event>,
    _dir: tempfile::TempDir,
}

fn owner() -> Actor {
    Actor::new("human")
}

fn change(c: &mut Connection, ch: Change) {
    sub::subscribe_as(c, &owner(), "owner", &ch, "", T0).unwrap();
}

fn all(events: &[&str]) -> Option<Vec<String>> {
    Some(events.iter().map(|e| e.to_string()).collect())
}

fn status(state: &str, started: i64, failures: u64) -> Status {
    Status {
        state: state.into(),
        started_at: Some(bot::ts(T0 + started)),
        failures,
        ..Status::default()
    }
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut c = db::open(&dir.path().join("axe.db")).unwrap();
        c.pragma_update(None, "synchronous", "OFF").unwrap();
        for name in ["ada", "bo"] {
            let b: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
            bot::create(&mut c, &owner(), &b, T0).unwrap();
        }
        for (from, to) in [("ada", "bo"), ("bo", "ada")] {
            c.execute(
                "INSERT INTO iam_bindings(principal, grant_kind, grant_name, resource,
                   created_by, created_at) VALUES('bot:'||?1,'perm','bot.reach','bot:'||?2,'t',0)",
                [from, to],
            )
            .unwrap();
        }
        let tasks = (0..TASKS)
            .map(|i| {
                let t = NewTask {
                    agent: None,
                    title: &format!("Task {i}"),
                    detail: "",
                    state: "pending",
                };
                let id = db::add_task_full(
                    &mut c,
                    &Actor::new("bot:ada"),
                    &t,
                    &[],
                    None,
                    None,
                    &db::Fields {
                        owner: Some("bot:ada".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
                (id, "pending".to_string())
            })
            .collect();
        axe_core::remote::register(&c, &json!({"id":"n","generation":"g"})).unwrap();
        for name in SERVICES {
            let spec: NewService = serde_json::from_value(json!({"command":"run"})).unwrap();
            service::put(&mut c, &owner(), "ada", name, &spec, None).unwrap();
        }
        let new = |c: &mut Connection, who: &str, with: &str| {
            let n = NewChat {
                title: None,
                with: vec![with.into()],
                bot_wake: None,
            };
            chat::create(c, &NoopSink, who, &n, T0).unwrap().id
        };
        let (a, b) = (new(&mut c, "owner", "ada"), new(&mut c, "owner", "bo"));
        let between = new(&mut c, "bot:ada", "bo");
        let post = Post {
            text: "Root".into(),
            client: "test_api".into(),
            ..Post::default()
        };
        let (start, _) =
            chat::post_and_thread(&mut c, &NoopSink, "owner", a, &post, None, T0 * 1000).unwrap();
        let root = start.message.id;
        for ch in [
            Change {
                all: true,
                wake: all(&["escalated", "done", "failed"]),
                ..Change::default()
            },
            Change {
                chat: Some("*".into()),
                wake: all(&["message", "observed"]),
                ..Change::default()
            },
        ] {
            change(&mut c, ch);
        }
        let mut r = Rig {
            conn: c,
            now: T0,
            tasks,
            states: BTreeMap::new(),
            started: 0,
            chats: vec![a, b, start.thread.id, between],
            messages: vec![vec![root], vec![], vec![], vec![]],
            marks: vec![root, 0, 0, 0],
            muted: [false; CHATS],
            log: vec![],
            _dir: dir,
        };
        for s in 0..2 {
            r.report(s, "running", 0);
        }
        r
    }

    fn log(&mut self, group: String) -> &mut Event {
        let id = self.log.len() as i64 + 1;
        self.log.push(Event {
            id,
            group,
            read: false,
            escalated: false,
            message: 0,
            times: 1,
        });
        self.log.last_mut().unwrap()
    }

    /// Marks what `f` selects read, in the model.
    fn mark(&mut self, f: impl Fn(&Event) -> bool) -> Vec<i64> {
        let hit = self.log.iter_mut().filter(|e| !e.read && f(e));
        hit.map(|e| {
            e.read = true;
            e.id
        })
        .collect()
    }

    /// The owner's mark in chat `i` moves up to message `m`.
    fn seen(&mut self, i: usize, m: i64) {
        self.marks[i] = self.marks[i].max(m);
        let (g, to) = (self.group(i), self.marks[i]);
        self.mark(|e| e.group == g && e.message <= to);
    }

    fn group(&self, chat: usize) -> String {
        format!("chat:{}", self.chats[chat])
    }

    fn report(&mut self, s: usize, state: &'static str, failures: u64) {
        let name = SERVICES[s];
        self.started += 1;
        // The node counts from 0 again each time: what it reports is new.
        let quiet = status("", self.started, 0);
        let text = serde_json::to_string(&quiet).unwrap();
        self.conn
            .execute("UPDATE services SET status=?1 WHERE name=?2", [&text, name])
            .unwrap();
        let st = status(state, self.started, failures);
        let m = BTreeMap::from([(format!("ada/{name}"), st)]);
        service::report(&mut self.conn, "n", "g", &m, None).unwrap();
        self.states.insert(name, state);
    }

    fn post(&mut self, who: &str, i: usize) -> i64 {
        self.now += 7200;
        let p = Post {
            text: format!("Message at {}", self.now),
            client: "test_api".into(),
            ..Post::default()
        };
        let chat = self.chats[i];
        let id = chat::post(&mut self.conn, &NoopSink, who, chat, &p, self.now * 1000)
            .unwrap()
            .id;
        self.messages[i].push(id);
        id
    }

    /// The thread follows its chat; each chat may have its own word.
    fn is_muted(&self, i: usize) -> bool {
        self.muted[i] || (i == 2 && self.muted[0])
    }

    fn take(&mut self, a: &Action) {
        match *a {
            Action::Task { task, state, owner } => {
                let (id, old) = self.tasks[task].clone();
                let new = STATES[state];
                let who = Actor::new(if owner { "human" } else { "bot:bo" });
                let ch = Changes {
                    state: Some(new.into()),
                    note: (new == "escalated")
                        .then(|| db::block_note("Two ways are open", "owner: A or B?", "then go")),
                    ..Changes::default()
                };
                db::set_task(&mut self.conn, &who, id, &ch).unwrap();
                if old == new {
                    return;
                }
                let g = format!("task:{id}");
                if old == "escalated" {
                    self.mark(|e| e.group == g && e.escalated);
                }
                if owner && new != "in_progress" {
                    self.mark(|e| e.group == g);
                }
                if !owner && matches!(new, "escalated" | "done") {
                    self.log(g).escalated = new == "escalated";
                }
                self.tasks[task].1 = new.into();
            }
            Action::Fails { service, times } => {
                self.report(service, "backoff", times);
                self.log(format!("service:{}", SERVICES[service])).times = times as i64;
            }
            Action::Runs { service } => self.report(service, "running", 0),
            Action::Writes { chat, who } => {
                let who = match chat {
                    0 | 2 => "bot:ada",
                    1 => "bot:bo",
                    _ => ["bot:ada", "bot:bo"][who],
                };
                let m = self.post(who, chat);
                if !self.is_muted(chat) {
                    let g = self.group(chat);
                    self.log(g).message = m;
                }
            }
            Action::Replies { chat } => {
                let m = self.post("owner", chat);
                self.seen(chat, m);
            }
            Action::ReadsChat { chat, back } => {
                let Some(m) = self.messages[chat].iter().rev().nth(back).copied() else {
                    return;
                };
                chat::mark_read(&mut self.conn, &NoopSink, "owner", self.chats[chat], m).unwrap();
                self.seen(chat, m);
            }
            Action::ReadsOne { back } => {
                let Some(id) = self.log.iter().rev().nth(back).map(|e| e.id) else {
                    return;
                };
                let what = notification::ReadWhat {
                    ids: vec![id],
                    ..Default::default()
                };
                let got = notification::read(&mut self.conn, "owner", &what).unwrap();
                assert_eq!(got, self.mark(|e| e.id == id));
            }
            Action::ReadsGroup { nth, back } => {
                let mut groups: Vec<String> = self.log.iter().map(|e| e.group.clone()).collect();
                groups.sort();
                groups.dedup();
                let Some(g) = groups.get(nth) else { return };
                let mut of = self.log.iter().filter(|e| e.group == *g).rev();
                let Some(upto) = of.nth(back).map(|e| e.id) else {
                    return;
                };
                self.reads(std::slice::from_ref(g), Some(g.clone()), upto);
            }
            Action::ReadsAll { back } => {
                let Some(upto) = self.log.iter().rev().nth(back).map(|e| e.id) else {
                    return;
                };
                let shown: Vec<String> = self
                    .want()
                    .into_iter()
                    .filter(|w| w.new > 0)
                    .map(|w| w.group)
                    .collect();
                self.reads(&shown, None, upto);
            }
            Action::Mutes { chat, on } => {
                let id = self.chats[chat].to_string();
                if on {
                    let ch = Change {
                        chat: Some(id),
                        wake: Some(vec![]),
                        ..Change::default()
                    };
                    change(&mut self.conn, ch);
                } else if self.muted[chat] {
                    sub::unsubscribe_as(&mut self.conn, &owner(), "owner", &Target::Chat(&id), "")
                        .unwrap();
                }
                self.muted[chat] = on;
            }
        }
    }

    fn reads(&mut self, groups: &[String], group: Option<String>, upto: i64) {
        let what = ReadWhat {
            all: group.is_none(),
            group,
            upto,
        };
        let got = inbox::read(&mut self.conn, &NoopSink, &what).unwrap();
        assert_eq!(
            got,
            self.mark(|e| groups.contains(&e.group) && e.id <= upto)
        );
        // Nobody but the owner has a mark in a chat of the owner's.
        for i in 0..BETWEEN {
            let g = self.group(i);
            let of = self.log.iter().filter(|e| e.group == g && e.id <= upto);
            if let (true, Some(m)) = (groups.contains(&g), of.map(|e| e.message).max()) {
                self.seen(i, m);
            }
        }
        // The other device, a moment later: nothing is left to do.
        assert_eq!(
            inbox::read(&mut self.conn, &NoopSink, &what).unwrap(),
            self.mark(|e| groups.contains(&e.group) && e.id <= upto)
        );
    }

    fn want(&self) -> Vec<Want> {
        let mut seen = HashSet::new();
        let mut now = vec![];
        let mut earlier = vec![];
        for e in self.log.iter().rev() {
            if !seen.insert(&e.group) {
                continue;
            }
            if (0..CHATS).any(|i| self.group(i) == e.group && self.is_muted(i)) {
                continue;
            }
            let of: Vec<&Event> = self
                .log
                .iter()
                .rev()
                .filter(|x| x.group == e.group)
                .collect();
            let fresh = of.iter().filter(|x| !x.read);
            let (new, failed) = (fresh.clone().count() as i64, fresh.map(|x| x.times).sum());
            let (kind, id) = e.group.split_once(':').unwrap();
            let state = match kind {
                "task" => self
                    .tasks
                    .iter()
                    .find(|t| t.0.to_string() == id)
                    .map(|t| t.1.clone()),
                "service" => self.states.get(id).map(|s| s.to_string()),
                _ => None,
            };
            let waiting = kind == "task" && state.as_deref() == Some("escalated");
            let w = Want {
                group: e.group.clone(),
                new,
                failures: (kind == "service" && new > 0).then_some(failed),
                state,
                waiting,
                events: of
                    .iter()
                    .take(inbox::NEWEST)
                    .map(|x| (x.id, x.read))
                    .collect(),
                more: of.len() > inbox::NEWEST,
            };
            match w.new > 0 || w.waiting {
                true => now.push(w),
                false => earlier.push(w),
            }
        }
        now.extend(earlier);
        now
    }

    fn check(&self) {
        let got = inbox::list(&self.conn, &HashMap::new(), None).unwrap();
        let want = self.want();
        assert_eq!(got.count, want.iter().filter(|w| w.new > 0).count() as i64);
        assert_eq!(got.next, None);
        let got: Vec<Want> = got
            .groups
            .into_iter()
            .map(|g| Want {
                group: g.group,
                new: g.new,
                failures: g.failures,
                state: g.state,
                waiting: g.waiting,
                events: g
                    .events
                    .iter()
                    .map(|n| (n.id, n.read_at.is_some()))
                    .collect(),
                more: g.more,
            })
            .collect();
        assert_eq!(got, want);
        for (i, chat) in self.chats.iter().enumerate() {
            let mark: Option<i64> = self
                .conn
                .query_row(
                    "SELECT read_seq FROM chat_members WHERE chat_id=?1 AND principal='owner'",
                    [chat],
                    |r| r.get(0),
                )
                .optional()
                .unwrap();
            let want = (i != BETWEEN).then(|| self.marks[i]);
            assert_eq!(mark, want, "the owner's mark in chat {i}");
        }
    }
}

#[derive(Debug, PartialEq)]
struct Want {
    group: String,
    new: i64,
    failures: Option<i64>,
    state: Option<String>,
    waiting: bool,
    events: Vec<(i64, bool)>,
    more: bool,
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(80)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), ..ProptestConfig::default() })]

    #[test]
    fn the_inbox_is_the_models(actions in prop::collection::vec(action(), 1..60)) {
        let mut rig = Rig::new();
        rig.check();
        for a in &actions {
            rig.take(a);
            rig.check();
        }
    }
}
