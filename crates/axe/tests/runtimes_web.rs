//! Runtimes managed from the web portal with no Telegram (task 2993): a
//! portal session adds a runtime, logs it in through `"via": "web"` (the
//! sealed form link and the device link come back in the response, and the
//! sealed reply goes back from the portal), retries and removes it. A
//! session write from another site, or with no `Origin`, is refused.

mod common;

use std::path::Path;
use std::time::{Duration, Instant};

use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};

/// Fake CLIs: `codex login --with-api-key` keeps the key, `--device-auth`
/// prints a link and a code and runs on a few seconds past the node's wait
/// for its output (a second start resumes it); `claude auth login` prints its link and takes
/// the code the page shows on stdin.
const FAKE_CLI: &str = r#"#!/bin/sh
case "$(basename "$0") $1 $2" in
"claude auth login")
  echo "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&state=t"
  printf 'Paste code here if prompted > '
  read code
  [ "$code" = "good#state" ] || { echo "Couldn't log in: That code wasn't accepted"; exit 1; }
  echo '{}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
  echo "Login successful." ;;
"claude auth status") [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ] || { echo "Not logged in"; exit 1; } ;;
"codex login --with-api-key") cat > "$CODEX_HOME/auth.json" ;;
"codex login --device-auth")
  printf '1. Open this link in your browser\n   https://auth.openai.com/codex/device\n2. Enter this one-time code\n   WXYZ-12AB3\n'
  sleep 8; exit 1 ;;
"codex login status") [ -f "$CODEX_HOME/auth.json" ] ;;
"agy acp --login")
  echo "Open https://accounts.google.com/o/oauth2/auth?client_id=agy to sign in"
  printf 'Paste the code: '
  read code
  [ "$code" = "good-google-code" ] || { echo "Sign-in failed"; exit 1; }
  mkdir -p "$HOME/.gemini" && echo '{}' > "$HOME/.gemini/oauth.json"
  echo "Signed in." ;;
"agy usage --json") [ -f "$HOME/.gemini/oauth.json" ] || { echo "Please sign in to view account usage"; exit 1; } ;;
*) exit 2 ;;
esac
"#;

/// Waits up to `secs` for `f`.
fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A server with no `[telegram]` and a node with an empty runtime registry
/// and the fake CLIs first on its PATH.
fn rig(dir: &Path) -> (Server, Worker) {
    rig_with(dir, &[])
}

/// [`rig`] with more node environment (`env`).
fn rig_with(dir: &Path, env: &[(&str, &str)]) -> (Server, Worker) {
    use std::os::unix::fs::PermissionsExt as _;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["claude", "codex", "agy"] {
        let p = bin.join(name);
        std::fs::write(&p, FAKE_CLI).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let reg = dir.join("runtimes");
    std::fs::create_dir_all(&reg).unwrap();
    std::fs::create_dir_all(dir.join("ws")).unwrap();
    let config = dir.join("config.toml");
    std::fs::write(
        &config,
        format!(
            "workspace_root = \"{ws}\"\nlog_dir = \"{logs}\"\npoll_seconds = 1\n\
             [runtimes]\ndir = \"{reg}\"\n\
             [agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\nbot_args = []\n\
             [agents.codex]\ncmd = [\"codex\"]\nharness = \"codex\"\nsession = \"none\"\nbot_args = []\n",
            ws = dir.join("ws").display(),
            logs = dir.join("logs").display(),
            reg = reg.display(),
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir, &config, Some(TOKEN), &[], &[]);
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let mut env = env.to_vec();
    env.push(("PATH", &path));
    let node = srv.dispatcher(&[], &env);
    wait_for("the node's runtime report", 30, || {
        srv.get("/api/runtimes")["report_age_seconds"].is_number()
    });
    (srv, node)
}

/// A portal read session's cookie, as `/login` or `/api/session` sets it.
fn session_cookie(srv: &Server) -> String {
    let r = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    r.header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

/// The portal: requests with the session cookie (never the token) and,
/// unless `origin` is `None`, an `Origin`.
struct Portal<'a> {
    srv: &'a Server,
    cookie: String,
}

impl Portal<'_> {
    fn own(&self) -> String {
        self.srv.url.clone()
    }
    fn send(&self, method: &str, path: &str, origin: Option<&str>, body: Value) -> (u16, Value) {
        let mut r = ureq::request(method, &format!("{}{path}", self.srv.url))
            .set("Cookie", &self.cookie)
            .timeout(Duration::from_secs(60));
        if let Some(o) = origin {
            r = r.set("Origin", o);
        }
        match r.send_json(body) {
            Ok(r) => (r.status(), r.into_json().unwrap_or_default()),
            Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap_or_default()),
            Err(e) => panic!("{method} {path}: {e}"),
        }
    }
    fn write(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        self.send(method, path, Some(&self.own()), body)
    }
}

fn runtime(srv: &Server, name: &str) -> Value {
    srv.get("/api/runtimes")["runtimes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == name)
        .cloned()
        .unwrap_or(Value::Null)
}

/// The signed spec in a form view's link (`<page>#f=<spec>.<sig>`).
fn form_spec(form: &Value) -> axe::sealed::Spec {
    let token = form["link"].as_str().unwrap().split_once("#f=").unwrap().1;
    let (spec, sig) = token.split_once('.').unwrap();
    axe::sealed::Signed {
        spec: spec.into(),
        sig: sig.into(),
    }
    .decode()
    .unwrap()
}

#[test]
fn owner_names_a_runtime_from_cli_and_portal() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _node) = rig(dir.path());
    let p = Portal {
        cookie: session_cookie(&srv),
        srv: &srv,
    };
    srv.ok(&["runtimes", "add", "codex"]);
    wait_for("codex-1", 30, || runtime(&srv, "codex-1").is_object());
    let label = "Claude someone@example.com";
    srv.ok(&["runtimes", "name", "codex-1", label]);
    wait_for("CLI display name", 30, || {
        runtime(&srv, "codex-1")["display_name"] == label
    });
    assert!(srv
        .ok(&["runtimes", "list"])
        .contains(&format!("{label} [codex-1]")));
    let path = "/api/runtimes/codex-1/name";
    for body in [
        json!({}),
        json!({"display_name":null}),
        json!({"display_name":"a\nb"}),
    ] {
        assert_eq!(p.write("POST", path, body).0, 400);
    }
    let (status, reply) = p.write("POST", path, json!({"display_name":"Team <A> & B"}));
    assert_eq!(status, 200, "{reply}");
    assert_eq!(reply["runtime"], "codex-1");
    wait_for("portal display name", 30, || {
        runtime(&srv, "codex-1")["display_name"] == "Team <A> & B"
    });
    srv.ok(&["runtimes", "name", "codex-1", "--clear"]);
    wait_for("clear", 30, || {
        runtime(&srv, "codex-1").get("display_name").is_none()
    });
    assert!(dir.path().join("runtimes/codex-1/runtime.toml").exists());
}

#[test]
fn a_portal_session_manages_runtimes_with_no_telegram() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _node) = rig(dir.path());
    let p = Portal {
        cookie: session_cookie(&srv),
        srv: &srv,
    };

    // Another site, or no Origin, cannot write with the session; nothing
    // was added.
    for origin in [Some("http://evil.test"), None] {
        let (status, v) = p.send("POST", "/api/runtimes", origin, json!({"harness": "codex"}));
        assert_eq!(status, 401, "{origin:?} {v}");
    }
    assert_eq!(srv.get("/api/runtimes")["runtimes"], json!([]));
    // Writes outside the allowlist stay refused from the portal's own pages
    // (Upgrade is on it since task 3644: a node's Runtimes tab).
    let (status, _) = p.write("POST", "/api/admission/hold", json!({}));
    assert_eq!(status, 401);
    let (status, v) = p.write("POST", "/api/runtimes/upgrade", json!({}));
    assert_ne!(status, 401, "{v}");

    // Add Codex: recorded as the owner, waiting for its first login, with
    // the login methods the portal offers.
    let (status, v) = p.write(
        "POST",
        "/api/runtimes",
        json!({"harness": "codex", "actor": "bot:x"}),
    );
    assert_eq!((status, &v["runtime"]), (201, &json!("codex-1")), "{v}");
    wait_for("codex-1 reported", 30, || {
        runtime(&srv, "codex-1").is_object()
    });
    let r = runtime(&srv, "codex-1");
    assert_eq!(r["state"], "needs_login", "{r}");
    assert_eq!(
        r["logins"],
        json!([
            {"method": "device", "label": "device code"},
            {"method": "api_key", "label": "API key"},
        ])
    );

    // Log in through the web: the response carries the sealed form's link
    // (sealed to the node's key) and nothing goes to Telegram. The portal
    // sends back the reply the form page sealed.
    let login = |method: &str| {
        p.write(
            "POST",
            "/api/runtimes/codex-1/login",
            json!({"method": method, "via": "web"}),
        )
    };
    let (status, v) = login("api_key");
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["via"], "web");
    assert!(
        v["text"].as_str().unwrap().contains("Sealed form ready"),
        "{v}"
    );
    let form = &v["form"];
    let spec = form_spec(form);
    assert_eq!(
        spec.target,
        axe::sealed::Target::Runtime {
            runtime: "codex-1".into(),
            login: "api_key".into(),
            provider: None,
        }
    );
    assert_eq!(spec.from, "portal");
    // The fingerprint is the node's key, as `axe form key` prints it.
    assert_eq!(
        form["fingerprint"],
        srv.get("/api/runtimes")["key"]["fingerprint"]
    );
    const KEY: &str = "sk-dummy-web-login-0123456789";
    let reply = axe::sealed::seal(&spec, &json!({"secret": KEY})).unwrap();
    let submit = format!("/api/forms/{}/submit", spec.form);
    let (status, _) = p.send(
        "POST",
        &submit,
        Some("http://evil.test"),
        json!({"sealed": reply.text()}),
    );
    assert_eq!(status, 401, "a sealed reply from another site is refused");
    // A login is the owner's to answer, not a bot's.
    common::seed_bot(&srv.db, "helper");
    let r = ureq::post(&format!("{}{submit}", srv.url))
        .set(
            "Authorization",
            &format!("Bearer {}", common::key_for(&srv.db, "bot:helper")),
        )
        .send_json(json!({"sealed": reply.text()}));
    assert!(matches!(r, Err(ureq::Error::Status(403, _))), "{r:?}");
    let (status, v) = p.write("POST", &submit, json!({"sealed": reply.text()}));
    assert_eq!(status, 200, "{v}");
    wait_for("codex-1 ok", 30, || {
        runtime(&srv, "codex-1")["state"] == "ok"
    });
    assert_eq!(
        std::fs::read_to_string(dir.path().join("runtimes/codex-1/home/auth.json"))
            .or_else(|_| {
                // The login dir is the registry's choice: find the key file.
                let found = walk(&dir.path().join("runtimes"), "auth.json");
                std::fs::read_to_string(found.expect("auth.json"))
            })
            .unwrap()
            .trim(),
        KEY
    );
    let db = rusqlite::Connection::open(&srv.db).unwrap();
    let leaked: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM events WHERE body LIKE ?1",
            [format!("%{KEY}%")],
            |r| r.get(0),
        )
        .unwrap_or(0);
    assert_eq!(leaked, 0);

    // A device login returns the link and the code to open, no form.
    let (status, v) = login("device");
    assert_eq!(status, 200, "{v}");
    assert_eq!(
        v["device"]["url"], "https://auth.openai.com/codex/device",
        "{v}"
    );
    assert_eq!(v["device"]["code"], "WXYZ-12AB3", "{v}");
    assert!(v["form"].is_null(), "{v}");
    // Log in pressed again while it runs (task 4271): the same sign-in
    // comes back, not a 400 that a login is already in progress.
    let (status, again) = p.write(
        "POST",
        "/api/runtimes/codex-1/login",
        json!({"method": "device", "via": "web"}),
    );
    assert_eq!(status, 200, "{again}");
    assert_eq!(again["device"], v["device"], "{again}");
    assert!(
        again["text"]
            .as_str()
            .unwrap()
            .starts_with("A sign-in of runtime codex-1 is already running"),
        "{again}"
    );

    // Under a request id: the reply kept for a retry has no link or code.
    let with_id = || {
        let r = ureq::post(&format!("{}/api/runtimes/codex-1/login", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .set("X-Axe-Request-Id", "device-login")
            .send_json(json!({"method": "device", "via": "web"}));
        match r {
            Ok(r) => (r.status(), r.into_json::<Value>().unwrap()),
            Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap()),
            Err(e) => panic!("{e}"),
        }
    };
    let (status, first) = with_id();
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["device"]["code"], "WXYZ-12AB3", "{first}");
    common::assert_not_stored(&srv.db, "WXYZ-12AB3");
    let (status, retry) = with_id();
    assert_eq!(status, 409, "{retry}");
    let why = retry["error"].as_str().unwrap();
    assert!(
        why.contains("already done")
            && why.contains("axe runtimes login codex-1 --method device --bot BOT"),
        "{why}"
    );

    // Retry and Remove.
    let (status, v) = p.write("POST", "/api/runtimes/codex-1/retry", json!({}));
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["note"], "runtime codex-1 is already ok");
    for origin in [Some("http://evil.test"), None] {
        let (status, v) = p.send("DELETE", "/api/runtimes/codex-1", origin, json!({}));
        assert_eq!(status, 401, "{origin:?} {v}");
    }
    wait_for("the device login to end", 30, || {
        p.write("DELETE", "/api/runtimes/codex-1", json!({})).0 == 200
    });
    wait_for("codex-1 gone from the report", 30, || {
        runtime(&srv, "codex-1").is_null()
    });

    // Claude's web sign-in: the link, then the code the page shows through
    // a sealed form; the runtime is ok once the CLI takes it.
    let (status, v) = p.write("POST", "/api/runtimes", json!({"harness": "claude-code"}));
    assert_eq!((status, &v["runtime"]), (201, &json!("claude-1")), "{v}");
    wait_for("claude-1 reported", 30, || {
        runtime(&srv, "claude-1").is_object()
    });
    let (status, v) = p.write(
        "POST",
        "/api/runtimes/claude-1/login",
        json!({"method": "device", "via": "web"}),
    );
    assert_eq!(status, 200, "{v}");
    assert_eq!(
        v["device"]["url"],
        "https://claude.ai/oauth/authorize?code=true&state=t"
    );
    let spec = form_spec(&v["form"]);
    assert_eq!(
        spec.target,
        axe::sealed::Target::Runtime {
            runtime: "claude-1".into(),
            login: "code".into(),
            provider: None,
        }
    );
    let reply = axe::sealed::seal(&spec, &json!({"secret": "good#state"})).unwrap();
    let (status, v) = p.write(
        "POST",
        &format!("/api/forms/{}/submit", spec.form),
        json!({"sealed": reply.text()}),
    );
    assert_eq!(status, 200, "{v}");
    wait_for("claude-1 ok", 30, || {
        runtime(&srv, "claude-1")["state"] == "ok"
    });

    // The token's CLI still names the bot; without one, or with an
    // unknown `via`, the login is refused before anything starts.
    for (body, want) in [
        (json!({"method": "api_key"}), "name the bot"),
        (json!({"method": "api_key", "via": "fax"}), "unknown via"),
    ] {
        let r = ureq::post(&format!("{}/api/runtimes/claude-1/login", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body);
        let Err(ureq::Error::Status(400, r)) = r else {
            panic!("{want}: {r:?}")
        };
        let v: Value = r.into_json().unwrap();
        assert!(v["error"].as_str().unwrap().contains(want), "{v}");
    }
}

/// The first file named `name` under `dir`.
fn walk(dir: &Path, name: &str) -> Option<std::path::PathBuf> {
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.is_dir() {
            if let Some(f) = walk(&p, name) {
                return Some(f);
            }
        } else if p.file_name().is_some_and(|n| n == name) {
            return Some(p);
        }
    }
    None
}

/// A local provider stand-in for key checks (`AXE_KEY_CHECK_BASE`): a
/// request with a key in `good` gets a model list, any other 401.
fn key_mock(good: &[&'static str]) -> String {
    use std::io::{BufRead, BufReader, Write};
    let good = good.to_vec();
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { break };
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut ok = false;
            loop {
                let mut line = String::new();
                if r.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
                ok |= good.iter().any(|g| {
                    line.trim()
                        .eq_ignore_ascii_case(&format!("authorization: Bearer {g}"))
                });
            }
            const MODELS: &str = r#"{"object":"list","data":[{"id":"m-1","object":"model"}]}"#;
            let (status, body) = match ok {
                true => ("200 OK", MODELS),
                false => ("401 Unauthorized", r#"{"error":"invalid key"}"#),
            };
            let _ = write!(
                s,
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    base
}

/// Every harness `axe runtimes add` takes is added and logged in from the
/// portal (task 3015): the view lists them all (`harnesses`), each runtime
/// says how it logs in (`logins`, `login_providers`), and Antigravity's
/// Google sign-in, OpenCode's DeepSeek key and Pi's OpenRouter key go
/// through `"via": "web"` and the sealed reply, as on the CLI.
#[test]
fn a_portal_session_adds_and_logs_in_every_harness() {
    const DEEPSEEK: &str = "good-deepseek-key-0123456789";
    // Built here, not spelled out: a literal looks like a real key.
    let openrouter: &'static str =
        Box::leak(format!("sk-or-v1-{}", "1".repeat(64)).into_boxed_str());
    let dir = tempfile::tempdir().unwrap();
    let base = key_mock(&[DEEPSEEK, openrouter]);
    let (srv, _node) = rig_with(
        dir.path(),
        &[(axe::runtime::KEY_CHECK_BASE_ENV, base.as_str())],
    );
    let p = Portal {
        cookie: session_cookie(&srv),
        srv: &srv,
    };

    // The add control's harnesses come from the server: every one the
    // CLI adds, in the harness table's order.
    let names: Vec<String> = axe::harness::HARNESSES
        .iter()
        .map(|h| h.name.to_string())
        .collect();
    assert_eq!(
        names,
        ["claude-code", "codex", "antigravity", "opencode", "pi"]
    );
    assert_eq!(
        srv.get("/api/runtimes")["harnesses"],
        json!([
            {"harness": "claude-code", "display": "Claude"},
            {"harness": "codex", "display": "Codex"},
            {"harness": "antigravity", "display": "Antigravity"},
            {"harness": "opencode", "display": "OpenCode"},
            {"harness": "pi", "display": "Pi"},
        ])
    );

    // Each harness adds from the portal; its runtime says how it logs in.
    let add = |harness: &str, want: &str| {
        let (status, v) = p.write("POST", "/api/runtimes", json!({"harness": harness}));
        assert_eq!((status, &v["runtime"]), (201, &json!(want)), "{v}");
        wait_for(want, 30, || runtime(&srv, want).is_object());
        let r = runtime(&srv, want);
        assert_eq!(r["state"], "needs_login", "{r}");
        r
    };
    let ids = |r: &Value| -> Vec<String> {
        r["login_providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap().to_string())
            .collect()
    };
    let r = add("claude-code", "claude-1");
    assert_eq!(r["logins"].as_array().unwrap().len(), 3, "{r}");
    // Claude's other providers (an Anthropic-Messages endpoint), Other… last.
    assert_eq!(ids(&r).last().unwrap(), "other", "{r}");
    assert!(ids(&r).contains(&"openrouter".to_string()), "{r}");
    let r = add("codex", "codex-1");
    assert_eq!(r["login_providers"], json!([]), "{r}");
    let r = add("antigravity", "antigravity-1");
    assert_eq!(
        r["logins"],
        json!([{"method": "device", "label": "Google sign-in"}])
    );
    assert_eq!(r["login_providers"], json!([]), "{r}");
    for (harness, name) in [("opencode", "opencode-1"), ("pi", "pi-1")] {
        let r = add(harness, name);
        // Per provider: no methods, every provider row it takes.
        assert_eq!(r["logins"], json!([]), "{r}");
        assert_eq!(
            ids(&r),
            [
                "deepseek",
                "openrouter",
                "openai",
                "anthropic",
                "google",
                "other"
            ],
            "{r}"
        );
        let other = &r["login_providers"][5];
        assert_eq!(other["custom"], true, "{r}");
        assert_eq!(r["login_providers"][0]["label"], "DeepSeek", "{r}");
    }

    // Antigravity: the Google sign-in link, then the code through a form.
    let (status, v) = p.write(
        "POST",
        "/api/runtimes/antigravity-1/login",
        json!({"method": "device", "via": "web"}),
    );
    assert_eq!(status, 200, "{v}");
    assert_eq!(
        v["device"]["url"],
        "https://accounts.google.com/o/oauth2/auth?client_id=agy"
    );
    let spec = form_spec(&v["form"]);
    assert_eq!(
        spec.target,
        axe::sealed::Target::Runtime {
            runtime: "antigravity-1".into(),
            login: "code".into(),
            provider: None,
        }
    );
    let reply = axe::sealed::seal(&spec, &json!({"secret": "good-google-code"})).unwrap();
    let (status, v) = p.write(
        "POST",
        &format!("/api/forms/{}/submit", spec.form),
        json!({"sealed": reply.text()}),
    );
    assert_eq!(status, 200, "{v}");
    wait_for("antigravity-1 ok", 30, || {
        runtime(&srv, "antigravity-1")["state"] == "ok"
    });

    // A per-provider runtime needs a provider: refused without one.
    let (status, v) = p.write(
        "POST",
        "/api/runtimes/opencode-1/login",
        json!({"method": "api_key", "via": "web"}),
    );
    assert_eq!(status, 400, "{v}");
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .contains("logs in per provider"),
        "{v}"
    );

    // OpenCode with DeepSeek, Pi with OpenRouter: the provider's key form.
    for (name, provider, label, key) in [
        ("opencode-1", "deepseek", "DeepSeek API key", DEEPSEEK),
        ("pi-1", "openrouter", "OpenRouter API key", openrouter),
    ] {
        let (status, v) = p.write(
            "POST",
            &format!("/api/runtimes/{name}/login"),
            json!({"method": "api_key", "provider": provider, "via": "web"}),
        );
        assert_eq!(status, 200, "{v}");
        assert_eq!(v["device"], Value::Null, "{v}");
        let spec = form_spec(&v["form"]);
        assert_eq!(
            spec.target,
            axe::sealed::Target::Runtime {
                runtime: name.into(),
                login: "api_key".into(),
                provider: Some(provider.into()),
            }
        );
        assert_eq!(spec.from, "portal");
        assert_eq!(spec.fields.len(), 1);
        assert_eq!(spec.fields[0].label, label);
        let reply = axe::sealed::seal(&spec, &json!({"secret": key})).unwrap();
        let (status, v) = p.write(
            "POST",
            &format!("/api/forms/{}/submit", spec.form),
            json!({"sealed": reply.text()}),
        );
        assert_eq!(status, 200, "{v}");
        wait_for(name, 30, || runtime(&srv, name)["state"] == "ok");
        let r = runtime(&srv, name);
        assert_eq!(r["providers"][0]["id"], provider, "{r}");
    }

    // `Other…` asks for its base URL first.
    let (status, v) = p.write(
        "POST",
        "/api/runtimes/pi-1/login",
        json!({"method": "api_key", "provider": "other", "via": "web"}),
    );
    assert_eq!(status, 200, "{v}");
    let spec = form_spec(&v["form"]);
    let fields: Vec<&str> = spec.fields.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(fields, ["base_url", "secret"]);

    // No key reached the server's records.
    let db = rusqlite::Connection::open(&srv.db).unwrap();
    for key in [DEEPSEEK, openrouter] {
        let leaked: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM events WHERE body LIKE ?1",
                [format!("%{key}%")],
                |r| r.get(0),
            )
            .unwrap_or(0);
        assert_eq!(leaked, 0);
    }
}

/// Task 3017: an add the owner abandons leaves no runtime. Cancel removes
/// a runtime still waiting for its first login (`?pending=1`), a started
/// login form moves its deadline to the form's expiry (the node removes it
/// then, `runtime::Registry::tick`), and a login that passed is never
/// removed by Cancel: success adds exactly one runtime.
#[test]
fn an_abandoned_portal_add_leaves_no_runtime() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _node) = rig(dir.path());
    let p = Portal {
        cookie: session_cookie(&srv),
        srv: &srv,
    };
    let add = || {
        let (status, v) = p.write("POST", "/api/runtimes", json!({"harness": "codex"}));
        assert_eq!((status, &v["runtime"]), (201, &json!("codex-1")), "{v}");
        wait_for("codex-1 reported", 30, || {
            runtime(&srv, "codex-1").is_object()
        });
        assert_eq!(runtime(&srv, "codex-1")["pending"], true);
    };
    let start = || {
        let (status, v) = p.write(
            "POST",
            "/api/runtimes/codex-1/login",
            json!({"method": "api_key", "via": "web"}),
        );
        assert_eq!(status, 200, "{v}");
        form_spec(&v["form"])
    };
    let home = dir.path().join("runtimes/codex-1");

    // Its login form opened: the runtime waits until the form expires
    // (plus a margin to check a last-moment login), then goes.
    add();
    let spec = start();
    let want = spec.expires_at().unwrap() + axe::runtime::LOGIN_MARGIN;
    wait_for("codex-1 to wait for its form", 30, || {
        let state = std::fs::read(home.join("state.json")).unwrap();
        serde_json::from_slice::<Value>(&state).unwrap()["login_by"] == want
    });

    // The dialog's Cancel: removed at once, its login directory too, and
    // the abandoned form cannot bring it back.
    let (status, v) = p.write("DELETE", "/api/runtimes/codex-1?pending=1", json!({}));
    assert_eq!(status, 200, "{v}");
    wait_for("codex-1 gone from the report", 30, || {
        runtime(&srv, "codex-1").is_null()
    });
    assert!(!home.exists());
    let reply = axe::sealed::seal(&spec, &json!({"secret": "sk-late-key-0123456789"})).unwrap();
    p.write(
        "POST",
        &format!("/api/forms/{}/submit", spec.form),
        json!({"sealed": reply.text()}),
    );
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(srv.get("/api/runtimes")["runtimes"], json!([]));

    // Success: one runtime, and a Cancel that comes after its login passed
    // keeps it.
    add();
    let spec = start();
    let reply = axe::sealed::seal(&spec, &json!({"secret": "sk-good-key-0123456789"})).unwrap();
    let (status, v) = p.write(
        "POST",
        &format!("/api/forms/{}/submit", spec.form),
        json!({"sealed": reply.text()}),
    );
    assert_eq!(status, 200, "{v}");
    wait_for("codex-1 ok", 30, || {
        runtime(&srv, "codex-1")["state"] == "ok"
    });
    let (status, v) = p.write("DELETE", "/api/runtimes/codex-1?pending=1", json!({}));
    assert_ne!(status, 200, "{v}");
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .contains("not waiting for its first login"),
        "{v}"
    );
    let list = srv.get("/api/runtimes")["runtimes"].clone();
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list[0]["name"], "codex-1");
    assert_eq!(list[0]["pending"], false, "{list}");
}
