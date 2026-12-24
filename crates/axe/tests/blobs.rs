//! `axe blob` and the `/api/blobs` + `/b/...` routes, on the local backend and
//! (when `AXE_TEST_S3_ENDPOINT` is set) an S3-compatible one. The release gate
//! runs both: it sets `AXE_TEST_S3_REQUIRED`, so a missing endpoint fails there.
//! `scripts/start_s3.sh` starts a local server and prints the variables:
//!
//! ```sh
//! env $(scripts/start_s3.sh) cargo test --test blobs
//! ```
mod common;

use std::path::Path;

use common::{Server, TOKEN};
use serde_json::Value;

fn sha256(bytes: &[u8]) -> String {
    axe::blob::sha256_hex(bytes)
}

fn json(out: &str) -> Value {
    serde_json::from_str(out).unwrap()
}

/// (status, headers lowercased, body) of a plain GET with no token.
fn fetch(url: &str) -> (u16, ureq::Response) {
    match ureq::get(url).call() {
        Ok(r) => (r.status(), r),
        Err(ureq::Error::Status(c, r)) => (c, r),
        Err(e) => panic!("GET {url}: {e}"),
    }
}

fn body(r: ureq::Response) -> Vec<u8> {
    let mut b = Vec::new();
    std::io::Read::read_to_end(&mut r.into_reader(), &mut b).unwrap();
    b
}

/// The store contract both backends meet.
fn exercise(srv: &Server, dir: &Path) {
    // A body over the 8 MiB JSON request limit: uploads stream.
    let big: Vec<u8> = (0..9 * 1024 * 1024u32).map(|i| (i % 251) as u8).collect();
    let big_path = dir.join("big.bin");
    std::fs::write(&big_path, &big).unwrap();
    let png = dir.join("shot.png");
    std::fs::write(&png, b"\x89PNG not really").unwrap();

    // Put and get round trip.
    let v = json(&srv.ok(&["blob", "add", big_path.to_str().unwrap(), "--json"]));
    assert_eq!(v["sha256"], sha256(&big));
    assert_eq!(v["size"], big.len() as u64);
    assert_eq!(v["created"], true);
    assert_eq!(v["content_type"], "application/octet-stream");
    let out = dir.join("big.out");
    srv.ok(&["blob", "show", &sha256(&big), "-o", out.to_str().unwrap()]);
    assert_eq!(std::fs::read(&out).unwrap(), big);

    // The same bytes again: deduplicated by content hash.
    let again = json(&srv.ok(&["blob", "add", big_path.to_str().unwrap(), "--json"]));
    assert_eq!(again["sha256"], v["sha256"]);
    assert_eq!(again["created"], false);
    let copy = dir.join("copy.bin");
    std::fs::write(&copy, &big).unwrap();
    let third = json(&srv.ok(&["blob", "add", copy.to_str().unwrap(), "--json"]));
    assert_eq!(third["created"], false);

    // Content type from the extension, stdout download.
    let p = json(&srv.ok(&["blob", "add", png.to_str().unwrap(), "--json"]));
    assert_eq!(p["content_type"], "image/png");
    let psha = p["sha256"].as_str().unwrap().to_string();
    let got = srv.cli(&["blob", "show", &psha]).output().unwrap();
    assert!(got.status.success());
    assert_eq!(got.stdout, b"\x89PNG not really");

    // ls shows each blob once.
    let ls = json(&srv.ok(&["blob", "list", "--json"]));
    let mut shas: Vec<&str> = ls
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["sha256"].as_str().unwrap())
        .collect();
    shas.sort();
    let mut want = vec![sha256(&big), psha.clone()];
    want.sort();
    assert_eq!(shas, want);

    // A signed link opens without the token. With no `[server] domain` it
    // has no URL (control plane off), only its path: the CLI guesses none.
    let link = json(&srv.ok(&["blob", "link", &psha, "--name", "shot.png", "--json"]));
    assert!(link["url"].is_null(), "{link}");
    let out = srv.run(&["blob", "link", &psha]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("[server] domain"));
    let url = &format!("{}{}", srv.url, link["path"].as_str().unwrap());
    assert!(url.starts_with(&format!("{}/b/{psha}/shot.png?exp=", srv.url)));
    let (status, r) = fetch(url);
    assert_eq!(status, 200);
    assert_eq!(r.header("content-type"), Some("image/png"));
    assert_eq!(r.header("content-security-policy"), Some("sandbox"));
    assert!(r
        .header("content-disposition")
        .unwrap()
        .contains("shot.png"));
    assert_eq!(body(r), b"\x89PNG not really");

    // Tampering with the blob, name or expiry breaks the signature.
    let other = url.replace(&psha, &sha256(&big));
    assert_eq!(fetch(&other).0, 403);
    assert_eq!(fetch(&url.replace("/shot.png?", "/x.png?")).0, 403);
    assert_eq!(fetch(&url.replace("exp=", "exp=1")).0, 403);
    assert_eq!(fetch(&url.replace("sig=", "sig=0")).0, 403);
    assert_eq!(fetch(&format!("{}/b/{psha}", srv.url)).0, 403);

    // An expired link is rejected. The server's `exp` is whole epoch seconds
    // plus the ttl, so a link is valid for (ttl - 1, ttl] seconds: a 1s ttl
    // could expire before the first fetch. Use a few seconds, then sleep until
    // the link's own `exp` has passed rather than for a fixed time.
    let short = json(&srv.ok(&["blob", "link", &psha, "--ttl", "5s", "--json"]));
    let short = &format!("{}{}", srv.url, short["path"].as_str().unwrap());
    assert_eq!(fetch(short).0, 200);
    let exp: u64 = short
        .split_once("exp=")
        .unwrap()
        .1
        .split('&')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let expiry = std::time::UNIX_EPOCH + std::time::Duration::from_secs(exp);
    if let Ok(left) = expiry.duration_since(std::time::SystemTime::now()) {
        std::thread::sleep(left + std::time::Duration::from_millis(100));
    }
    let (status, r) = fetch(short);
    assert_eq!(status, 403);
    assert!(String::from_utf8(body(r)).unwrap().contains("expired"));

    // Everything else needs the token.
    for path in ["/api/blobs".to_string(), format!("/api/blobs/{psha}")] {
        assert_eq!(fetch(&format!("{}{path}", srv.url)).0, 401, "{path}");
    }
    let anon = ureq::post(&format!("{}/api/blobs", srv.url)).send_bytes(b"x");
    assert!(matches!(anon, Err(ureq::Error::Status(401, _))));

    // Unknown and malformed ids.
    let missing = sha256(b"never stored");
    let out = srv.run(&["blob", "show", &missing]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    let out = srv.run(&["blob", "link", &missing]);
    assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    let bad = ureq::get(&format!("{}/api/blobs/NOTAHASH", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call();
    assert!(matches!(bad, Err(ureq::Error::Status(400, _))));
    let out = srv.run(&["blob", "link", &psha, "--ttl", "8d"]);
    assert!(String::from_utf8_lossy(&out.stderr).contains("ttl"));
}

#[test]
fn local_store_round_trip_dedup_and_links() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    exercise(&srv, dir.path());
    // One copy of the deduplicated bytes on disk, next to the database.
    let files: Vec<_> = std::fs::read_dir(dir.path().join("blobs/sha256"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| !n.ends_with(".json"))
        .collect();
    assert_eq!(files.len(), 2, "{files:?}");
    assert_eq!(
        std::fs::read_dir(dir.path().join("blobs/tmp"))
            .unwrap()
            .count(),
        0,
        "the upload spool is emptied"
    );
}

#[test]
fn links_survive_a_restart_and_use_the_blob_site() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        "[server]\ndomain = \"files.example\"\nscheme = \"https\"\n",
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let f = dir.path().join("a.txt");
    std::fs::write(&f, "hi").unwrap();
    let out = srv.ok(&["blob", "add", f.to_str().unwrap(), "--link", "1h"]);
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], sha256(b"hi"));
    let path = lines[1]
        .strip_prefix("https://b.files.example/b/")
        .unwrap_or_else(|| panic!("{out}"));
    assert!(path.starts_with(&format!("{}/a.txt?exp=", sha256(b"hi"))));
    drop(srv);
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let (status, _, body) = raw_get(&srv, "b.files.example", &format!("/b/{path}"), "");
    assert_eq!(status, 200);
    assert_eq!(body, "hi");
}

/// A fresh bucket on the S3 endpoint, created with axe's own signer.
fn make_bucket(endpoint: &str, access: &str, secret: &str, bucket: &str) {
    let host = endpoint.split_once("://").unwrap().1;
    let now = time::OffsetDateTime::now_utc();
    let amz_date = format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let empty = sha256(b"");
    let path = format!("/{bucket}");
    let auth = axe::blob::sigv4(&axe::blob::SigV4 {
        method: "PUT",
        host,
        path: &path,
        query: &[],
        payload_sha: &empty,
        amz_date: &amz_date,
        region: "us-east-1",
        access_key: access,
        secret_key: secret,
        extra_headers: &[],
    });
    ureq::put(&format!("{endpoint}{path}"))
        .set("X-Amz-Date", &amz_date)
        .set("X-Amz-Content-Sha256", &empty)
        .set("Authorization", &auth)
        .call()
        .unwrap();
}

#[test]
fn s3_store_round_trip_dedup_and_links() {
    let set = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let Some(endpoint) = set("AXE_TEST_S3_ENDPOINT") else {
        assert!(
            set("AXE_TEST_S3_REQUIRED").is_none(),
            "AXE_TEST_S3_REQUIRED is set, but AXE_TEST_S3_ENDPOINT is not"
        );
        eprintln!(
            "skipped: set AXE_TEST_S3_ENDPOINT, AXE_TEST_S3_ACCESS_KEY, AXE_TEST_S3_SECRET_KEY"
        );
        return;
    };
    let access = std::env::var("AXE_TEST_S3_ACCESS_KEY").unwrap();
    let secret = std::env::var("AXE_TEST_S3_SECRET_KEY").unwrap();
    let bucket = format!("axe-test-{}", uuid::Uuid::new_v4().simple());
    make_bucket(&endpoint, &access, &secret, &bucket);

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("ak"), &access).unwrap();
    std::fs::write(dir.path().join("sk"), &secret).unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        format!(
            "[blobs.s3]\nendpoint = \"{endpoint}\"\nbucket = \"{bucket}\"\nprefix = \"t/\"\n\
             access_key_id_file = \"{}\"\nsecret_access_key_file = \"{}\"\n",
            dir.path().join("ak").display(),
            dir.path().join("sk").display()
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    exercise(&srv, dir.path());
    // Contents went to the bucket, not the local directory.
    assert_eq!(
        std::fs::read_dir(dir.path().join("blobs"))
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_name() == "sha256")
            .count(),
        0
    );
}

/// GET with an optional cookie and no token.
fn fetch_with(url: &str, cookie: Option<&str>) -> (u16, ureq::Response) {
    let mut r = ureq::get(url);
    if let Some(c) = cookie {
        r = r.set("Cookie", c);
    }
    match r.call() {
        Ok(r) => (r.status(), r),
        Err(ureq::Error::Status(c, r)) => (c, r),
        Err(e) => panic!("GET {url}: {e}"),
    }
}

/// The dashboard's read session: the token buys an HttpOnly cookie that reads
/// blobs and docs and signs links, and nothing else.
#[test]
fn read_session_cookie_reads_but_never_writes() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let f = dir.path().join("page.html");
    std::fs::write(&f, "<script>alert(1)</script>").unwrap();
    let sha = srv
        .ok(&["blob", "add", f.to_str().unwrap()])
        .trim()
        .to_string();

    let (status, r) = fetch(&format!("{}/api/session", srv.url));
    assert_eq!(status, 200);
    assert_eq!(json(&r.into_string().unwrap())["read"], false);
    let anon = ureq::post(&format!("{}/api/session", srv.url)).call();
    assert!(matches!(anon, Err(ureq::Error::Status(401, _))));

    let r = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    let set = r.header("set-cookie").unwrap().to_string();
    assert!(
        set.contains("HttpOnly") && set.contains("SameSite=Lax") && set.contains("Max-Age=2592000"),
        "{set}"
    );
    assert_eq!(json(&r.into_string().unwrap())["read"], true);
    let cookie = set.split(';').next().unwrap().to_string();

    let (status, r) = fetch_with(&format!("{}/api/session", srv.url), Some(&cookie));
    assert_eq!(status, 200);
    assert_eq!(json(&r.into_string().unwrap())["read"], true);
    // Store reads work; blob bytes never run on the server's origin.
    let (status, r) = fetch_with(&format!("{}/api/blobs/{sha}", srv.url), Some(&cookie));
    assert_eq!(status, 200);
    assert_eq!(r.header("content-security-policy"), Some("sandbox"));
    assert_eq!(r.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(
        fetch_with(&format!("{}/api/blobs", srv.url), Some(&cookie)).0,
        200
    );
    assert_eq!(
        fetch_with(&format!("{}/api/docs", srv.url), Some(&cookie)).0,
        200
    );
    assert_eq!(
        fetch_with(&format!("{}/api/store/stats", srv.url), Some(&cookie)).0,
        200
    );
    let link = ureq::post(&format!("{}/api/blobs/{sha}/link", srv.url))
        .set("Cookie", &cookie)
        .send_json(serde_json::json!({"ttl": 60, "name": "page.html"}))
        .unwrap();
    assert!(json(&link.into_string().unwrap())["path"]
        .as_str()
        .unwrap()
        .starts_with(&format!("/b/{sha}/page.html?exp=")));
    // A service's recent log, for the Services page (the server answers,
    // here that the service does not exist, instead of refusing the session).
    assert_ne!(
        fetch_with(&format!("{}/api/services/s/logs", srv.url), Some(&cookie)).0,
        401
    );
    // Other reads too (the portal), but not message content.
    assert_eq!(
        fetch_with(&format!("{}/api/tasks", srv.url), Some(&cookie)).0,
        200
    );
    // Not uploads, other private reads or writes.
    let up = ureq::post(&format!("{}/api/blobs", srv.url))
        .set("Cookie", &cookie)
        .send_bytes(b"x");
    assert!(matches!(up, Err(ureq::Error::Status(401, _))));
    assert_eq!(
        fetch_with(&format!("{}/api/forms", srv.url), Some(&cookie)).0,
        401
    );
    let add = ureq::post(&format!("{}/api/tasks", srv.url))
        .set("Cookie", &cookie)
        .send_json(serde_json::json!({"labels": ["p"], "title": "t"}));
    assert!(matches!(add, Err(ureq::Error::Status(401, _))));
    // A forged or ended session reads nothing.
    let last = cookie.chars().last().unwrap();
    let forged = format!(
        "{}{}",
        &cookie[..cookie.len() - 1],
        if last == 'A' { 'B' } else { 'A' }
    );
    assert_eq!(
        fetch_with(&format!("{}/api/blobs", srv.url), Some(&forged)).0,
        401
    );
    let end = ureq::post(&format!("{}/api/session-end", srv.url))
        .call()
        .unwrap();
    assert!(end.header("set-cookie").unwrap().contains("Max-Age=0"));
}

/// A raw GET to the test server with any `Host` (and cookie, bearer):
/// (status, lowercased headers, body).
fn raw_get(
    srv: &Server,
    host: &str,
    target: &str,
    extra: &str,
) -> (u16, std::collections::HashMap<String, String>, String) {
    raw(
        srv,
        &format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n{extra}\r\n"),
    )
}

fn raw(srv: &Server, head: &str) -> (u16, std::collections::HashMap<String, String>, String) {
    use std::io::{Read, Write};
    let addr = srv.url.strip_prefix("http://").unwrap();
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    s.write_all(head.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    let mut lines = head.lines();
    let status = lines
        .next()
        .unwrap()
        .split(' ')
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    (status, headers, body.to_string())
}

/// `[server] domain`: links are issued for and served on the blob site
/// `b.D`, where HTML may run inline scripts in a no-network sandbox; the
/// server's own host redirects old links there, and the blob site answers
/// nothing but links, so it never accepts or sets the session cookie.
#[test]
fn blob_site_serves_links_with_scripts_redirects_and_takes_no_cookie() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let page = "<p id=o>no</p><script>o.textContent='js ran'</script>";
    let f = dir.path().join("page.html");
    std::fs::write(&f, page).unwrap();
    let sha = srv
        .ok(&["blob", "add", f.to_str().unwrap()])
        .trim()
        .to_string();

    // Links name the blob site.
    let link = json(&srv.ok(&["blob", "link", &sha, "--name", "page.html", "--json"]));
    let url = link["url"].as_str().unwrap();
    let target = url
        .strip_prefix("http://b.axe.test")
        .unwrap_or_else(|| panic!("{url}"));
    assert_eq!(target, link["path"].as_str().unwrap());
    assert!(target.starts_with(&format!("/b/{sha}/page.html?exp=")));

    // Served on the blob site: scripts and https subresources, no requests
    // of its own, no sniffing, no cookie.
    for host in ["b.axe.test", "B.AXE.test:80"] {
        let (status, h, body) = raw_get(&srv, host, target, "");
        assert_eq!(status, 200, "{host}");
        assert_eq!(body, page);
        assert_eq!(
            h["content-security-policy"],
            "sandbox allow-scripts; default-src 'none'; \
             script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; \
             font-src https: data:; img-src https: data:; media-src 'self'; \
             connect-src 'none'; form-action 'none'"
        );
        assert_eq!(h["x-content-type-options"], "nosniff");
        assert_eq!(h["access-control-allow-origin"], "*");
        assert!(h["content-type"].starts_with("text/html"));
        assert!(!h.contains_key("set-cookie"));
    }
    let bad = target.replace("sig=", "sig=0");
    assert_eq!(raw_get(&srv, "b.axe.test", &bad, "").0, 403);

    // The server's host (by name or address) redirects to the blob site.
    for host in ["axe.test", srv.url.strip_prefix("http://").unwrap()] {
        let (status, h, _) = raw_get(&srv, host, target, "");
        assert_eq!(status, 302, "{host}");
        assert_eq!(h["location"], format!("http://b.axe.test{target}"));
    }
    // A page an ingress served over HTTPS is never sent to `http://`: the
    // browser would refuse the portal's fetch of it as mixed content.
    for proto in ["https", "HTTPS, http"] {
        let (status, h, _) = raw_get(
            &srv,
            "axe.test",
            target,
            &format!("X-Forwarded-Proto: {proto}\r\n"),
        );
        assert_eq!(status, 302, "{proto}");
        assert_eq!(h["location"], format!("https://b.axe.test{target}"));
    }
    // The API stays on the server's host.
    assert_eq!(fetch(&format!("{}/api/blobs", srv.url)).0, 401);

    // A read session from the server's host...
    let (status, h, _) = raw(
        &srv,
        &format!(
            "POST /api/session HTTP/1.1\r\nHost: axe.test\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    assert_eq!(status, 200);
    let cookie = h["set-cookie"].split(';').next().unwrap().to_string();
    assert!(!h["set-cookie"].contains("Domain"), "host-only cookie");
    assert_eq!(
        raw_get(
            &srv,
            "axe.test",
            "/api/blobs",
            &format!("Cookie: {cookie}\r\n")
        )
        .0,
        200
    );
    // ...is not accepted on the blob site, which serves no API, sign-in or
    // session, even with the token.
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    let with_cookie = format!("Cookie: {cookie}\r\n");
    for (path, extra) in [
        ("/api/blobs", with_cookie.as_str()),
        (&*format!("/api/blobs/{sha}"), with_cookie.as_str()),
        ("/api/session", with_cookie.as_str()),
        ("/api/tasks", bearer.as_str()),
        ("/api/blobs", bearer.as_str()),
        ("/login", ""),
        ("/", with_cookie.as_str()),
        ("/healthz", ""),
    ] {
        let (status, h, _) = raw_get(&srv, "b.axe.test", path, extra);
        assert_eq!(status, 404, "{path}");
        assert!(!h.contains_key("set-cookie"), "{path}");
    }
    let (status, h, _) = raw(
        &srv,
        &format!(
            "POST /api/session HTTP/1.1\r\nHost: b.axe.test\r\n{bearer}Content-Length: 0\r\n\r\n"
        ),
    );
    assert_eq!(status, 404);
    assert!(!h.contains_key("set-cookie"));
}

/// Video links play in Safari (iOS needs byte ranges) and media players
/// probe with HEAD: links and the API answer one `bytes=` range with 206,
/// past the end with 416, and HEAD with GET's headers and no body.
#[test]
fn links_serve_byte_ranges_and_head() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let video = "0123456789abcdefghij";
    let f = dir.path().join("clip.webm");
    std::fs::write(&f, video).unwrap();
    let sha = srv
        .ok(&["blob", "add", f.to_str().unwrap()])
        .trim()
        .to_string();
    let link = json(&srv.ok(&["blob", "link", &sha, "--name", "clip.webm", "--json"]));
    let target = link["path"].as_str().unwrap().to_string();
    let get = |range: &str| {
        raw_get(
            &srv,
            "b.axe.test",
            &target,
            &if range.is_empty() {
                String::new()
            } else {
                format!("Range: {range}\r\n")
            },
        )
    };

    let (status, h, body) = get("");
    assert_eq!(status, 200);
    assert_eq!(body, video);
    assert_eq!(h["accept-ranges"], "bytes");
    assert_eq!(h["content-type"], "video/webm");
    assert!(!h.contains_key("content-range"));

    for (range, part, content_range) in [
        ("bytes=0-1", "01", "bytes 0-1/20"),
        ("bytes=10-", "abcdefghij", "bytes 10-19/20"),
        ("bytes=-3", "hij", "bytes 17-19/20"),
        ("bytes=15-99", "fghij", "bytes 15-19/20"),
    ] {
        let (status, h, body) = get(range);
        assert_eq!(status, 206, "{range}");
        assert_eq!(body, part, "{range}");
        assert_eq!(h["content-range"], content_range, "{range}");
        assert_eq!(h["content-length"], part.len().to_string(), "{range}");
        assert_eq!(h["accept-ranges"], "bytes");
        assert_eq!(h["content-type"], "video/webm");
        // The sandbox and its media rule hold on partial responses too.
        assert!(h["content-security-policy"].contains("media-src 'self'"));
        assert_eq!(h["x-content-type-options"], "nosniff");
    }
    // A multi-range is served whole.
    let (status, _, body) = get("bytes=0-1,4-5");
    assert_eq!((status, body.as_str()), (200, video));

    let (status, h, body) = get("bytes=20-");
    assert_eq!(status, 416);
    assert_eq!(h["content-range"], "bytes */20");
    assert_eq!(h["content-length"], "0");
    assert_eq!(body, "");

    // HEAD: GET's headers, no body.
    let head = |range: &str| {
        raw(
            &srv,
            &format!("HEAD {target} HTTP/1.1\r\nHost: b.axe.test\r\n{range}\r\n"),
        )
    };
    let (status, hh, body) = head("");
    assert_eq!(status, 200);
    assert_eq!(body, "");
    let (_, gh, _) = get("");
    for k in [
        "content-type",
        "content-length",
        "accept-ranges",
        "content-security-policy",
        "content-disposition",
        "x-content-type-options",
        "access-control-allow-origin",
        "x-axe-sha256",
    ] {
        assert_eq!(hh.get(k), gh.get(k), "{k}");
    }
    let (status, hh, body) = head("Range: bytes=0-1\r\n");
    assert_eq!((status, body.as_str()), (206, ""));
    assert_eq!(hh["content-range"], "bytes 0-1/20");
    assert_eq!(hh["content-length"], "2");
    let bad = target.replace("sig=", "sig=0");
    let (status, _, body) = raw(
        &srv,
        &format!("HEAD {bad} HTTP/1.1\r\nHost: b.axe.test\r\n\r\n"),
    );
    assert_eq!((status, body.as_str()), (403, ""));
    // The server's host still redirects HEAD to the blob site.
    let (status, h, _) = raw(
        &srv,
        &format!("HEAD {target} HTTP/1.1\r\nHost: axe.test\r\n\r\n"),
    );
    assert_eq!(status, 302);
    assert_eq!(h["location"], format!("http://b.axe.test{target}"));

    // The token API serves ranges as well.
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    let (status, h, body) = raw_get(
        &srv,
        "axe.test",
        &format!("/api/blobs/{sha}"),
        &format!("{bearer}Range: bytes=2-4\r\n"),
    );
    assert_eq!((status, body.as_str()), (206, "234"));
    assert_eq!(h["content-range"], "bytes 2-4/20");
    assert_eq!(h["content-security-policy"], "sandbox");
}

/// `?refs=1` names blobs and their tasks from signed links and link-map docs;
/// `resolve` maps a recorded URL to its blob.
#[test]
fn refs_and_resolve_use_links_and_link_maps() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let put = |name: &str, body: &str| {
        let f = dir.path().join(name);
        std::fs::write(&f, body).unwrap();
        srv.ok(&["blob", "add", f.to_str().unwrap()])
            .trim()
            .to_string()
    };
    let new = put("new.png", "png");
    let old = put("old.json", "{}");
    let lone = put("lone.txt", "x");
    let link = srv.ok(&["blob", "link", &new, "--name", "shot one.png"]);
    let link = link.trim();
    let t1 = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "a",
        ])
        .trim()
        .to_string();
    let t2 = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "b",
        ])
        .trim()
        .to_string();
    srv.ok(&["task", "artifact", &t1, link]);
    srv.ok(&["task", "note", &t2, &format!("evidence {link} ok")]);
    let old_url = "http://files.lan/run/dispatch%3Aab/manifest.json";
    srv.ok(&["task", "artifact", &t2, old_url]);
    let map = dir.path().join("map.tsv");
    std::fs::write(
        &map,
        format!("url\tsha256\nhttp://files.lan/run/dispatch:ab/manifest.json\t{old}\n"),
    )
    .unwrap();
    srv.ok(&["doc", "set", "ref/old.links.tsv", map.to_str().unwrap()]);

    let auth = format!("Bearer {TOKEN}");
    let get = |path: &str| -> Value {
        json(
            &ureq::get(&format!("{}{path}", srv.url))
                .set("Authorization", &auth)
                .call()
                .unwrap()
                .into_string()
                .unwrap(),
        )
    };
    let all = get("/api/blobs?refs=1");
    let by = |sha: &str| {
        all.as_array()
            .unwrap()
            .iter()
            .find(|b| b["sha256"] == sha)
            .unwrap()
            .clone()
    };
    let (t1, t2): (i64, i64) = (t1.parse().unwrap(), t2.parse().unwrap());
    assert_eq!(by(&new)["names"], serde_json::json!(["shot one.png"]));
    assert_eq!(by(&new)["tasks"], serde_json::json!([t1, t2]));
    assert_eq!(by(&old)["names"], serde_json::json!(["manifest.json"]));
    assert_eq!(by(&old)["tasks"], serde_json::json!([t2]));
    assert_eq!(by(&lone)["tasks"], serde_json::json!([]));
    // Without the flag the listing is unchanged.
    assert!(get("/api/blobs")[0].get("names").is_none());

    let q = |u: &str| format!("/api/blobs/resolve?url={}", axe::channel::pct_encode(u));
    let hit = get(&q(old_url));
    assert_eq!(hit["sha256"], old);
    assert_eq!(hit["name"], "manifest.json");
    assert_eq!(hit["content_type"], "application/json");
    assert_eq!(get(&q(link))["sha256"], new);
    let miss = ureq::get(&format!("{}{}", srv.url, q("http://files.lan/other")))
        .set("Authorization", &auth)
        .call();
    assert!(matches!(miss, Err(ureq::Error::Status(404, _))));
    assert_eq!(fetch(&format!("{}{}", srv.url, q(old_url))).0, 401);

    // Stats: every blob is new, `lone` is the one no task links.
    let st = get("/api/store/stats");
    let tally = |count: u64, bytes: u64| serde_json::json!({"count": count, "bytes": bytes});
    assert_eq!(st["total"], tally(3, 6));
    assert_eq!(st["recent"], tally(3, 6));
    assert_eq!(st["recent_days"], 7);
    assert_eq!(st["unreferenced"], tally(1, 1));
    assert_eq!(
        st["types"],
        serde_json::json!([
            {"content_type": "image/png", "count": 1, "bytes": 3},
            {"content_type": "application/json", "count": 1, "bytes": 2},
            {"content_type": "text/plain", "count": 1, "bytes": 1},
        ])
    );
    assert_eq!(st["other_types"], tally(0, 0));
    let map_len = std::fs::metadata(&map).unwrap().len();
    assert_eq!(st["docs"], tally(1, map_len));
    assert_eq!(fetch(&format!("{}/api/store/stats", srv.url)).0, 401);

    // Refs and stats are cached by doc commit and newest event: a new event
    // and a doc write both show at once.
    let lone_url = "http://files.lan/run/x/lone.txt";
    let t3 = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "c",
        ])
        .trim()
        .to_string();
    srv.ok(&["task", "artifact", &t3, lone_url]);
    let refs_of = |sha: &str| {
        get("/api/blobs?refs=1")
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["sha256"] == sha)
            .unwrap()["tasks"]
            .clone()
    };
    assert_eq!(refs_of(&lone), serde_json::json!([]));
    assert_eq!(get("/api/store/stats")["unreferenced"], tally(1, 1));
    let map2 = dir.path().join("map2.tsv");
    std::fs::write(&map2, format!("url\tsha256\n{lone_url}\t{lone}\n")).unwrap();
    srv.ok(&["doc", "set", "ref/new.links.tsv", map2.to_str().unwrap()]);
    let t3: i64 = t3.parse().unwrap();
    assert_eq!(refs_of(&lone), serde_json::json!([t3]));
    let st = get("/api/store/stats");
    assert_eq!(st["unreferenced"], tally(0, 0));
    let map2_len = std::fs::metadata(&map2).unwrap().len();
    assert_eq!(st["docs"], tally(2, map_len + map2_len));
    assert_eq!(get(&q(lone_url))["sha256"], lone);
    let note = format!("evidence {link} again");
    srv.ok(&["task", "note", &t3.to_string(), &note]);
    assert_eq!(refs_of(&new), serde_json::json!([t1, t2, t3]));
}

/// `[server] domain`: the portal answers on `D` and loopback, blob links on
/// `b{sep}D`, any other host gets 404 but for `/healthz` and `/metrics`
/// (probes and scrapers use the pod address), and API JSON is `nosniff`.
#[test]
fn server_domain_routes_by_host() {
    for (cfg, blob_host) in [
        ("[server]\ndomain = \"axe.lan\"\n", "b.axe.lan"),
        (
            "[server]\ndomain = \"u1.axe.example\"\nhost_sep = \"-\"\n",
            "b-u1.axe.example",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        std::fs::write(&config, cfg).unwrap();
        // The CLI reaches the server on 127.0.0.1: loopback is the portal.
        let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
        let portal = if blob_host.starts_with("b.") {
            "axe.lan"
        } else {
            "u1.axe.example"
        };
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "hello").unwrap();
        let sha = srv
            .ok(&["blob", "add", f.to_str().unwrap()])
            .trim()
            .to_string();
        let link = json(&srv.ok(&["blob", "link", &sha, "--json"]));
        let url = link["url"].as_str().unwrap();
        let target = url
            .strip_prefix(&format!("http://{blob_host}"))
            .unwrap_or_else(|| panic!("{url}"));

        // Blob host: links only.
        let (status, _, body) = raw_get(&srv, blob_host, target, "");
        assert_eq!((status, body.as_str()), (200, "hello"), "{blob_host}");
        assert_eq!(raw_get(&srv, blob_host, "/api/tasks", "").0, 404);
        // Portal: old links redirect to the blob host; the API answers.
        let (status, h, _) = raw_get(&srv, portal, target, "");
        assert_eq!(status, 302);
        assert_eq!(h["location"], format!("http://{blob_host}{target}"));
        let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
        for host in [portal, &format!("{portal}:80"), "localhost:1", "[::1]:1"] {
            let (status, h, _) = raw_get(&srv, host, "/api/tasks", &bearer);
            assert_eq!(status, 200, "{host}");
            assert_eq!(h["x-content-type-options"], "nosniff", "{host}");
        }
        // Unknown hosts: 404, even with the token, and no portal or link.
        for host in [
            "nope.axe.lan",
            "t-a-b.axe.lan",
            "10.0.0.7:8790",
            "axe-blob.lan",
        ] {
            for path in ["/", "/api/tasks", "/login", target] {
                let (status, h, body) = raw_get(&srv, host, path, &bearer);
                assert_eq!(status, 404, "{host}{path}");
                assert!(body.contains("unknown host"), "{host}{path}: {body}");
                assert!(!h.contains_key("set-cookie"));
            }
            // Probes and the scraper still reach the pod by address.
            assert_eq!(raw_get(&srv, host, "/healthz", "").0, 200, "{host}");
            assert_eq!(raw_get(&srv, host, "/metrics", "").0, 200, "{host}");
        }
        // No Host at all (HTTP/1.0): unknown.
        assert_eq!(raw(&srv, "GET /api/tasks HTTP/1.0\r\n\r\n").0, 404);
    }
}

/// `[server] domain` with a port (`axe mono`'s `localhost:<port>`): links
/// carry the port, while hosts are matched on the bare name, so
/// `b.localhost:<port>` is the blob site and `localhost:<port>` the portal.
#[test]
fn server_domain_with_a_port_keeps_it_in_links_only() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"localhost:8790\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let f = dir.path().join("a.txt");
    std::fs::write(&f, "hello").unwrap();
    let sha = srv
        .ok(&["blob", "add", f.to_str().unwrap()])
        .trim()
        .to_string();
    let link = json(&srv.ok(&["blob", "link", &sha, "--json"]));
    let url = link["url"].as_str().unwrap();
    let target = url
        .strip_prefix("http://b.localhost:8790")
        .unwrap_or_else(|| panic!("{url}"));
    for host in ["b.localhost:8790", "b.localhost"] {
        let (status, _, body) = raw_get(&srv, host, target, "");
        assert_eq!((status, body.as_str()), (200, "hello"), "{host}");
        assert_eq!(raw_get(&srv, host, "/api/tasks", "").0, 404, "{host}");
    }
    let (status, h, _) = raw_get(&srv, "localhost:8790", target, "");
    assert_eq!(status, 302);
    assert_eq!(h["location"], format!("http://b.localhost:8790{target}"));
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    assert_eq!(
        raw_get(&srv, "localhost:8790", "/api/tasks", &bearer).0,
        200
    );
    assert_eq!(
        raw_get(&srv, "x.localhost:8790", "/api/tasks", &bearer).0,
        404
    );
    // Login links and doc pages name the portal with its port.
    let login = srv.ok(&["web", "login-link"]);
    assert!(
        login.starts_with("http://localhost:8790/login?code="),
        "{login}"
    );
}

/// `[metrics] enabled = false`: `/metrics` is 404 on every host and, with
/// `[server] domain`, no longer answers on unknown hosts like `/healthz`.
#[test]
fn metrics_off_is_404_and_not_host_exempt() {
    for (cfg, portal) in [
        ("[metrics]\nenabled = false\n", None),
        (
            "[server]\ndomain = \"axe.lan\"\n[metrics]\nenabled = false\n",
            Some("axe.lan"),
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        std::fs::write(&config, cfg).unwrap();
        let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
        let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
        let local = srv.url.strip_prefix("http://").unwrap().to_string();
        for (host, extra) in [(local.as_str(), ""), (local.as_str(), bearer.as_str())]
            .into_iter()
            .chain(portal.map(|p| (p, bearer.as_str())))
        {
            let (status, _, body) = raw_get(&srv, host, "/metrics", extra);
            assert_eq!(status, 404, "{cfg} {host}: {body}");
            assert!(!body.contains("axe_"), "{body}");
        }
        if portal.is_some() {
            let (status, _, body) = raw_get(&srv, "10.0.0.7:8790", "/metrics", "");
            assert_eq!(status, 404);
            assert!(body.contains("unknown host"), "{body}");
            assert_eq!(raw_get(&srv, "10.0.0.7:8790", "/healthz", "").0, 200);
        }
        // The default stays on.
        let dir = tempfile::tempdir().unwrap();
        let srv = Server::start(dir.path());
        let local = srv.url.strip_prefix("http://").unwrap().to_string();
        assert_eq!(raw_get(&srv, &local, "/metrics", "").0, 200);
    }
}

/// `scheme = "https"`: the session cookie is `__Host-axe_read` (`Secure`,
/// host-only) and a plain `axe_read`, which a sibling host could plant, is
/// not read.
#[test]
fn https_portal_uses_a_host_prefixed_secure_cookie() {
    let session = |cfg: &str, host: &str| {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        std::fs::write(&config, cfg).unwrap();
        let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
        let (status, h, _) = raw(
            &srv,
            &format!(
                "POST /api/session HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: 0\r\n\r\n"
            ),
        );
        assert_eq!(status, 200);
        let set = h["set-cookie"].clone();
        let (name, value) = set
            .split(';')
            .next()
            .unwrap()
            .split_once('=')
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .unwrap();
        let reads =
            |cookie: &str| raw_get(&srv, host, "/api/tasks", &format!("Cookie: {cookie}\r\n")).0;
        let read_as_named = reads(&format!("{name}={value}"));
        let read_as_plain = reads(&format!("axe_read={value}"));
        let read_as_host = reads(&format!("__Host-axe_read={value}"));
        let (_, end, _) = raw(
            &srv,
            &format!("POST /api/session-end HTTP/1.1\r\nHost: {host}\r\nContent-Length: 0\r\n\r\n"),
        );
        (
            set,
            read_as_named,
            read_as_plain,
            read_as_host,
            end["set-cookie"].clone(),
        )
    };

    let (set, named, plain, prefixed, end) = session(
        "[server]\ndomain = \"u1.axe.example\"\nhost_sep = \"-\"\nscheme = \"https\"\n",
        "u1.axe.example",
    );
    assert!(set.starts_with("__Host-axe_read="), "{set}");
    for attr in ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"] {
        assert!(set.contains(attr), "{attr}: {set}");
    }
    assert!(!set.contains("Domain"), "{set}");
    assert_eq!((named, plain, prefixed), (200, 401, 200));
    assert!(
        end.starts_with("__Host-axe_read=;") && end.contains("Secure"),
        "{end}"
    );

    // http (default): the plain cookie, never Secure.
    let (set, named, plain, prefixed, end) = session("[server]\ndomain = \"axe.lan\"\n", "axe.lan");
    assert!(
        set.starts_with("axe_read=") && !set.contains("Secure"),
        "{set}"
    );
    assert_eq!((named, plain, prefixed), (200, 200, 401));
    assert!(end.starts_with("axe_read=;"), "{end}");
}
