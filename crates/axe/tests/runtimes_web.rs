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
/// prints a link and a code; `claude auth login` prints its link and takes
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
  sleep 1; exit 1 ;;
"codex login status") [ -f "$CODEX_HOME/auth.json" ] ;;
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
    use std::os::unix::fs::PermissionsExt as _;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["claude", "codex"] {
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
    let node = srv.dispatcher(&[], &[("PATH", &path)]);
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
    // Writes outside the allowlist stay refused from the portal's own pages.
    let (status, _) = p.write("POST", "/api/runtimes/upgrade", json!({}));
    assert_eq!(status, 401);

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
