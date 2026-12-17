//! Per-node speech-to-text models (store doc
//! harvis/docs/decisions/axe-stt-model-choice.md §2): a real node reports
//! the models its platform supports with their install status, the owner
//! sets one through the server (validated against that report, audited),
//! the node hears the setting on its next admission reply, and the
//! install, cancel and remove routes are relayed to it. The node's cache
//! holds pre-made install folders, so nothing is downloaded.
mod common;

use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn call(srv: &Server, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"));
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

fn model<'a>(stt: &'a Value, id: &str) -> &'a Value {
    stt["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == id)
        .unwrap_or_else(|| panic!("no {id} in {stt}"))
}

#[cfg(target_os = "linux")]
#[test]
fn a_node_reports_its_models_and_the_owner_sets_one() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    // Its own workspace and logs (the node journal lives there).
    let cfg = base.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            "workspace_root={:?}\nlog_dir={:?}\npoll_seconds=1\n",
            base.join("ws").to_str().unwrap(),
            base.join("logs").to_str().unwrap()
        ),
    )
    .unwrap();
    let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);
    // SenseVoice and whisper-small installed, as a download leaves them.
    let cache = base.join("cache");
    let stt_dir = cache.join("axe/stt");
    for d in [
        "sherpa-onnx-v2.0.3",
        "sense-voice-int8-2024-07-17",
        "engines/whisper-cli-v1.9.6",
        "models/whisper-small-q5_1",
    ] {
        std::fs::create_dir_all(stt_dir.join(d)).unwrap();
    }
    let cache_env = cache.to_str().unwrap().to_string();
    let mut node = srv.dispatcher(
        &[],
        &[("AXE_ACTOR", "dispatcher"), ("XDG_CACHE_HOME", &cache_env)],
    );
    let mut name = String::new();
    wait("the node's report", 30, || {
        let (_, list) = call(&srv, "GET", "/api/nodes", None);
        let Some(n) = list.as_array().and_then(|l| l.first()).cloned() else {
            return false;
        };
        name = n["name"].as_str().unwrap_or_default().to_string();
        n["stt"]["reported"] == true
    });
    let path = format!("/api/nodes/{name}");
    let (_, n) = call(&srv, "GET", &path, None);
    let stt = &n["stt"];
    assert_eq!(stt["configured"], Value::Null, "{stt}");
    assert_eq!(stt["active"], "sensevoice-small");
    assert_eq!(stt["default"], "sensevoice-small");
    let ids: Vec<_> = stt["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        [
            "sensevoice-small",
            "whisper-small",
            "whisper-large-v3-turbo"
        ]
    );
    assert_eq!(model(stt, "sensevoice-small")["status"], "installed");
    assert_eq!(model(stt, "whisper-small")["status"], "installed");
    assert_eq!(
        model(stt, "whisper-large-v3-turbo")["status"],
        "not_installed"
    );
    assert!(
        model(stt, "whisper-large-v3-turbo")["size_bytes"]
            .as_u64()
            .unwrap()
            > 500 << 20
    );

    // Only what the node supports: an unknown model and one for another
    // OS are refused, and so is any other field.
    let set = |b: Value| call(&srv, "PATCH", &format!("{path}/stt"), Some(b));
    let (s, v) = set(json!({"model": "whisper-tiny"}));
    assert_eq!(s, 400, "{v}");
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .contains("unknown speech model"),
        "{v}"
    );
    let (s, v) = set(json!({"model": "apple-speech"}));
    assert_eq!(s, 400, "{v}");
    assert!(
        v["error"].as_str().unwrap().contains("does not support"),
        "{v}"
    );
    assert_eq!(set(json!({"model": "whisper-small", "x": 1})).0, 400);

    // Set: saved, audited, and the node takes it on its next report.
    let (s, v) = set(json!({"model": "whisper-small"}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["stt"]["configured"], "whisper-small");
    assert_eq!(v["stt"]["active"], "whisper-small");
    assert_eq!(v["install"]["status"], "installed", "{v}");
    wait("the node's setting", 30, || {
        let (_, n) = call(&srv, "GET", &path, None);
        n["stt_model"] == "whisper-small"
            && n["stt"]["models"].is_array()
            && call(&srv, "GET", "/api/admission", None).1["stt"]["configured"] == "whisper-small"
    });

    // The active model is not removed without force; nothing downloading
    // has nothing to cancel.
    let (s, v) = call(&srv, "DELETE", &format!("{path}/stt/whisper-small"), None);
    assert_eq!(s, 409, "{v}");
    assert!(v["error"].as_str().unwrap().contains("active model"), "{v}");
    let (s, v) = call(
        &srv,
        "POST",
        &format!("{path}/stt/cancel"),
        Some(json!({"model": "whisper-large-v3-turbo"})),
    );
    assert_eq!(s, 409, "{v}");
    assert!(
        v["error"].as_str().unwrap().contains("not downloading"),
        "{v}"
    );

<<<<<<< HEAD
    // The CLI reads and sets the same.
    let out = srv.ok(&["stt", "list", "--node", &name]);
    assert!(
        out.starts_with(&format!("{name}: whisper-small (set)")),
        "{out}"
    );
    assert!(out.contains("* whisper-small"), "{out}");
    let v: Value = serde_json::from_str(&srv.ok(&["stt", "list", "--json"])).unwrap();
    assert_eq!(v[0]["stt"]["active"], "whisper-small", "{v}");
    let out = srv.ok(&["stt", "use", "whisper-small", "--node", &name]);
    assert!(out.contains("speech model whisper-small"), "{out}");
    // Telegram's read-only `/stt` view (`GET /api/views/stt`).
    let text = call(&srv, "GET", "/api/views/stt", None).1["text"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(text.starts_with("<b>Speech-to-text · 1 node</b>"), "{text}");
    assert!(
        text.contains(&format!("{name} · <code>whisper-small</code>")),
        "{text}"
    );
    let bad = srv.run(&["stt", "use", "apple-speech", "--node", &name]);
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("does not support"));

    // Back to the default; then the model is removed, engine and all.
    let out = srv.ok(&["stt", "use", "--default", "--node", &name]);
    assert!(out.contains("sensevoice-small (default)"), "{out}");
    wait("the node back on the default", 30, || {
        call(&srv, "GET", "/api/admission", None).1["stt"]["configured"].is_null()
    });
    let text = call(&srv, "GET", "/api/views/stt", None).1["text"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        text.contains("<code>sensevoice-small</code> (default)"),
        "{text}"
    );
    srv.ok(&["stt", "rm", "whisper-small", "--node", &name]);
=======
    // Back to the default; then the model is removed, engine and all.
    let (s, v) = set(json!({"model": null}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["stt"]["configured"], Value::Null);
    assert_eq!(v["stt"]["active"], "sensevoice-small");
    wait("the node back on the default", 30, || {
        call(&srv, "GET", "/api/admission", None).1["stt"]["configured"].is_null()
    });
    let (s, v) = call(&srv, "DELETE", &format!("{path}/stt/whisper-small"), None);
    assert_eq!(s, 200, "{v}");
>>>>>>> origin/main
    assert!(!stt_dir.join("models/whisper-small-q5_1").exists());
    assert!(!stt_dir.join("engines/whisper-cli-v1.9.6").exists());
    wait("the removal in the report", 30, || {
        let (_, n) = call(&srv, "GET", &path, None);
        model(&n["stt"], "whisper-small")["status"] == "not_installed"
    });

    // Each change is audited with what it changed.
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let events: Vec<(String, String)> = c
        .prepare("SELECT kind, detail FROM iam_events WHERE kind LIKE 'node_stt%' ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let kinds: Vec<_> = events.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(kinds, ["node_stt", "node_stt", "node_stt_rm"], "{events:?}");
<<<<<<< HEAD
    // (`stt use` of the model already set changes nothing, so no event.)
=======
>>>>>>> origin/main
    let first: Value = serde_json::from_str(&events[0].1).unwrap();
    assert_eq!(
        first,
        json!({"from_model": null, "to_model": "whisper-small"})
    );

    // Away, the setting is still saved, against the platform it last
    // registered with.
    let _ = node.0.kill();
    let _ = node.0.wait();
    let (s, v) = set(json!({"model": "whisper-large-v3-turbo"}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["install"], Value::Null, "{v}");
    let (s, _) = call(
        &srv,
        "POST",
        &format!("{path}/stt/install"),
        Some(json!({"model": "whisper-small"})),
    );
    assert_eq!(s, 503);
}
