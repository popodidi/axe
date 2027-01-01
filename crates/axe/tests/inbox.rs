//! The owner's Inbox (`axe_core::notification::inbox`): a group for each
//! kind of thing, the special cases, pages, the upgrade of an older log,
//! and on a real server who may see it, two devices at once, the topic, the
//! CLI, and what a Desktop from before it gets. Which event is new after any
//! order of events and reads is `crates/axe-core/tests/inbox_mbt.rs`.
mod common;

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use axe::bot;
use axe::db::{self, Actor, Changes, NewTask};
use axe::messaging::{self as chat, NewChat, NoopSink, Post};
use axe::notification::inbox::{self, Group, Inbox, ReadWhat};
use axe::notification::notices::{self, About};
use axe::notification::{self, Query};
use axe::remote::epoch;
use axe::service::{self, NewService, Status};
use axe::subscription::{self as sub, Change};
use common::{Server, TOKEN};
use rusqlite::Connection;
use serde_json::{json, Value};

fn human() -> Actor {
    Actor::new("human")
}

fn bots(c: &mut Connection, names: &[&str]) {
    for name in names {
        let b: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
        bot::create(c, &human(), &b, epoch()).unwrap();
    }
}

/// The owner hears everything.
fn hear_all(c: &mut Connection) {
    for ch in [
        json!({"all": true, "wake": ["new", "escalated", "done", "failed", "fired", "crash_loop"]}),
        json!({"chat": "*", "wake": ["message", "observed"]}),
    ] {
        let ch: Change = serde_json::from_value(ch).unwrap();
        sub::subscribe_as(c, &human(), "owner", &ch, "", epoch()).unwrap();
    }
}

fn open(dir: &tempfile::TempDir) -> Connection {
    let mut c = db::open(&dir.path().join("axe.db")).unwrap();
    bots(&mut c, &["ada", "bo"]);
    hear_all(&mut c);
    c
}

fn task(c: &mut Connection, title: &str) -> i64 {
    let t = NewTask {
        agent: None,
        title,
        detail: "",
        state: "in_progress",
    };
    let f = db::Fields {
        owner: Some("bot:ada".into()),
        ..Default::default()
    };
    common::add_task_full(c, &Actor::new("agent"), &t, &[], None, None, &f).unwrap()
}

fn state(c: &mut Connection, who: &str, id: i64, state: &str, note: Option<&str>) {
    let ch = Changes {
        state: Some(state.into()),
        note: note.map(String::from),
        ..Changes::default()
    };
    assert!(db::set_task(c, &Actor::new(who), id, &ch).unwrap());
}

fn with(c: &mut Connection, who: &str, bot: &str) -> i64 {
    let n = NewChat {
        title: None,
        with: vec![bot.into()],
        bot_wake: None,
    };
    chat::create(c, &NoopSink, who, &n, epoch()).unwrap().id
}

fn say(c: &mut Connection, who: &str, chat: i64, text: &str) -> i64 {
    let p = Post {
        text: text.into(),
        client: "test_api".into(),
        ..Post::default()
    };
    chat::post(c, &NoopSink, who, chat, &p, epoch() * 1000)
        .unwrap()
        .id
}

/// Services of `ada`, on the one node.
fn services(c: &mut Connection, names: &[&str]) {
    axe::remote::register(c, &json!({"id":"n","generation":"g"})).unwrap();
    let spec: NewService = serde_json::from_value(json!({"command":"run"})).unwrap();
    for name in names {
        service::put(c, &human(), "ada", name, &spec, None).unwrap();
    }
}

fn report(c: &mut Connection, name: &str, state: &str, failures: u64, error: &str) {
    let st = Status {
        state: state.into(),
        failures,
        last_exit: Some(error.into()),
        ..Status::default()
    };
    let m = BTreeMap::from([(format!("ada/{name}"), st)]);
    service::report(c, "n", "g", &m, None).unwrap();
}

fn list(c: &Connection) -> Inbox {
    inbox::list(c, &HashMap::new(), None).unwrap()
}

fn one(c: &Connection, group: &str) -> Group {
    let found = list(c).groups.into_iter().find(|g| g.group == group);
    found.unwrap_or_else(|| panic!("no group {group}"))
}

fn read(c: &mut Connection, group: &str, upto: i64) -> Vec<i64> {
    let what = ReadWhat {
        group: Some(group.into()),
        all: false,
        upto,
    };
    inbox::read(c, &NoopSink, &what).unwrap()
}

/// One of each kind, as the code writes them.
fn one_of_each(c: &mut Connection) -> Vec<(String, &'static str, String)> {
    let ship = task(c, "Ship the site");
    state(c, "agent", ship, "escalated", None);
    services(c, &["feed"]);
    report(c, "feed", "backoff", 1, "exit 7");
    let t = serde_json::from_value(json!({
        "name": "Nightly check", "cron": "0 3 * * *", "title": "Check", "detail": "Look",
        "owner": "bot:ada"
    }))
    .unwrap();
    let r = common::save_routine(c, &human(), None, &t, epoch()).unwrap();
    c.execute(
        "INSERT INTO routine_occurrences (routine_id, identity, task_id, snapshot, created_at)
           VALUES (?1, 'x', ?2, '{}', '')",
        [r, ship],
    )
    .unwrap();
    state(c, "agent", ship, "blocked", None);
    state(c, "agent", ship, "escalated", None);
    let direct = with(c, "owner", "ada");
    let root = Post {
        text: "A question".into(),
        client: "test_api".into(),
        ..Post::default()
    };
    let at = epoch() * 1000;
    let (t, _) =
        chat::post_and_thread(c, &NoopSink, "owner", direct, &root, Some("Colours"), at).unwrap();
    say(c, "bot:ada", direct, "The draft is ready");
    say(c, "bot:ada", t.thread.id, "Blue");
    c.execute_batch(
        "INSERT INTO iam_bindings(principal, grant_kind, grant_name, resource, created_by, created_at)
           VALUES ('bot:ada','perm','bot.reach','bot:bo','t',0),
                  ('bot:bo','perm','bot.reach','bot:ada','t',0)",
    )
    .unwrap();
    let between = with(c, "bot:ada", "bo");
    say(c, "bot:ada", between, "Your turn");
    notices::owner(c, About::Node("n"), "axe: node n is silent").unwrap();
    let out = json!({"runtime":"claude-1","state":"limited","class":"quota_exhausted",
        "quota":{"model":"Fable","resets_at":epoch() + 9000}});
    notices::runtime(c, "n", &out, Some("Fable is used up")).unwrap();
    notices::owner(c, About::Server, "A new key was made").unwrap();
    let mut want = vec![
        (format!("task:{ship}"), "task", "Ship the site".to_string()),
        ("service:feed".into(), "service", "feed".into()),
        (format!("routine:{r}"), "routine", "Nightly check".into()),
        (format!("chat:{direct}"), "chat", "ada".into()),
        (format!("chat:{}", t.thread.id), "thread", "Colours".into()),
        (format!("chat:{between}"), "chat", "ada ↔ bo".into()),
        ("node:n".into(), "node", "n".into()),
        ("runtime:n:claude-1".into(), "runtime", "claude-1".into()),
        ("server".into(), "server", "Server".into()),
    ];
    want.sort();
    want
}

fn kinds(c: &Connection) -> Vec<(String, String, String)> {
    let all = list(c).groups.into_iter();
    let mut all: Vec<_> = all.map(|g| (g.group, g.kind, g.name)).collect();
    all.sort();
    all
}

#[test]
fn every_kind_of_thing_is_one_group() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    let want = one_of_each(&mut c);
    let got = kinds(&c);
    let want: Vec<_> = want
        .into_iter()
        .map(|(g, k, n)| (g, k.to_string(), n))
        .collect();
    assert_eq!(got, want);
    let v = list(&c);
    assert_eq!(v.count, 9);
    for g in &v.groups {
        let n = &g.events[0];
        assert!(g.new > 0 && n.read_at.is_none(), "{g:?}");
        if g.kind == "chat" || g.kind == "thread" {
            assert!(n.data["message_id"].as_i64().unwrap() > 0, "{n:?}");
        }
    }
    // Each can be read by the name it has in the list.
    for g in v.groups {
        let ids = read(&mut c, &g.group, g.events[0].id);
        assert_eq!(ids.len() as i64, g.new, "{}", g.group);
    }
    assert_eq!(list(&c).count, 0);
}

/// The upgrade gives what a database of before holds the same groups, and
/// running it again changes nothing.
#[test]
fn migrates_v68_to_v69_groups() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("axe.db");
    let mut c = open(&dir);
    one_of_each(&mut c);
    let rows = |c: &Connection| -> Vec<(i64, String, i64)> {
        c.prepare("SELECT id, group_ref, inbox_only FROM notifications ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    let (want, seen) = (rows(&c), kinds(&c));
    c.execute_batch(
        "DROP INDEX notifications_group;
         ALTER TABLE notifications DROP COLUMN group_ref;
         ALTER TABLE notifications DROP COLUMN inbox_only;
         PRAGMA user_version=68;",
    )
    .unwrap();
    drop(c);
    for _ in 0..2 {
        let c = db::open(&path).unwrap();
        assert_eq!((rows(&c), kinds(&c)), (want.clone(), seen.clone()));
        c.pragma_update(None, "user_version", 68).unwrap();
    }
}

/// The banner and the record say what the escalated task asks, though its
/// note is stored after the change of state.
#[test]
fn an_escalation_brings_its_question() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    let id = task(&mut c, "Publish 1.4");
    let note = db::block_note(
        "The build is green.\nThe store needs a name.",
        "owner: Aurora or Borealis?",
        "set pending",
    );
    state(&mut c, "agent", id, "escalated", Some(&note));
    let n = &one(&c, &format!("task:{id}")).events[0];
    let question = "The build is green. The store needs a name. Ask: Aurora or Borealis?";
    assert_eq!(n.title, format!("Escalated · task #{id}"));
    assert_eq!(n.body, format!("Publish 1.4 · {question}"));
    assert_eq!(n.data["question"], question);
    // A note of its own words, and none.
    state(&mut c, "agent", id, "blocked", None);
    state(&mut c, "agent", id, "escalated", Some("Which one?"));
    let g = one(&c, &format!("task:{id}"));
    assert_eq!(g.events[0].data["question"], "Which one?");
    state(&mut c, "agent", id, "blocked", None);
    state(&mut c, "agent", id, "escalated", None);
    let g = one(&c, &format!("task:{id}"));
    assert_eq!(g.events[0].body, "Publish 1.4");
    assert!(g.events[0].data.get("question").is_none());
}

/// A task that goes on without the owner is settled; one that waits stays
/// with the new ones though it was read.
#[test]
fn a_task_waits_until_it_goes_on() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    let (a, b) = (task(&mut c, "A"), task(&mut c, "B"));
    state(&mut c, "agent", a, "escalated", None);
    state(&mut c, "agent", b, "escalated", None);
    let (ga, gb) = (format!("task:{a}"), format!("task:{b}"));
    let newest = one(&c, &ga).events[0].id;
    read(&mut c, &ga, newest);
    let v = list(&c);
    let row = |g: &Group| (g.group.clone(), g.new, g.waiting, g.state.clone().unwrap());
    let escalated = || "escalated".to_string();
    let rows: Vec<_> = v.groups.iter().map(row).collect();
    assert_eq!(v.count, 1);
    assert_eq!(
        rows,
        [
            (gb.clone(), 1, true, escalated()),
            (ga, 0, true, escalated())
        ]
    );
    state(&mut c, "bot:ada", b, "in_progress", None);
    let v = list(&c);
    assert_eq!((v.count, v.groups.len()), (0, 2));
    let g = &v.groups[1];
    assert_eq!(row(g), (gb, 0, false, "in_progress".into()));
    assert!(g.events[0].read_at.is_some());
}

#[test]
fn a_service_adds_its_failures_up_and_says_it_runs_again() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    services(&mut c, &["feed"]);
    report(&mut c, "feed", "backoff", 3, "exit 7");
    report(&mut c, "feed", "backoff", 4, "exit 7");
    let g = one(&c, "service:feed");
    assert_eq!((g.new, g.failures), (2, Some(4)));
    assert_eq!(g.state.as_deref(), Some("backoff"));
    report(&mut c, "feed", "running", 4, "exit 7");
    let g = one(&c, "service:feed");
    assert_eq!((g.new, g.failures, g.waiting), (2, Some(4), false));
    assert_eq!(g.state.as_deref(), Some("running"));
}

/// The notice that a service keeps crashing joins the service's own row. It
/// is one banner however many services it names, and a row for each.
#[test]
fn a_service_that_keeps_crashing_is_one_row() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    services(&mut c, &["feed", "pay"]);
    report(&mut c, "feed", "backoff", 1, "exit 7");
    let names = ["feed".to_string(), "pay".to_string()];
    notices::owner(&mut c, About::Services(&names), "feed, pay keep crashing").unwrap();
    let v = list(&c);
    let rows: Vec<_> = v.groups.iter().map(|g| (g.group.as_str(), g.new)).collect();
    assert_eq!(rows, [("service:pay", 1), ("service:feed", 2)]);
    // What an app from before the Inbox follows: the failure, one notice.
    let old = notification::list(&c, "owner", &Query::default()).unwrap();
    let old: Vec<_> = old.iter().map(|n| (n.id, n.source_ref.as_str())).collect();
    assert_eq!(old, [(2, "server"), (1, "service:feed")]);
    let cursor = notification::cursor(&c, "owner").unwrap();
    assert_eq!((cursor.last, cursor.unread), (2, 2));
    for (group, upto) in [("service:pay", 3), ("service:feed", 2)] {
        read(&mut c, group, upto);
    }
    let reads = notification::reads_after(&c, "owner", 0).unwrap();
    assert_eq!(reads.iter().map(|r| r.id).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(notification::cursor(&c, "owner").unwrap().unread, 0);
}

/// A runtime waits while it needs a login, as its node says now.
#[test]
fn a_runtime_waits_for_its_login() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    let a = json!({"runtime":"claude-1","state":"needs_login","class":"auth_invalid"});
    notices::runtime(&mut c, "n", &a, Some("claude-1 needs a login")).unwrap();
    let group = inbox::runtime_group("n", "claude-1");
    read(&mut c, &group, 1);
    for (state, waiting) in [("needs_login", true), ("ok", false)] {
        // Another runtime without a login, and without news, has no row.
        let now = HashMap::from([
            (group.clone(), state.to_string()),
            (inbox::runtime_group("n", "codex-1"), "needs_login".into()),
        ]);
        let v = inbox::list(&c, &now, None).unwrap();
        let got: Vec<_> = v.groups.iter().map(|g| (&g.group, g.waiting)).collect();
        assert_eq!(got, [(&group, waiting)]);
        assert_eq!(v.groups[0].state.as_deref(), Some(state));
    }
}

#[test]
fn earlier_groups_and_old_events_come_in_pages() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    for i in 0..120 {
        notices::owner(&mut c, About::Node(&format!("n{i}")), "silent").unwrap();
    }
    let all = ReadWhat {
        all: true,
        upto: 115,
        ..ReadWhat::default()
    };
    assert_eq!(inbox::read(&mut c, &NoopSink, &all).unwrap().len(), 115);
    let (mut before, mut got, mut pages) = (None, vec![], vec![]);
    loop {
        let v = inbox::list(&c, &HashMap::new(), before).unwrap();
        assert_eq!(v.count, 5);
        pages.push(v.groups.len());
        got.extend(v.groups.iter().map(|g| g.events[0].id));
        before = v.next;
        if before.is_none() {
            break;
        }
    }
    assert_eq!(pages, [55, 50, 15]);
    assert_eq!(got, (1..=120).rev().collect::<Vec<i64>>());
    // One thing with 40 events.
    for i in 0..40 {
        notices::owner(&mut c, About::Server, &format!("Notice {i}")).unwrap();
    }
    let g = one(&c, "server");
    assert_eq!((g.new, g.events.len(), g.more), (40, inbox::NEWEST, true));
    let mut ids: Vec<i64> = g.events.iter().map(|n| n.id).collect();
    let mut before = ids.last().copied();
    while before.is_some() {
        let v = inbox::events(&c, "server", before).unwrap();
        ids.extend(v.events.iter().map(|n| n.id));
        before = v.next;
    }
    assert_eq!(ids, (121..=160).rev().collect::<Vec<i64>>());
    // At most 200 new ones; the count has them all.
    for i in 0..210 {
        notices::owner(&mut c, About::Node(&format!("m{i}")), "silent").unwrap();
    }
    let v = list(&c);
    assert_eq!(
        (v.count, v.groups.len()),
        (216, inbox::NEW_CAP + inbox::PAGE)
    );
}

fn send(srv: &Server, key: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {key}"));
    let r = if method == "GET" {
        r.call()
    } else {
        r.send_json(body)
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap()),
        Err(e) => panic!("{e}"),
    }
}

/// A server whose owner has a chat with `ada`, and the chat.
fn served(dir: &tempfile::TempDir) -> (Server, i64) {
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "ada"]);
    srv.ok(&["subscription", "set", "--all"]);
    srv.ok(&["subscription", "set", "--all-chats"]);
    let made = srv.ok(&["chat", "new", "--with", "ada", "--json"]);
    let chat = serde_json::from_str::<Value>(&made).unwrap()["id"].clone();
    (srv, chat.as_i64().unwrap())
}

fn posts(srv: &Server, chat: i64, text: &str) -> i64 {
    let (s, v) = send(
        srv,
        &common::key_for(&srv.db, "bot:ada"),
        "POST",
        &format!("/api/chats/{chat}/messages"),
        json!({"text": text, "client": "test_api"}),
    );
    assert_eq!(s, 201, "{v}");
    v["id"].as_i64().unwrap()
}

#[test]
fn only_the_owner_sees_it() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    posts(&srv, chat, "Hello");
    let bot = common::key_for(&srv.db, "bot:ada");
    let node = common::key_for(&srv.db, axe::iam::NODE_DEFAULT);
    let upto = json!({"all": true, "upto": 1});
    for (method, path) in [
        ("GET", "/api/inbox".to_string()),
        ("GET", format!("/api/inbox/events?group=chat:{chat}")),
        ("POST", "/api/inbox/read".into()),
    ] {
        for key in [&bot, &node] {
            let (s, v) = send(&srv, key, method, &path, upto.clone());
            assert_eq!(s, 403, "{method} {path}: {v}");
        }
    }
    assert_eq!(srv.get("/api/inbox")["count"], 1);
    for (body, status) in [
        (json!({"upto": 1}), 400),
        (json!({"all": true, "group": "server", "upto": 1}), 400),
        (json!({"all": true}), 400),
        (json!({"all": true, "upto": 0}), 400),
        (json!({"group": "task:99", "upto": 1}), 404),
    ] {
        let (s, v) = send(&srv, TOKEN, "POST", "/api/inbox/read", body.clone());
        assert_eq!(s, status, "{body}: {v}");
    }
    for (path, status) in [
        ("/api/inbox/events", 400),
        ("/api/inbox/events?group=task:99", 404),
        ("/api/inbox?before=x", 400),
    ] {
        assert_eq!(send(&srv, TOKEN, "GET", path, Value::Null).0, status);
    }
}

/// Two devices read the same chat at the same moment, each up to what it
/// showed: every event is read once, and the chat's mark ends at the later.
#[test]
fn two_devices_read_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    for round in 0..5 {
        let sent: Vec<i64> = (0..4)
            .map(|i| posts(&srv, chat, &format!("Message {round} {i}")))
            .collect();
        let v = srv.get("/api/inbox");
        let g = &v["groups"][0];
        assert_eq!((&v["count"], &g["new"]), (&json!(1), &json!(4)), "{v}");
        let id = |i: usize| g["events"][i]["id"].as_i64().unwrap();
        // The phone has not heard of the newest yet.
        let uptos = [id(1), id(2)];
        let read: Vec<i64> = std::thread::scope(|s| {
            let each = uptos.map(|upto| {
                let srv = &srv;
                s.spawn(move || {
                    let what = json!({"group": format!("chat:{chat}"), "upto": upto});
                    let (s, v) = send(srv, TOKEN, "POST", "/api/inbox/read", what);
                    assert_eq!(s, 200, "{v}");
                    let ids = v["read"].as_array().unwrap().clone();
                    ids.iter().map(|i| i.as_i64().unwrap()).collect::<Vec<_>>()
                })
            });
            each.into_iter().flat_map(|t| t.join().unwrap()).collect()
        });
        let mut read = read;
        read.sort_unstable();
        assert_eq!(read, [id(3), id(2), id(1)]);
        let g = &srv.get("/api/inbox")["groups"][0];
        assert_eq!(
            (&g["new"], &g["events"][0]["id"]),
            (&json!(1), &json!(id(0)))
        );
        let c = srv.get(&format!("/api/chats/{chat}"));
        let me = c["members"].as_array().unwrap();
        let me = me.iter().find(|m| m["principal"] == "owner").unwrap();
        assert_eq!(
            (&me["read_seq"], &c["unread"]),
            (&json!(sent[2]), &json!(1))
        );
        let all = json!({"all": true, "upto": id(0)});
        send(&srv, TOKEN, "POST", "/api/inbox/read", all);
    }
}

type Ws = tungstenite::WebSocket<std::net::TcpStream>;

fn socket(srv: &Server, query: &str) -> Ws {
    use tungstenite::client::IntoClientRequest;
    let host = srv.url.trim_start_matches("http://");
    let s = std::net::TcpStream::connect(host).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let mut req = format!("ws://{host}/api/chat/ws?{query}")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    tungstenite::client(req, s).unwrap().0
}

/// The next frame `f` takes.
fn next<T>(ws: &mut Ws, mut f: impl FnMut(&Value) -> Option<T>) -> T {
    loop {
        if let tungstenite::Message::Text(t) = ws.read().unwrap() {
            if let Some(v) = f(&serde_json::from_str(&t).unwrap()) {
                return v;
            }
        }
    }
}

fn hears_inbox(ws: &mut Ws) {
    next(ws, |v| {
        let topics = v["topics"].as_array()?;
        topics.contains(&json!("inbox")).then_some(())
    });
}

/// A connected app is told when the Inbox changed: news, a read, a task that
/// goes on after it was read, a runtime that needs a login. The server says
/// that it has one.
#[test]
fn a_change_reaches_every_device() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    let has = srv.get("/api/version")["capabilities"].clone();
    assert!(has.as_array().unwrap().contains(&json!("inbox")), "{has}");
    let mut ws = socket(&srv, "topics=1");
    next(&mut ws, |v| (v["type"] == "ready").then_some(()));
    let sent = posts(&srv, chat, "Hello");
    hears_inbox(&mut ws);
    let what = json!({"group": format!("chat:{chat}"), "upto": 1});
    assert_eq!(send(&srv, TOKEN, "POST", "/api/inbox/read", what).0, 200);
    // The chat's own frame, as if it was read in the chat; then the rest in
    // any order.
    let (mut cursor, mut read, mut topic) = (false, false, false);
    while !(cursor && read && topic) {
        next(&mut ws, |v| {
            match v["type"].as_str()? {
                "read_cursor_updated" if v["principal"] == "owner" => {
                    assert_eq!(v["seq"], sent);
                    cursor = true;
                }
                "notification_read" => {
                    assert_eq!(v["ids"], json!([1]));
                    read = true;
                }
                "topics_changed" => {
                    topic |= v["topics"].as_array()?.contains(&json!("inbox"));
                }
                _ => return None,
            }
            Some(())
        });
    }
    let bot = "bot:ada";
    srv.ok_as(bot, &["task", "add", "--title", "Ship it", "--owner", bot]);
    srv.ok_as(bot, &["task", "set", "1", "--state", "escalated"]);
    hears_inbox(&mut ws);
    srv.ok(&["inbox", "read", "task:1"]);
    hears_inbox(&mut ws);
    assert_eq!(srv.get("/api/inbox")["groups"][0]["waiting"], true);
    srv.ok_as(bot, &["task", "set", "1", "--state", "blocked"]);
    hears_inbox(&mut ws);
    assert_eq!(srv.get("/api/inbox")["groups"][0]["waiting"], false);
}

/// The notice of a node that a service keeps crashing, and the login a
/// runtime needs, over the node's own calls.
#[test]
fn what_a_node_says_reaches_the_inbox() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = served(&dir);
    let post = |path: &str, body: Value| {
        let (s, v) = send(&srv, TOKEN, "POST", path, body);
        assert_eq!(s, 200, "{path}: {v}");
        v
    };
    post(
        "/api/notification-sinks",
        json!({"sink":"desktop","config":{"server_notices":"desktop"}}),
    );
    let srv_args = [
        "service",
        "set",
        "feed",
        "--command",
        "run",
        "--owner",
        "bot:ada",
    ];
    srv.ok(&srv_args);
    let notice = json!({"bot":"ada","kind":"escalate","services":["feed"],
        "text":"It has crashed 9 times.","key":"feed:escalate:1"});
    post("/api/dispatcher/service-notice", notice);
    let v = srv.get("/api/inbox");
    let g = &v["groups"][0];
    assert_eq!(
        (&g["group"], &g["kind"]),
        (&json!("service:feed"), &json!("service"))
    );
    assert_eq!(g["events"][0]["kind"], "server.notice");
    let login = json!({"id":"one","runtime":"claude-1","harness":"claude-code",
        "state":"needs_login","class":"auth_invalid"});
    post("/api/dispatcher/runtime-alert", login);
    let me = json!({"protocol": axe::version::PROTOCOL, "id": "one", "generation": ""});
    let generation = post("/api/dispatcher/register", me)["generation"].clone();
    let admission = |state: &str| {
        post(
            "/api/dispatcher/admission",
            json!({"id":"one","generation":generation,"admission":{"runtimes":{"managed":true,
                "list":[{"name":"claude-1","harness":"claude-code","state":state}]}}}),
        )
    };
    let mut ws = socket(&srv, "topics=1");
    next(&mut ws, |v| (v["type"] == "ready").then_some(()));
    admission("needs_login");
    hears_inbox(&mut ws);
    let g = &srv.get("/api/inbox")["groups"][0];
    let row = (&g["group"], &g["state"], &g["waiting"]);
    assert_eq!(
        row,
        (
            &json!("runtime:one:claude-1"),
            &json!("needs_login"),
            &json!(true)
        )
    );
    admission("ok");
    hears_inbox(&mut ws);
    let g = &srv.get("/api/inbox")["groups"][1];
    assert_eq!(
        (&g["state"], &g["waiting"], &g["new"]),
        (&json!("ok"), &json!(false), &json!(0))
    );
}

#[test]
fn the_cli_shows_and_reads_it() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    assert_eq!(srv.ok(&["inbox", "list"]), "0 new\n");
    assert_eq!(srv.ok(&["inbox", "read", "--all"]), "0 read\n");
    for i in 0..7 {
        posts(&srv, chat, &format!("Message {i}"));
    }
    let bot = "bot:ada";
    srv.ok_as(bot, &["task", "add", "--title", "Ship it", "--owner", bot]);
    let escalate = [
        "task",
        "escalate",
        "1",
        "--blocked",
        "Two ways are open",
        "--resolver",
        "owner: A or B?",
        "--resume",
        "then go",
        "--class",
        "decision",
    ];
    srv.ok_as(bot, &escalate);
    let shown = srv.ok(&["inbox", "list"]);
    let lines: Vec<&str> = shown.lines().collect();
    assert_eq!(lines[0], "2 new");
    assert!(
        lines[1].starts_with("* task:1\tShip it\twaits for you, now escalated\t")
            && lines[1].ends_with(" ago\tEscalated: Two ways are open Ask: A or B?"),
        "{shown}"
    );
    assert!(
        lines[2].starts_with(&format!("* chat:{chat}\tada\t7 new\t"))
            && lines[2].ends_with(" ago\tMessage 6"),
        "{shown}"
    );
    let v: Value = serde_json::from_str(&srv.ok(&["inbox", "list", "--json"])).unwrap();
    assert_eq!(v, srv.get("/api/inbox"));
    let group = format!("chat:{chat}");
    let shown = srv.ok(&["inbox", "show", &group]);
    assert_eq!(shown.lines().count(), 7, "{shown}");
    assert_eq!(
        srv.ok(&["inbox", "read", &group, "--upto", "5"]),
        format!("{group}: 5 read\n")
    );
    assert_eq!(
        srv.ok(&["inbox", "read", &group, "task:1"]),
        format!("{group}: 2 read\ntask:1: 1 read\n")
    );
    posts(&srv, chat, "One more");
    assert_eq!(srv.ok(&["inbox", "read", "--all"]), "1 read\n");
    for bad in [
        &["inbox", "read"] as &[&str],
        &["inbox", "read", "--all", "server"],
        &["inbox", "read", "task:77"],
        &["inbox", "show", "task:77"],
    ] {
        assert!(!srv.run(bad).status.success(), "{bad:?}");
    }
    assert!(!srv.run_as(bot, &["inbox", "list"]).status.success());
}
