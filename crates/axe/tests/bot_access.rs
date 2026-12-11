//! Bot access end to end (store doc harvis/docs/decisions/axe-chat-channel.md
//! §3.2-§3.4, phase P2, task 3276): a real server and CLI, two bots with live
//! runs and their own run tokens. Every bot is owner-only: bot B's wake,
//! Telegram send, stop and edit on bot A are 403 with `missing_perm` and
//! `blocked_by`, each writing a `security_drop` on A; B cannot change
//! bindings; `axe bot access allow a bot:b` is audited and unlocks B -> A at
//! once, as does granting B more. A task run acts as the bot that owns its
//! task; only a bot's own run token takes its inbox; a cited owner decision
//! must cite the owner's message.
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
        "INSERT INTO bots(name, agent, state, created_at, updated_at)
          VALUES('a','x','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z'),
                ('b','x','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z');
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

#[test]
fn bots_are_owner_only_until_the_owner_allows_more() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, a, b) = two_bots(&srv);

    // B on A: wake, Telegram, stop, edit, notes, schedules, inbox: all 403.
    let (s, v) = call(&srv, "POST", WAKE, &b, Some(wake()));
    assert_eq!(s, 403, "{v}");
    assert_eq!(v["missing_perm"], "bot.reach", "{v}");
    assert_eq!(v["blocked_by"], "bot:a", "{v}");
    assert_eq!(v["policy"], "owner_only", "{v}");
    let refused = [
        ("POST", "/api/bots/a/tg/send", json!({"text": "hi"})),
        ("POST", "/api/bots/a/stop", json!({})),
        ("PATCH", "/api/bots/a", json!({"identity": "x", "why": "y"})),
        (
            "PUT",
            "/api/bots/a/notes",
            json!({"notes": "x", "why": "y"}),
        ),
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
    // Each refusal is a metadata-only security_drop on A: who, what, where.
    let d = drops(&c, "a");
    assert_eq!(d.len(), 1 + refused.len(), "{d:?}");
    assert_eq!(d[0]["principal"], "bot:b");
    assert_eq!(d[0]["perm"], "bot.reach");
    assert_eq!(d[0]["method"], "POST");
    assert!(d[0].get("note").is_none() && !d[0].to_string().contains("hello"));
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

    // The owner allows B -> A: audited, and B reaches A at once.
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
    let (s, v) = call(&srv, "POST", WAKE, &b, Some(wake()));
    assert_eq!(s, 201, "{v}");
    let audit = srv.ok(&["bot", "access", "audit-wakes", "--days", "30"]);
    assert!(audit.contains("bot:b -> a: 1 wakes"), "{audit}");
    assert!(audit.contains(": allowed"), "{audit}");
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
    let (s, v) = call(&srv, "POST", WAKE, &b, Some(wake()));
    assert_eq!(s, 403, "{v}");

    // local_bots opens A to every bot.
    srv.ok(&["bot", "access", "allow", "a", "local_bots"]);
    assert!(srv
        .ok(&["bot", "access", "show", "a"])
        .starts_with("a: local_bots"));
    assert_eq!(call(&srv, "POST", WAKE, &b, Some(wake())).0, 201);
    srv.ok(&["bot", "access", "deny", "a", "local_bots"]);
    assert_eq!(call(&srv, "POST", WAKE, &b, Some(wake())).0, 403);
    let events: i64 = c
        .query_row(
            "SELECT count(*) FROM iam_events WHERE kind IN ('binding_add','binding_rm')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(events, 6);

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

/// A task run reaches the bot that owns its task (it is that bot's
/// delegated work) and whatever that bot may reach, and no other bot
/// without a binding.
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
    assert_eq!(s, 403, "{v}");
    assert_eq!(drops(&c, "b")[0]["principal"], "agent");
    // It holds its owner bot's bindings: a may reach b, so a's task may.
    srv.ok(&["bot", "access", "allow", "b", "bot:a"]);
    assert_eq!(
        call(&srv, "POST", "/api/bots/b/wakes", &t, Some(wake())).0,
        201
    );
    srv.ok(&["bot", "access", "deny", "b", "bot:a"]);
    let (s, v) = call(&srv, "POST", "/api/bots/b/wakes", &t, Some(wake()));
    assert_eq!(s, 403, "{v}");
    assert!(
        v["error"].as_str().unwrap().contains("allow b bot:a"),
        "the hint names the owner bot: {v}"
    );
    srv.ok(&["bot", "access", "allow", "b", "agent"]);
    assert_eq!(
        call(&srv, "POST", "/api/bots/b/wakes", &t, Some(wake())).0,
        201
    );
    let audit = srv.ok(&["bot", "access", "audit-wakes"]);
    assert!(audit.contains("agent -> b: 2 wakes"), "{audit}");
}

/// An owner decision a bot cites (`owner_ref`, an approval's note) must cite
/// an inbound message from the owner, checked by the server.
#[test]
fn a_cited_owner_decision_must_be_the_owners() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (c, _a, b) = two_bots(&srv);
    c.execute_batch(
        "INSERT INTO owner_identities(kind, external_user_id, verified_at)
          VALUES('telegram','42','2026-12-11T00:00:00Z');
         INSERT INTO bot_messages(id, bot_id, direction, chat_id, message_id, from_id, kind, text, at)
          VALUES(873, 2, 'in', 42, 1, 42, 'text', 'go ahead', '2026-12-11T00:00:00Z'),
                (874, 2, 'out', 42, 2, 7, 'text', 'done', '2026-12-11T00:00:00Z'),
                (875, 2, 'in', 99, 3, 99, 'text', 'not the owner', '2026-12-11T00:00:00Z');",
    )
    .unwrap();
    let rename = |cite: &str| {
        call(
            &srv,
            "POST",
            "/api/labels/x/rename",
            &b,
            Some(json!({"to": "y", "why": "w", "owner_ref": cite, "dry_run": true})),
        )
    };
    for cite in ["the owner said so", "msg #874", "msg #875", "msg #9999"] {
        let (s, v) = rename(cite);
        assert_eq!(s, 403, "{cite}: {v}");
    }
    let (s, v) = rename("msg #873");
    assert_ne!(s, 403, "{v}");
    // An approval by a bot cites the owner too.
    srv.ok(&["task", "add", "--title", "t"]);
    srv.ok(&["task", "set", "1", "--state", "escalated"]);
    let approve = |note: &str| {
        call(
            &srv,
            "POST",
            "/api/tasks/1/approve",
            &b,
            Some(json!({"sha": "abc", "scope": "x", "note": note})),
        )
    };
    assert_eq!(approve("trust me").0, 403);
    let (s, v) = approve("owner msg #873");
    assert_eq!(s, 200, "{v}");
}
