//! Bots manage selection rules for their own work (task 3422): a rule has an
//! owner; a bot adds and removes only its own, for its own work
//! (`owner=bot:<itself>`, plus label, workload or repo) on runtimes that
//! exist and are enabled; the owner removes any; selection is unchanged.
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
        json!({"id":"d1","generation":""}),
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

/// `axe rule add` as `who` through the API: (status, body).
fn add_as(s: &Server, who: &str, matcher: Value, uses: &[&str]) -> (u16, Value) {
    let uses: Vec<Value> = uses
        .iter()
        .map(|u| serde_json::to_value(u.parse::<axe::rule::Use>().unwrap()).unwrap())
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
            e.contains("exist and are enabled") && e.contains("ask the owner"),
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
        let (st, v) = post_as(&s, who, &format!("/api/rules/{id}/remove"), json!({}));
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
