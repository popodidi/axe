//! `axe server` serves the built dashboard next to the API when `web/out`
//! was built before the binary; without it, `/` says the portal is not built.

mod common;

use common::Server;

/// A GET with the token (pages and reads need a sign-in).
fn get(srv: &Server, path: &str) -> (u16, String, String) {
    fetch(srv.request(path))
}

fn fetch(req: ureq::Request) -> (u16, String, String) {
    let path = req.url().to_string();
    let r = match req.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(e) => panic!("{path}: {e}"),
    };
    let status = r.status();
    let mime = r.header("content-type").unwrap_or("").to_string();
    (status, mime, r.into_string().unwrap())
}

/// Whether `web/out` (the dashboard's static export) exists, so the binary
/// under test embeds it.
fn built() -> bool {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../web/out/index.html")
        .exists()
}

#[test]
fn root_says_the_portal_is_not_built_without_web_out() {
    if built() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (status, mime, body) = get(&srv, "/");
    assert_eq!(status, 404);
    assert!(mime.starts_with("text/plain"), "{mime}");
    assert_eq!(body.lines().count(), 1, "{body}");
    assert!(body.starts_with("axe portal not built"), "{body}");
    // The API is unchanged.
    let (status, _, body) = get(&srv, "/api/tasks");
    assert_eq!((status, body.as_str()), (200, "[]"));
}

#[test]
fn server_serves_the_dashboard_at_root() {
    if !built() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());

    let (status, mime, body) = get(&srv, "/");
    assert_eq!(status, 200);
    assert!(mime.starts_with("text/html"), "{mime}");
    assert!(body.contains("<title>Axe OS</title>"), "{body}");

    // Every script the page loads is embedded too.
    let script = body
        .split("src=\"")
        .skip(1)
        .map(|s| s.split('"').next().unwrap())
        .find(|s| s.starts_with("/_next/") && s.ends_with(".js"))
        .expect("a /_next/ script");
    let (status, mime, _) = get(&srv, script);
    assert_eq!((status, mime.as_str()), (200, "application/javascript"));

    // Each view path is the dashboard page too, so a deep link loads and
    // reloads (web/lib/route.ts); a doc's page `/d/<path>` is its own page.
    for path in [
        "/tasks",
        "/tasks/12",
        "/bots/tn-cos",
        "/services/a%2Fb",
        "/cost",
    ] {
        let (status, mime, page) = get(&srv, path);
        assert_eq!(status, 200, "{path}");
        assert!(mime.starts_with("text/html"), "{mime}");
        assert_eq!(page, body, "{path}");
    }
    let (status, mime, doc) = get(&srv, "/d/a/b.md");
    assert_eq!(status, 200);
    assert!(mime.starts_with("text/html"), "{mime}");
    assert_ne!(doc, body);
    for path in ["/d", "/d/x.md", "/d/a%2Fb.md"] {
        assert_eq!(get(&srv, path).2, doc, "{path}");
    }
    // An old doc link answers 308 to its `/d/` link, other parameters kept,
    // with or without a sign-in.
    let agent = ureq::AgentBuilder::new().redirects(0).build();
    let old = format!("{}/doc?path=a%2Fb.md&version=X", srv.url);
    for signed_in in [true, false] {
        let mut r = agent.get(&old);
        if signed_in {
            r = r.set("Authorization", &format!("Bearer {}", common::TOKEN));
        }
        let resp = match r.call() {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(resp.status(), 308, "signed in: {signed_in}");
        assert_eq!(resp.header("location"), Some("/d/a/b.md?version=X"));
    }
    let (status, mime, _) = get(&srv, "/tasks/12/more");
    assert_eq!((status, mime.as_str()), (404, "application/json"));

    // The API, health and unknown paths are unchanged.
    let (status, mime, body) = get(&srv, "/api/tasks");
    assert_eq!(
        (status, mime.as_str(), body.as_str()),
        (200, "application/json", "[]")
    );
    let (status, _, body) = get(&srv, "/healthz");
    assert_eq!((status, body.as_str()), (200, r#"{"ok":true}"#));
    let (status, mime, _) = get(&srv, "/no-such-page");
    assert_eq!((status, mime.as_str()), (404, "application/json"));
    let (status, mime, _) = get(&srv, "/api/no-such-route");
    assert_eq!((status, mime.as_str()), (404, "application/json"));

    // Without a sign-in the dashboard and its scripts get the login page.
    for path in ["/", "/bots/cos", script] {
        let (status, mime, body) = fetch(ureq::get(&format!("{}{path}", srv.url)));
        assert_eq!(status, 401, "{path}");
        assert!(mime.starts_with("text/html"), "{mime}");
        assert!(body.contains("axe web login-link"), "{body}");
    }
}
