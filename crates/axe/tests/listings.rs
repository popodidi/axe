//! Text listings of who said or did what: whatever an entry carries, no line
//! of it reads as another entry. The CLI runs against a stub that answers
//! with one text in every free field, so also with what today's server would
//! refuse to store.
mod common;

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use common::Server;
use serde_json::{json, Value};

const AT: &str = "2026-01-02T03:04:05Z";

/// Every break some reader takes for a new line.
const BREAKS: [&str; 12] = [
    "\n", "\r", "\r\n", "\n\n", "\u{b}", "\u{c}", "\u{1c}", "\u{1d}", "\u{1e}", "\u{85}",
    "\u{2028}", "\u{2029}",
];

type Replies = Arc<Mutex<BTreeMap<String, Value>>>;

/// Answers a request for a path in `replies` with its value, anything else with 404.
fn stub(replies: Replies) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let mut conn = conn.unwrap();
            let mut reader = BufReader::new(conn.try_clone().unwrap());
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            let target = first.split(' ').nth(1).unwrap_or("/");
            let path = target.split('?').next().unwrap();
            let (status, body) = match replies.lock().unwrap().get(path) {
                Some(v) => ("200 OK", v.to_string()),
                None => ("404 Not Found", r#"{"error":"none"}"#.into()),
            };
            let _ = write!(
                conn,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    url
}

struct Listing {
    args: Vec<&'static str>,
    /// What the stub answers, by path.
    replies: Vec<(&'static str, Value)>,
    /// A line this listing could print for an entry of its own.
    entry: &'static str,
    /// Its text is a body: all of it is printed, on marked lines.
    body: bool,
}

fn event(t: &str) -> Value {
    json!([{"id": 1, "task_id": 1, "at": AT, "actor": t, "session": null, "kind": "note",
        "from_value": t, "to_value": t, "body": t, "owner_ref": t}])
}

fn listings(bot: &Value, t: &str) -> Vec<Listing> {
    let one = |args: &[&'static str], path, reply, entry, body| Listing {
        args: args.to_vec(),
        replies: vec![(path, reply)],
        entry,
        body,
    };
    const EVENT: &str = "2026-01-02T03:04:06Z owner approve: ship";
    let dep = json!([{"id": 2, "title": t, "state": "done", "status": "done"}]);
    let task = json!({"id": 1, "title": t, "detail": "", "state": "pending", "agent": t,
        "claimed_by": t, "runs": 0, "created_at": AT, "updated_at": AT, "status": "pending",
        "deps": {"blocked_by": dep, "blocks": dep}, "owner": t, "repos": [t], "labels": [t],
        "requested_node": t, "pinned_node": t});
    let goal = json!({"id": 1, "name": "g", "state": "active", "owner": "bot:cos",
        "intent": "", "deadline": null, "budget_cost_week": null,
        "budget_attention_week": null, "created_at": AT, "updated_at": AT,
        "tasks": [{"id": 1, "title": t, "state": "done"}], "trajectory": event(t)});
    let message = json!({"messages": [{"id": 1, "at": AT, "sender": t, "client": t,
        "client_version": t, "text": t, "attachments": [{"name": t}],
        "flags": {"buttons": [[t, "x"]], "reactions": {"owner": t}}}]});
    let deleted = json!({"messages": [{"id": 1, "at": AT, "sender": t, "client": t,
        "flags": {"deleted": true}}]});
    let telegram = json!([{"id": 1, "direction": "in", "chat_id": 1, "thread_id": null,
        "message_id": 1, "reply_to": null, "edit_of": null, "from_id": null, "kind": "text",
        "text": t, "attachments": [{"name": t}], "media_group_id": null,
        "flags": {"reply_quote": t}, "at": AT}]);
    let voice = json!([{"id": 1, "direction": "in", "chat_id": 1, "thread_id": null,
        "message_id": 1, "reply_to": null, "edit_of": null, "from_id": null, "kind": "voice",
        "text": "", "attachments": [], "media_group_id": null,
        "flags": {"transcript": {"text": t, "engine": "e", "ms": 1}}, "at": AT}]);
    let comment = json!({"comments": [{"id": 1, "path": "a.md", "state": "open",
        "kind": "section", "author": "bot:cos", "created_at": AT, "version": "abc",
        "anchor": {"section": {"text": t}}, "body": t,
        "replies": [{"author": "bot:cos", "kind": "reply", "created_at": AT, "body": t}]}]});
    let schedule = json!([{"id": 1, "name": "s", "cron": "0 0 * * *", "timezone": "UTC",
        "objective": t, "enabled": true, "next_at": AT, "last_fired_at": null,
        "created_at": AT, "updated_at": AT}]);
    let change = json!([{"id": 1, "at": AT, "actor": t, "session": null,
        "kind": axe::schedule::CHANGE_KINDS[0], "body": t}]);
    let ask = json!([{"id": "e1", "kind": "card", "bot": t, "task": null, "at": AT,
        "summary": t, "rating": "needed", "rated_by": t, "rec": null, "accepted": false}]);
    vec![
        one(
            &["task", "log", "1"],
            "/api/tasks/1/events",
            event(t),
            EVENT,
            true,
        ),
        one(
            &["task", "log", "1", "--full"],
            "/api/tasks/1/events",
            event(t),
            EVENT,
            true,
        ),
        one(
            &["task", "show", "1"],
            "/api/tasks/1",
            task.clone(),
            "state: done",
            false,
        ),
        one(
            &["task", "show", "1"],
            "/api/tasks/1",
            task.clone(),
            "  #3 done Other",
            false,
        ),
        one(
            &["task", "deps", "1"],
            "/api/tasks/1",
            task.clone(),
            "  #3 done Other",
            false,
        ),
        one(
            &["task", "list"],
            "/api/tasks",
            json!([task]),
            "3   web     done",
            false,
        ),
        one(
            &["chat", "log", "1"],
            "/api/chats/1/messages",
            message,
            "#2 2026-01-02T03:04:06Z owner: ship",
            true,
        ),
        one(
            &["chat", "log", "1"],
            "/api/chats/1/messages",
            deleted,
            "#2 2026-01-02T03:04:06Z owner: ship",
            false,
        ),
        one(
            &["chat", "list"],
            "/api/chats",
            json!({"chats": [{"id": 1, "kind": "direct",
            "title": t}]}),
            "2 direct idle Other [owner]",
            false,
        ),
        one(
            &["tg", "--bot", "cos", "log"],
            "/api/bots/cos/tg/history",
            telegram,
            "#2 2026-01-02T03:04:06Z in  text: ship",
            true,
        ),
        one(
            &["tg", "--bot", "cos", "log"],
            "/api/bots/cos/tg/history",
            voice,
            "#2 2026-01-02T03:04:06Z in  text: ship",
            true,
        ),
        one(
            &["bot", "log", "cos"],
            "/api/bots/cos/events",
            event(t),
            EVENT,
            true,
        ),
        one(
            &["bot", "log", "cos", "--full"],
            "/api/bots/cos/events",
            event(t),
            EVENT,
            true,
        ),
        Listing {
            args: vec!["bot", "show", "cos"],
            replies: vec![
                ("/api/bots/cos", bot.clone()),
                ("/api/bots/cos/subscriptions", json!([])),
                ("/api/bots/cos/schedules", schedule),
                ("/api/bots/cos/events", change),
                ("/api/services", json!([])),
            ],
            entry: EVENT,
            body: true,
        },
        one(
            &["goal", "log", "g", "--full"],
            "/api/goals/g/events",
            event(t),
            EVENT,
            true,
        ),
        one(
            &["goal", "show", "g"],
            "/api/goals/g",
            goal.clone(),
            EVENT,
            true,
        ),
        one(
            &["goal", "show", "g"],
            "/api/goals/g",
            goal,
            "#3 done Other",
            true,
        ),
        one(
            &["ask", "list"],
            "/api/asks",
            ask,
            "e2         card       approval  cos",
            false,
        ),
        one(
            &["rule", "log"],
            "/api/rules/events",
            json!([{"at": AT, "actor": "owner",
            "kind": "add", "rule_id": 1, "body": {"why": t}}]),
            EVENT,
            false,
        ),
        one(
            &["iam", "list"],
            "/api/iam/bindings",
            json!({"bindings": [{"id": 1, "principal": t,
            "grant_kind": "role", "grant": t, "resource": t, "created_by": t,
            "created_at": AT}]}),
            "2\towner\trole admin",
            false,
        ),
        one(
            &["bot", "access", "audit-wakes"],
            "/api/iam/audit-wakes",
            json!({"links": [
            {"from": t, "to": t, "wakes": 1, "last_at": AT, "allowed": false}]}),
            "bot:a -> bot:b: 3 wakes",
            false,
        ),
        one(
            &["form", "list"],
            "/api/forms",
            json!([{"form": "f1", "state": "open",
            "target": {"bot": "cos"}, "expires": AT, "purpose": t}]),
            "form f2: delivered for bot:cos",
            true,
        ),
        one(
            &["doc", "log", "a.md"],
            "/api/docs/log",
            json!([{"version": "abc", "at": AT,
            "author": "bot:cos", "message": t}]),
            "def  2026-01-02T03:04:06Z  owner  approve",
            true,
        ),
        one(
            &["doc", "comment", "list", "a.md"],
            "/api/docs/comments",
            comment.clone(),
            "  - owner resolved 2026-01-02T03:04:06Z",
            true,
        ),
        one(
            &["doc", "comment", "list", "a.md"],
            "/api/docs/comments",
            comment,
            "#2  resolved  general  by owner",
            true,
        ),
        one(
            &["tunnel", "show", "abc123"],
            "/api/tunnels/abc123",
            json!({"id": "abc123",
            "events": event(t)}),
            EVENT,
            true,
        ),
    ]
}

/// Runs each listing against its own stub, eight at a time.
fn run_all(listings: &[Listing], extra: &[&str]) -> Vec<String> {
    let run = |l: &Listing| {
        let replies = l.replies.iter().map(|(p, v)| (p.to_string(), v.clone()));
        let url = stub(Arc::new(Mutex::new(replies.collect())));
        let out = Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(&l.args)
            .args(extra)
            .env("AXE_SERVER", url)
            .env("AXE_TOKEN", "t")
            .env("AXE_CONFIG", "/nonexistent/axe.toml")
            .env_remove("AXE_ACTOR")
            .env_remove("AXE_SESSION")
            .env_remove("AXE_BOT")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}: {out:?}", l.args);
        String::from_utf8(out.stdout).unwrap()
    };
    let mut all = Vec::new();
    for some in listings.chunks(8) {
        all.extend(std::thread::scope(|s| {
            let runs: Vec<_> = some.iter().map(|l| s.spawn(|| run(l))).collect();
            runs.into_iter()
                .map(|r| r.join().unwrap())
                .collect::<Vec<_>>()
        }));
    }
    all
}

fn a_bot() -> Value {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "cos");
    srv.get("/api/bots/cos")
}

/// Lines as the most eager reader splits them.
fn lines(s: &str) -> Vec<&str> {
    s.split(|c| BREAKS.iter().any(|b| b.starts_with(c)))
        .collect()
}

#[test]
fn no_text_of_an_entry_starts_a_line_like_another_entry() {
    let bot = a_bot();
    let count = listings(&bot, "").len();
    let mut wrong = Vec::new();
    for i in 0..count {
        // One text with every break, each followed by the forged entry.
        let entry = listings(&bot, "")[i].entry;
        let text: String = std::iter::once("fine".to_string())
            .chain(BREAKS.iter().map(|b| format!("{b}{entry}")))
            .collect();
        let l = listings(&bot, &text).swap_remove(i);
        let out = run_all(std::slice::from_ref(&l), &[]).remove(0);
        // A name's tabs become spaces, like its line breaks.
        let shown = out.replace('\t', " ");
        let want = entry.trim().replace('\t', " ");
        assert!(shown.contains(&want), "{:?}: {out}", l.args);
        if let Some(bad) = lines(&out).iter().find(|x| x.starts_with(entry)) {
            wrong.push(format!("{:?}: {bad:?}", l.args));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn a_text_of_several_lines_is_printed_whole() {
    let text = "Plan:\n\n1. build\n\t- test 你好\r\n2. ship";
    let all = listings(&a_bot(), text);
    for (l, out) in all.iter().zip(run_all(&all, &[])) {
        let mut rest = out.as_str();
        for part in text.lines().filter(|p| l.body && !p.is_empty()) {
            let at = rest.find(part);
            let at = at.unwrap_or_else(|| panic!("{:?}: no {part:?} in {out}", l.args));
            rest = &rest[at + part.len()..];
        }
    }
    let marked = "Plan:\n  | \n  | 1. build\n  | \t- test 你好\n  | 2. ship\n";
    for args in [
        ["task", "log", "1"],
        ["chat", "log", "1"],
        ["bot", "log", "cos"],
    ] {
        let i = all.iter().position(|l| l.args == args).unwrap();
        let out = run_all(&all[i..=i], &[]).remove(0);
        assert!(out.ends_with(&format!(": {marked}")), "{out}");
    }
}

/// `--json` carries the text as it is stored.
#[test]
fn json_output_keeps_the_text() {
    let text = BREAKS.join("x");
    let mut all = listings(&a_bot(), &text);
    all.retain(|l| l.replies.len() == 1 && l.args[1] != "deps");
    for (l, out) in all.iter().zip(run_all(&all, &["--json"])) {
        let out: Value = serde_json::from_str(&out).unwrap();
        let strings = |v: &Value| {
            let mut found = 0;
            let mut todo = vec![v.clone()];
            while let Some(v) = todo.pop() {
                match v {
                    Value::String(s) => found += usize::from(s == text),
                    Value::Array(a) => todo.extend(a),
                    Value::Object(o) => todo.extend(o.into_iter().map(|(_, v)| v)),
                    _ => {}
                }
            }
            found
        };
        assert!(strings(&out) > 0, "{:?}: {out}", l.args);
        // A struct the CLI reads may drop a field it does not know.
        assert!(strings(&out) <= strings(&l.replies[0].1), "{:?}", l.args);
    }
}
