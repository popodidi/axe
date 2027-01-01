//! Principal-owned subscriptions and notifications (schema v54, store doc
//! harvis/docs/decisions/axe-desktop-notifications-design.md): the
//! migration of every v53 bot subscription to the principal-keyed table,
//! the owner's subscriptions writing one notification per event (task,
//! service, chat), reads on any surface, and on a real server the access
//! rules, the CLI and the chat socket's notification frames.
mod common;

use std::collections::BTreeMap;
use std::time::Duration;

use axe::bot::{self, NewBot};
use axe::db::{self, Actor, Changes, NewTask};
use axe::messaging::{self as chat, NewChat, Post};
use axe::notification::{self, Query, ReadWhat};
use axe::remote::epoch;
use axe::service::{self, NewService, Status};
use axe::subscription::{self as sub, Change, Target};
use common::{Server, TOKEN};
use rusqlite::Connection;
use serde_json::{json, Value};

fn agent() -> Actor {
    Actor::new("agent")
}

fn owner() -> Actor {
    Actor::new("human")
}

fn new_bot(name: &str, label: &str) -> NewBot {
    NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: "I".into(),
        conduct: "C".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![label.into()],
    }
}

fn task(c: &mut Connection, label: &str) -> i64 {
    let t = NewTask {
        agent: None,
        title: "Ship the thing",
        detail: "",
        state: "pending",
    };
    let f = db::Fields {
        labels: vec![label.into()],
        ..Default::default()
    };
    common::add_task_full(c, &agent(), &t, &[], None, None, &f).unwrap()
}

fn set_state(c: &mut Connection, who: &Actor, id: i64, state: &str) {
    let ch = Changes {
        state: Some(state.into()),
        ..Default::default()
    };
    assert!(db::set_task(c, who, id, &ch).unwrap());
}

fn owner_sub(c: &mut Connection, ch: Change) -> sub::Subscription {
    sub::subscribe_as(c, &owner(), "owner", &ch, "", epoch()).unwrap()
}

fn events(list: &[&str]) -> Option<Vec<String>> {
    Some(list.iter().map(|e| e.to_string()).collect())
}

fn all_of(c: &Connection) -> Vec<notification::Notification> {
    notification::list(c, "owner", &Query::default()).unwrap()
}

fn kinds(c: &Connection) -> Vec<String> {
    let mut k: Vec<String> = all_of(c).into_iter().map(|n| n.kind).collect();
    k.reverse();
    k
}

/// A v53 database (`fixtures/schema-v53.sql`, as a fresh v53 server
/// creates it) with one bot subscription of each target kind, one bound to
/// a context: every row moves to `subscriptions` keyed by the bot's
/// principal with all its fields, the old table is gone, reopening changes
/// nothing, and the moved label subscription still wakes the bot.
#[test]
fn v53_bot_subscriptions_move_to_principal_subscriptions_and_still_wake() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v53.db");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(include_str!("fixtures/schema-v53.sql"))
        .unwrap();
    c.pragma_update(None, "user_version", 53).unwrap();
    c.execute_batch(
        "INSERT INTO bots (id, name, agent, state, created_at, updated_at, labels, node)
           VALUES (1, 'cos', 'fake', 'active', 'x', 'x', '[\"p\"]', 'node:default');
         INSERT INTO bot_subscriptions (id, bot_id, target_kind, target_id, wake_events,
             ride_events, batch_seconds, created_at, updated_at, context_key)
           VALUES (1, 1, 'all', '*', '[\"escalated\"]', '[\"new\"]', 300, 'c', 'u', NULL),
                  (2, 1, 'task', '42', '[\"done\"]', '[]', 60, 'c', 'u', NULL),
                  (3, 1, 'service', '*', '[\"crash_loop\"]', '[]', 60, 'c', 'u', NULL),
                  (4, 1, 'routine', '3', '[\"failed\"]', '[]', 60, 'c', 'u', NULL),
                  (5, 1, 'label', 'p', '[\"escalated\",\"owned:done\"]', '[\"new\",\"done\"]',
                   120, 'c', 'u', 'telegram:7');",
    )
    .unwrap();
    drop(c);

    let c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, db::SCHEMA_VERSION);
    let old: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='bot_subscriptions')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!old, "the old table is dropped");
    type Row = (
        i64,
        String,
        Option<i64>,
        String,
        String,
        String,
        i64,
        Option<String>,
    );
    let rows: Vec<Row> = c
        .prepare(
            "SELECT id, principal, bot_id, target_kind, target_id, wake_events, batch_seconds,
               context_key FROM subscriptions ORDER BY id",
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
                r.get(6)?,
                r.get(7)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(rows.len(), 5, "{rows:?}");
    for r in &rows {
        assert_eq!((r.1.as_str(), r.2), ("bot:cos", Some(1)), "{r:?}");
    }
    assert_eq!(
        rows[4],
        (
            5,
            "bot:cos".into(),
            Some(1),
            "label".into(),
            "p".into(),
            "[\"escalated\",\"owned:done\"]".into(),
            120,
            Some("telegram:7".into())
        )
    );
    let label = sub::list(&c, "cos")
        .unwrap()
        .into_iter()
        .find(|s| s.target_kind == "label")
        .unwrap();
    assert_eq!(label.principal, "bot:cos");
    assert_eq!(label.ride, ["new", "done"]);
    assert_eq!(label.owned, ["done"]);
    drop(c);
    // Reopening runs nothing again.
    let mut c = db::open(&path).unwrap();
    let n: i64 = c
        .query_row("SELECT COUNT(*) FROM subscriptions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 5);
    // The moved label subscription hears an escalation of a task labelled p.
    let t = task(&mut c, "p");
    set_state(&mut c, &agent(), t, "escalated");
    let fed: Vec<(i64, String, String)> = c
        .prepare("SELECT task_id, event, mode FROM bot_feed WHERE bot_id=1 ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        fed,
        vec![
            (t, "new".to_string(), "ride".to_string()),
            (t, "escalated".to_string(), "wake".to_string())
        ]
    );
    // And nothing was written for the owner, who subscribed to nothing.
    assert!(all_of(&c).is_empty());
}

/// The owner's subscriptions notify, once per event: escalations on all
/// (default), a muted label decides before all, a watch adds `done` and is
/// dropped then; the owner's own action is no notification and reads the
/// task's; a bot's subscription is untouched by the owner's.
#[test]
fn owner_task_subscriptions_write_one_notification_per_event() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &owner(), &new_bot("cos", "p"), epoch()).unwrap();
    let all = owner_sub(
        &mut c,
        Change {
            all: true,
            ..Change::default()
        },
    );
    assert_eq!(
        (all.principal.as_str(), all.wake.clone()),
        ("owner", vec!["escalated".to_string()])
    );
    owner_sub(
        &mut c,
        Change {
            label: Some("noisy".into()),
            wake: events(&[]),
            ..Change::default()
        },
    );
    let a = task(&mut c, "p");
    set_state(&mut c, &agent(), a, "escalated");
    assert_eq!(kinds(&c), ["task.escalated"]);
    let n = &all_of(&c)[0];
    assert_eq!(n.source_ref, format!("task:{a}"));
    assert_eq!(n.title, format!("Escalated · task #{a}"));
    assert_eq!(n.body, "Ship the thing");
    assert_eq!(n.severity, "high");
    assert_eq!(n.origin_channel, "");
    assert!(n.read_at.is_none());
    // Muted label: no notification.
    let quiet = task(&mut c, "noisy");
    set_state(&mut c, &agent(), quiet, "escalated");
    assert_eq!(kinds(&c), ["task.escalated"]);
    // A watch on `a` hears done (and is dropped then).
    owner_sub(
        &mut c,
        Change {
            task: Some(a),
            ..Change::default()
        },
    );
    set_state(&mut c, &agent(), a, "pending");
    set_state(&mut c, &agent(), a, "done");
    assert_eq!(kinds(&c), ["task.escalated", "task.done"]);
    assert!(sub::list_of(&c, "owner")
        .unwrap()
        .iter()
        .all(|s| s.target_kind != "task"));
    // The owner acting on a task reads its notifications, and is told nothing.
    let b = task(&mut c, "p");
    set_state(&mut c, &agent(), b, "escalated");
    let unread = |c: &Connection| {
        notification::list(
            c,
            "owner",
            &Query {
                unread: true,
                ..Query::default()
            },
        )
        .unwrap()
        .len()
    };
    let before = unread(&c);
    set_state(&mut c, &owner(), b, "pending");
    assert_eq!(unread(&c), before - 1);
    let read = all_of(&c)
        .into_iter()
        .find(|n| n.source_ref == format!("task:{b}"))
        .unwrap();
    assert!(
        read.read_at.is_some() && read.read_seq.is_some(),
        "{read:?}"
    );
    // Owner subscriptions refuse what only wakes take.
    let e = sub::subscribe_as(
        &mut c,
        &owner(),
        "owner",
        &Change {
            all: true,
            batch_seconds: Some(60),
            ..Change::default()
        },
        "",
        epoch(),
    )
    .unwrap_err();
    assert!(e.to_string().contains("only events"), "{e}");
    // A bot cannot take a chat target.
    let e = sub::subscribe_as(
        &mut c,
        &agent(),
        "bot:cos",
        &Change {
            chat: Some("*".into()),
            ..Change::default()
        },
        "why",
        epoch(),
    )
    .unwrap_err();
    assert!(e.to_string().contains("owner's"), "{e}");
    // Removing one.
    sub::unsubscribe_as(&mut c, &owner(), "owner", &Target::Label(Some("noisy")), "").unwrap();
    assert!(sub::list_of(&c, "owner")
        .unwrap()
        .iter()
        .all(|s| s.target_kind != "label"));
}

/// Service failures notify the owner's `service *` subscription with the
/// service as the source.
#[test]
fn service_failures_notify_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &owner(), &new_bot("cos", "p"), epoch()).unwrap();
    owner_sub(
        &mut c,
        Change {
            service: Some("*".into()),
            ..Change::default()
        },
    );
    let svc = NewService {
        command: "sleep 1".into(),
        cwd: None,
        env: BTreeMap::new(),
        restart: "on-failure".into(),
        schedule: None,
        tunnel: None,
        api_token: false,
        tunnel_public: false,
    };
    axe::remote::register(&c, &json!({"id":"d","generation":"g"})).unwrap();
    service::put(&mut c, &agent(), "cos", "svc", &svc, None).unwrap();
    let report = |c: &mut Connection, st: Status| {
        let mut m = BTreeMap::new();
        m.insert("cos/svc".to_string(), st);
        service::report(c, "d", "g", &m, None).unwrap();
    };
    report(
        &mut c,
        Status {
            state: "running".into(),
            pid: Some(42),
            started_at: Some("2026-12-09T00:00:00Z".into()),
            ..Status::default()
        },
    );
    report(
        &mut c,
        Status {
            state: "backoff".into(),
            started_at: Some("2026-12-09T00:00:00Z".into()),
            last_exit: Some("exit 7".into()),
            failures: 1,
            ..Status::default()
        },
    );
    assert_eq!(kinds(&c), ["service.failed"]);
    let n = &all_of(&c)[0];
    assert_eq!(
        (n.source_ref.as_str(), n.severity.as_str()),
        ("service:svc", "high")
    );
}

/// Chat messages: a bot's message in the owner's chat notifies by the
/// owner's chat rules (chat, then bot, then every chat; empty mutes), a
/// mention is marked; the owner's reply or read cursor reads them and
/// drops their pending deliveries.
#[test]
fn chat_messages_notify_and_reading_the_chat_reads_them() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    for n in ["a", "b"] {
        bot::create(&mut c, &owner(), &new_bot(n, "p"), epoch()).unwrap();
    }
    let new = |c: &mut Connection, with: &str| {
        chat::create(
            c,
            &chat::NoopSink,
            "owner",
            &NewChat {
                title: None,
                with: vec![with.into()],
                bot_wake: None,
            },
            epoch(),
        )
        .unwrap()
        .id
    };
    let ca = new(&mut c, "a");
    let cb = new(&mut c, "b");
    let post = |c: &mut Connection, who: &str, chat: i64, text: &str| {
        chat::post(
            c,
            &chat::NoopSink,
            who,
            chat,
            &Post {
                text: text.into(),
                client: "headless_cli".into(),
                ..Post::default()
            },
            epoch() * 1000,
        )
        .unwrap()
        .id
    };
    // Nothing subscribed: nothing written.
    post(&mut c, "bot:a", ca, "hi");
    assert!(all_of(&c).is_empty());
    owner_sub(
        &mut c,
        Change {
            chat: Some("*".into()),
            ..Change::default()
        },
    );
    owner_sub(
        &mut c,
        Change {
            bot: Some("b".into()),
            wake: events(&["mention"]),
            ..Change::default()
        },
    );
    let m1 = post(&mut c, "bot:a", ca, "Build is green");
    post(&mut c, "bot:b", cb, "just chatting");
    let m3 = post(&mut c, "bot:b", cb, "@owner please decide");
    assert_eq!(kinds(&c), ["chat.message", "chat.mention"]);
    let n = all_of(&c);
    let (mention, msg) = (&n[0], &n[1]);
    assert_eq!(msg.source_ref, format!("chat:{ca}:{m1}"));
    assert_eq!(msg.origin_channel, format!("axe_chat:{ca}"));
    assert_eq!(
        (msg.title.as_str(), msg.body.as_str()),
        ("a", "Build is green")
    );
    assert_eq!(msg.data["chat_id"], ca);
    assert_eq!(msg.data["message_id"], m1);
    assert_eq!(mention.data["message_id"], m3);
    // A bot's HTML or Markdown message previews as plain text.
    post(
        &mut c,
        "bot:a",
        ca,
        "Queued: <a href=\"https://example.com/tasks/7\">thread focus button</a> \
         (full-screen ...)\n**Next**: see [docs](https://example.com) &amp; `x`",
    );
    assert_eq!(
        all_of(&c)[0].body,
        "Queued: thread focus button (full-screen ...) Next: see docs & x"
    );
    c.execute("DELETE FROM notifications WHERE id=?1", [all_of(&c)[0].id])
        .unwrap();
    // A pending delivery of the first is dropped when it is read.
    c.execute(
        "INSERT INTO notification_deliveries (notification_id, sink, due_at)
         VALUES (?1, 'telegram', '2099-01-01T00:00:00Z')",
        [msg.id],
    )
    .unwrap();
    // The owner's read cursor in chat a reads its notification only.
    chat::mark_read(&mut c, &chat::NoopSink, "owner", ca, m1).unwrap();
    let n = all_of(&c);
    assert!(n[1].read_at.is_some() && n[0].read_at.is_none(), "{n:?}");
    let outcome: String = c
        .query_row(
            "SELECT outcome FROM notification_deliveries WHERE notification_id=?1",
            [n[1].id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(outcome, "read");
    let reads = notification::reads_after(&c, "owner", 0).unwrap();
    assert_eq!(reads.len(), 1);
    // The owner replying in chat b reads the mention.
    post(&mut c, "owner", cb, "done");
    assert!(all_of(&c).iter().all(|n| n.read_at.is_some()));
    // Muting chat b by its id wins over the bot rule.
    owner_sub(
        &mut c,
        Change {
            chat: Some(cb.to_string()),
            wake: events(&[]),
            ..Change::default()
        },
    );
    post(&mut c, "bot:b", cb, "@owner again");
    assert_eq!(all_of(&c).len(), 2);
    // Read by id, all, and the cursor.
    post(&mut c, "bot:a", ca, "more");
    let id = all_of(&c)[0].id;
    let r = notification::read(
        &mut c,
        "owner",
        &ReadWhat {
            source: Some(format!("chat:{ca}")),
            ..ReadWhat::default()
        },
    )
    .unwrap();
    assert_eq!(r, vec![id]);
    let cur = notification::cursor(&c, "owner").unwrap();
    assert_eq!((cur.last, cur.unread), (id, 0));
    // A renamed bot keeps its principal's rows and the owner's bot rule.
    bot::rename(&mut c, &owner(), "b", "bee", "test", None).unwrap();
    let subs = sub::list_of(&c, "owner").unwrap();
    assert!(
        subs.iter().any(|s| s.bot.as_deref() == Some("bee")),
        "{subs:?}"
    );
}

type Ws = tungstenite::WebSocket<std::net::TcpStream>;

#[test]
fn telegram_deliveries_queue_on_create_and_settle_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &owner(), &new_bot("cos", "p"), epoch()).unwrap();
    owner_sub(
        &mut c,
        Change {
            all: true,
            ..Change::default()
        },
    );
    let sink = |c: &mut Connection, enabled: bool, config: Value| {
        notification::set_sink(
            c,
            "owner",
            &notification::SinkChange {
                sink: "telegram".into(),
                enabled: Some(enabled),
                config: Some(config),
            },
        )
        .unwrap()
    };
    let deliveries = |c: &Connection| -> Vec<(i64, Option<String>)> {
        c.prepare("SELECT notification_id, outcome FROM notification_deliveries ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    // Off: nothing queued.
    let a = task(&mut c, "p");
    set_state(&mut c, &agent(), a, "escalated");
    assert!(deliveries(&c).is_empty());
    // On with no delay: due now, through the named bot.
    sink(&mut c, true, json!({"bot": "bot:cos", "delay_seconds": 0}));
    let b = task(&mut c, "p");
    set_state(&mut c, &agent(), b, "escalated");
    let due = notification::due_telegram(&c, epoch()).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(
        (due[0].bot.as_str(), due[0].notification.source_ref.clone()),
        ("cos", format!("task:{b}"))
    );
    notification::settle(&c, due[0].delivery, "sent").unwrap();
    // Settled once: a later read keeps "sent".
    notification::read(
        &mut c,
        "owner",
        &ReadWhat {
            all: true,
            ..ReadWhat::default()
        },
    )
    .unwrap();
    assert_eq!(deliveries(&c)[0].1.as_deref(), Some("sent"));
    // The default delay: not due yet.
    sink(&mut c, true, json!({"bot": "cos"}));
    let d = task(&mut c, "p");
    set_state(&mut c, &agent(), d, "escalated");
    assert!(notification::due_telegram(&c, epoch()).unwrap().is_empty());
    let later = epoch() + notification::DEFAULT_DELAY_SECONDS;
    assert_eq!(notification::due_telegram(&c, later).unwrap().len(), 1);
    // Turned off before it went: settled "disabled", never sent.
    sink(&mut c, false, json!({"bot": "cos"}));
    assert!(notification::due_telegram(&c, later).unwrap().is_empty());
    assert_eq!(
        deliveries(&c).last().unwrap().1.as_deref(),
        Some("disabled")
    );

    // The text: title, then the body cut at the cap.
    let mut n = notification::get(&c, "owner", deliveries(&c)[0].0).unwrap();
    n.body = "x".repeat(notification::TELEGRAM_BODY_CAP + 5);
    let t = notification::telegram_text(&n);
    assert!(
        t.starts_with(&format!("{}\nxxx", n.title)) && t.ends_with('…'),
        "{t}"
    );
    n.body = " ".into();
    assert_eq!(notification::telegram_text(&n), n.title);
}

fn socket(srv: &Server, query: &str, bearer: &str) -> Ws {
    use tungstenite::client::IntoClientRequest;
    let host = srv.url.trim_start_matches("http://");
    let s = std::net::TcpStream::connect(host).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let mut req = format!("ws://{host}/api/chat/ws?{query}")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {bearer}").parse().unwrap());
    tungstenite::client(req, s).unwrap().0
}

/// The next JSON frame.
fn next(ws: &mut Ws) -> Value {
    loop {
        match ws.read().unwrap() {
            tungstenite::Message::Text(t) => return serde_json::from_str(&t).unwrap(),
            tungstenite::Message::Close(f) => panic!("closed: {f:?}"),
            _ => {}
        }
    }
}

/// The next frame of `kind`, skipping chat frames.
fn next_of(ws: &mut Ws, kind: &str) -> Value {
    loop {
        let v = next(ws);
        if v["type"] == kind {
            return v;
        }
    }
}

fn send(srv: &Server, bearer: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"));
    let r = if method == "GET" {
        r.call()
    } else {
        r.send_json(body)
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{e}"),
    }
}

/// End to end: the owner sets its subscriptions with the CLI; a bot reads
/// and changes only its own (403 on the owner's, by read and by the
/// owned-work gate); an escalation and a bot's chat message reach the
/// owner's socket as `notification` frames (the hello naming the log's
/// cursor), a read over the API as `notification_read`, and
/// `after_notif` replays what is still unread.
#[test]
fn owner_notifications_reach_the_socket_and_reads_follow() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let f = dir.path().join("bot.json");
    std::fs::write(&f, json!({"name": "cos", "labels": ["p"]}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let made = srv.ok(&["chat", "new", "--with", "cos", "--json"]);
    let chat = serde_json::from_str::<Value>(&made).unwrap()["id"]
        .as_i64()
        .unwrap();
    srv.ok(&["subscription", "set", "--all"]);
    srv.ok(&[
        "subscription",
        "set",
        "--all-chats",
        "--events",
        "message,mention",
    ]);
    let listed = srv.ok(&["subscription", "list"]);
    assert!(
        listed.contains("chat *\tevents=message,mention"),
        "{listed}"
    );
    // A bot: its own (default principal) yes, the owner's no.
    let bot = common::key_for(&srv.db, "bot:cos");
    let (s, v) = send(&srv, &bot, "GET", "/api/subscriptions", Value::Null);
    assert_eq!((s, v["principal"].as_str()), (200, Some("bot:cos")), "{v}");
    let (s, _) = send(
        &srv,
        &bot,
        "GET",
        "/api/notifications?principal=owner",
        Value::Null,
    );
    assert_eq!(s, 403);
    let (s, v) = send(
        &srv,
        &bot,
        "POST",
        "/api/subscriptions",
        json!({"principal": "owner", "all": true, "actor": "bot:cos"}),
    );
    assert_eq!(s, 403, "{v}");
    let (s, v) = send(
        &srv,
        &bot,
        "POST",
        "/api/subscriptions",
        json!({"label": "p", "wake": ["escalated"], "why": "test", "actor": "bot:cos"}),
    );
    assert_eq!((s, v["principal"].as_str()), (200, Some("bot:cos")), "{v}");

    let mut ws = socket(&srv, "", TOKEN);
    let hello = next(&mut ws);
    assert_eq!(hello["type"], "hello");
    assert_eq!(
        hello["notifications"],
        json!({"last": 0, "read_seq": 0, "unread": 0})
    );
    next_of(&mut ws, "ready");
    // An escalation by an agent.
    let added = srv.ok_as(
        "bot:cos",
        &[
            "task",
            "add",
            "--title",
            "Ship the thing",
            "--label",
            "p",
            "--owner",
            "bot:cos",
        ],
    );
    let id: i64 = added
        .split(|c: char| !c.is_ascii_digit())
        .find(|w| !w.is_empty())
        .unwrap()
        .parse()
        .unwrap();
    srv.ok_as(
        "bot:cos",
        &[
            "task",
            "escalate",
            &id.to_string(),
            "--blocked",
            "b",
            "--resolver",
            "r",
            "--resume",
            "x",
            "--class",
            "decision",
        ],
    );
    let n = next_of(&mut ws, "notification");
    assert_eq!(n["kind"], "task.escalated", "{n}");
    assert_eq!(n["source_ref"], format!("task:{id}"));
    // A bot's message to the owner.
    let (s, v) = send(
        &srv,
        &bot,
        "POST",
        &format!("/api/chats/{chat}/messages"),
        json!({"text": "Need your call", "client": "test_api", "actor": "bot:cos"}),
    );
    assert_eq!(s, 201, "{v}");
    let m = next_of(&mut ws, "notification");
    assert_eq!(
        (m["kind"].as_str(), m["body"].as_str()),
        (Some("chat.message"), Some("Need your call"))
    );
    let first = n["id"].as_i64().unwrap();
    // Read on another surface (the API): the socket hears it.
    let (s, v) = send(
        &srv,
        TOKEN,
        "POST",
        &format!("/api/notifications/{first}/read"),
        json!({}),
    );
    assert_eq!((s, v["read"].clone()), (200, json!([first])), "{v}");
    let r = next_of(&mut ws, "notification_read");
    assert_eq!(r["ids"], json!([first]));
    // A new socket replays only what is unread after the cursor.
    let mut ws2 = socket(&srv, "after_notif=0", TOKEN);
    let hello = next(&mut ws2);
    assert_eq!(hello["notifications"]["unread"], 1, "{hello}");
    next_of(&mut ws2, "ready");
    let replay = next_of(&mut ws2, "notification");
    assert_eq!(
        (replay["id"].clone(), replay["replay"].clone()),
        (m["id"].clone(), json!(true))
    );
    // The owner's list.
    let (s, v) = send(
        &srv,
        TOKEN,
        "GET",
        "/api/notifications?unread=1",
        Value::Null,
    );
    assert_eq!(s, 200);
    assert_eq!(v["notifications"].as_array().unwrap().len(), 1, "{v}");
}

#[test]
fn desktop_server_notices_without_telegram_are_private_and_resolve() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let sinks = "/api/notification-sinks";
    let post = |path: &str, body: Value| {
        let (status, v) = send(&srv, TOKEN, "POST", path, body);
        assert_eq!(status, 200, "{path}: {v}");
        v
    };
    let destination = || srv.get(sinks)["sinks"][0]["config"]["server_notices"].clone();
    assert_eq!(destination(), "telegram");
    // A pre-upgrade Desktop row, with the old empty config.
    let conn = Connection::open(&srv.db).unwrap();
    conn.execute(
        "INSERT INTO notification_sinks (principal,sink,enabled,config,updated_at)
        VALUES ('owner','desktop',1,'{}','old')",
        [],
    )
    .unwrap();
    assert_eq!(destination(), "telegram");
    let setting = |d: &str| json!({"sink":"desktop","config":{"server_notices":d}});
    assert_eq!(send(&srv, TOKEN, "POST", sinks, setting("unknown")).0, 400);
    post(sinks, setting("desktop"));
    assert_eq!(destination(), "desktop");
    let mut ws = socket(&srv, "", TOKEN);
    next_of(&mut ws, "ready");
    let alert = |state: &str, class: &str, window: i64| {
        post(
            "/api/dispatcher/runtime-alert",
            json!({"id":"one","runtime":"claude-1","harness":"claude-code","state":state,
               "class":class,"quota":{"resets_at":window,"utilization":0.9}}),
        )
    };
    assert_eq!(alert("needs_login", "auth_invalid", 0)["sent"], true);
    let n = next_of(&mut ws, "notification");
    assert_eq!(n["kind"], "server.runtime");
    assert_eq!(n["source_ref"], "runtime:one:claude-1");
    assert!(n["title"].as_str().unwrap().contains("needs a new login"));
    let id = n["id"].as_i64().unwrap();
    assert_eq!(alert("ok", "login_ok", 0)["sent"], true);
    let ready = next_of(&mut ws, "notification");
    assert_eq!(ready["kind"], "server.runtime_result");
    assert_eq!(next_of(&mut ws, "notification_read")["ids"], json!([id]));

    let w = epoch() + 10000;
    assert_eq!(alert("ok", "nearly_out", w)["sent"], true);
    post("/api/notifications/read", json!({"all":true}));
    assert_eq!(alert("ok", "nearly_out", w)["sent"], false);
    assert_eq!(alert("ok", "nearly_out", w + 10000)["sent"], true);
    assert_eq!(srv.get("/api/notifications")["cursor"]["unread"], 1);
    srv.ok(&["bot", "add", "reader"]);
    let bot = common::key_for(&srv.db, "bot:reader");
    let mut patch = setting("both");
    patch["principal"] = json!("owner");
    for path in [
        "/api/notification-sinks?principal=owner",
        "/api/notifications?principal=owner",
    ] {
        assert_eq!(send(&srv, &bot, "GET", path, Value::Null).0, 403);
    }
    assert_eq!(send(&srv, &bot, "POST", sinks, patch).0, 403);
    assert_eq!(
        send(
            &srv,
            &bot,
            "POST",
            "/api/notifications/read",
            json!({"principal":"owner","all":true})
        )
        .0,
        403
    );
    assert_eq!(
        send(&srv, &bot, "GET", "/api/notifications", Value::Null).1["notifications"],
        json!([])
    );
    assert_eq!(destination(), "desktop");
    assert_eq!(srv.get("/api/notifications")["cursor"]["unread"], 1);
}

#[test]
fn repeated_node_notices_keep_one_unread_status_per_node() {
    use notification::notices;
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("test.db")).unwrap();
    for (id, text) in [
        ("a", "silent"),
        ("b", "silent"),
        ("a", "still silent"),
        ("a", "back"),
    ] {
        notices::owner(&mut c, notices::About::Node(id), text, true).unwrap();
    }
    let open: Vec<_> = all_of(&c)
        .into_iter()
        .filter(|n| n.read_at.is_none())
        .map(|n| (n.source_ref, n.title))
        .collect();
    assert_eq!(
        open,
        [
            ("node:a".into(), "back".into()),
            ("node:b".into(), "silent".into())
        ]
    );
}

#[test]
fn model_notices_are_independent_of_account_health_and_each_other() {
    use notification::notices;
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("test.db")).unwrap();
    let end = epoch() + 86400;
    for (state, class) in [("ok", "nearly_out"), ("limited", "quota_exhausted")] {
        let a = json!({"runtime":"claude-1","state":state,"class":class,
            "quota":{"model":"Fable","utilization":0.95,"resets_at":end}});
        let text = axe::runtime_views::alert_text(
            &a,
            &Default::default(),
            None,
            &axe::runtime_views::Clock::new("", epoch()),
        );
        assert!(text.contains("Fable"));
        assert!(notices::runtime(&mut c, "one", &a, Some(&text), true).unwrap());
        assert!(!notices::runtime(&mut c, "one", &a, Some(&text), true).unwrap());
    }
    let report = |held: bool| {
        json!({"list":[{"name":"claude-1","state":"ok",
        "model_limits":[{"model":"Fable","held":held,"resets_at":end}]}]})
    };
    notices::reported(&mut c, "one", &report(true)).unwrap();
    assert_eq!(notification::cursor(&c, "owner").unwrap().unread, 1);
    notices::reported(&mut c, "one", &report(false)).unwrap();
    assert_eq!(notification::cursor(&c, "owner").unwrap().unread, 0);
}

#[test]
fn desktop_retro_does_not_leak_through_unread_telegram_forwarding() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &owner(), &new_bot("a", "p"), epoch()).unwrap();
    owner_sub(
        &mut c,
        Change {
            chat: Some("*".into()),
            ..Change::default()
        },
    );
    notification::set_sink(
        &mut c,
        "owner",
        &notification::SinkChange {
            sink: "telegram".into(),
            enabled: Some(true),
            config: Some(json!({"bot":"a","delay_seconds":0})),
        },
    )
    .unwrap();
    chat::post_retro(
        &mut c,
        &chat::NoopSink,
        "a",
        "Weekly retro",
        json!({}),
        epoch() * 1000,
    )
    .unwrap();
    assert_eq!(kinds(&c), ["chat.message"]);
    assert!(notification::due_telegram(&c, epoch()).unwrap().is_empty());
}
