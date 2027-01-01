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
use axe::notification::inbox::{self, ArchiveWhat, Archived, Group, Inbox, ReadWhat, View};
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
    inbox::list(c, &HashMap::new(), View::Inbox, None).unwrap()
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
    notices::owner(c, About::Node("n"), "axe: node n is silent", true).unwrap();
    let out = json!({"runtime":"claude-1","state":"limited","class":"quota_exhausted",
        "quota":{"model":"Fable","resets_at":epoch() + 9000}});
    notices::runtime(c, "n", &out, Some("Fable is used up"), true).unwrap();
    notices::owner(c, About::Server, "A new key was made", true).unwrap();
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
    notices::owner(
        &mut c,
        About::Services(&names),
        "feed, pay keep crashing",
        true,
    )
    .unwrap();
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
    notices::runtime(&mut c, "n", &a, Some("claude-1 needs a login"), true).unwrap();
    let group = inbox::runtime_group("n", "claude-1");
    read(&mut c, &group, 1);
    for (state, waiting) in [("needs_login", true), ("ok", false)] {
        // Another runtime without a login, and without news, has no row.
        let now = HashMap::from([
            (group.clone(), state.to_string()),
            (inbox::runtime_group("n", "codex-1"), "needs_login".into()),
        ]);
        let v = inbox::list(&c, &now, View::Inbox, None).unwrap();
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
        notices::owner(&mut c, About::Node(&format!("n{i}")), "silent", true).unwrap();
    }
    let all = ReadWhat {
        all: true,
        upto: 115,
        ..ReadWhat::default()
    };
    assert_eq!(inbox::read(&mut c, &NoopSink, &all).unwrap().len(), 115);
    let (mut before, mut got, mut pages) = (None, vec![], vec![]);
    loop {
        let v = inbox::list(&c, &HashMap::new(), View::Inbox, before).unwrap();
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
        notices::owner(&mut c, About::Server, &format!("Notice {i}"), true).unwrap();
    }
    let g = one(&c, "server");
    assert_eq!((g.new, g.events.len(), g.more), (40, inbox::NEWEST, true));
    let mut ids: Vec<i64> = g.events.iter().map(|n| n.id).collect();
    let mut before = ids.last().copied();
    while before.is_some() {
        let v = inbox::events(&c, "server", View::Inbox, before).unwrap();
        ids.extend(v.events.iter().map(|n| n.id));
        before = v.next;
    }
    assert_eq!(ids, (121..=160).rev().collect::<Vec<i64>>());
    // At most 200 new ones; the count has them all.
    for i in 0..210 {
        notices::owner(&mut c, About::Node(&format!("m{i}")), "silent", true).unwrap();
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
        ("POST", "/api/inbox/unread".into()),
        ("POST", "/api/inbox/archive".into()),
        ("POST", "/api/inbox/unarchive".into()),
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
    let chat = format!("chat:{chat}");
    for (verb, body, status) in [
        ("archive", json!({"group": chat}), 400),
        ("archive", json!({"group": chat, "upto": 0}), 400),
        ("archive", json!({"group": "task:99", "upto": 1}), 404),
        ("unarchive", json!({"group": "task:99"}), 404),
        ("unarchive", json!({"group": chat, "read": [1]}), 400),
        ("unread", json!({}), 400),
        ("unread", json!({"group": "task:99"}), 404),
    ] {
        let path = format!("/api/inbox/{verb}");
        let (s, v) = send(&srv, TOKEN, "POST", &path, body.clone());
        assert_eq!(s, status, "{verb} {body}: {v}");
    }
    for (path, status) in [
        ("/api/inbox/events", 400),
        ("/api/inbox/events?group=task:99", 404),
        ("/api/inbox?before=x", 400),
        ("/api/inbox?archived=yes", 400),
        ("/api/inbox/events?group=task:99&archived=1", 404),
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

fn archive(c: &mut Connection, group: &str, upto: i64) -> Archived {
    let what = ArchiveWhat {
        group: group.into(),
        upto,
    };
    inbox::archive(c, &NoopSink, &what).unwrap()
}

/// What the log, its deliveries and the owner's read marks hold, but for the
/// numbers of the reads.
fn stored(c: &Connection) -> Vec<String> {
    let all = |sql: &str| -> Vec<String> {
        let mut q = c.prepare(sql).unwrap();
        let n = q.column_count();
        let rows = q.query_map([], |r| {
            let row = (0..n).map(|i| r.get::<_, rusqlite::types::Value>(i));
            Ok(format!("{:?}", row.collect::<Result<Vec<_>, _>>()?))
        });
        rows.unwrap().map(Result::unwrap).collect()
    };
    let mut v = all("SELECT id, read_at, archived_at, inbox_only FROM notifications");
    v.extend(all("SELECT * FROM notification_deliveries"));
    v.extend(all("SELECT chat_id, principal, read_seq FROM chat_members"));
    v
}

fn telegram(c: &mut Connection) {
    let sink = serde_json::from_value(
        json!({"sink":"telegram","enabled":true,"config":{"bot":"ada","delay_seconds":0}}),
    );
    notification::set_sink(c, "owner", &sink.unwrap()).unwrap();
}

fn due(c: &Connection) -> Vec<i64> {
    let due = notification::due_telegram(c, epoch()).unwrap();
    due.into_iter().map(|d| d.notification.id).collect()
}

/// Every kind of thing: archived it is gone from the Inbox and in the archive,
/// undone everything is as it was, the reminder on Telegram too.
#[test]
fn undo_restores_everything() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    telegram(&mut c);
    let all = one_of_each(&mut c);
    let waits = due(&c);
    assert!(!waits.is_empty());
    for (g, ..) in &all {
        let (mut was, at) = (list(&c), stored(&c));
        let done = archive(&mut c, g, i64::MAX);
        let now = list(&c);
        assert_eq!(now.count, was.count - 1, "{g}");
        assert!(now.groups.iter().all(|x| x.group != *g));
        let kept = inbox::list(&c, &HashMap::new(), View::Archive, None).unwrap();
        assert_eq!((kept.count, kept.groups.len()), (now.count, 1));
        assert_eq!((&kept.groups[0].group, kept.groups[0].new), (g, 0));
        inbox::unarchive(&mut c, &NoopSink, &done).unwrap();
        let mut back = list(&c);
        // A read number is used once, and kept.
        for i in [&mut was, &mut back] {
            let events = i.groups.iter_mut().flat_map(|g| &mut g.events);
            events.for_each(|n| n.read_seq = None);
        }
        assert_eq!(back, was, "{g}");
        assert_eq!(stored(&c), at, "{g}");
    }
    assert_eq!(due(&c), waits);
}

/// Undo does not ask again what was settled meanwhile, nor send again what
/// Telegram was just sending.
#[test]
fn undo_leaves_what_happened_since() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    telegram(&mut c);
    let t = task(&mut c, "Ship it");
    state(&mut c, "agent", t, "escalated", None);
    let g = format!("task:{t}");
    let done = archive(&mut c, &g, 1);
    state(&mut c, "agent", t, "in_progress", None);
    inbox::unarchive(&mut c, &NoopSink, &done).unwrap();
    assert_eq!(one(&c, &g).new, 0);
    assert!(due(&c).is_empty());
    // Marked unread by hand after that, it is new, also after an undo.
    inbox::unread(&mut c, &NoopSink, &g).unwrap();
    let done = archive(&mut c, &g, 1);
    inbox::unarchive(&mut c, &NoopSink, &done).unwrap();
    assert_eq!(one(&c, &g).new, 1);

    let chat = with(&mut c, "owner", "ada");
    say(&mut c, "bot:ada", chat, "Hello");
    let sending = notification::due_telegram(&c, epoch()).unwrap();
    let done = archive(&mut c, &format!("chat:{chat}"), 2);
    let d = sending.iter().find(|d| d.notification.id == 2).unwrap();
    notification::settle(&c, d.delivery, "sent").unwrap();
    inbox::unarchive(&mut c, &NoopSink, &done).unwrap();
    assert_eq!(one(&c, &format!("chat:{chat}")).new, 1);
    assert!(!due(&c).contains(&2));
}

/// A notice only the Inbox shows leaves a Desktop banner that still holds.
#[test]
fn an_inbox_notice_closes_no_banner() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    let banners = |c: &Connection| notification::cursor(c, "owner").unwrap().unread;
    let a = |state: &str, class: &str| json!({"runtime":"claude-1","state":state,"class":class});
    let needs = a("needs_login", "auth_invalid");
    notices::runtime(&mut c, "n", &needs, Some("needs a login"), true).unwrap();
    notices::owner(&mut c, About::Node("n"), "silent", true).unwrap();
    assert_eq!(banners(&c), 2);
    let failed = a("needs_login", "login_failed");
    notices::runtime(&mut c, "n", &failed, Some("the login failed"), false).unwrap();
    notices::owner(&mut c, About::Node("n"), "still silent", false).unwrap();
    assert_eq!(banners(&c), 2);
    assert_eq!(one(&c, "runtime:n:claude-1").new, 2);
    // It works again: nothing is left to do.
    let works = a("ok", "login_ok");
    notices::runtime(&mut c, "n", &works, Some("works"), false).unwrap();
    assert_eq!(banners(&c), 1);
    assert_eq!(one(&c, "runtime:n:claude-1").new, 1);
}

/// Telegram repeats what stays unread, never what the owner has seen.
#[test]
fn telegram_does_not_repeat_what_is_marked_unread() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    telegram(&mut c);
    let chat = with(&mut c, "owner", "ada");
    let g = format!("chat:{chat}");
    say(&mut c, "bot:ada", chat, "Hello");
    assert_eq!(due(&c), [1]);
    read(&mut c, &g, 1);
    assert_eq!(inbox::unread(&mut c, &NoopSink, &g).unwrap(), [1]);
    assert_eq!(one(&c, &g).new, 1);
    assert!(due(&c).is_empty());
    // Nor does an archive of it that is undone: an earlier read called it off.
    c.execute(
        "UPDATE notification_deliveries SET sent_at='2020-01-01T00:00:00Z'",
        [],
    )
    .unwrap();
    let done = archive(&mut c, &g, 1);
    inbox::unarchive(&mut c, &NoopSink, &done).unwrap();
    assert_eq!(one(&c, &g).new, 1);
    assert!(due(&c).is_empty());
}

fn set_time(c: &Connection, id: i64, column: &str, days: i64) {
    let at = bot::ts(epoch() - days * 86_400);
    c.execute(
        &format!("UPDATE notifications SET {column}=?2 WHERE id=?1"),
        rusqlite::params![id, at],
    )
    .unwrap();
}

fn ids(c: &Connection) -> Vec<i64> {
    let mut q = c
        .prepare("SELECT id FROM notifications ORDER BY id")
        .unwrap();
    let rows = q.query_map([], |r| r.get(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

#[test]
fn old_events_go_but_not_what_waits() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = open(&dir);
    telegram(&mut c);
    let prune = |c: &mut Connection, runtimes: &HashMap<String, String>| {
        inbox::prune(c, runtimes, epoch(), inbox::PRUNE_BATCH).unwrap()
    };
    let node = |c: &mut Connection, i: i64| {
        notices::owner(c, About::Node(&format!("n{i}")), "silent", true).unwrap();
    };
    // 1: read long ago. 2: read lately, though old. 3: archived lately, though
    // read long ago. 4: unread for months. 5: unread for over a year.
    (1..=5).for_each(|i| node(&mut c, i));
    for i in 1..=5 {
        set_time(&c, i, "created_at", 400);
    }
    for i in 1..=3 {
        read(&mut c, &format!("node:n{i}"), i);
    }
    archive(&mut c, "node:n3", 3);
    set_time(&c, 1, "read_at", 91);
    set_time(&c, 2, "read_at", 89);
    set_time(&c, 3, "read_at", 91);
    set_time(&c, 4, "created_at", 364);
    // 6: the question of a task that still waits, with its delivery.
    let t = task(&mut c, "Ship it");
    state(&mut c, "agent", t, "escalated", None);
    // 7, 8: a runtime's login.
    for node in ["a", "b"] {
        let a = json!({"runtime":"claude-1","state":"needs_login","class":"auth_invalid"});
        notices::runtime(&mut c, node, &a, Some("needs a login"), true).unwrap();
    }
    for i in 6..=8 {
        set_time(&c, i, "created_at", 400);
    }
    // 9: the newest read, 10: the newest event.
    (9..=10).for_each(|i| node(&mut c, i));
    for g in [
        "task:1",
        "runtime:a:claude-1",
        "runtime:b:claude-1",
        "node:n9",
    ] {
        read(&mut c, g, 9);
    }
    for i in 6..=9 {
        set_time(&c, i, "read_at", 200);
    }
    set_time(&c, 10, "created_at", 400);
    // No node has said yet what its runtimes are.
    let before = notification::GENERATION.load(std::sync::atomic::Ordering::Relaxed);
    assert_eq!(prune(&mut c, &HashMap::new()), 2);
    assert!(notification::GENERATION.load(std::sync::atomic::Ordering::Relaxed) > before);
    assert_eq!(ids(&c), [2, 3, 4, 6, 7, 8, 9, 10]);
    let states = HashMap::from([
        ("runtime:a:claude-1".to_string(), "needs_login".to_string()),
        ("runtime:b:claude-1".to_string(), "ok".to_string()),
    ]);
    assert_eq!(prune(&mut c, &states), 1);
    assert_eq!(ids(&c), [2, 3, 4, 6, 7, 9, 10]);
    // The next event and the next read follow the highest numbers.
    node(&mut c, 11);
    assert_eq!(ids(&c).last(), Some(&11));
    read(&mut c, "node:n11", 11);
    let seq = |c: &Connection, id| notification::get(c, "owner", id).unwrap().read_seq;
    assert_eq!(seq(&c, 11), seq(&c, 9).map(|s| s + 1));
    // The task is settled: its event and delivery go.
    state(&mut c, "agent", t, "in_progress", None);
    assert_eq!(prune(&mut c, &states), 3);
    assert_eq!(ids(&c), [2, 3, 4, 7, 11]);
    // One of long ago that the owner marked unread stays.
    inbox::unread(&mut c, &NoopSink, "node:n2").unwrap();
    assert_eq!(prune(&mut c, &states), 0);
    assert!(ids(&c).contains(&2));
    let left: i64 = c
        .query_row("SELECT COUNT(*) FROM notification_deliveries", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(left, 0);
}

/// One device archives a chat as it showed it while another reads on: every
/// event is read, and undo keeps what was read there.
#[test]
fn one_device_archives_while_another_reads() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    let g = format!("chat:{chat}");
    let post = |verb: &str, body: Value| {
        let (s, v) = send(&srv, TOKEN, "POST", &format!("/api/inbox/{verb}"), body);
        assert_eq!(s, 200, "{verb}: {v}");
        v
    };
    for round in 0..6 {
        let sent: Vec<i64> = (0..3)
            .map(|i| posts(&srv, chat, &format!("Message {round} {i}")))
            .collect();
        let v = srv.get("/api/inbox")["groups"][0]["events"].clone();
        let id = |i: usize| v[2 - i]["id"].as_i64().unwrap();
        let done = std::thread::scope(|s| {
            let a = s.spawn(|| post("archive", json!({"group": g, "upto": id(1)})));
            let b = s.spawn(|| post("read", json!({"group": g, "upto": id(2)})));
            b.join().unwrap();
            a.join().unwrap()
        });
        let row = &srv.get("/api/inbox")["groups"][0];
        assert_eq!(
            (&row["new"], &row["events"][0]["id"]),
            (&json!(0), &json!(id(2)))
        );
        assert_eq!(row["events"].as_array().unwrap().len(), 1, "{row}");
        let mark = || {
            let c = srv.get(&format!("/api/chats/{chat}"));
            let of = c["members"].as_array().unwrap().iter();
            let me = of.clone().find(|m| m["principal"] == "owner").unwrap();
            me["read_seq"].as_i64().unwrap()
        };
        assert_eq!(mark(), sent[2]);
        assert_eq!(done["archived"], json!([id(0), id(1)]));
        post("unarchive", done);
        assert_eq!(mark(), sent[2]);
        assert_eq!(srv.get("/api/inbox")["count"], 0);
        post("archive", json!({"group": g, "upto": id(2)}));
    }
}

/// Another device and the chat follow an archive, its undo and a mark unread;
/// a read of an event that is unread again does not end the stream.
#[test]
fn archive_and_unread_reach_every_device() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, chat) = served(&dir);
    let g = format!("chat:{chat}");
    let sent = [posts(&srv, chat, "One"), posts(&srv, chat, "Two")];
    let post = |verb: &str, body: Value| {
        let (s, v) = send(&srv, TOKEN, "POST", &format!("/api/inbox/{verb}"), body);
        assert_eq!(s, 200, "{verb}: {v}");
        v
    };
    let mut ws = socket(&srv, "topics=1");
    next(&mut ws, |v| (v["type"] == "ready").then_some(()));
    // Both frames, in any order: the Inbox changed, and the chat's own.
    let hears = |ws: &mut Ws, kind: &str| {
        let (mut topic, mut frame) = (false, None);
        while !topic || frame.is_none() {
            next(ws, |v| {
                match v["type"].as_str()? {
                    "topics_changed" => topic |= v["topics"].as_array()?.contains(&json!("inbox")),
                    t if t == kind => frame = Some(v.clone()),
                    _ => return None,
                }
                Some(())
            });
        }
        frame.unwrap()
    };
    let done = post("archive", json!({"group": g, "upto": 2}));
    assert_eq!(
        done,
        json!({"group": g, "archived": [1, 2], "read": [1, 2], "mark": {"from": 0, "to": sent[1]}})
    );
    assert_eq!(hears(&mut ws, "read_cursor_updated")["seq"], sent[1]);
    assert_eq!(srv.get("/api/inbox")["groups"], json!([]));
    assert_eq!(srv.get("/api/inbox?archived=1")["groups"][0]["group"], g);
    // The whole chat comes again: a client takes a read mark only forward.
    assert_eq!(post("unarchive", done), json!({"unarchived": [1, 2]}));
    assert_eq!(hears(&mut ws, "chat_changed")["chat"]["unread"], 2);
    post("read", json!({"group": g, "upto": 2}));
    hears(&mut ws, "read_cursor_updated");
    assert_eq!(post("unread", json!({"group": g})), json!({"unread": [2]}));
    assert_eq!(hears(&mut ws, "chat_changed")["chat"]["unread"], 1);
    let c = srv.get(&format!("/api/chats/{chat}"));
    assert_eq!(c["unread"], 1);
    assert_eq!(post("unread", json!({"group": g})), json!({"unread": []}));
    // A new message and the next read still come, on this stream and a new one.
    posts(&srv, chat, "Three");
    let n = hears(&mut ws, "notification");
    assert_eq!(n["id"], 3);
    let mut late = socket(&srv, "after_notif=0");
    let hello = next(&mut late, |v| (v["type"] == "hello").then(|| v.clone()));
    assert_eq!(hello["notifications"]["unread"], 2);
    post("read", json!({"group": g, "upto": 3}));
    for ws in [&mut ws, &mut late] {
        let ids = next(ws, |v| {
            let read = v["type"] == "notification_read";
            (read && v["ids"].as_array()?.contains(&json!(3))).then(|| v["ids"].clone())
        });
        assert_eq!(ids, json!([2, 3]));
    }
    post("archive", json!({"group": g, "upto": 3}));
    posts(&srv, chat, "Four");
    let row = &srv.get("/api/inbox")["groups"][0];
    assert_eq!((&row["new"], &row["more"]), (&json!(1), &json!(false)));
    assert_eq!(row["events"].as_array().unwrap().len(), 1, "{row}");
}

/// Server notices that go to Telegram only, also with no Telegram at all: in
/// the Inbox once, and never on Desktop.
#[test]
fn telegram_notices_reach_the_inbox_alone() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = served(&dir);
    let alert = |state: &str, class: &str| {
        let body = json!({"id":"one","runtime":"claude-1","harness":"claude-code",
            "state":state,"class":class});
        let (s, v) = send(&srv, TOKEN, "POST", "/api/dispatcher/runtime-alert", body);
        assert_eq!((s, &v["sent"]), (200, &json!(false)), "{v}");
    };
    let mut ws = socket(&srv, "topics=1");
    next(&mut ws, |v| (v["type"] == "ready").then_some(()));
    alert("needs_login", "auth_invalid");
    hears_inbox(&mut ws);
    alert("needs_login", "auth_invalid");
    let g = "runtime:one:claude-1";
    let row = srv.get("/api/inbox")["groups"][0].clone();
    assert_eq!(
        (&row["group"], &row["new"]),
        (&json!(g), &json!(1)),
        "{row}"
    );
    srv.ok(&["bot", "add", "bo"]);
    let grant = ["iam", "grant", "bot:ada", "--perm", "bot.control"];
    srv.ok(&[&grant[..], &["--on", "bot:bo"]].concat());
    let all = srv.get("/api/inbox");
    assert_eq!(all["groups"][0]["group"], "server", "{all}");
    let log = srv.get("/api/notifications");
    assert_eq!(log["notifications"], json!([]));
    assert_eq!(log["cursor"]["unread"], 0);
    // Each word on it counts, also one that was said before.
    for _ in 0..2 {
        alert("ok", "login_ok");
        let row = srv.get("/api/inbox")["groups"][0].clone();
        assert_eq!(row["events"][0]["kind"], "server.runtime_result", "{row}");
        alert("needs_login", "auth_invalid");
        let row = srv.get("/api/inbox")["groups"][0].clone();
        assert_eq!(row["events"][0]["kind"], "server.runtime", "{row}");
    }
    srv.ok(&["inbox", "read", g]);
    alert("ok", "login_ok");
    let row = srv.get("/api/inbox")["groups"][0].clone();
    assert_eq!(
        (&row["group"], &row["new"]),
        (&json!(g), &json!(1)),
        "{row}"
    );
    assert_eq!(row["events"][0]["kind"], "server.runtime_result");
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
    assert_eq!(
        srv.ok(&["inbox", "unread", &group]),
        format!("{group}: unread\n")
    );
    assert_eq!(
        srv.ok(&["inbox", "unread", &group]),
        format!("{group}: new already\n")
    );
    assert!(srv.ok(&["inbox", "list"]).starts_with("1 new\n"));
    assert_eq!(
        srv.ok(&["inbox", "archive", &group, "task:1", "--upto", "8"]),
        format!("{group}: 7 archived\ntask:1: 1 archived\n")
    );
    let shown = srv.ok(&["inbox", "list"]);
    assert!(shown.starts_with("1 new\n") && shown.lines().count() == 2);
    let kept = srv.ok(&["inbox", "list", "--archived"]);
    assert!(
        kept.starts_with("  task:1\t") && kept.lines().count() == 2,
        "{kept}"
    );
    let shown = srv.ok(&["inbox", "show", &group, "--archived"]);
    assert_eq!(shown.lines().count(), 7, "{shown}");
    assert_eq!(
        srv.ok(&["inbox", "unarchive", &group]),
        format!("{group}: 7 back\n")
    );
    assert!(!srv.run(&["inbox", "archive", "task:1"]).status.success());
    for bad in [
        &["inbox", "read"] as &[&str],
        &["inbox", "archive"],
        &["inbox", "unread", "task:77"],
        &["inbox", "read", "--all", "server"],
        &["inbox", "read", "task:77"],
        &["inbox", "show", "task:77"],
    ] {
        assert!(!srv.run(bad).status.success(), "{bad:?}");
    }
    assert!(!srv.run_as(bot, &["inbox", "list"]).status.success());
}
