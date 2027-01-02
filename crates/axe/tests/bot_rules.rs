//! Bots manage selection rules for their own work (task 3422): a rule has an
//! owner; a bot adds and removes only its own, for its own work
//! (`owner=bot:<itself>`, plus label, workload or repo) on runtimes that
//! exist and are enabled; the owner removes any; selection is unchanged.
//! Bot runtime settings use the same node reports and scoped IAM grants.
mod common;

use common::{key_for, seed_bot, Server, TOKEN};
use serde_json::{json, Value};

/// Registers a node and reports `list` as its runtimes.
fn report(s: &Server, list: Value) {
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", s.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let reg = post(
        "/api/dispatcher/register",
        json!({"protocol":axe::version::PROTOCOL,"id":"d1","generation":""}),
    );
    post(
        "/api/dispatcher/admission",
        json!({"id":"d1","generation":reg["generation"],
            "admission":{"runtimes":{"managed":true,"list":list}}}),
    );
}

fn rt(name: &str, harness: &str, state: &str) -> Value {
    json!({"name": name, "harness": harness, "agent": name.split('-').next().unwrap(),
        "default_login": true, "state": state, "healthy": state == "ok", "until": null,
        "out_of_credit": false, "quota": null, "in_use": 0, "providers": []})
}

/// Runs the CLI as `who`; (success, stdout + stderr).
fn as_(s: &Server, who: &str, args: &[&str]) -> (bool, String) {
    let out = s.run_as(who, args);
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    (out.status.success(), text)
}

/// A POST as `who` with its own key: (status, body).
fn post_as(s: &Server, who: &str, path: &str, body: Value) -> (u16, Value) {
    let r = ureq::post(&format!("{}{path}", s.url))
        .set("Authorization", &format!("Bearer {}", key_for(&s.db, who)))
        .send_json(body);
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{path}: {e}"),
    }
}

/// `axe rule rm` as `who` through the API: (status, body).
fn rm_as(s: &Server, who: &str, id: i64) -> (u16, Value) {
    let r = ureq::delete(&format!("{}/api/rules/{id}", s.url))
        .set("Authorization", &format!("Bearer {}", key_for(&s.db, who)))
        .call();
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("rm rule {id}: {e}"),
    }
}

/// `axe rule add` as `who` through the API: (status, body).
fn add_as(s: &Server, who: &str, matcher: Value, uses: &[&str]) -> (u16, Value) {
    let uses: Vec<Value> = uses
        .iter()
        .map(|u| serde_json::to_value(axe::rule::Use::rule_entry(u)).unwrap())
        .collect();
    post_as(
        s,
        who,
        "/api/rules",
        json!({"rule": {"match": matcher, "use": uses}}),
    )
}

fn rule_id(out: &str) -> i64 {
    out.split_whitespace()
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("no rule id in {out:?}"))
}

#[test]
fn bots_add_and_remove_only_their_own_rules() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    seed_bot(&s.db, "y");
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("antigravity-1", "antigravity", "limited"),
            rt("codex-1", "codex", "disabled"),
        ]),
    );

    // A rule for its own work, on runtimes that exist: ok, and its own.
    let (ok, out) = as_(
        &s,
        "bot:x",
        &[
            "rule",
            "add",
            "--match",
            "owner=bot:x",
            "--match",
            "label=writing",
            "--use",
            "antigravity:gemini-4-neon-medium",
            "--use",
            "claude-code",
        ],
    );
    assert!(ok, "{out}");
    assert!(out.contains("owner bot:x"), "{out}");
    let mine = rule_id(&out);
    let listed = s.get("/api/rules");
    assert_eq!(listed[0]["owner"], "bot:x", "{listed}");
    let log = s.ok(&["rule", "log", "--json"]);
    assert!(log.contains("\"actor\": \"bot:x\""), "{log}");

    // Anything but its own work is refused (403, with what to do); the
    // CLI says why.
    for m in [
        json!({"label": "writing"}),
        json!({"owner": "bot:y", "label": "writing"}),
        json!({"owner": "bot:x", "bot": "x"}),
        json!({"owner": "bot:x", "goal": "g"}),
        json!({}),
    ] {
        let (st, v) = add_as(&s, "bot:x", m.clone(), &["claude-code"]);
        assert_eq!(st, 403, "{m}: {v}");
        assert!(
            v["error"].as_str().unwrap().contains("ask the owner"),
            "{m}: {v}"
        );
    }
    let (ok, out) = as_(
        &s,
        "bot:x",
        &[
            "rule",
            "add",
            "--match",
            "label=writing",
            "--use",
            "claude-code",
        ],
    );
    assert!(!ok && out.contains("add --match owner=bot:x"), "{out}");
    // Only runtimes that exist and are enabled: a disabled one and a
    // harness no runtime serves are refused.
    for u in ["codex", "opencode:openrouter/x"] {
        let (st, v) = add_as(&s, "bot:x", json!({"owner": "bot:x"}), &[u]);
        assert_eq!(st, 403, "{u}: {v}");
        let e = v["error"].as_str().unwrap();
        assert!(
            e.contains("are enabled") && e.contains("ask the owner"),
            "{u}: {v}"
        );
    }
    assert_eq!(s.get("/api/rules").as_array().unwrap().len(), 1);

    // The owner's rule and another bot's are not its to remove.
    let theirs = rule_id(&s.ok(&["rule", "add", "--match", "label=writing", "--use", "codex"]));
    assert!(s.ok(&["rule", "list"]).contains(&format!(
        "#{theirs} priority 0 match label=writing use codex owner owner"
    )));
    for (who, id) in [("bot:x", theirs), ("bot:y", mine)] {
        let (st, v) = rm_as(&s, who, id);
        assert_eq!(st, 403, "{who} rm {id}: {v}");
    }
    assert_eq!(s.get("/api/rules").as_array().unwrap().len(), 2);

    // Selection is unchanged: x's more specific rule picks x's writing
    // task; y's writing task gets the owner's label rule.
    let task = |owner: &str| -> String {
        let out = s.ok(&[
            "task", "add", "--title", "write", "--owner", owner, "--label", "writing",
        ]);
        out.split_whitespace()
            .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
            .unwrap_or_else(|| panic!("no task id in {out:?}"))
            .to_string()
    };
    let tx = task("bot:x");
    let out = s.ok(&["rule", "explain", "--task", &tx]);
    assert!(
        out.contains(&format!(
            "rule: rule:{mine} (label=writing,owner=bot:x) owned by bot:x"
        )),
        "{out}"
    );
    assert!(
        out.contains("use: antigravity:gemini-4-neon-medium, claude-code"),
        "{out}"
    );
    let ty = task("bot:y");
    let out = s.ok(&["rule", "explain", "--task", &ty]);
    assert!(
        out.contains(&format!(
            "rule: rule:{theirs} (label=writing) owned by owner"
        )),
        "{out}"
    );
    // The read-only Routing view lists it with its owner.
    let routing = s.get("/api/routing");
    assert_eq!(routing["bot_rules"][0]["owner"], "bot:x", "{routing}");

    // A bot removes its own; the owner removes any.
    let (ok, out) = as_(&s, "bot:x", &["rule", "rm", &mine.to_string()]);
    assert!(ok, "{out}");
    let again = rule_id(
        &as_(
            &s,
            "bot:x",
            &[
                "rule",
                "add",
                "--match",
                "owner=bot:x",
                "--use",
                "claude-code",
            ],
        )
        .1,
    );
    s.ok(&["rule", "rm", &again.to_string()]);
    let left = s.get("/api/rules");
    assert_eq!(left.as_array().unwrap().len(), 1, "{left}");
    assert_eq!(left[0]["id"], theirs, "{left}");
}

/// A PATCH as `who` with its own key: (status, body).
fn patch_as(s: &Server, who: &str, path: &str, body: Value) -> (u16, Value) {
    let r = ureq::request("PATCH", &format!("{}{path}", s.url))
        .set("Authorization", &format!("Bearer {}", key_for(&s.db, who)))
        .send_json(body);
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{path}: {e}"),
    }
}

#[test]
fn bots_manage_own_model_effort_and_owner_created_own_area_rules() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    seed_bot(&s.db, "y");
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("antigravity-1", "antigravity", "limited"),
            rt("codex-1", "codex", "disabled"),
        ]),
    );

    // Owner seeds a bot=x rule and an owner=bot:x,goal=g rule.
    let owner_bot_rule = rule_id(&s.ok(&[
        "rule",
        "add",
        "--match",
        "bot=x",
        "--use",
        "claude-code:sonnet:low",
    ]));
    let owner_task_rule = rule_id(&s.ok(&[
        "rule",
        "add",
        "--match",
        "owner=bot:x",
        "--match",
        "goal=g1",
        "--use",
        "claude-code",
    ]));
    // Owner also adds a shared rule and a bot=y rule (outside bot:x's area).
    let shared_rule = rule_id(&s.ok(&[
        "rule",
        "add",
        "--match",
        "label=shared",
        "--use",
        "claude-code",
    ]));
    let other_bot_rule = rule_id(&s.ok(&[
        "rule",
        "add",
        "--match",
        "bot=y",
        "--use",
        "claude-code:sonnet",
    ]));

    // bot:x can add its own bot=x model/effort rule on an enabled runtime.
    let (ok, out) = as_(
        &s,
        "bot:x",
        &[
            "rule",
            "add",
            "--match",
            "bot=x",
            "--use",
            "claude-code:opus:high",
        ],
    );
    assert!(ok, "{out}");
    let self_rule = rule_id(&out);

    // Explain and routing view reflect bot:x's self rule without duplicating it in bot_rules.
    let explain = s.ok(&["rule", "explain", "--bot", "x"]);
    assert!(
        explain.contains(&format!("rule: rule:{self_rule} (bot=x) owned by bot:x")),
        "{explain}"
    );
    let routing = s.get("/api/routing");
    let bot_x = routing["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["name"] == "x")
        .unwrap();
    assert_eq!(bot_x["with"]["model"], "opus", "{bot_x}");
    assert_eq!(bot_x["with"]["effort"], "high", "{bot_x}");
    assert!(
        routing["bot_rules"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["id"] != self_rule),
        "bare bot=x rule must not be duplicated in bot_rules: {routing}"
    );

    // Disabled or unknown runtime on bot=x is refused with 403.
    for u in ["codex:gpt-5", "opencode:openrouter/x"] {
        let (st, v) = add_as(&s, "bot:x", json!({"bot": "x"}), &[u]);
        assert_eq!(st, 403, "{u}: {v}");
    }
    // bot=y, bot=x+repo=axe, and bot=x+owner=bot:x are refused on add.
    for m in [
        json!({"bot": "y"}),
        json!({"bot": "x", "repo": "axe"}),
        json!({"bot": "x", "owner": "bot:x"}),
    ] {
        let (st, v) = add_as(&s, "bot:x", m.clone(), &["claude-code:opus"]);
        assert_eq!(st, 403, "{m}: {v}");
    }

    // bot:x can remove owner-created rules confined to its own area.
    let (ok, out) = as_(&s, "bot:x", &["rule", "rm", &owner_bot_rule.to_string()]);
    assert!(ok, "{out}");
    let (ok, out) = as_(&s, "bot:x", &["rule", "rm", &owner_task_rule.to_string()]);
    assert!(ok, "{out}");

    // Audit log records server-derived actor bot:x for removals.
    let log = s.ok(&["rule", "log", "--json"]);
    let events: Vec<Value> = serde_json::from_str(&log).unwrap();
    for removed_id in [owner_bot_rule, owner_task_rule] {
        assert!(
            events.iter().any(|e| {
                e["rule_id"] == removed_id && e["kind"] == "removed" && e["actor"] == "bot:x"
            }),
            "missing bot:x removal event for {removed_id}: {events:?}"
        );
    }

    // bot:x still cannot remove shared or other-bot rules.
    for id in [shared_rule, other_bot_rule] {
        let (st, v) = rm_as(&s, "bot:x", id);
        assert_eq!(st, 403, "bot:x rm {id}: {v}");
    }
    // bot:y cannot remove bot:x's self rule.
    let (st, v) = rm_as(&s, "bot:y", self_rule);
    assert_eq!(st, 403, "bot:y rm {self_rule}: {v}");

    // Owner can still remove bot:x's self rule.
    s.ok(&["rule", "rm", &self_rule.to_string()]);
}

#[test]
fn bots_set_own_backup_runtime_on_enabled_node_runtimes_only() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    seed_bot(&s.db, "y");

    // Before the node reports, setting a backup fails closed with 403.
    let (st, v) = patch_as(
        &s,
        "bot:x",
        "/api/bots/x",
        json!({"backup": "claude", "why": "before report"}),
    );
    assert_eq!(st, 403, "before report: {v}");
    assert!(
        v["error"].as_str().unwrap().contains("has not reported"),
        "{v}"
    );

    // Report runtimes: claude-1 (ok), antigravity-1 (limited/enabled), codex-1 (disabled).
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("antigravity-1", "antigravity", "limited"),
            rt("codex-1", "codex", "disabled"),
        ]),
    );

    // Disabled or unknown runtime is refused with 403.
    for bad in ["codex-1", "codex", "no-such-rt"] {
        let (st, v) = patch_as(
            &s,
            "bot:x",
            "/api/bots/x",
            json!({"backup": bad, "why": "try bad"}),
        );
        assert_eq!(st, 403, "backup {bad}: {v}");
    }

    // Enabled runtime succeeds, and bot_events records server-derived actor bot:x.
    let (ok, out) = as_(
        &s,
        "bot:x",
        &[
            "bot",
            "set",
            "x",
            "--backup",
            "antigravity-1",
            "--why",
            "fallback when claude limited",
        ],
    );
    assert!(ok, "{out}");
    let bot_x = s.get("/api/bots/x");
    assert_eq!(bot_x["backup"], "antigravity-1", "{bot_x}");

    // Clearing backup with `none` succeeds.
    let (ok, out) = as_(
        &s,
        "bot:x",
        &[
            "bot",
            "set",
            "x",
            "--backup",
            "none",
            "--why",
            "clear backup",
        ],
    );
    assert!(ok, "{out}");
    let bot_x = s.get("/api/bots/x");
    assert!(bot_x["backup"].is_null(), "{bot_x}");

    // Audit log records backup events with actor bot:x.
    let log = s.get("/api/bots/x/events");
    let evs = log.as_array().unwrap();
    let backup_evs: Vec<&Value> = evs.iter().filter(|e| e["kind"] == "backup").collect();
    assert_eq!(backup_evs.len(), 2, "{backup_evs:?}");
    assert!(
        backup_evs.iter().all(|e| e["actor"] == "bot:x"),
        "{backup_evs:?}"
    );

    // Setting backup on another bot is still 403.
    let (st, v) = patch_as(
        &s,
        "bot:x",
        "/api/bots/y",
        json!({"backup": "antigravity-1", "why": "cross bot"}),
    );
    assert_eq!(st, 403, "cross-bot backup: {v}");

    // Primary runtime, repos, labels, and node remain 403 for bot:x.
    for body in [
        json!({"agent": "antigravity-1", "why": "primary"}),
        json!({"repos": [], "why": "repos"}),
        json!({"add_labels": ["ops"], "why": "labels"}),
        json!({"node": "d1", "why": "node"}),
    ] {
        let (st, v) = patch_as(&s, "bot:x", "/api/bots/x", body.clone());
        assert_eq!(st, 403, "{body}: {v}");
    }
}

#[test]
fn runtime_grant_changes_only_enabled_runtimes_and_audits_the_bot() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "ops");
    seed_bot(&s.db, "x");
    let patch = |body| patch_as(&s, "bot:ops", "/api/bots/x", body);
    let change = json!({"agent":"codex-1", "backup":"claude-1", "why":"switch"});
    assert_eq!(patch(change.clone()).0, 403);
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "bot.runtime",
        "--on",
        "*",
    ]);
    let (status, err) = patch(change.clone());
    assert_eq!(status, 403, "{err}");
    assert!(
        err["error"].as_str().unwrap().contains("has not reported"),
        "{err}"
    );
    let mut pending = rt("pi-1", "pi", "ok");
    pending["pending"] = json!(true);
    report(
        &s,
        json!([
            rt("codex-1", "codex", "ok"),
            rt("claude-1", "claude-code", "limited"),
            rt("codex-2", "codex", "disabled"),
            pending,
        ]),
    );
    let (status, out) = patch(change);
    assert_eq!(status, 200, "{out}");
    assert_eq!(out["agent"], "codex-1");
    assert_eq!(out["backup"], "claude-1");
    for bad in ["codex-2", "pi-1", "unknown"] {
        for field in ["agent", "backup"] {
            let (status, err) = patch(json!({field:bad, "why":"unavailable"}));
            assert_eq!(status, 403, "{field} {bad}: {err}");
        }
    }
    for mut body in [
        json!({"repos":[]}),
        json!({"add_labels":["a"]}),
        json!({"remove_labels":["a"]}),
        json!({"node":"d1"}),
        json!({"identity":"other"}),
        json!({"notes":"other"}),
        json!({"stop":true}),
    ] {
        body["why"] = json!("forbidden");
        assert_eq!(patch(body.clone()).0, 403, "{body}");
        body["agent"] = json!("claude-1");
        body["backup"] = json!("none");
        assert_eq!(patch(body.clone()).0, 403, "{body}");
    }
    let x = s.get("/api/bots/x");
    assert_eq!(x["agent"], "codex-1");
    assert_eq!(x["backup"], "claude-1");
    // The grant also applies to self, where the ordinary bot.self gate passes.
    let (status, err) = patch_as(
        &s,
        "bot:ops",
        "/api/bots/ops",
        json!({"agent":"codex-1", "repos":[], "why":"mixed"}),
    );
    assert_eq!(status, 403, "{err}");
    assert!(err["error"].as_str().unwrap().contains("repos"), "{err}");
    assert_eq!(
        patch_as(
            &s,
            "bot:ops",
            "/api/bots/ops",
            json!({"agent":"codex-1","why":"self"})
        )
        .0,
        200
    );
    assert_eq!(
        patch_as(
            &s,
            "bot:ops",
            "/api/bots/x/channels/telegram",
            json!({"enabled":false})
        )
        .0,
        403
    );
    assert_eq!(
        post_as(&s, "bot:ops", "/api/runtimes", json!({"harness":"codex"})).0,
        403
    );
    // Exercise the CLI's null/default fields as well as sparse PATCH requests.
    s.ok_as(
        "bot:ops",
        &["bot", "set", "x", "--backup", "none", "--why", "clear"],
    );
    assert!(s.get("/api/bots/x")["backup"].is_null());
    let log = s.get("/api/bots/x/events");
    for (kind, count) in [("agent", 1), ("backup", 2)] {
        let events: Vec<_> = log
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == kind)
            .collect();
        assert_eq!(events.len(), count, "{events:?}");
        assert!(events.iter().all(|e| e["actor"] == "bot:ops"), "{events:?}");
    }
}

#[test]
fn runtime_grant_is_owner_only_scoped_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    for name in ["ops", "x", "y"] {
        seed_bot(&s.db, name);
    }
    report(
        &s,
        json!([
            rt("codex-1", "codex", "ok"),
            rt("claude-1", "claude-code", "ok")
        ]),
    );
    let change = |target: &str| {
        patch_as(
            &s,
            "bot:ops",
            &format!("/api/bots/{target}"),
            json!({"agent":"codex-1", "why":"switch"}),
        )
        .0
    };
    assert_eq!(change("x"), 403);
    let bind = |action: &str, perm: &str| {
        s.ok(&["iam", action, "bot:ops", "--perm", perm, "--on", "bot:x"]);
    };
    bind("grant", "bot.runtime");
    assert_eq!(change("x"), 200);
    assert_eq!(change("ops"), 403);
    assert_eq!(change("y"), 403);
    bind("revoke", "bot.runtime");
    bind("grant", "bot.control");
    assert_eq!(change("x"), 403);
    assert_eq!(
        patch_as(
            &s,
            "bot:ops",
            "/api/bots/x",
            json!({"backup":"claude-1","why":"cross"})
        )
        .0,
        403
    );

    // Even delegated IAM administration cannot give away runtime selection.
    s.ok(&["iam", "grant", "bot:ops", "--perm", "iam.admin"]);
    for mut body in [
        json!({"perm":"bot.runtime"}),
        json!({"perm":"label.runtime","resource":"label:docs"}),
        json!({"perm":"label.runtime"}),
        json!({"perm":"*"}),
        json!({"role":"roles/owner"}),
    ] {
        body["principal"] = json!("bot:ops");
        let (status, err) = post_as(&s, "bot:ops", "/api/iam/bindings", body);
        assert_eq!(status, 403, "{err}");
    }
    assert_eq!(change("y"), 403);
}

#[test]
fn task_runtime_edit_uses_and_records_its_owning_bot() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    s.ok(&["task", "add", "--title", "switch", "--owner", "bot:ops"]);
    report(&s, json!([rt("codex-1", "codex", "ok")]));
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "bot.runtime",
        "--on",
        "bot:x",
    ]);
    let conn = axe::db::open(&s.db).unwrap();
    conn.execute(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
         VALUES(1,'x','fresh','c','2026-12-11T00:00:00Z','/dev/null')",
        [],
    )
    .unwrap();
    let token = axe::iam::mint_run(
        &conn,
        conn.last_insert_rowid(),
        Some(1),
        axe::remote::epoch(),
    )
    .unwrap();
    let out = s
        .cli(&["bot", "set", "x", "--agent", "codex-1", "--why", "switch"])
        .env("AXE_TOKEN", &token)
        .env("AXE_ACTOR", "agent")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let log = s.get("/api/bots/x/events");
    assert!(
        log.as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "agent" && e["actor"] == "bot:ops"),
        "{log}"
    );

    let as_task = |args: &[&str]| {
        s.cli(args)
            .env("AXE_TOKEN", &token)
            .env("AXE_ACTOR", "agent")
            .output()
            .unwrap()
    };
    let args = [
        "rule",
        "add",
        "--match",
        "label=docs",
        "--use",
        "codex",
        "--why",
        "task routing",
    ];
    let denied = as_task(&args);
    assert!(!denied.status.success());
    assert!(
        String::from_utf8_lossy(&denied.stderr)
            .contains("axe iam grant bot:ops --perm label.runtime --on label:docs"),
        "{denied:?}"
    );
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "label.runtime",
        "--on",
        "label:docs",
    ]);
    let added = as_task(&args);
    assert!(added.status.success(), "{added:?}");
    let id = rule_id(&String::from_utf8_lossy(&added.stdout));
    let removed = as_task(&["rule", "rm", &id.to_string(), "--why", "task finished"]);
    assert!(removed.status.success(), "{removed:?}");
    let log = s.get("/api/rules/events");
    for (kind, reason) in [("added", "task routing"), ("removed", "task finished")] {
        assert!(
            log.as_array().unwrap().iter().any(|e| e["rule_id"] == id
                && e["kind"] == kind
                && e["actor"] == "bot:ops"
                && e["body"]["why"] == reason),
            "{log}"
        );
    }
}

#[test]
fn multi_hop_bot_rules_delegated_runtime_scope_explain_and_migrate() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "ops");
    seed_bot(&s.db, "worker");
    seed_bot(&s.db, "other");
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("codex-1", "codex", "ok"),
            rt("antigravity-1", "antigravity", "ok"),
            rt("codex-2", "codex", "disabled"),
        ]),
    );

    // 1. Bot adds/removes its own multi-hop `bot=<self>` rule on enabled runtimes -> 200.
    let (st, added) = post_as(
        &s,
        "bot:worker",
        "/api/rules",
        json!({"rule": {
            "match": {"bot": "worker"},
            "use": [
                {"harness": "claude-1", "model": "opus", "effort": "medium"},
                {"harness": "codex-1", "model": "gpt-5.4", "effort": "medium"},
                {"harness": "antigravity-1", "model": "neon", "effort": "medium"}
            ]
        }}),
    );
    assert_eq!(st, 200, "self multi-hop: {added}");
    let self_id = added["id"].as_i64().unwrap();
    let (st, _) = rm_as(&s, "bot:worker", self_id);
    assert_eq!(st, 200);

    // Disabled or unknown runtime in hop #3 -> 403.
    for bad in ["codex-2", "no-such-rt"] {
        let (st, v) = post_as(
            &s,
            "bot:worker",
            "/api/rules",
            json!({"rule": {
                "match": {"bot": "worker"},
                "use": [
                    {"harness": "claude-1"},
                    {"harness": "codex-1"},
                    {"harness": bad}
                ]
            }}),
        );
        assert_eq!(st, 403, "hop #3 {bad}: {v}");
    }

    // 2. Without `bot.runtime`, ops cannot add bare `bot=worker` rule.
    let worker_rule = json!({"rule": {
        "match": {"bot": "worker"},
        "use": [
            {"harness": "claude-1", "model": "opus", "effort": "medium"},
            {"harness": "codex-1", "model": "gpt-5.4", "effort": "medium"}
        ]
    }});
    assert_eq!(
        post_as(&s, "bot:ops", "/api/rules", worker_rule.clone()).0,
        403
    );

    // Grant `bot.runtime` on `bot:worker`: ops can add & remove bare `bot=worker` rule.
    s.ok(&[
        "iam",
        "grant",
        "bot:ops",
        "--perm",
        "bot.runtime",
        "--on",
        "bot:worker",
    ]);
    let (st, del_added) = post_as(&s, "bot:ops", "/api/rules", worker_rule);
    assert_eq!(st, 200, "delegated bot=worker rule: {del_added}");
    assert_eq!(del_added["owner"], "bot:worker");
    let del_id = del_added["id"].as_i64().unwrap();

    // `owner=bot:worker`, `bot=other`, `bot=worker,label=x`, or disabled runtime -> 403.
    for bad_rule in [
        json!({"rule": {"match": {"owner": "bot:worker"}, "use": [{"harness": "codex-1"}]}}),
        json!({"rule": {"match": {"bot": "other"}, "use": [{"harness": "codex-1"}]}}),
        json!({"rule": {"match": {"bot": "worker", "label": "x"}, "use": [{"harness": "codex-1"}]}}),
        json!({"rule": {"match": {"bot": "worker"}, "use": [{"harness": "claude-1"}, {"harness": "codex-2"}]}}),
    ] {
        let (st, v) = post_as(&s, "bot:ops", "/api/rules", bad_rule.clone());
        assert_eq!(st, 403, "{bad_rule}: {v}");
    }

    // `axe rule explain --bot worker` previews failover when primary is limited and
    // reports missing fallback runtimes.
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "limited"),
            rt("codex-1", "codex", "ok"),
        ]),
    );
    let explain = s.ok(&["rule", "explain", "--bot", "worker"]);
    assert!(explain.contains("codex-1"), "{explain}");
    assert!(explain.contains("/claude-1 (out: limited)"), "{explain}");

    // When codex-1 disappears from the node report, explain flags it as missing.
    report(&s, json!([rt("claude-1", "claude-code", "ok")]));
    let explain_missing = s.ok(&["rule", "explain", "--bot", "worker"]);
    assert!(
        explain_missing.contains("not on this node: codex-1:gpt-5.4:medium"),
        "{explain_missing}"
    );

    // `axe node migrate` flags missing fallback runtimes from `bot=worker` rule on target node.
    let reg2: Value = ureq::post(&format!("{}/api/dispatcher/register", s.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"protocol":axe::version::PROTOCOL,"id":"d2","generation":""}))
        .unwrap()
        .into_json()
        .unwrap();
    ureq::post(&format!("{}/api/dispatcher/admission", s.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"id":"d2","generation":reg2["generation"],
            "admission":{"runtimes":{"managed":true,"list":[rt("claude-1", "claude-code", "ok")]}}}))
        .unwrap();
    let dry = s.run(&[
        "node",
        "migrate",
        "d1",
        "d2",
        "--dry-run",
        "--why",
        "check fallback",
    ]);
    let dry_out = format!(
        "{}{}",
        String::from_utf8_lossy(&dry.stdout),
        String::from_utf8_lossy(&dry.stderr)
    );
    assert!(
        dry_out.contains("codex-1:gpt-5.4:medium"),
        "node migrate should flag missing fallback runtime on target node: {dry_out}"
    );

    // Delegated ops can remove the bare `bot=worker` rule.
    let (st, removed) = rm_as(&s, "bot:ops", del_id);
    assert_eq!(st, 200, "delegated rm: {removed}");
}

/// A bot's `bot=<itself>` rule may add `channel=`: it adds and removes its
/// own (and the owner's for its area), never another bot's nor one for
/// every bot's runs on a channel.
#[test]
fn bots_manage_only_their_own_channel_rules() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    seed_bot(&s.db, "y");
    report(&s, json!([rt("claude-1", "claude-code", "ok")]));
    let ch = |bot: &str, c: &str| json!({"bot": bot, "channel": c});

    let (code, mine) = add_as(&s, "bot:x", ch("x", "axe_chat"), &["claude-code"]);
    assert_eq!(code, 200, "{mine}");
    assert_eq!(mine["owner"], "bot:x", "{mine}");
    let listed = s.ok(&["rule", "list"]);
    assert!(listed.contains("match bot=x,channel=axe_chat"), "{listed}");
    let tuple = [serde_json::to_value(axe::rule::Use::rule_entry("d2/claude-1")).unwrap()];
    let (code, v) = post_as(
        &s,
        "bot:x",
        "/api/rules",
        json!({"rule": {"match": ch("x", "telegram"), "use": tuple}}),
    );
    assert!((400..500).contains(&code), "not its node: {code} {v}");
    for m in [
        ch("y", "axe_chat"),
        json!({"channel": "axe_chat"}),
        json!({"bot": "x", "channel": "axe_chat", "repo": "r"}),
    ] {
        let (code, v) = add_as(&s, "bot:x", m.clone(), &["claude-code"]);
        assert_eq!(code, 403, "{m}: {v}");
    }
    let owner = |matches: &[&str]| {
        let mut a = vec!["rule", "add", "--use", "claude-code"];
        a.extend(matches.iter().flat_map(|m| ["--match", *m]));
        s.run(&a)
    };
    assert!(!owner(&["bot=x", "channel=slack"]).status.success());

    // Removal: y may not; x removes its own and the owner's for it.
    let rm = |who: &str, id: &Value| as_(&s, who, &["rule", "rm", &id.to_string()]);
    let (ok, out) = rm("bot:y", &mine["id"]);
    assert!(!ok && out.contains("outside its own area"), "{out}");
    let added = |matches: &[&str]| {
        let o = owner(matches);
        assert!(o.status.success(), "{o:?}");
        json!(rule_id(&String::from_utf8_lossy(&o.stdout)))
    };
    let owners = added(&["bot=x", "channel=telegram"]);
    let every = added(&["channel=background"]);
    for id in [&mine["id"], &owners] {
        let (ok, out) = rm("bot:x", id);
        assert!(ok, "{out}");
    }
    let (ok, out) = rm("bot:x", &every);
    assert!(!ok, "{out}");

    // `bot.runtime` on y covers y's channel rules, as its bare rule.
    s.ok(&[
        "iam",
        "grant",
        "bot:x",
        "--perm",
        "bot.runtime",
        "--on",
        "bot:y",
    ]);
    let (code, v) = add_as(&s, "bot:x", ch("y", "axe_chat"), &["claude-code"]);
    assert_eq!(code, 200, "{v}");
    assert_eq!(v["owner"], "bot:y", "{v}");
    let (ok, out) = rm("bot:x", &v["id"]);
    assert!(ok, "{out}");
}

/// What bot `x` runs on: its record's runtime and backup, and its bare rule's list.
fn runs_on(s: &Server) -> (Value, Value, Vec<String>) {
    let b = s.get("/api/bots/x");
    let rules = s.get("/api/rules");
    let own = rules
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["match"] == json!({"bot": "x"}))
        .map_or(vec![], |r| {
            let uses = r["use"].as_array().unwrap();
            uses.iter()
                .map(|u| u["harness"].as_str().unwrap().to_string())
                .collect()
        });
    (b["agent"].clone(), b["backup"].clone(), own)
}

/// `bot set --agent|--backup` reads and changes the bot's own rule, also to
/// a runtime a rule for one of its channels names; that rule stays.
#[test]
fn a_channel_rule_does_not_hide_a_bots_own_runtime() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("claude-2", "claude-code", "ok"),
            rt("codex-1", "codex", "ok"),
            rt("codex-2", "codex", "ok"),
        ]),
    );
    let set = |args: &[&str]| {
        let mut a = vec!["bot", "set", "x", "--why", "test"];
        a.extend(args);
        s.ok(&a)
    };
    let is = |agent: &str, backup: Value, own: &[&str]| {
        let own = own.iter().map(|o| o.to_string()).collect();
        assert_eq!(runs_on(&s), (json!(agent), backup, own));
    };
    set(&["--agent", "claude-1"]);
    let add = |m: &str, uses: &[&str]| {
        let mut a = vec!["rule", "add", "--match", "bot=x", "--match", m];
        a.extend(uses.iter().flat_map(|u| ["--use", *u]));
        rule_id(&s.ok(&a))
    };
    add("channel=telegram", &["codex-1", "codex-2"]);
    is("claude-1", Value::Null, &["claude-1"]);

    // Each runtime counts by what it is to the bot itself.
    let view = s.get("/api/runtimes");
    let uses = |name: &str| {
        let list = view["runtimes"].as_array().unwrap();
        list.iter().find(|r| r["name"] == name).unwrap()["uses"].to_string()
    };
    assert!(uses("claude-1").contains("primary of x"), "{view}");
    assert!(uses("codex-1").contains("fallback of x"), "{view}");

    // The channel rule's runtimes, as backup and as primary, then others.
    set(&["--backup", "codex-1"]);
    is("claude-1", json!("codex-1"), &["claude-1", "codex-1"]);
    set(&["--backup", "none"]);
    is("claude-1", Value::Null, &["claude-1"]);
    set(&["--agent", "codex-1"]);
    is("codex-1", Value::Null, &["codex-1"]);
    set(&["--backup", "codex-2"]);
    is("codex-1", json!("codex-2"), &["codex-1", "codex-2"]);
    set(&["--agent", "claude-2", "--backup", "claude-1"]);
    let (agent, backup, own) = runs_on(&s);
    assert_eq!((agent, backup), (json!("claude-2"), json!("claude-1")));
    assert_eq!(own[..2], ["claude-2", "claude-1"]);

    let bare = s.ok(&["rule", "explain", "--bot", "x"]);
    assert!(bare.contains("use: claude-2, claude-1"), "{bare}");
    let tg = s.ok(&["rule", "explain", "--bot", "x", "--channel", "telegram"]);
    assert!(tg.contains("use: codex-1, codex-2\n"), "{tg}");

    // A rule that never fits its runs (a bot run has no label) changes nothing.
    add("label=never", &["codex-2"]);
    set(&["--agent", "codex-2"]);
    assert_eq!(runs_on(&s).0, "codex-2");
}

/// A rule for the bot and one of its repos decides all its runs, so its own
/// rule would change none of them: refused, naming the rule.
#[test]
fn a_rule_that_decides_every_run_refuses_a_runtime_change() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    report(
        &s,
        json!([
            rt("claude-1", "claude-code", "ok"),
            rt("codex-1", "codex", "ok")
        ]),
    );
    s.ok(&["bot", "set", "x", "--agent", "claude-1", "--why", "test"]);
    s.ok(&["bot", "set", "x", "--repo", "web", "--why", "test"]);
    let m = ["--match", "bot=x", "--match", "repo=web"];
    let id = rule_id(&s.ok(&[&["rule", "add", "--use", "codex-1"], &m[..]].concat()));
    let before = runs_on(&s);
    for change in [["--agent", "codex-1"], ["--backup", "codex-1"]] {
        let args = [&["bot", "set", "x", "--why", "test"], &change[..]].concat();
        let o = s.run(&args);
        let out = String::from_utf8_lossy(&o.stderr);
        assert!(
            !o.status.success() && out.contains(&format!("rule {id} (")),
            "{out}"
        );
        assert_eq!(runs_on(&s), before);
    }
    // What counts is the repos the same change leaves.
    let go = |repos: &[&str]| {
        let set = ["bot", "set", "x", "--agent", "codex-1", "--why", "test"];
        s.run(&[&set[..], repos].concat()).status.success()
    };
    assert!(go(&["--no-repos"]));
    assert_eq!(runs_on(&s).0, "codex-1");
    s.ok(&["bot", "set", "x", "--agent", "claude-1", "--why", "test"]);
    assert!(!go(&["--repo", "web"]));
    assert_eq!(runs_on(&s), before);
    assert_eq!(s.get("/api/bots/x")["repos"], Value::Null);
}

/// A bot with only a channel rule: naming the default runtime writes it down.
#[test]
fn a_bot_without_its_own_rule_gets_one() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    seed_bot(&s.db, "x");
    report(&s, json!([rt("claude", "claude-code", "ok")]));
    for r in s.get("/api/rules").as_array().unwrap() {
        s.ok(&["rule", "rm", &r["id"].to_string()]);
    }
    let m = ["--match", "bot=x", "--match", "channel=telegram"];
    s.ok(&[&["rule", "add", "--use", "claude"], &m[..]].concat());
    assert_eq!(runs_on(&s), (json!("claude"), Value::Null, vec![]));
    s.ok(&["bot", "set", "x", "--agent", "claude", "--why", "test"]);
    assert_eq!(runs_on(&s).2, ["claude"]);
}

#[test]
fn label_runtime_is_scoped_shared_revocable_and_audited() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    for bot in ["ops", "worker"] {
        seed_bot(&s.db, bot);
    }
    report(
        &s,
        json!([
            rt("codex-1", "codex", "ok"),
            rt("claude-1", "claude-code", "disabled")
        ]),
    );
    let add = |m| add_as(&s, "bot:ops", m, &["codex"]);
    let docs = json!({"label":"docs"});
    let id = rule_id(&s.ok(&["rule", "add", "--match", "label=docs", "--use", "codex"]));
    for (status, error) in [add(docs.clone()), rm_as(&s, "bot:ops", id)] {
        assert_eq!(status, 403, "{error}");
        assert_eq!(error["missing_perm"], "label.runtime", "{error}");
        assert!(
            error["error"]
                .as_str()
                .unwrap()
                .contains("axe iam grant bot:ops --perm label.runtime --on label:docs"),
            "{error}"
        );
    }
    let bind = |verb: &str, who: &str, scope: &str| {
        s.ok(&["iam", verb, who, "--perm", "label.runtime", "--on", scope]);
    };
    bind("grant", "bot:ops", "label:docs");
    let access = s.get("/api/iam/bindings");
    assert!(access["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["principal"] == "bot:ops"
            && b["grant"] == "label.runtime"
            && b["resource"] == "label:docs"));
    assert_eq!(rm_as(&s, "bot:ops", id).0, 200);
    for m in [
        json!({}),
        json!({"label":"other"}),
        json!({"goal":"g"}),
        json!({"repo":"r"}),
        json!({"workload":"fix"}),
        json!({"label":"docs","repo":"r"}),
        json!({"label":"docs","owner":"human"}),
        json!({"label":"docs","bot":"worker"}),
    ] {
        assert_eq!(add(m.clone()).0, 403, "{m}");
    }
    for bad in ["claude-code", "claude-1", "unknown"] {
        let (status, err) = add_as(&s, "bot:ops", docs.clone(), &["codex", bad]);
        assert_eq!(status, 403, "{bad}: {err}");
    }
    let id = rule_id(&s.ok_as(
        "bot:ops",
        &[
            "rule",
            "add",
            "--match",
            "label=docs",
            "--use",
            "codex::high",
            "--why",
            "review docs",
        ],
    ));
    assert!(s.get("/api/rules")[0]["owner"].is_null());
    s.ok(&[
        "task",
        "add",
        "--title",
        "review",
        "--owner",
        "bot:worker",
        "--label",
        "docs",
    ]);
    let out = s.ok(&["rule", "explain", "--task", "1"]);
    assert!(
        out.contains(&format!("rule:{id} (label=docs) owned by owner"))
            && out.contains("codex::high"),
        "{out}"
    );
    bind("revoke", "bot:ops", "label:docs");
    assert_eq!(add(docs).0, 403);
    assert_eq!(rm_as(&s, "bot:ops", id).0, 403);
    bind("grant", "bot:worker", "*");
    s.ok_as(
        "bot:worker",
        &["rule", "rm", &id.to_string(), "--why", "restore defaults"],
    );
    assert_eq!(
        add_as(&s, "bot:worker", json!({"label":"other"}), &["codex"]).0,
        200
    );
    let events: Vec<Value> = serde_json::from_str(&s.ok(&["rule", "log", "--json"])).unwrap();
    for (kind, actor, why) in [
        ("added", "bot:ops", "review docs"),
        ("removed", "bot:worker", "restore defaults"),
    ] {
        assert!(
            events.iter().any(|e| e["rule_id"] == id
                && e["kind"] == kind
                && e["actor"] == actor
                && e["body"]["why"] == why),
            "{events:?}"
        );
    }
}

#[test]
fn label_runtime_for_another_bots_tasks_requires_both_grants() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path());
    for bot in ["ops", "worker"] {
        seed_bot(&s.db, bot);
    }
    report(&s, json!([rt("codex-1", "codex", "ok")]));
    let matcher = json!({"label":"docs","owner":"bot:worker"});
    let add = || add_as(&s, "bot:ops", matcher.clone(), &["codex"]);
    let bind = |verb: &str, perm: &str, scope: &str| {
        s.ok(&["iam", verb, "bot:ops", "--perm", perm, "--on", scope]);
    };
    let id = rule_id(&s.ok(&[
        "rule",
        "add",
        "--match",
        "label=docs",
        "--match",
        "owner=bot:worker",
        "--use",
        "codex",
    ]));
    let refused = |missing: &str| {
        for (status, err) in [add(), rm_as(&s, "bot:ops", id)] {
            assert_eq!(status, 403, "{err}");
            assert_eq!(err["missing_perm"], missing, "{err}");
            assert!(err["error"]
                .as_str()
                .unwrap()
                .contains(&format!("axe iam grant bot:ops --perm {missing} --on ")));
        }
    };
    bind("grant", "bot.control", "*");
    refused("label.runtime");
    assert_eq!(
        add_as(&s, "bot:ops", json!({"label":"docs"}), &["codex"]).0,
        403
    );
    bind("revoke", "bot.control", "*");
    bind("grant", "bot.runtime", "bot:worker");
    refused("label.runtime");
    bind("revoke", "bot.runtime", "bot:worker");
    bind("grant", "label.runtime", "label:docs");
    refused("bot.runtime");
    bind("grant", "bot.control", "*");
    refused("bot.runtime");
    bind("revoke", "bot.control", "*");
    bind("grant", "bot.runtime", "bot:worker");
    assert_eq!(rm_as(&s, "bot:ops", id).0, 200);
    let (status, rule) = add();
    assert_eq!(status, 200, "{rule}");
    assert_eq!(rule["owner"], "bot:worker");
    let id = rule["id"].as_i64().unwrap();
    let event = &s.get("/api/rules/events")[0];
    assert_eq!(event["actor"], "bot:ops");
    assert_eq!(
        event["body"]["why"],
        "label.runtime on label:docs and bot.runtime on bot:worker"
    );
    for m in [
        json!({"label":"other","owner":"bot:worker"}),
        json!({"owner":"bot:worker","label":"docs","repo":"r"}),
        json!({"owner":"bot:worker","label":"docs","workload":"fix"}),
    ] {
        assert_eq!(add_as(&s, "bot:ops", m.clone(), &["codex"]).0, 403, "{m}");
    }
    // General control cannot remove this bot-owned rule after revocation.
    bind("grant", "bot.control", "*");
    bind("revoke", "label.runtime", "label:docs");
    assert_eq!(rm_as(&s, "bot:ops", id).0, 403);
    assert_eq!(rm_as(&s, "bot:worker", id).0, 200);
}
