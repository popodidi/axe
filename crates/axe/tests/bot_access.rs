//! Bot access end to end (store doc harvis/docs/decisions/axe-chat-channel.md
//! §3.2-§3.4, phase P2, task 3276): a real server and CLI, two bots with live
//! runs and their own run tokens. A bot added without `bot add` is owner-only: a
//! chat between bots A and B is 403 with `missing_perm` and `blocked_by`
//! until each reaches the other; B's Telegram send, stop and edit on A are
//! 403, each writing a `security_drop` on A; B never wakes A (store doc
//! harvis/docs/decisions/axe-chat-model.md §3, change 1); B cannot change
//! bindings; `axe bot access allow` is audited and takes effect at once, as
//! does granting B more. A task run acts as the bot that owns its
//! task; only a bot's own run token takes its inbox; an `owner_ref` is a record
//! that opens nothing, and a bot approves only its own work.
mod common;
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// A request with `bearer` (and a JSON body for writes): its status and body.
fn call(srv: &Server, method: &str, path: &str, bearer: &str, body: Option<Value>) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"));
    let r = match body {
        Some(b) => r.send_json(b),
        None => r.call(),
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// Bot `name`'s `security_drop` events.
fn drops(c: &rusqlite::Connection, name: &str) -> Vec<Value> {
    let mut stmt = c
        .prepare(
            "SELECT e.body FROM bot_events e JOIN bots b ON b.id = e.bot_id
             WHERE b.name = ?1 AND e.kind = 'security_drop' ORDER BY e.id",
        )
        .unwrap();
    stmt.query_map([name], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|b| serde_json::from_str(&b.unwrap()).unwrap())
        .collect()
}

/// Bots `a` and `b`, each with a live run and that run's token.
fn two_bots(srv: &Server) -> (rusqlite::Connection, String, String) {
    let c = axe::db::open(&srv.db).unwrap();
    c.execute_batch(
        "INSERT INTO bots(name, state, created_at, updated_at, node)
          VALUES('a','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','node:default'),
                ('b','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','node:default');
         INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
          VALUES(1,'x','fresh','c','d','g','2026-12-11T00:00:00Z'),
                (2,'x','fresh','c','d','g','2026-12-11T00:00:00Z');",
    )
    .unwrap();
    let now = axe::remote::epoch();
    let a = axe::iam::mint_run(&c, 1, None, now).unwrap();
    let b = axe::iam::mint_run(&c, 2, None, now).unwrap();
    (c, a, b)
}

const WAKE: &str = "/api/bots/a/wakes";

fn wake() -> Value {
    json!({"now": true, "note": "hello"})
}

const CHATS: &str = "/api/chats";

/// A new chat with bot `with` (needs mutual `bot.reach`).
fn chat_with(with: &str) -> Value {
    json!({"with": [with]})
}

/// A refused cross-bot wake: 403 with the `axe chat send` hint, whatever
/// the bindings.
fn assert_wake_refused(s: u16, v: &Value) {
    assert_eq!(s, 403, "{v}");
    assert!(
        v["error"].as_str().unwrap().contains("axe chat send"),
        "{v}"
    );
}

#[test]
fn bots_are_owner_only_until_the_owner_allows_more() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, a, b) = two_bots(&srv);

    // B on A: a chat, wake, Telegram, stop, edit, notes, schedules, inbox:
    // all 403.
    let (s, v) = call(&srv, "POST", CHATS, &b, Some(chat_with("a")));
    assert_eq!(s, 403, "{v}");
    assert_eq!(v["missing_perm"], "bot.reach", "{v}");
    assert_eq!(v["policy"], "owner_only", "{v}");
    let (s, v) = call(&srv, "POST", WAKE, &b, Some(wake()));
    assert_wake_refused(s, &v);
    let refused = [
        ("POST", "/api/bots/a/tg/send", json!({"text": "hi"})),
        ("POST", "/api/bots/a/stop", json!({})),
        ("PATCH", "/api/bots/a", json!({"identity": "x", "why": "y"})),
        ("PATCH", "/api/bots/a", json!({"notes": "x", "why": "y"})),
        ("POST", "/api/bots/a/subscriptions", json!({"why": "y"})),
        ("POST", "/api/bots/a/board/items", json!({"text": "x"})),
        ("POST", "/api/bots/a/inbox", json!({"take": true})),
    ];
    for (m, p, body) in &refused {
        let (s, v) = call(&srv, m, p, &b, Some(body.clone()));
        assert_eq!(s, 403, "{m} {p}: {v}");
        assert_eq!(v["missing_perm"], "bot.control", "{m} {p}: {v}");
        assert_eq!(v["blocked_by"], "bot:a", "{m} {p}: {v}");
    }
    // Each control refusal is a metadata-only security_drop on A: who,
    // what, where.
    let d = drops(&c, "a");
    assert_eq!(d.len(), refused.len(), "{d:?}");
    assert_eq!(d[0]["principal"], "bot:b");
    assert_eq!(d[0]["perm"], "bot.control");
    assert_eq!(d[0]["method"], "POST");
    assert!(d.iter().all(|e| !e.to_string().contains("hello")));
    assert!(drops(&c, "b").is_empty());

    // B on itself, and reads of A, still work.
    let (s, v) = call(&srv, "POST", "/api/bots/b/wakes", &b, Some(wake()));
    assert_eq!(s, 201, "{v}");
    assert_eq!(call(&srv, "GET", "/api/bots/a", &b, None).0, 200);
    assert_eq!(call(&srv, "GET", "/api/bots", &b, None).0, 200);
    // But not A's private Telegram history.
    assert_eq!(call(&srv, "GET", "/api/bots/a/tg/history", &b, None).0, 403);

    // B cannot change bindings, by either route.
    for (m, p, body) in [
        (
            "POST",
            "/api/iam/bindings",
            json!({"principal": "bot:b", "perm": "bot.reach", "resource": "bot:a"}),
        ),
        ("POST", "/api/bots/a/access", json!({"principal": "bot:b"})),
        (
            "DELETE",
            "/api/bots/a/access",
            json!({"principal": "bot:b"}),
        ),
        ("GET", "/api/iam/bindings", Value::Null),
    ] {
        let body = (m != "GET").then_some(body);
        let (s, v) = call(&srv, m, p, &b, body);
        assert_eq!(s, 403, "{m} {p}: {v}");
    }
    let n: i64 = c
        .query_row(
            "SELECT count(*) FROM iam_bindings WHERE principal='bot:b' AND resource='bot:a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 0);

    // The owner lets A and B reach each other: audited, and their chat
    // works at once.
    let show = srv.ok(&["bot", "access", "show", "a"]);
    assert!(show.starts_with("a: owner_only"), "{show}");
    let audit = srv.ok(&["bot", "access", "audit-wakes", "--days", "30"]);
    assert!(
        audit.contains("no cross-bot wakes"),
        "refused wakes are never queued: {audit}"
    );
    let out = srv.ok(&[
        "bot",
        "access",
        "allow",
        "a",
        "bot:b",
        "--why",
        "b reports to a",
    ]);
    assert!(
        out.contains("granted: bot:b perm bot.reach on bot:a"),
        "{out}"
    );
    let (kind, target, why): (String, String, String) = c
        .query_row(
            "SELECT kind, target, why FROM iam_events WHERE kind LIKE 'binding%' ORDER BY id DESC",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (kind.as_str(), target.as_str(), why.as_str()),
        ("binding_add", "bot:b", "b reports to a")
    );
    let again = srv.ok(&["bot", "access", "allow", "a", "b"]);
    assert!(again.contains("already granted"), "{again}");
    assert!(srv
        .ok(&["bot", "access", "show", "a"])
        .starts_with("a: allowlist"));
    // One way is not enough: every bot in a chat reaches the others.
    assert_eq!(call(&srv, "POST", CHATS, &b, Some(chat_with("a"))).0, 403);
    srv.ok(&["bot", "access", "allow", "b", "bot:a"]);
    let (s, v) = call(&srv, "POST", CHATS, &b, Some(chat_with("a")));
    assert_eq!(s, 201, "{v}");
    // Reach is not a wake: B still never wakes A.
    let (s, v) = call(&srv, "POST", WAKE, &b, Some(wake()));
    assert_wake_refused(s, &v);
    // Reach is not control: B still cannot stop A, until the owner grants it.
    assert_eq!(
        call(&srv, "POST", "/api/bots/a/stop", &b, Some(json!({}))).0,
        403
    );
    srv.ok(&[
        "iam",
        "grant",
        "bot:b",
        "--perm",
        "bot.control",
        "--on",
        "bot:a",
        "--why",
        "b runs a",
    ]);
    let (s, v) = call(&srv, "POST", "/api/bots/a/stop", &b, Some(json!({})));
    assert_eq!(s, 200, "{v}");
    let list = srv.ok(&["iam", "list", "--principal", "bot:b"]);
    assert!(
        list.contains("perm bot.reach") && list.contains("perm bot.control"),
        "{list}"
    );
    srv.ok(&[
        "iam",
        "revoke",
        "bot:b",
        "--perm",
        "bot.control",
        "--on",
        "bot:a",
    ]);
    srv.ok(&["bot", "access", "deny", "a", "bot:b", "--why", "done"]);
    let (s, v) = call(&srv, "POST", CHATS, &b, Some(chat_with("a")));
    assert_eq!(s, 403, "{v}");

    // local_bots opens A to every bot.
    srv.ok(&["bot", "access", "allow", "a", "local_bots"]);
    assert!(srv
        .ok(&["bot", "access", "show", "a"])
        .starts_with("a: local_bots"));
    assert_eq!(call(&srv, "POST", CHATS, &b, Some(chat_with("a"))).0, 201);
    srv.ok(&["bot", "access", "deny", "a", "local_bots"]);
    assert_eq!(call(&srv, "POST", CHATS, &b, Some(chat_with("a"))).0, 403);
    let events: i64 = c
        .query_row(
            "SELECT count(*) FROM iam_events WHERE kind IN ('binding_add','binding_rm')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(events, 7);

    // Only A's own run token takes A's inbox, for its own run.
    let (s, v) = call(
        &srv,
        "POST",
        "/api/bots/a/inbox",
        &a,
        Some(json!({"take": true, "run": 1})),
    );
    assert_eq!(s, 200, "{v}");
    let (s, v) = call(
        &srv,
        "POST",
        "/api/bots/a/inbox",
        &a,
        Some(json!({"take": true, "run": 2})),
    );
    assert_eq!(s, 403, "{v}");
    let (s, v) = call(
        &srv,
        "POST",
        "/api/bots/a/inbox",
        TOKEN,
        Some(json!({"take": false})),
    );
    assert_eq!(s, 200, "the owner peeks: {v}");
}

/// A task run wakes only the bot that owns its task (it is that bot's
/// delegated work) and reaches whatever that bot may reach, in chat.
#[test]
fn a_task_run_acts_as_its_owner_bot() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, _a, _b) = two_bots(&srv);
    srv.ok(&["task", "add", "--title", "for a", "--owner", "bot:a"]);
    c.execute(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
         VALUES(1,'x','fresh','c','2026-12-11T00:00:00Z','/dev/null')",
        [],
    )
    .unwrap();
    let run: i64 = c.last_insert_rowid();
    let t = axe::iam::mint_run(&c, run, Some(1), axe::remote::epoch()).unwrap();
    let (s, v) = call(&srv, "POST", WAKE, &t, Some(wake()));
    assert_eq!(s, 201, "{v}");
    let (s, v) = call(&srv, "POST", "/api/bots/b/wakes", &t, Some(wake()));
    assert_wake_refused(s, &v);
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("b")));
    assert_eq!(s, 403, "{v}");
    // It holds its owner bot's bindings: a and b reach each other, so a's
    // task opens a chat with b, as a.
    srv.ok(&["bot", "access", "allow", "b", "bot:a"]);
    srv.ok(&["bot", "access", "allow", "a", "bot:b"]);
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("b")));
    assert_eq!(s, 201, "{v}");
    let members = v["members"].to_string();
    assert!(
        members.contains("bot:a") && members.contains("bot:b"),
        "{v}"
    );
    // Still no wake on b, whatever the bindings.
    let (s, v) = call(&srv, "POST", "/api/bots/b/wakes", &t, Some(wake()));
    assert_wake_refused(s, &v);
    srv.ok(&["bot", "access", "deny", "b", "bot:a"]);
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("b")));
    assert_eq!(s, 403, "{v}");
    assert!(
        v["error"].as_str().unwrap().contains("allow b bot:a"),
        "the hint names the owner bot: {v}"
    );
    let audit = srv.ok(&["bot", "access", "audit-wakes"]);
    // Only its wake of its own owner bot was ever queued.
    assert!(audit.contains("agent -> a: 1 wakes"), "{audit}");
    assert!(!audit.contains("-> b"), "{audit}");
}

/// `axe bot add` opens the new bot to every local bot with one binding on
/// it, `group:local_bots` `bot.reach` on `bot:<name>` (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.1); `--owner-only`
/// adds none and the bot stays unreachable by other bots, and denying
/// `local_bots` later locks an open bot down again.
#[test]
fn bot_add_opens_a_bot_to_local_bots_unless_owner_only() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let add = |name: &str, extra: &[&str]| {
        let f = dir.path().join(format!("{name}.json"));
        std::fs::write(&f, json!({"name": name}).to_string()).unwrap();
        let mut args = vec!["bot", "add", "--file", f.to_str().unwrap()];
        args.extend_from_slice(extra);
        srv.ok(&args);
    };
    add("caller", &[]);
    add("open", &[]);
    add("shut", &["--owner-only"]);

    // The bindings on `bot:<bot>` itself (the list also has the `*` ones).
    let all = || {
        srv.get("/api/iam/bindings")["bindings"]
            .as_array()
            .unwrap()
            .clone()
    };
    let reach = |bot: &str| -> Vec<Value> {
        let on = format!("bot:{bot}");
        all()
            .into_iter()
            .filter(|b| b["resource"] == on.as_str())
            .collect()
    };
    let open = reach("open");
    assert_eq!(open.len(), 1, "{open:?}");
    assert_eq!(open[0]["principal"], "group:local_bots");
    assert_eq!(open[0]["grant_kind"], "perm");
    assert_eq!(open[0]["grant"], "bot.reach");
    assert_eq!(open[0]["resource"], "bot:open");
    assert!(reach("shut").is_empty(), "{:?}", reach("shut"));
    assert!(
        all()
            .iter()
            .all(|b| b["principal"] != "group:local_bots" || b["resource"] != "*"),
        "never a wildcard binding"
    );
    assert_eq!(srv.get("/api/bots/open/access")["policy"], "local_bots");
    assert_eq!(srv.get("/api/bots/shut/access")["policy"], "owner_only");

    // A live run of `caller` with its own token.
    let c = axe::db::open(&srv.db).unwrap();
    c.execute(
        "INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
         SELECT id, 'x', 'fresh', 'c', 'd', 'g', '2026-12-12T00:00:00Z' FROM bots WHERE name = 'caller'",
        [],
    )
    .unwrap();
    let t = axe::iam::mint_run(&c, c.last_insert_rowid(), None, axe::remote::epoch()).unwrap();
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("open")));
    assert_eq!(s, 201, "{v}");
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("shut")));
    assert_eq!(s, 403, "{v}");
    assert_eq!(v["missing_perm"], "bot.reach", "{v}");
    assert_eq!(v["policy"], "owner_only", "{v}");
    // A reach denial on an owner-only bot names the `allow` that opens it.
    let err = v["error"].as_str().unwrap();
    assert!(err.contains("bot:caller may not reach bot:shut"), "{err}");
    assert!(
        err.contains("`axe bot access allow shut bot:caller`"),
        "{err}"
    );
    // Reach is not control: the open bot's Telegram and inbox stay its own,
    // and the 403 says so without the owner-only/allow hint (task 3372):
    // `allow` grants only reach.
    for (method, path, body) in [
        ("POST", "/api/bots/open/tg/send", json!({"text": "hi"})),
        ("POST", "/api/bots/open/inbox", json!({"take": false})),
    ] {
        let (s, v) = call(&srv, method, path, &t, Some(body));
        assert_eq!(s, 403, "{path}: {v}");
        assert_eq!(v["missing_perm"], "bot.control", "{path}: {v}");
        assert_eq!(v["policy"], "local_bots", "{path}: {v}");
        let err = v["error"].as_str().unwrap();
        assert!(
            err.starts_with("bot:caller lacks bot.control on bot:open"),
            "{err}"
        );
        assert!(err.contains("stays with the owner"), "{err}");
        assert!(!err.contains("owner-only"), "{err}");
        assert!(!err.contains("access allow"), "{err}");
    }

    srv.ok(&["bot", "access", "deny", "open", "local_bots"]);
    assert_eq!(srv.get("/api/bots/open/access")["policy"], "owner_only");
    let (s, v) = call(&srv, "POST", CHATS, &t, Some(chat_with("open")));
    assert_eq!(s, 403, "{v}");
}

/// The token of a new live run of task `task`.
fn task_run(c: &rusqlite::Connection, task: i64) -> String {
    c.execute(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
         VALUES(?1,'x','fresh','c','2026-12-11T00:00:00Z','/dev/null')",
        [task],
    )
    .unwrap();
    axe::iam::mint_run(c, c.last_insert_rowid(), Some(task), axe::remote::epoch()).unwrap()
}

/// The `owner_ref`s of goal `name`'s events of kind `kind`, oldest first.
fn goal_refs(srv: &Server, name: &str, kind: &str) -> Vec<Value> {
    srv.get(&format!("/api/goals/{name}/events"))
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == kind)
        .map(|e| e["owner_ref"].clone())
        .collect()
}

/// A bot changes its own goals, settings and name with no `owner_ref`; one
/// it gives is a record, stored as sent and never checked: here a message
/// the owner sent in an axe chat, with no Telegram linked.
#[test]
fn a_bot_changes_its_own_things_and_an_owner_ref_is_a_record() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, a, _b) = two_bots(&srv);
    let as_a = |method: &str, path: &str, body: Value| {
        let (s, v) = call(&srv, method, path, &a, Some(body.clone()));
        assert!(s == 200 || s == 201, "{method} {path} {body}: {s} {v}");
        v
    };
    let v = as_a(
        "POST",
        "/api/goals",
        json!({"goal": {"name": "g", "intent": "old"}}),
    );
    assert_eq!(v["owner"], "bot:a", "{v}");
    as_a(
        "PATCH",
        "/api/goals/g",
        json!({"intent": "new", "why": "w"}),
    );

    let (s, v) = call(&srv, "POST", CHATS, TOKEN, Some(chat_with("bot:a")));
    assert_eq!(s, 201, "{v}");
    let (s, v) = call(
        &srv,
        "POST",
        &format!("{CHATS}/{}/messages", v["id"]),
        TOKEN,
        Some(json!({"text": "make it newer", "client": "axe_desktop_app"})),
    );
    assert_eq!(s, 201, "{v}");
    let cite = format!("chat msg #{}", v["id"]);
    as_a(
        "PATCH",
        "/api/goals/g",
        json!({"intent": "newer", "why": "w", "owner_ref": cite}),
    );
    assert_eq!(srv.get("/api/goals/g")["intent"], "newer");
    // Whatever it says, as it was sent; a blank one is none.
    let odd = "  the owner said so, #9999 ";
    for (intent, given) in [("a", odd), ("b", "  ")] {
        as_a(
            "PATCH",
            "/api/goals/g",
            json!({"intent": intent, "why": "w", "owner_ref": given}),
        );
    }
    assert_eq!(
        goal_refs(&srv, "g", "intent"),
        [Value::Null, json!(cite), json!(odd), Value::Null]
    );

    as_a("POST", "/api/goals/g/activate", json!({"why": "w"}));
    as_a(
        "POST",
        "/api/goals/g/rename",
        json!({"to": "g2", "why": "w"}),
    );
    as_a(
        "POST",
        "/api/goals/g2/leave",
        json!({"bot": "a", "why": "w"}),
    );
    as_a(
        "POST",
        "/api/goals/g2/join",
        json!({"bot": "a", "why": "w"}),
    );
    assert_eq!(srv.get("/api/goals/g2")["state"], "active");

    as_a(
        "PATCH",
        "/api/bots/a",
        json!({"retro": {"on": false}, "why": "w"}),
    );
    as_a(
        "PATCH",
        "/api/bots/a",
        json!({"retro": {"size": 9}, "why": "w", "owner_ref": odd}),
    );
    let v = srv.get("/api/bots/a");
    assert_eq!(v["retro"]["on"], false, "{v}");
    assert_eq!(v["retro"]["size"], 9, "{v}");

    // A task run acts for the bot that owns its task.
    srv.ok(&["task", "add", "--owner", "bot:a", "--title", "t"]);
    let run = task_run(&c, 1);
    let (s, v) = call(
        &srv,
        "PATCH",
        "/api/goals/g2",
        &run,
        Some(json!({"intent": "by its task", "why": "w"})),
    );
    assert_eq!(s, 200, "{v}");

    // Its name: not while a run of it is live, so by its task.
    let rename = json!({"to": "a2", "why": "w", "owner_ref": odd});
    c.execute_batch(
        "UPDATE bot_runs SET ended_at=started_at;
         INSERT INTO tunnels(id, owner, target, host_header, expires_at, created_by, created_at, state)
          VALUES('t', 'bot:a', 'http://127.0.0.1:3000', 'target', '2099-01-01T00:00:00Z',
                 'bot:a', '2026-12-12T00:00:00Z', 'open');
         INSERT INTO notification_sinks(principal, sink, enabled, config, updated_at)
          VALUES('owner', 'telegram', 1, '{\"bot\":\"bot:a\"}', '2026-12-12T00:00:00Z');
         INSERT INTO notifications(id, principal, kind, source_ref, title, created_at)
          VALUES(900, 'owner', 'test', 'test:1', 'n', '2026-12-12T00:00:00Z');
         INSERT INTO notification_deliveries(notification_id, sink, due_at)
          VALUES(900, 'telegram', '2026-12-12T00:00:00Z');",
    )
    .unwrap();
    let (s, v) = call(&srv, "POST", "/api/bots/a/rename", &run, Some(rename));
    assert_eq!(s, 200, "{v}");
    let body: String = c
        .query_row(
            "SELECT body FROM bot_events WHERE kind='rename' ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["owner_ref"], odd, "{body}");
    // Its goals and tunnels follow it, and so do notifications sent through it.
    let tunnel: String = c
        .query_row("SELECT owner FROM tunnels WHERE id='t'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tunnel, "bot:a2");
    let due = axe::notification::due_telegram(&c, axe::remote::epoch()).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].bot, "a2");
    assert_eq!(srv.get("/api/goals/g2")["owner"], "bot:a2");
    assert_eq!(goal_refs(&srv, "g2", "owner").len(), 1);
    let (s, v) = call(
        &srv,
        "PATCH",
        "/api/goals/g2",
        &run,
        Some(json!({"intent": "still its own", "why": "w"})),
    );
    assert_eq!(s, 200, "{v}");
    // A label is shared: `label.rename`, which bots hold, is its only gate.
    let (s, v) = call(
        &srv,
        "PATCH",
        "/api/goals/g2",
        &run,
        Some(json!({"add_labels": ["old"], "why": "w"})),
    );
    assert_eq!(s, 200, "{v}");
    let (s, v) = call(
        &srv,
        "POST",
        "/api/labels/old/rename",
        &run,
        Some(json!({"to": "new", "why": "w"})),
    );
    assert_eq!(s, 200, "{v}");
    assert_eq!(srv.get("/api/goals/g2")["labels"], json!(["new"]));
}

/// A goal without its budget window's ends, which move with the clock.
fn still(mut goal: Value) -> Value {
    let window = goal["budget"]["window"].as_object_mut().unwrap();
    for end in ["since", "until"] {
        assert!(window.remove(end).is_some(), "no {end}: {window:?}");
    }
    goal
}

/// With or without an `owner_ref`, a bot or task run does not change another
/// bot's goal, name or settings, nor put another bot on a goal or take it
/// off, its own goal included; the owner does, and so does a bot that holds
/// `bot.control` on it.
#[test]
fn a_bot_does_not_change_another_bots_things_whatever_it_cites() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, a, b) = two_bots(&srv);
    for (token, name) in [(&a, "ga"), (&b, "gb")] {
        let goal = json!({"goal": {"name": name, "intent": "old"}});
        let (s, v) = call(&srv, "POST", "/api/goals", token, Some(goal));
        assert_eq!(s, 201, "{v}");
    }
    let (s, v) = call(
        &srv,
        "POST",
        "/api/goals/ga/join",
        &b,
        Some(json!({"bot": "b", "why": "helping"})),
    );
    assert_eq!(s, 200, "a bot joins by itself: {v}");
    srv.ok(&["task", "add", "--owner", "bot:a", "--title", "t"]);
    let run = task_run(&c, 1);

    let before = (
        srv.get("/api/goals/ga"),
        srv.get("/api/goals/gb"),
        srv.get("/api/bots/b"),
    );
    let refused = [
        ("PATCH", "/api/goals/gb", json!({"intent": "x"})),
        ("PATCH", "/api/goals/gb", json!({"budget_cost_week": "9"})),
        ("POST", "/api/goals/gb/activate", json!({})),
        ("POST", "/api/goals/gb/rename", json!({"to": "gc"})),
        ("DELETE", "/api/goals/gb", json!({})),
        ("POST", "/api/goals/gb/leave", json!({"bot": "b"})),
        // Its own goal, another bot.
        ("POST", "/api/goals/ga/join", json!({"bot": "b"})),
        ("POST", "/api/goals/ga/join", json!({"bot": " b "})),
        ("POST", "/api/goals/ga/leave", json!({"bot": "b"})),
        (
            "POST",
            "/api/goals",
            json!({"goal": {"name": "gn", "intent": "i", "bots": ["a", "b"]}}),
        ),
        ("POST", "/api/bots/b/rename", json!({"to": "c"})),
        ("PATCH", "/api/bots/b", json!({"retro": {"on": false}})),
    ];
    for token in [&a, &run] {
        for (method, path, body) in &refused {
            for cite in [Value::Null, json!("msg #873")] {
                let mut body = body.clone();
                body["why"] = json!("w");
                body["owner_ref"] = cite;
                let (s, v) = call(&srv, method, path, token, Some(body.clone()));
                assert_eq!(s, 403, "{method} {path} {body}: {v}");
                assert_eq!(v["missing_perm"], "bot.control", "{path} {body}: {v}");
            }
        }
    }
    let after = (
        srv.get("/api/goals/ga"),
        srv.get("/api/goals/gb"),
        srv.get("/api/bots/b"),
    );
    assert_eq!(before.0["bots"], json!(["a", "b"]));
    assert_eq!(before.0["bots"], after.0["bots"]);
    assert_eq!(still(before.1), still(after.1));
    assert_eq!(before.2["name"], after.2["name"]);
    assert_eq!(before.2["retro"], after.2["retro"]);
    assert_eq!(srv.get("/api/goals").as_array().unwrap().len(), 2);

    // The owner, then a bot the owner gave control of the other.
    srv.ok(&["goal", "leave", "ga", "--bot", "b", "--why", "w"]);
    srv.ok(&[
        "iam",
        "grant",
        "bot:a",
        "--perm",
        "bot.control",
        "--on",
        "bot:b",
    ]);
    let join = json!({"bot": "b", "why": "w"});
    let (s, v) = call(&srv, "POST", "/api/goals/ga/join", &a, Some(join));
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["bots"], json!(["a", "b"]), "{v}");
}

/// A bot's rename changes no access: not what the owner granted to, or on, a
/// name no bot has yet, nor the default role the owner took from it, nor
/// what the owner gave another bot on it. The owner renames as before; a
/// node, which holds `bot.control` to run bots, does not.
#[test]
fn a_bots_rename_changes_no_access() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, a, b) = two_bots(&srv);
    srv.ok(&[
        "iam",
        "grant",
        "bot:planned",
        "--perm",
        "bot.control",
        "--on",
        "bot:b",
    ]);
    srv.ok(&[
        "iam",
        "grant",
        "group:local_bots",
        "--perm",
        "bot.runtime",
        "--on",
        "bot:chooser",
    ]);
    // `b` keeps `bot.self` only.
    c.execute_batch(
        "DELETE FROM iam_bindings WHERE principal='bot:b';
         INSERT INTO iam_bindings(principal, grant_kind, grant_name, resource, created_by, created_at)
          VALUES('bot:b','perm','bot.self','*','owner',1);",
    )
    .unwrap();
    for (token, from, to, gained) in [
        (&a, "a", "planned", "bot.control"),
        (&a, "a", " planned ", "bot.control"),
        (&a, "a", "chooser", "bot.runtime"),
        (&b, "b", "fresh", "roles/bot.default"),
        // `planned` would lose its control of `b`.
        (&b, "b", "fresh", "bot:planned holds bot.control on bot:b"),
    ] {
        let path = format!("/api/bots/{from}/rename");
        let body = json!({"to": to, "why": "w"});
        let (s, v) = call(&srv, "POST", &path, token, Some(body));
        assert_eq!(s, 403, "{to:?}: {v}");
        assert_eq!(v["missing_perm"], "iam.admin", "{v}");
        assert!(v["error"].as_str().unwrap().contains(gained), "{v}");
    }
    c.execute("UPDATE bot_runs SET ended_at=started_at", [])
        .unwrap();
    let node = srv.node_key();
    for (method, path, body) in [
        ("POST", "/api/bots/a/rename", json!({"to": "n", "why": "w"})),
        (
            "PATCH",
            "/api/bots/a",
            json!({"retro": {"on": false}, "why": "w"}),
        ),
    ] {
        let (s, v) = call(&srv, method, path, node, Some(body));
        assert_eq!(s, 403, "{method} {path}: {v}");
    }
    // A bot that only its tasks have acted for has no principal yet: its
    // default role is no gain.
    srv.ok(&["bot", "add", "quiet"]);
    srv.ok(&["task", "add", "--owner", "bot:quiet", "--title", "t"]);
    let run = task_run(&c, 1);
    let body = json!({"to": "calm", "why": "w"});
    let (s, v) = call(&srv, "POST", "/api/bots/quiet/rename", &run, Some(body));
    assert_eq!(s, 200, "{v}");
    srv.ok(&["bot", "rename", "b", "fresh", "--why", "w"]);
    srv.ok(&["bot", "rename", "a", "planned", "--why", "w"]);
}

/// A bot approves only work it may change, whatever ref it gives.
#[test]
fn a_bot_does_not_approve_the_owners_task() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_c, _a, b) = two_bots(&srv);
    // Not on the owner's own task, even with a ref (the owned-work gate;
    // `node_isolation.rs` covers approvals in full).
    srv.ok(&["task", "add", "--owner", common::OWNER, "--title", "t"]);
    srv.ok(&["task", "set", "1", "--state", "escalated"]);
    let (s, v) = call(
        &srv,
        "POST",
        "/api/tasks/1/approve",
        &b,
        Some(json!({"sha": "abc", "scope": "x", "approval_ref": "owner msg #873"})),
    );
    assert_eq!(s, 403, "{v}");
}

#[test]
fn label_runtime_rename_preserves_access_at_both_ends() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_, a, b) = two_bots(&srv);
    srv.ok(&["rule", "add", "--match", "label=old", "--use", "codex"]);
    srv.ok(&[
        "iam",
        "grant",
        "bot:a",
        "--perm",
        "label.runtime",
        "--on",
        "label:planned",
    ]);
    srv.ok(&[
        "iam",
        "grant",
        "bot:b",
        "--perm",
        "label.runtime",
        "--on",
        "label:old",
    ]);
    // Test each end independently, including a grant on a name with no
    // label yet, and an unrelated bot taking a holder's access away.
    srv.ok(&["rule", "add", "--match", "label=plain", "--use", "codex"]);
    for (token, from, to) in [
        (&a, "plain", " planned "),
        (&b, "plain", "planned"),
        (&a, "old", "new"),
        (&b, "old", "new"),
    ] {
        let (status, err) = call(
            &srv,
            "POST",
            &format!("/api/labels/{from}/rename"),
            token,
            Some(json!({"to":to,"why":"rename"})),
        );
        assert_eq!(status, 403, "{err}");
        assert!(
            err["error"].as_str().unwrap().contains("label.runtime"),
            "{err}"
        );
    }
    assert!(srv.ok(&["rule", "list"]).contains("label=old"));
    srv.ok(&["label", "rename", "old", "new", "--why", "rename"]);
    assert!(srv.ok(&["rule", "list"]).contains("label=new"));
    srv.ok_as(
        "bot:a",
        &[
            "label",
            "rename",
            "new",
            "fresh",
            "--why",
            "no scoped grant",
        ],
    );
}
