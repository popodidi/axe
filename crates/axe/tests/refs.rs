//! `axe_chat` P6 typed refs (store doc
//! harvis/docs/decisions/axe-chat-channel.md §8, §13 P6): every primitive's
//! ref parses from a message and is stored with it, a bot's wake line names
//! the refs without inlining what they hold, and a real server resolves all
//! nine kinds in one `GET /api/refs?ids=` (found, not found, invalid,
//! deduplicated, a chat per membership). Telegram's link fallback
//! (`axe tg send --ref`) is in `tests/telegram.rs`.
mod common;

use std::path::Path;

use axe::bot::{self, NewBot};
use axe::db::{self, Actor};
use axe::messaging::{self as chat, MessageEdit, NewChat, NoopSink, Post};
use common::{Server, TOKEN};
use rusqlite::Connection;
use serde_json::{json, Value};

const T0: i64 = 1_800_000_000;
const SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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

fn refs_of(m: &chat::ChatMessage) -> Vec<String> {
    axe::refs::stored(&m.refs)
        .iter()
        .map(ToString::to_string)
        .collect()
}

/// Every kind parses from text and `--ref`, is stored structured, survives
/// an edit only as far as the text still cites it, and is listed on the
/// bot's wake line by name: nothing it refers to is inlined.
#[test]
fn messages_store_typed_refs_and_wake_lines_name_them() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &Actor::new("human"), &new_bot("a"), T0).unwrap();
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    let ch = chat::create(
        &mut c,
        &NoopSink,
        "owner",
        &NewChat {
            with: vec!["bot:a".into()],
            ..NewChat::default()
        },
        T0,
    )
    .unwrap();
    let text = format!(
        "look at task:3089 and doc:harvis/docs/decisions/axe-chat-channel.md:452, \
         blob:{SHA}, service:feed, tunnel:k3x9q2m7pa, goal:7, bot:a, routine:25, widget:axe-pulse and chat:{}. \
         Not refs: #12, task 5, a/b.md, card:3.",
        ch.id
    );
    let m = chat::post(
        &mut c,
        &NoopSink,
        "owner",
        ch.id,
        &Post {
            text,
            refs: vec!["goal:grow".into(), "task:3089".into()],
            client: "headless_cli".into(),
            ..Post::default()
        },
        T0 * 1000,
    )
    .unwrap();
    let all = [
        "goal:grow".to_string(),
        "task:3089".into(),
        "doc:harvis/docs/decisions/axe-chat-channel.md".into(),
        format!("blob:{SHA}"),
        "service:feed".into(),
        "tunnel:k3x9q2m7pa".into(),
        "goal:7".into(),
        "bot:a".into(),
        "routine:25".into(),
        "widget:axe-pulse".into(),
        format!("chat:{}", ch.id),
    ];
    assert_eq!(refs_of(&m), all);
    assert_eq!(m.refs[0], json!({"kind": "goal", "id": "grow"}));
    // The stored row is what the API returns.
    let stored: String = c
        .query_row("SELECT refs FROM chat_messages WHERE id=?1", [m.id], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), m.refs);

    // The wake line names every ref and inlines none.
    let wakes = bot::wakes(&c, "a", true, 10).unwrap();
    let line = bot::wake_line(&wakes[0]);
    assert!(
        line.ends_with(&format!(
            " (refs: {} +3 more)",
            all[..axe::refs::WAKE_CAP].join(" ")
        )),
        "{line}"
    );
    assert_eq!(wakes[0].message.as_ref().unwrap().refs, all);

    // A bad explicit ref is refused; nothing is stored.
    let err = chat::post(
        &mut c,
        &NoopSink,
        "owner",
        ch.id,
        &Post {
            text: "x".into(),
            refs: vec!["task:abc".into()],
            client: "headless_cli".into(),
            ..Post::default()
        },
        T0 * 1000 + 1,
    )
    .unwrap_err();
    assert!(format!("{err:#}").contains("task:abc"), "{err:#}");

    // An edit keeps the refs only given explicitly (goal:grow; task:3089
    // was also in the old text, so it counts as the text's) and re-reads
    // the new text's.
    let e = chat::change(
        &mut c,
        &NoopSink,
        "owner",
        ch.id,
        m.id,
        &MessageEdit {
            text: Some("now only bot:a and task:41".into()),
            ..MessageEdit::default()
        },
        T0 + 5,
    )
    .unwrap();
    assert_eq!(refs_of(&e), ["goal:grow", "bot:a", "task:41"]);
    // A delete drops them with the text.
    let d = chat::change(
        &mut c,
        &NoopSink,
        "owner",
        ch.id,
        m.id,
        &MessageEdit {
            delete: true,
            ..MessageEdit::default()
        },
        T0 + 6,
    )
    .unwrap();
    assert!(refs_of(&d).is_empty());

    // A message with no refs has no refs suffix on its wake line.
    chat::post(
        &mut c,
        &NoopSink,
        "owner",
        ch.id,
        &Post {
            text: "plain #3".into(),
            client: "headless_cli".into(),
            ..Post::default()
        },
        T0 * 1000 + 10,
    )
    .unwrap();
    let wakes = bot::wakes(&c, "a", false, 10).unwrap();
    let line = bot::wake_line(wakes.last().unwrap());
    assert!(!line.contains("refs:"), "{line}");
}

fn start(dir: &Path) -> Server {
    let path = dir.join("config.toml");
    std::fs::write(&path, "[server]\ndomain = \"axe.example\"\n").unwrap();
    Server::start_with(dir, &path, Some(TOKEN), &[], &[])
}

fn refs(srv: &Server, ids: &str) -> Vec<Value> {
    srv.get(&format!("/api/refs?ids={ids}"))["refs"]
        .as_array()
        .unwrap()
        .clone()
}

fn by_ref<'a>(list: &'a [Value], r: &str) -> &'a Value {
    list.iter()
        .find(|v| v["ref"] == r)
        .unwrap_or_else(|| panic!("no {r} in {list:?}"))
}

fn status(srv: &Server, path: &str) -> u16 {
    match srv.request(path).call() {
        Ok(r) => r.status(),
        Err(ureq::Error::Status(s, _)) => s,
        Err(e) => panic!("{e}"),
    }
}

/// The P6 exit check: one batched `GET /api/refs` resolves a ref of every
/// primitive accurately, with its portal link; a missing one says so; an
/// invalid one is reported, not fatal; repeats resolve once; a bot sees
/// only its own chats.
#[test]
fn api_refs_resolves_every_primitive_in_one_batch() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let srv = start(d);
    let f = d.join("a.json");
    std::fs::write(&f, json!({"name": "a"}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let f = d.join("b.json");
    std::fs::write(&f, json!({"name": "b"}).to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    // The owner's direct chat with each bot (no bot gets one by itself).
    for b in ["a", "b"] {
        srv.ok(&["chat", "new", "--with", b]);
    }
    srv.ok(&["task", "add", "--title", "Ship refs", "--owner", "bot:a"]);
    let f = d.join("routine.json");
    std::fs::write(
        &f,
        json!({"name": "docs-check", "cron": "0 9 * * *", "title": "Check docs",
            "detail": "d", "owner": "bot:a", "labels": ["docs"]})
        .to_string(),
    )
    .unwrap();
    srv.ok(&["routine", "add", "--file", f.to_str().unwrap()]);
    let f = d.join("grow.json");
    std::fs::write(
        &f,
        json!({"name": "grow", "intent": "Reach ten users.", "bots": ["a"]}).to_string(),
    )
    .unwrap();
    srv.ok(&[
        "goal",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        f.to_str().unwrap(),
    ]);
    let doc = d.join("doc.md");
    std::fs::write(
        &doc,
        "---\ndescription: How refs resolve\n---\n# Refs design\n\nSECRET BODY\n",
    )
    .unwrap();
    srv.ok(&[
        "doc",
        "set",
        "team/refs.md",
        doc.to_str().unwrap(),
        "-m",
        "t",
    ]);
    // A store widget is its manifest doc; a second doc's manifest names
    // another id, so its ref does not resolve.
    let manifest = d.join("manifest.json");
    std::fs::write(
        &manifest,
        json!({"schemaVersion": "canvas.widget.v1", "id": "pulse", "version": "1.2.0",
            "title": "Pulse", "description": "Live pulse"})
        .to_string(),
    )
    .unwrap();
    let mpath = manifest.to_str().unwrap();
    srv.ok(&[
        "doc",
        "set",
        "widgets/pulse/manifest.json",
        mpath,
        "-m",
        "t",
    ]);
    srv.ok(&[
        "doc",
        "set",
        "widgets/other/manifest.json",
        mpath,
        "-m",
        "t",
    ]);
    let blob = d.join("shot.png");
    std::fs::write(&blob, b"\x89PNG not really").unwrap();
    let sha = srv
        .ok(&["blob", "add", blob.to_str().unwrap()])
        .trim()
        .to_string();
    srv.ok(&[
        "service",
        "set",
        "feed",
        "--owner",
        "bot:a",
        "--command",
        "sleep 60",
    ]);
    let conn = Connection::open(&srv.db).unwrap();
    let tunnel = axe::tunnel::add(
        &mut Connection::open(&srv.db).unwrap(),
        &Actor::new("test"),
        &axe::tunnel::NewTunnel {
            target: "3000".into(),
            owner: "bot:a".into(),
            name: Some("preview".into()),
            ..Default::default()
        },
        None,
        axe::tunnel::DEFAULT_TTL,
        axe::tunnel::Caps::default(),
        axe::remote::epoch(),
    )
    .unwrap();
    // A task's run and a bot's, both #1: they are numbered separately.
    conn.execute_batch(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
           VALUES (1, 'claude', 'fresh', 'c1', '2020-01-01T00:00:00Z', '');
         INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
           SELECT id, 'codex', 'fresh', 'c2', 'n', 'g', '2020-01-02T00:00:00Z'
             FROM bots WHERE name='a';",
    )
    .unwrap();
    // Each bot's direct chat with the owner; a's carries a file.
    let chat_of = |bot: &str| -> i64 {
        conn.query_row(
            "SELECT chat_id FROM chat_members WHERE principal=?1",
            [format!("bot:{bot}")],
            |r| r.get(0),
        )
        .unwrap()
    };
    let (ca, cb) = (chat_of("a"), chat_of("b"));
    let r = ureq::post(&format!("{}/api/chats/{ca}/messages", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"text": "the shot, task:1", "client": "test_api",
            "attachments": [{"sha256": sha, "name": "shot.png", "size": 15}]}))
        .unwrap();
    let posted: Value = r.into_json().unwrap();
    assert_eq!(
        posted["refs"],
        json!([{"kind": "task", "id": "1"}]),
        "{posted}"
    );

    let ids = format!(
        "task:1,doc:team/refs.md,blob:{sha},service:feed,tunnel:{t},goal:grow,bot:a,chat:{ca},\
         routine:1,task:1,task:%231,task:999,doc:team/none.md,blob:{SHA},service:nope,tunnel:zz9,\
         goal:99,bot:ghost,chat:999,routine:999,nonsense,task:abc,widget:pulse,widget:nope,\
         widget:other,widget:axe.chat,run:task/1,run:bot/1,run:bot/999,run:1",
        t = tunnel.id
    );
    let list = refs(&srv, &ids);
    // task:1 three ways resolves once; every other id once, in order.
    assert_eq!(list.len(), 28, "{list:#?}");
    assert_eq!(list[0]["ref"], "task:1");
    let web = "http://axe.example";

    let t = by_ref(&list, "task:1");
    assert_eq!(
        (&t["found"], &t["title"], &t["state"], &t["owner"]),
        (
            &json!(true),
            &json!("Ship refs"),
            &json!("pending"),
            &json!("bot:a")
        )
    );
    assert_eq!(t["url"], format!("{web}/tasks/1"));
    let dv = by_ref(&list, "doc:team/refs.md");
    assert_eq!(dv["title"], "Refs design");
    assert_eq!(dv["description"], "How refs resolve");
    assert_eq!(dv["url"], format!("{web}/d/team/refs.md"));
    assert!(!dv.to_string().contains("SECRET BODY"), "{dv}");
    let b = by_ref(&list, &format!("blob:{sha}"));
    assert_eq!((&b["name"], &b["size"]), (&json!("shot.png"), &json!(15)));
    let link = b["url"].as_str().unwrap();
    assert!(
        link.starts_with(&format!("http://b.axe.example/b/{sha}?exp=")),
        "{link}"
    );
    let s = by_ref(&list, "service:feed");
    assert_eq!(
        (&s["found"], &s["owner"], &s["kind"]),
        (&json!(true), &json!("bot:a"), &json!("long-running"))
    );
    assert!(s["state"].is_string(), "{s}");
    assert_eq!(s["url"], format!("{web}/services/feed"));
    let tv = by_ref(&list, &format!("tunnel:{}", tunnel.id));
    assert_eq!(
        (&tv["state"], &tv["name"], &tv["owner"]),
        (&json!("open"), &json!("preview"), &json!("bot:a"))
    );
    assert_eq!(tv["expires_at"], json!(tunnel.expires_at));
    let addr = format!("http://t-{}.axe.example", tunnel.id);
    assert_eq!((&tv["address"], &tv["url"]), (&json!(addr), &json!(addr)));
    let g = by_ref(&list, "goal:grow");
    assert_eq!(
        (&g["objective"], &g["state"]),
        (&json!("Reach ten users."), &json!("proposed"))
    );
    assert_eq!(g["url"], format!("{web}/goals/grow"));
    let bv = by_ref(&list, "bot:a");
    assert_eq!(bv["found"], true);
    assert!(
        bv["state"].is_string() && bv["active_contexts"].is_array(),
        "{bv}"
    );
    assert!(bv["contexts"].as_u64().unwrap() >= 1, "{bv}");
    assert_eq!(bv["url"], format!("{web}/bots/a"));
    let rv = by_ref(&list, "routine:1");
    assert_eq!(
        (&rv["found"], &rv["name"], &rv["title"], &rv["schedule"]),
        (
            &json!(true),
            &json!("docs-check"),
            &json!("Check docs"),
            &json!("0 9 * * *")
        )
    );
    assert_eq!(
        (&rv["enabled"], &rv["owner"], &rv["labels"]),
        (&json!(true), &json!("bot:a"), &json!(["docs"]))
    );
    assert!(
        rv["next_at"].as_str().is_some_and(|t| t.ends_with('Z')),
        "{rv}"
    );
    assert_eq!(rv["url"], format!("{web}/routines/1"));
    let wv = by_ref(&list, "widget:pulse");
    assert_eq!(
        (
            &wv["found"],
            &wv["title"],
            &wv["version"],
            &wv["description"]
        ),
        (
            &json!(true),
            &json!("Pulse"),
            &json!("1.2.0"),
            &json!("Live pulse")
        )
    );
    assert_eq!(wv["path"], "widgets/pulse/manifest.json");
    assert_eq!(wv["url"], format!("{web}/d/widgets/pulse/manifest.json"));
    let cv = by_ref(&list, &format!("chat:{ca}"));
    assert_eq!(cv["members"], json!(["owner", "bot:a"]));
    assert_eq!(cv["chat_kind"], "direct");

    let tr = by_ref(&list, "run:task/1");
    assert_eq!(
        (&tr["title"], &tr["task"], &tr["agent"], &tr["url"]),
        (
            &json!("Ship refs"),
            &json!(1),
            &json!("claude"),
            &json!(format!("{web}/tasks?run=1"))
        )
    );
    let br = by_ref(&list, "run:bot/1");
    assert_eq!(
        (&br["bot"], &br["agent"], &br["started_at"], &br["url"]),
        (
            &json!("a"),
            &json!("codex"),
            &json!("2020-01-02T00:00:00Z"),
            &json!(format!("{web}/bots?botrun=1"))
        )
    );

    for missing in [
        "run:bot/999",
        "task:999",
        "doc:team/none.md",
        &format!("blob:{SHA}"),
        "service:nope",
        "tunnel:zz9",
        "goal:99",
        "bot:ghost",
        "chat:999",
        "routine:999",
        "widget:nope",
        "widget:other",
    ] {
        let v = by_ref(&list, missing);
        assert_eq!(v["found"], false, "{v}");
        assert!(v["error"].as_str().is_some_and(|e| !e.is_empty()), "{v}");
        assert!(v.get("url").is_none(), "{v}");
    }
    for bad in ["nonsense", "task:abc", "widget:axe.chat", "run:1"] {
        let v = by_ref(&list, bad);
        assert_eq!(v["found"], false);
        assert!(v.get("kind").is_none(), "{v}");
    }

    // Bot b may not see a's chat; it sees its own.
    let b_key = common::key_for(&srv.db, "bot:b");
    let as_b = |ids: &str| -> Vec<Value> {
        let v: Value = ureq::get(&format!("{}/api/refs?ids={ids}", srv.url))
            .set("Authorization", &format!("Bearer {b_key}"))
            .call()
            .unwrap()
            .into_json()
            .unwrap();
        v["refs"].as_array().unwrap().clone()
    };
    let l = as_b(&format!("chat:{ca},chat:{cb}"));
    assert_eq!(l[0]["found"], false, "{l:?}");
    assert_eq!(l[1]["found"], true, "{l:?}");

    // No ids, or too many, is a bad request.
    assert_eq!(status(&srv, "/api/refs"), 400);
    let many: Vec<String> = (1..=101).map(|n| format!("task:{n}")).collect();
    assert_eq!(
        status(&srv, &format!("/api/refs?ids={}", many.join(","))),
        400
    );
}
