//! Doc scopes end to end: a bot's key and a task run's key attach, detach
//! and change skills only on their own bot, unless the owner granted
//! `doc.attach` on the scope. What is attached already still reaches a run.
mod common;
use axe::iam;
use common::Server;
use rusqlite::params;
use serde_json::{json, Value};

const OTHERS: [&str; 4] = ["owner:bot:b", "global", "label:team", "repo:app"];

fn call(srv: &Server, method: &str, path: &str, bearer: &str, body: Value) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"))
        .send_json(body);
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// Bots `a` and `b`; `a`'s bot run key, and the key of a run of a task `a`
/// owns.
fn keys(srv: &Server) -> [(&'static str, String); 2] {
    for b in ["a", "b"] {
        srv.ok(&["bot", "add", b]);
    }
    srv.ok(&["task", "add", "--owner", "bot:a", "--title", "t"]);
    let c = axe::db::open(&srv.db).unwrap();
    let now = axe::remote::epoch();
    c.execute(
        "INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
         SELECT id,'x','fresh','c','d','g','2026-12-11T00:00:00Z' FROM bots WHERE name='a'",
        [],
    )
    .unwrap();
    let bot = iam::mint_run(&c, c.last_insert_rowid(), None, now).unwrap();
    c.execute(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
         VALUES(?1,'x','fresh','c','2026-12-11T00:00:00Z','/dev/null')",
        params![1],
    )
    .unwrap();
    let run = iam::mint_run(&c, c.last_insert_rowid(), Some(1), now).unwrap();
    [("bot", bot), ("run", run)]
}

fn attach(srv: &Server, key: &str, on: bool, path: &str, scope: &str) -> (u16, Value) {
    let verb = if on { "attach" } else { "detach" };
    let body = json!({"path": path, "scope": scope});
    call(srv, "POST", &format!("/api/docs/{verb}"), key, body)
}

fn put_skill(srv: &Server, key: &str, path: &str, text: &str) -> (u16, Value) {
    let files = json!([{"path": "SKILL.md", "content": text}]);
    call(
        srv,
        "POST",
        "/api/docs",
        key,
        json!({"path": path, "files": files}),
    )
}

fn put_doc(srv: &Server, key: &str, path: &str) -> (u16, Value) {
    let body = json!({"path": path, "content": "new\n"});
    call(srv, "POST", "/api/docs", key, body)
}

fn remove(srv: &Server, key: &str, path: &str, detach: bool) -> (u16, Value) {
    let body = json!({"detach": detach});
    // The path is one segment of the route.
    let path = path.replace('/', "%2F");
    call(srv, "DELETE", &format!("/api/docs/{path}"), key, body)
}

/// A 403 naming the permission, the scope and the owner's command.
#[track_caller]
fn refused((status, v): (u16, Value), scope: &str) {
    assert_eq!(status, 403, "{scope}: {v}");
    assert_eq!(v["missing_perm"], "doc.attach", "{v}");
    assert_eq!(v["blocked_by"], scope, "{v}");
    let command = format!("axe iam grant bot:a --perm doc.attach --on {scope}");
    assert!(v["error"].as_str().unwrap().contains(&command), "{v}");
}

#[track_caller]
fn allowed((status, v): (u16, Value)) {
    assert!((200..300).contains(&status), "{status}: {v}");
}

/// The owner stores a skill at `path` and attaches it to `scope`.
fn owner_skill(srv: &Server, path: &str, scope: &str) {
    allowed(put_skill(srv, common::TOKEN, path, "owner's\n"));
    srv.ok(&["doc", "attach", path, scope]);
}

#[test]
fn a_bot_changes_attachments_only_on_itself() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let keys = keys(&srv);
    owner_skill(&srv, "skills/own", "owner:bot:a");
    for (i, scope) in OTHERS.iter().enumerate() {
        owner_skill(&srv, &format!("skills/s{i}"), scope);
    }
    owner_skill(&srv, "policy/rules", "owner:bot:a");
    let before = srv.get("/api/docs/attachments");
    for (who, key) in &keys {
        for (i, scope) in OTHERS.iter().enumerate() {
            let path = format!("skills/s{i}");
            refused(attach(&srv, key, true, "skills/own", scope), scope);
            refused(attach(&srv, key, false, &path, scope), scope);
            refused(put_skill(&srv, key, &path, "x"), scope);
            refused(put_doc(&srv, key, &format!("{path}/run.sh")), scope);
            refused(remove(&srv, key, &path, true), scope);
            refused(remove(&srv, key, &path, false), scope);
            refused(remove(&srv, key, &format!("{path}/SKILL.md"), false), scope);
        }
        // A write of a parent folder replaces what is under it.
        let parent = put_skill(&srv, key, "skills", "x");
        assert_eq!(parent.0, 403, "{parent:?}");
        refused(put_doc(&srv, key, "policy/new.md"), "policy");
        refused(put_skill(&srv, key, "policy/rules", "x"), "policy");
        refused(remove(&srv, key, "policy/rules", true), "policy");
        refused(
            attach(&srv, key, false, "policy/rules", "owner:bot:a"),
            "policy",
        );
        refused(
            attach(&srv, key, true, "policy/rules", "owner:bot:a"),
            "policy",
        );
        assert_eq!(srv.get("/api/docs/attachments"), before, "{who}");

        // Its own scope, and docs no other run loads, stay open.
        let mine = format!("skills/{who}");
        allowed(put_skill(&srv, key, &mine, "mine\n"));
        allowed(attach(&srv, key, true, &mine, "owner:bot:a"));
        allowed(put_skill(&srv, key, &mine, "mine too\n"));
        allowed(attach(&srv, key, false, &mine, "owner:bot:a"));
        allowed(attach(&srv, key, true, &mine, "owner:bot:a"));
        allowed(remove(&srv, key, &mine, true));
        allowed(put_doc(&srv, key, "notes/free.md"));
    }
    let c = axe::db::open(&srv.db).unwrap();
    // Per key: seven on the attached skill, one on its parent folder.
    let denied: i64 = c
        .query_row(
            "SELECT count(*) FROM iam_events WHERE kind='deny' AND target='global'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(denied, 16);
    // The owner is not limited.
    srv.ok(&["doc", "detach", "skills/s1", "global"]);
}

#[test]
fn an_attached_single_doc_stays_writable_but_does_not_become_a_skill() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let keys = keys(&srv);
    allowed(put_doc(&srv, common::TOKEN, "notes/plan.md"));
    srv.ok(&["doc", "attach", "notes/plan.md", "global"]);
    for (_, key) in &keys {
        allowed(put_doc(&srv, key, "notes/plan.md"));
        refused(put_skill(&srv, key, "notes/plan.md", "x"), "global");
        let files = json!([{"path": "plan.md/SKILL.md", "content": "x"}]);
        let body = json!({"path": "notes", "files": files});
        refused(call(&srv, "POST", "/api/docs", key, body), "global");
        refused(remove(&srv, key, "notes/plan.md", true), "global");
        assert_eq!(remove(&srv, key, "notes/plan.md", false).0, 409);
    }
}

#[test]
fn a_grant_opens_only_the_named_scope_and_only_the_owner_gives_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let keys = keys(&srv);
    owner_skill(&srv, "skills/x", "label:team");
    owner_skill(&srv, "skills/both", "label:team");
    srv.ok(&["doc", "attach", "skills/both", "global"]);
    let give = |action: &str, on: &str| {
        let args = ["iam", action, "bot:a", "--perm", "doc.attach", "--on", on];
        srv.run(&args).status.success()
    };
    // No wildcard, no bot resource.
    for bad in ["*", "bot:b", "team", "label:*"] {
        assert!(!give("grant", bad), "{bad}");
    }
    // A bot cannot grant it, to itself or to another, also as a delegated
    // IAM administrator.
    let self_grant = |key: &str| {
        for who in ["bot:a", "bot:b", "agent"] {
            let body = json!({"principal": who, "perm": "doc.attach", "resource": "global"});
            let (s, v) = call(&srv, "POST", "/api/iam/bindings", key, body);
            assert_eq!(s, 403, "{who}: {v}");
        }
    };
    keys.iter().for_each(|(_, k)| self_grant(k));
    srv.ok(&["iam", "grant", "bot:a", "--perm", "iam.admin"]);
    self_grant(&keys[0].1);

    assert!(give("grant", "label:team"));
    for (_, key) in &keys {
        allowed(put_skill(&srv, key, "skills/x", "new\n"));
        allowed(attach(&srv, key, false, "skills/x", "label:team"));
        allowed(attach(&srv, key, true, "skills/x", "label:team"));
        for scope in ["owner:bot:b", "global", "label:other", "repo:app"] {
            refused(attach(&srv, key, true, "skills/x", scope), scope);
        }
        refused(put_skill(&srv, key, "skills/both", "x"), "global");
        refused(put_doc(&srv, key, "policy/new.md"), "policy");
    }
    assert!(give("grant", "policy"));
    keys.iter()
        .for_each(|(_, k)| allowed(put_doc(&srv, k, "policy/new.md")));
    assert!(give("revoke", "label:team"));
    keys.iter()
        .for_each(|(_, k)| refused(put_skill(&srv, k, "skills/x", "x"), "label:team"));
}

#[test]
fn renaming_a_label_moves_only_what_the_caller_may_change() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let keys = keys(&srv);
    owner_skill(&srv, "kit/skills/x", "global");
    owner_skill(&srv, "skills/y", "label:crew");
    srv.ok(&["bot", "set", "b", "--label", "plain", "--why", "w"]);
    let rename = |key: &str, from: &str, to: &str| {
        let body = json!({"to": to, "why": "w"});
        call(
            &srv,
            "POST",
            &format!("/api/labels/{from}/rename"),
            key,
            body,
        )
    };
    let grant = |on: &str| srv.ok(&["iam", "grant", "bot:a", "--perm", "doc.attach", "--on", on]);
    for (_, key) in &keys {
        refused(rename(key, "kit", "kit2"), "global");
        refused(rename(key, "crew", "crew2"), "label:crew");
    }
    // Not into a name the caller holds a grant on.
    grant("label:mine");
    for (_, key) in &keys {
        refused(rename(key, "plain", "mine"), "label:plain");
        refused(rename(key, "plain", "policy"), "policy");
    }
    allowed(rename(&keys[0].1, "plain", "simple"));
    allowed(rename(&keys[1].1, "simple", "plain"));
    grant("global");
    allowed(rename(&keys[0].1, "kit", "kit2"));
}

/// An attachment made before still reaches a run of another bot.
#[test]
fn existing_attachments_still_reach_a_run() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let keys = keys(&srv);
    allowed(put_skill(&srv, &keys[0].1, "skills/shared", "from a\n"));
    srv.ok(&["doc", "attach", "skills/shared", "global"]);
    srv.ok(&["task", "add", "--owner", "bot:b", "--title", "u"]);
    for args in [
        ["context", "explain", "2"].as_slice(),
        &["context", "explain", "--bot", "b"],
    ] {
        let out = srv.ok(args);
        let line = out.lines().find(|l| l.contains("skills/shared")).unwrap();
        assert!(line.starts_with("included"), "{out}");
    }
}
