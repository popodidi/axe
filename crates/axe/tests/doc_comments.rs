//! Doc comments (store doc harvis/docs/decisions/axe-doc-comments.md):
//! `/api/docs/comments` (list, create, reply, resolve, reopen), re-anchoring
//! across doc versions, Markdown-only inline comments, the author kept on
//! every entry, the portal's Ask a bot wake (`via axe_control_plane`), and
//! the `axe doc comment` CLI. Ported from CliffLin's popodidi/axe#466.
mod common;

use axe::bot;
use axe::db;
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// (status, body) of an API write with `key`.
fn send_with(srv: &Server, key: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    match ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {key}"))
        .send_json(body)
    {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// (status, body) of an API write: the owner's key, or the key of the
/// principal the body's `actor` names.
fn post(srv: &Server, path: &str, body: Value) -> (u16, Value) {
    send(srv, "POST", path, body)
}

fn send(srv: &Server, method: &str, path: &str, body: Value) -> (u16, Value) {
    let key = match body["actor"].as_str() {
        Some(p) if p.starts_with("bot:") || p == "agent" => common::key_for(&srv.db, p),
        _ => TOKEN.to_string(),
    };
    send_with(srv, &key, method, path, body)
}

/// Writes `content` at `path` as `actor`; returns the new version.
fn write(srv: &Server, path: &str, content: &str, actor: &str) -> String {
    let (s, v) = post(
        srv,
        "/api/docs",
        json!({"path": path, "content": content, "actor": actor}),
    );
    assert!(s == 201 || s == 200, "{v}");
    v["version"].as_str().unwrap().to_string()
}

fn comments(srv: &Server, path: &str, extra: &str) -> Value {
    srv.get(&format!("/api/docs/comments?path={path}{extra}"))
}

fn by_id(list: &Value, id: &Value) -> Value {
    list["comments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| &c["id"] == id)
        .cloned()
        .unwrap_or_else(|| panic!("no comment {id} in {list}"))
}

const V1: &str = "# Rollout\n\n## Plan\n\nWe ship the **first** cut on Monday.\n\nThen we test it.\n\n## Risks\n\nThe `db_path` may move.\n";

#[test]
fn comments_follow_the_doc_across_versions() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let p = "notes/rollout.md";
    let v1 = write(&srv, p, V1, "bot:ops");

    // A line, a section and a general comment on v1.
    let (s, line) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "line", "body": "Why Monday?",
               "anchor": {"quote": "first cut on Monday", "prefix": "We ship the ", "suffix": ".",
                          "block": 1, "section": {"id": "plan", "text": "Plan"}}}),
    );
    assert_eq!(s, 201, "{line}");
    assert_eq!(line["version"], v1.as_str());
    assert_eq!(line["author"], "human");
    assert_eq!(line["placement"]["status"], "anchored");
    let (_, edited) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "line", "body": "Test what?",
               "anchor": {"quote": "Then we test it.", "section": {"id": "plan", "text": "Plan"}}}),
    );
    let (_, risks) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "section", "body": "More risks?",
               "anchor": {"section": {"id": "risks", "text": "Risks"}}}),
    );
    // A bot and a task run comment like anyone the doc permission lets
    // write; each entry keeps its author.
    let (s, general) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "Add a diagram.", "actor": "bot:ops"}),
    );
    assert_eq!((s, general["author"].as_str()), (201, Some("bot:ops")));
    let (s, by_run) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "Checked.", "actor": "agent"}),
    );
    assert_eq!(
        (s, by_run["author"].as_str()),
        (201, Some("agent")),
        "{by_run}"
    );
    let (s, _) = post(
        &srv,
        &format!("/api/docs/comments/{}/resolve", by_run["id"]),
        json!({"actor": "agent"}),
    );
    assert_eq!(s, 200);
    // Bad input is refused.
    let (s, _) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "line", "body": "x", "anchor": {}}),
    );
    assert_eq!(s, 400);
    let (s, _) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": "notes/missing.md", "kind": "general", "body": "x"}),
    );
    assert_eq!(s, 404);

    // v2: the quote moves to Risks, "Then we test it." is edited, Risks
    // survives; then v3 drops Risks entirely.
    let v2 = write(
        &srv,
        p,
        "# Rollout\n\n## Plan\n\nThen we test it twice.\n\n## Risks\n\nThe `db_path` may move. We ship the first cut on Monday.\n",
        "bot:ops",
    );
    let l = comments(&srv, p, "");
    assert_eq!(l["version"], v2.as_str());
    let c = by_id(&l, &line["id"]);
    assert_eq!(c["placement"]["status"], "anchored");
    assert_eq!(c["placement"]["section"]["id"], "risks");
    assert_eq!(c["version"], v1.as_str(), "stays tied to its version");
    let c = by_id(&l, &edited["id"]);
    assert_eq!(c["placement"]["status"], "changed");
    assert_eq!(c["placement"]["section"]["text"], "Plan");
    assert_eq!(c["state"], "open");
    assert_eq!(by_id(&l, &risks["id"])["placement"]["status"], "anchored");

    write(
        &srv,
        p,
        "# Rollout\n\n## Plan\n\nThen we test it twice.\n",
        "human",
    );
    let l = comments(&srv, p, "");
    let c = by_id(&l, &risks["id"]);
    assert_eq!(c["placement"]["status"], "stale");
    assert_eq!(c["state"], "stale", "the write marked it stale");
    assert_eq!(c["replies"][0]["kind"], "stale");
    assert_eq!(c["replies"][0]["author"], "axe");
    // Its quote went with Risks, but its own section (Plan) is still there.
    let c = by_id(&l, &line["id"]);
    assert_eq!(
        (c["state"].as_str(), c["placement"]["status"].as_str()),
        (Some("open"), Some("changed"))
    );
    let g = by_id(&l, &general["id"]);
    assert_eq!(
        (g["state"].as_str(), g["placement"]["status"].as_str()),
        (Some("open"), Some("anchored"))
    );
    // Placed in the version it was left on, it is found again.
    let old = comments(&srv, p, &format!("&version={v1}"));
    assert_eq!(by_id(&old, &risks["id"])["placement"]["status"], "anchored");

    // The CLI: unresolved (open and stale) by default, with context to act on.
    let out = srv.ok(&["doc", "comment", "list", p]);
    assert!(
        out.starts_with("4 comments on notes/rollout.md (unresolved;"),
        "{out}"
    );
    assert!(out.contains("quote:   \"first cut on Monday\""), "{out}");
    assert!(
        out.contains("original text changed; on section \"Plan\""),
        "{out}"
    );
    assert!(
        out.contains("outdated: its anchor is gone in version"),
        "{out}"
    );
    assert!(
        out.contains(&format!("axe doc show {p} --version {}", &v1[..12])),
        "{out}"
    );
    assert!(out.contains("general: the whole doc"), "{out}");
    assert!(out.contains("by bot:ops"), "{out}");
    let j: Value = serde_json::from_str(&srv.ok(&["doc", "comment", "list", p, "--json"])).unwrap();
    assert_eq!(j["comments"].as_array().unwrap().len(), 4);

    // A bot replies (from a file) and resolves with a note.
    let id = risks["id"].to_string();
    let f = dir.path().join("reply.txt");
    std::fs::write(&f, "Risks moved to the runbook.\n").unwrap();
    let out = srv.ok_as(
        "bot:ops",
        &[
            "doc",
            "comment",
            "reply",
            &id,
            "--file",
            f.to_str().unwrap(),
        ],
    );
    assert!(out.contains("bot:ops replied"), "{out}");
    assert!(out.contains("Risks moved to the runbook."), "{out}");
    let out = srv.ok_as(
        "bot:ops",
        &[
            "doc",
            "comment",
            "resolve",
            &id,
            "--note",
            "see runbook",
            "--json",
        ],
    );
    let c: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(c["state"], "resolved");
    let last = c["replies"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(
        (last["body"].as_str(), last["author"].as_str()),
        (Some("see runbook"), Some("bot:ops"))
    );
    assert!(srv
        .ok(&["doc", "comment", "list", p])
        .starts_with("3 comments"));
    assert!(srv
        .ok(&["doc", "comment", "list", p, "--state", "resolved"])
        .starts_with("2 comments on notes/rollout.md (resolved;"));
    assert!(srv
        .ok(&["doc", "comment", "list", p, "--state", "all"])
        .starts_with("5 comments"));
    // Anyone reopens (a bot too); a reply changes no state.
    let reopened = srv.ok_as("bot:ops", &["doc", "comment", "reopen", &id]);
    assert!(reopened.contains(&format!("#{id}  open")), "{reopened}");
    assert!(srv
        .ok(&["doc", "comment", "show", &id])
        .contains("bot:ops reopened"));
    let bad = srv.run(&["doc", "comment", "list", p, "--state", "nope"]);
    assert!(!bad.status.success());
    let bad = srv.run(&["doc", "comment", "reply", "999", "--body", "x"]);
    assert!(!bad.status.success());

    // `add`: general by default, a quote, a section alone.
    let out = srv.ok(&["doc", "comment", "add", p, "--body", "Overall ok"]);
    assert!(out.contains("general  by human"), "{out}");
    let out = srv.ok(&[
        "doc",
        "comment",
        "add",
        p,
        "--body",
        "twice?",
        "--quote",
        "test it twice",
        "--section",
        "Plan",
    ]);
    assert!(out.contains("line  by human"), "{out}");
    assert!(out.contains("now:     found in version"), "{out}");
    let out = srv.ok(&[
        "doc",
        "comment",
        "add",
        p,
        "--body",
        "plan more",
        "--section",
        "Plan",
    ]);
    assert!(out.contains("section: \"Plan\""), "{out}");
}

#[test]
fn other_docs_take_bottom_comments_only() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let p = "reports/r.html";
    let html =
        "<!doctype html><html><body><h2 id=\"goals\">Goals</h2><p>Ship by Q3.</p></body></html>";
    write(&srv, p, html, "human");
    for (kind, anchor) in [
        (
            "line",
            json!({"quote": "Ship by Q3", "section": {"id": "goals", "text": "Goals"}}),
        ),
        (
            "section",
            json!({"section": {"id": "goals", "text": "Goals"}}),
        ),
    ] {
        let (s, e) = post(
            &srv,
            "/api/docs/comments",
            json!({"path": p, "kind": kind, "body": "x", "anchor": anchor}),
        );
        assert_eq!(s, 400, "{kind}: {e}");
        assert!(
            e["error"].as_str().unwrap().contains("markdown docs only"),
            "{e}"
        );
    }
    let (s, g) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "Q3 is tight"}),
    );
    assert_eq!(s, 201, "{g}");
    // A write never makes a general comment stale.
    write(&srv, p, &html.replace("Goals", "Aims"), "human");
    let l = comments(&srv, p, "");
    let c = by_id(&l, &g["id"]);
    assert_eq!(
        (c["state"].as_str(), c["placement"]["status"].as_str()),
        (Some("open"), Some("anchored"))
    );
    let bad = srv.run(&["doc", "comment", "add", p, "--body", "x", "--quote", "Q3"]);
    assert!(!bad.status.success());
    assert!(
        String::from_utf8_lossy(&bad.stderr).contains("markdown docs only"),
        "{bad:?}"
    );
}

#[test]
fn ask_a_bot_is_one_background_wake_naming_its_client() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "writer");
    let p = "notes/ask.md";
    write(&srv, p, "# A\n\n## B\n\ntext\n", "bot:writer");
    // Only the wakes this test queues (a new bot has its own first wake).
    let first = {
        let conn = db::open(&srv.db).unwrap();
        bot::wakes(&conn, "writer", false, 100).unwrap().len()
    };
    let wakes = || {
        let conn = db::open(&srv.db).unwrap();
        let mut all = bot::wakes(&conn, "writer", false, 100).unwrap();
        all.drain(..first);
        all
    };

    // The CLI names its bot: no default (owner msg #9747), clear errors.
    let out = srv.run(&["doc", "comment", "ask", p]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains("--bot is required") && err.contains("axe bot list"),
        "{err}"
    );
    let out = srv.run(&["doc", "comment", "ask", p, "--bot", "writer"]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("no open comments"),
        "{out:?}"
    );
    let (_, c1) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "one"}),
    );
    let (_, c2) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "two"}),
    );
    let out = srv.run(&["doc", "comment", "ask", p, "--bot", "nobody"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains("bot nobody not found") && err.contains("axe bot list"),
        "{err}"
    );
    assert!(wakes().is_empty());
    let out = srv.ok(&[
        "doc",
        "comment",
        "ask",
        p,
        "--bot",
        "writer",
        "--note",
        "Focus on B.",
    ]);
    assert!(
        out.contains("asked writer to handle 2 open comments on notes/ask.md"),
        "{out}"
    );
    let w = wakes();
    assert_eq!(w.len(), 1, "{w:?}");
    assert_eq!(w[0].context.as_deref(), Some("background"));
    assert_eq!(w[0].client.as_deref(), Some("headless_cli"));
    assert!(
        w[0].body
            .starts_with("Focus on B.\n\nPlease handle the open comments on doc notes/ask.md")
            && w[0]
                .body
                .contains(&format!("(2 open: #{}, #{})", c1["id"], c2["id"])),
        "{}",
        w[0].body
    );

    // The portal: a session from this server's own page sends the
    // prefilled (edited) note as the owner, via axe_control_plane.
    let session = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    let cookie = session
        .header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let portal = |origin: &str, path: &str, body: Value| -> u16 {
        match ureq::post(&format!("{}{path}", srv.url))
            .set("Cookie", &cookie)
            .set("Origin", origin)
            .send_json(body)
        {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        }
    };
    let ask = json!({"now": true, "note": "Please handle the open comments (edited)",
                     "client": "axe_control_plane"});
    assert_eq!(
        portal(
            "https://other.invalid",
            "/api/bots/writer/wakes",
            ask.clone()
        ),
        401
    );
    assert_eq!(wakes().len(), 1);
    assert_eq!(portal(&srv.url, "/api/bots/writer/wakes", ask), 201);
    let w = wakes();
    assert_eq!(w.len(), 2, "{w:?}");
    let last = w.last().unwrap();
    assert_eq!(
        (
            last.actor.as_str(),
            last.client.as_deref(),
            last.context.as_deref()
        ),
        ("owner", Some("axe_control_plane"), Some("background"))
    );
    assert!(
        bot::wake_line(last).starts_with("[wake by owner via axe_control_plane "),
        "{}",
        bot::wake_line(last)
    );
    // Comments from the page record the owner too.
    assert_eq!(
        portal(
            &srv.url,
            &format!("/api/docs/comments/{}/reply", c1["id"]),
            json!({"body": "from the page"})
        ),
        200
    );
    let c = by_id(&comments(&srv, p, ""), &c1["id"]);
    assert_eq!(c["replies"][0]["author"], "owner");
    // A client must be a lowercase identifier, as a chat message's.
    let (s, e) = post(
        &srv,
        "/api/bots/writer/wakes",
        json!({"now": true, "note": "x", "client": "Bad Client"}),
    );
    assert_eq!(s, 400, "{e}");
}

#[test]
fn an_old_version_lists_where_each_comment_is_now() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let p = "notes/old.md";
    let v1 = write(&srv, p, V1, "bot:ops");
    let (_, kept) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "line", "body": "Why Monday?",
               "anchor": {"quote": "first cut on Monday", "section": {"id": "plan", "text": "Plan"}}}),
    );
    let (_, gone) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "line", "body": "Which db?",
               "anchor": {"quote": "may move", "section": {"id": "risks", "text": "Risks"}}}),
    );
    let (_, done) = post(
        &srv,
        "/api/docs/comments",
        json!({"path": p, "kind": "general", "body": "ok"}),
    );
    post(
        &srv,
        &format!("/api/docs/comments/{}/resolve", done["id"]),
        json!({}),
    );
    let v2 = write(
        &srv,
        p,
        "# Rollout\n\nA new intro.\n\n## Plan\n\nWe ship the **first** cut on Monday.\n",
        "bot:ops",
    );
    // The latest version: the v1 comments placed in it, no `latest`.
    let now = comments(&srv, p, &format!("&state=all&version={v2}"));
    assert!(now["latest"].is_null(), "{now}");
    assert_eq!(by_id(&now, &kept["id"])["placement"]["status"], "anchored");
    assert_eq!(by_id(&now, &gone["id"])["placement"]["status"], "stale");
    assert_eq!(by_id(&now, &gone["id"])["version"], v1.as_str());
    assert!(by_id(&now, &kept["id"]).get("latest").is_none());
    // Resolved stays resolved across versions.
    assert_eq!(by_id(&now, &done["id"])["state"], "resolved");
    // The v1 page: placed in v1, and where each is in the latest.
    let old = comments(&srv, p, &format!("&state=all&version={v1}"));
    assert_eq!(old["version"], v1.as_str());
    assert_eq!(old["latest"], v2.as_str());
    let k = by_id(&old, &kept["id"]);
    assert_eq!(k["placement"]["status"], "anchored");
    assert_eq!(k["latest"]["status"], "anchored");
    assert_eq!(k["latest"]["version"], v2.as_str());
    let g = by_id(&old, &gone["id"]);
    assert_eq!(g["placement"]["status"], "anchored");
    assert_eq!(g["latest"]["status"], "stale");
    assert_eq!(by_id(&old, &done["id"])["state"], "resolved");
}

#[test]
fn only_the_author_or_the_owner_removes_a_comment() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let p = "notes/rm.md";
    write(&srv, p, V1, "bot:ops");
    let add = |actor: &str, body: &str| {
        let (s, c) = post(
            &srv,
            "/api/docs/comments",
            json!({"path": p, "kind": "general", "body": body, "actor": actor}),
        );
        assert_eq!(s, 201, "{c}");
        c["id"].as_i64().unwrap()
    };
    let rm = |actor: &str, id: i64, reply: Option<i64>| {
        send(
            &srv,
            "DELETE",
            &format!("/api/docs/comments/{id}"),
            json!({"actor": actor, "reply": reply}),
        )
    };
    let ids = |srv: &Server| -> Vec<i64> {
        comments(srv, p, "&state=all")["comments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_i64().unwrap())
            .collect()
    };

    // Another principal may not remove a bot's comment; its author may.
    let mine = add("bot:ops", "Typo.");
    let (s, e) = rm("agent", mine, None);
    assert_eq!(s, 403, "{e}");
    assert!(
        e["error"]
            .as_str()
            .unwrap_or_default()
            .contains("only its author or the owner"),
        "{e}"
    );
    assert!(ids(&srv).contains(&mine));
    let (s, v) = rm("bot:ops", mine, None);
    assert_eq!((s, &v["removed"]), (200, &json!(mine)), "{v}");
    assert!(!ids(&srv).contains(&mine));
    let (s, _) = rm("bot:ops", mine, None);
    assert_eq!(s, 404);

    // A reply: its author or the owner removes it, nobody else; a state
    // change is not a reply.
    let root = add("bot:ops", "Root.");
    let (_, c) = post(
        &srv,
        &format!("/api/docs/comments/{root}/reply"),
        json!({"actor": "agent", "body": "From the run."}),
    );
    let by_run = c["replies"][0]["id"].as_i64().unwrap();
    let (s, _) = rm("bot:ops", root, Some(by_run));
    assert_eq!(s, 403, "the root's author is not the reply's");
    let (s, c) = rm("agent", root, Some(by_run));
    assert_eq!(s, 200, "{c}");
    assert_eq!(c["replies"].as_array().unwrap().len(), 0);
    let (_, c) = post(
        &srv,
        &format!("/api/docs/comments/{root}/reply"),
        json!({"body": "From the owner."}),
    );
    let by_owner = c["replies"][0]["id"].as_i64().unwrap();
    // A thread someone else wrote in stays while its non-owner author
    // tries to remove it; the owner removes it whole.
    let (s, e) = rm("bot:ops", root, None);
    assert_eq!(s, 403, "{e}");
    let (_, c) = post(
        &srv,
        &format!("/api/docs/comments/{root}/resolve"),
        json!({"note": "ok"}),
    );
    let resolve = c["replies"][1]["id"].as_i64().unwrap();
    let (s, e) = rm("human", root, Some(resolve));
    assert_eq!(s, 400, "{e}");
    let (s, c) = rm("human", root, Some(by_owner));
    assert_eq!(s, 200, "{c}");
    let (s, v) = rm("human", root, None);
    assert_eq!((s, &v["replies"]), (200, &json!(1)), "{v}");
    assert!(!ids(&srv).contains(&root));

    // The owner removes anyone's comment.
    let other = add("bot:ops", "Another.");
    let (s, _) = rm("human", other, None);
    assert_eq!(s, 200);

    // The CLI: `axe doc comment rm`, the reply alone with --reply.
    let id = add("human", "CLI root.");
    let (_, c) = post(
        &srv,
        &format!("/api/docs/comments/{id}/reply"),
        json!({"body": "CLI reply."}),
    );
    let reply = c["replies"][0]["id"].as_i64().unwrap().to_string();
    let id = id.to_string();
    let bad = srv.run_as("bot:ops", &["doc", "comment", "rm", &id]);
    assert!(!bad.status.success());
    let out = srv.ok(&["doc", "comment", "rm", &id, "--reply", &reply]);
    assert_eq!(
        out.trim(),
        format!("removed reply {reply} of comment #{id}")
    );
    let out = srv.ok(&["doc", "comment", "rm", &id]);
    assert!(
        out.starts_with(&format!(
            "removed comment #{id} on {p} with its thread (0 entries)"
        )),
        "{out}"
    );
    assert!(ids(&srv).is_empty());
}
