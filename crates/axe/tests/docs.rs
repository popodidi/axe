//! `axe doc` and the `/api/docs` routes: versioned docs with git as the
//! backend, and attachments to scopes.
mod common;

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn json(out: &str) -> Value {
    serde_json::from_str(out).unwrap()
}

/// (status, body) of an authorized API write.
fn post(srv: &Server, path: &str, body: Value) -> (u16, Value) {
    send(srv, "POST", path, body)
}

fn delete(srv: &Server, path: &str, body: Value) -> (u16, Value) {
    send(srv, "DELETE", path, body)
}

fn send(srv: &Server, method: &str, path: &str, body: Value) -> (u16, Value) {
    match ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
    {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap()),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// An authorized API read.
fn get(srv: &Server, path: &str) -> Value {
    ureq::get(&format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap()
}

fn put(srv: &Server, path: &str, stdin: &str, extra: &[&str]) -> Value {
    use std::io::Write;
    let mut args = vec!["doc", "set", path, "--json"];
    args.extend_from_slice(extra);
    let mut child = srv
        .cli(&args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{args:?}: {out:?}");
    json(&String::from_utf8(out.stdout).unwrap())
}

#[test]
fn put_get_versions_log_and_diff() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());

    // Round trip; each changing write is a new version.
    let v1 = put(&srv, "notes/plan.md", "one\ntwo\n", &["-m", "first draft"]);
    assert_eq!(v1["changed"], true);
    assert_eq!(srv.ok(&["doc", "show", "notes/plan.md"]), "one\ntwo\n");
    let v2 = put(&srv, "notes/plan.md", "one\n2\n", &[]);
    assert_eq!(v2["changed"], true);
    assert_eq!(v2["previous"], v1["version"]);
    assert_ne!(v2["version"], v1["version"]);
    let same = put(&srv, "notes/plan.md", "one\n2\n", &[]);
    assert_eq!(same["changed"], false);
    assert_eq!(same["version"], v2["version"]);

    // Past versions stay readable.
    let old = json(&srv.ok(&[
        "doc",
        "show",
        "notes/plan.md",
        "--version",
        v1["version"].as_str().unwrap(),
        "--json",
    ]));
    assert_eq!(old["content"], "one\ntwo\n");
    assert_eq!(old["version"], v1["version"]);

    // Log: newest first, with author and message.
    let log = json(&srv.ok(&["doc", "log", "notes/plan.md", "--json"]));
    let log = log.as_array().unwrap();
    assert_eq!(log.len(), 2);
    assert_eq!(log[0]["version"], v2["version"]);
    assert_eq!(log[1]["version"], v1["version"]);
    assert_eq!(log[1]["message"], "first draft");
    assert_eq!(log[1]["author"], "human");

    // Diff: the last change by default, or between named versions.
    let d = srv.ok(&["doc", "diff", "notes/plan.md"]);
    assert!(d.contains("-two\n+2\n"), "{d}");
    assert!(d.contains("a/notes/plan.md"), "{d}");
    let d = srv.ok(&[
        "doc",
        "diff",
        "notes/plan.md",
        v2["version"].as_str().unwrap(),
        v1["version"].as_str().unwrap(),
    ]);
    assert!(d.contains("-2\n+two\n"), "{d}");
    // The first version diffs against nothing.
    let first = get(
        &srv,
        &format!(
            "/api/docs/diff?path=notes/plan.md&to={}",
            v1["version"].as_str().unwrap()
        ),
    );
    assert_eq!(first["from"], Value::Null);
    assert!(
        first["diff"].as_str().unwrap().contains("+one\n+two\n"),
        "{first}"
    );

    // ls shows current docs with their versions.
    put(&srv, "memory/a.md", "a\n", &[]);
    let ls = json(&srv.ok(&["doc", "list", "--json"]));
    let paths: Vec<&str> = ls
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["memory/a.md", "notes/plan.md"]);
    assert_eq!(ls[1]["version"], v2["version"]);
    let ls = json(&srv.ok(&["doc", "list", "notes", "--json"]));
    assert_eq!(ls.as_array().unwrap().len(), 1);

    // Missing docs and bad input.
    let out = srv.run(&["doc", "show", "nope.md"]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    let (status, _) = post(&srv, "/api/docs", json!({"path": "../x", "content": "x"}));
    assert_eq!(status, 400);

    // Reads need the token, like blobs.
    let r = ureq::get(&format!("{}/api/docs", srv.url)).call();
    assert!(matches!(r, Err(ureq::Error::Status(401, _))));
}

#[test]
fn a_skill_is_a_folder_of_docs() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let skill = dir.path().join("review");
    std::fs::create_dir_all(skill.join("references")).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nname: review\n---\nBody\n").unwrap();
    std::fs::write(skill.join("references/checks.md"), "- one\n").unwrap();
    std::fs::write(skill.join(".hidden"), "skip").unwrap();

    let w = json(&srv.ok(&[
        "doc",
        "set",
        "skills/review",
        skill.to_str().unwrap(),
        "--json",
    ]));
    assert_eq!(w["changed"], true);
    let got = json(&srv.ok(&["doc", "show", "skills/review", "--json"]));
    assert_eq!(got["kind"], "folder");
    assert_eq!(
        got["files"],
        json!([
            {"path": "SKILL.md", "content": "---\nname: review\n---\nBody\n"},
            {"path": "references/checks.md", "content": "- one\n"},
        ])
    );
    // One file of the folder reads as a doc.
    assert_eq!(
        srv.ok(&["doc", "show", "skills/review/references/checks.md"]),
        "- one\n"
    );

    // A folder write replaces the folder: removed files go away.
    std::fs::remove_file(skill.join("references/checks.md")).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nname: review\n---\nBody v2\n").unwrap();
    srv.ok(&["doc", "set", "skills/review", skill.to_str().unwrap()]);
    let out = dir.path().join("out");
    srv.ok(&["doc", "show", "skills/review", "-o", out.to_str().unwrap()]);
    assert_eq!(
        std::fs::read_to_string(out.join("SKILL.md")).unwrap(),
        "---\nname: review\n---\nBody v2\n"
    );
    assert!(!out.join("references").exists());
    let log = json(&srv.ok(&["doc", "log", "skills/review", "--json"]));
    assert_eq!(log.as_array().unwrap().len(), 2);
    let d = srv.ok(&["doc", "diff", "skills/review"]);
    assert!(d.contains("+Body v2") && d.contains("-- one"), "{d}");
}

#[test]
fn attach_and_detach_to_each_scope() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    put(&srv, "policy/delivery.md", "ship it\n", &[]);
    put(&srv, "skills/review/SKILL.md", "skill\n", &[]);

    let scopes = ["global", "label:infra", "owner:bot:ops", "repo:axe"];
    for s in scopes {
        let out = srv.ok(&["doc", "attach", "policy/delivery.md", s]);
        assert!(out.contains("attached"), "{out}");
    }
    srv.ok(&["doc", "attach", "skills/review", "label:infra"]);
    // Attaching twice changes nothing.
    assert!(srv
        .ok(&["doc", "attach", "skills/review", "label:infra"])
        .contains("unchanged"));

    for s in scopes {
        let v = json(&srv.ok(&["doc", "list", "--scope", s, "--json"]));
        let mut paths: Vec<&str> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["path"].as_str().unwrap())
            .collect();
        paths.sort();
        let want: &[&str] = if s == "label:infra" {
            &["policy/delivery.md", "skills/review"]
        } else {
            &["policy/delivery.md"]
        };
        assert_eq!(paths, want, "{s}");
        assert!(v.as_array().unwrap().iter().all(|a| a["exists"] == true));
    }
    // Other names of a kind are separate scopes.
    let v = json(&srv.ok(&["doc", "list", "--scope", "label:other", "--json"]));
    assert_eq!(v, json!([]));
    // Every attachment at once.
    let all = get(&srv, "/api/docs/attachments");
    assert_eq!(all.as_array().unwrap().len(), 5);

    for s in scopes {
        let out = srv.ok(&["doc", "detach", "policy/delivery.md", s]);
        assert!(out.contains("detached"), "{out}");
    }
    let v = json(&srv.ok(&["doc", "list", "--scope", "label:infra", "--json"]));
    assert_eq!(v[0]["path"], "skills/review");
    assert_eq!(v.as_array().unwrap().len(), 1);
    let v = json(&srv.ok(&["doc", "list", "--scope", "global", "--json"]));
    assert_eq!(v, json!([]));

    // Detaching what is not attached, attaching what does not exist, bad scopes.
    let out = srv.run(&["doc", "detach", "policy/delivery.md", "global"]);
    assert!(!out.status.success());
    let out = srv.run(&["doc", "attach", "nope.md", "global"]);
    assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    let (status, _) = post(
        &srv,
        "/api/docs/attach",
        json!({"path": "policy/delivery.md", "scope": "team:x"}),
    );
    assert_eq!(status, 400);
}

#[test]
fn rm_tombstones_a_doc_or_folder_and_refuses_attached_paths() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let v1 = put(&srv, "smoke/a.md", "a\n", &[]);
    put(&srv, "smoke/b.md", "b\n", &[]);
    put(&srv, "bundles/x/prompt.md", "p\n", &[]);
    put(&srv, "keep.md", "k\n", &[]);
    srv.ok(&["doc", "attach", "bundles/x/prompt.md", "owner:bot:x"]);

    // A file: gone from ls, kept in log, its old version readable.
    let out = srv.ok(&["doc", "rm", "smoke/a.md"]);
    assert!(out.contains("smoke/a.md removed (1 file)"), "{out}");
    let ls = json(&srv.ok(&["doc", "list", "--json"]));
    let paths: Vec<&str> = ls
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["bundles/x/prompt.md", "keep.md", "smoke/b.md"]);
    let log = json(&srv.ok(&["doc", "log", "smoke/a.md", "--json"]));
    assert_eq!(log.as_array().unwrap().len(), 2);
    assert_eq!(log[0]["message"], "remove smoke/a.md");
    assert_eq!(log[1]["version"], v1["version"]);
    let out = srv.run(&["doc", "show", "smoke/a.md"]);
    assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    let v = v1["version"].as_str().unwrap();
    assert_eq!(
        srv.ok(&["doc", "show", "smoke/a.md", "--version", v]),
        "a\n"
    );
    let (status, _) = delete(&srv, "/api/docs/smoke%2Fa.md", json!({}));
    assert_eq!(status, 404);

    // A folder by its prefix.
    let r = json(&srv.ok(&["doc", "rm", "smoke", "--json"]));
    assert_eq!(r["files"], json!(["smoke/b.md"]));
    assert_eq!(get(&srv, "/api/docs?prefix=smoke"), json!([]));

    // Attached: 409 and nothing removed, until --detach.
    let (status, e) = delete(&srv, "/api/docs/bundles", json!({}));
    assert_eq!(status, 409, "{e}");
    assert!(e["error"].as_str().unwrap().contains("owner:bot:x"), "{e}");
    let out = srv.run(&["doc", "rm", "bundles/x/prompt.md"]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("still attached"));
    assert_eq!(srv.ok(&["doc", "show", "bundles/x/prompt.md"]), "p\n");
    let out = srv.ok(&["doc", "rm", "bundles/x/prompt.md", "--detach"]);
    assert!(
        out.contains("detached bundles/x/prompt.md from owner:bot:x"),
        "{out}"
    );
    let v = json(&srv.ok(&["doc", "list", "--scope", "owner:bot:x", "--json"]));
    assert_eq!(v, json!([]));
    assert_eq!(get(&srv, "/api/docs/attachments"), json!([]));
    let ls = json(&srv.ok(&["doc", "list", "--json"]));
    assert_eq!(ls.as_array().unwrap().len(), 1);
    assert_eq!(ls[0]["path"], "keep.md");
}

#[test]
fn concurrent_writes_conflict_instead_of_losing_changes() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let v1 = put(&srv, "conduct.md", "v1\n", &[]);
    let base = v1["version"].as_str().unwrap().to_string();

    // Eight writers edit the same version at once: one wins, the rest get
    // 409 with the version they must merge with.
    let results: Vec<(u16, Value)> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let (srv, base) = (&srv, &base);
                s.spawn(move || {
                    post(
                        srv,
                        "/api/docs",
                        json!({"path": "conduct.md", "content": format!("writer {i}\n"), "base": base}),
                    )
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let won: Vec<_> = results.iter().filter(|(c, _)| *c == 201).collect();
    let lost: Vec<_> = results.iter().filter(|(c, _)| *c == 409).collect();
    assert_eq!((won.len(), lost.len()), (1, 7), "{results:?}");
    let winner = won[0].1["version"].as_str().unwrap();
    for (_, e) in &lost {
        assert!(e["error"].as_str().unwrap().contains(winner), "{e}");
    }

    // The CLI reports the conflict; --new refuses an existing doc.
    let out = srv
        .cli(&["doc", "set", "conduct.md", "--base", &base])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("conflict"));
    let out = srv
        .cli(&["doc", "set", "conduct.md", "--new"])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("conflict"));

    // Writes without a base all land, one version each, none lost.
    std::thread::scope(|s| {
        for i in 0..6 {
            let srv = &srv;
            s.spawn(move || {
                let (c, v) = post(
                    srv,
                    "/api/docs",
                    json!({"path": "conduct.md", "content": format!("free {i}\n")}),
                );
                assert_eq!(c, 201, "{v}");
            });
        }
    });
    let log = json(&srv.ok(&["doc", "log", "conduct.md", "--json"]));
    assert_eq!(log.as_array().unwrap().len(), 1 + 1 + 6);
}

#[test]
fn docs_survive_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    put(&srv, "a.md", "kept\n", &[]);
    srv.ok(&["doc", "attach", "a.md", "repo:axe"]);
    drop(srv);
    let srv = Server::start(dir.path());
    assert_eq!(srv.ok(&["doc", "show", "a.md"]), "kept\n");
    let v = json(&srv.ok(&["doc", "list", "--scope", "repo:axe", "--json"]));
    assert_eq!(v[0]["path"], "a.md");
    assert!(dir.path().join("docs.git/HEAD").is_file());
}

/// A doc's share link is its full page, `<portal>/d/<path>`:
/// `axe doc set` prints it under the version line, `axe doc show --link`
/// prints only it, and doc replies carry it as `url`. Without `[server]
/// domain` there is no link (task 2360, 3053).
#[test]
fn share_link_is_the_full_doc_page() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let page = "http://axe.test/d/notes/my_plan.md";

    let mut child = srv
        .cli(&["doc", "set", "notes/my_plan.md"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"hi\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let out = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 2, "{out}");
    assert!(lines[0].ends_with("  notes/my_plan.md  written"), "{out}");
    assert_eq!(lines[1], page);

    assert_eq!(
        srv.ok(&["doc", "show", "notes/my_plan.md", "--link"]),
        format!("{page}\n")
    );
    assert_eq!(srv.ok(&["doc", "show", "notes/my_plan.md"]), "hi\n");
    let v = json(&srv.ok(&["doc", "show", "notes/my_plan.md", "--json"]));
    assert_eq!(v["url"], page);
    assert_eq!(put(&srv, "notes/my_plan.md", "hi\n", &[])["url"], page);
    drop(srv);

    // No domain: no link, and --link says why.
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let w = put(&srv, "a.md", "x\n", &[]);
    assert!(w.get("url").is_none(), "{w}");
    let out = srv.run(&["doc", "show", "a.md", "--link"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("[server] domain"), "{err}");
}

/// The portal's Export (task 2853): `?download=1` on the doc read sends the
/// stored bytes, frontmatter and all, as a file named after the doc, to the
/// same readers as the JSON read (a read session, not anyone).
#[test]
fn export_downloads_the_stored_bytes_as_a_named_file() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let text = "---\ntitle: Egress gateway\ntags: [a, b]\n---\n\n# Plan\n\nnon-ascii: café\n";
    let v1 = put(&srv, "plans/egress-gateway.md", text, &[]);
    put(&srv, "plans/egress-gateway.md", "second\n", &[]);
    put(&srv, "plans/folder/a.md", "a\n", &[]);
    let url = |q: &str| format!("{}/api/docs/file?{q}", srv.url);
    let fetch = |u: &str, cookie: Option<&str>| {
        let mut r = ureq::get(u);
        if let Some(c) = cookie {
            r = r.set("Cookie", c);
        }
        match r.call() {
            Ok(r) => (r.status(), r),
            Err(ureq::Error::Status(c, r)) => (c, r),
            Err(e) => panic!("GET {u}: {e}"),
        }
    };
    let q = format!(
        "path=plans/egress-gateway.md&download=1&version={}",
        v1["version"].as_str().unwrap()
    );

    // No token, no session: refused like the JSON read.
    assert_eq!(fetch(&url(&q), None).0, 401);

    let set = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .header("set-cookie")
        .unwrap()
        .to_string();
    let cookie = set.split(';').next().unwrap().to_string();
    let (status, r) = fetch(&url(&q), Some(&cookie));
    assert_eq!(status, 200);
    assert_eq!(
        r.header("content-disposition"),
        Some("attachment; filename=\"egress-gateway.md\"; filename*=UTF-8''egress-gateway.md")
    );
    assert_eq!(
        r.header("content-type"),
        Some("text/markdown; charset=utf-8")
    );
    assert_eq!(r.header("content-security-policy"), Some("sandbox"));
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut r.into_reader(), &mut bytes).unwrap();
    assert_eq!(bytes, text.as_bytes());
    // The bytes `axe doc show` prints, at that version.
    assert_eq!(
        srv.ok(&[
            "doc",
            "show",
            "plans/egress-gateway.md",
            "--version",
            v1["version"].as_str().unwrap()
        ])
        .as_bytes(),
        &bytes[..]
    );

    // Without a version, the current one.
    let (_, r) = fetch(
        &url("path=plans/egress-gateway.md&download=1"),
        Some(&cookie),
    );
    assert_eq!(r.into_string().unwrap(), "second\n");
    // A folder has no single file; a missing doc is a 404.
    assert_eq!(
        fetch(&url("path=plans/folder&download=1"), Some(&cookie)).0,
        400
    );
    assert_eq!(
        fetch(&url("path=plans/nope.md&download=1"), Some(&cookie)).0,
        404
    );
    // Without the flag the read is the JSON it always was.
    let (_, r) = fetch(&url("path=plans/egress-gateway.md"), Some(&cookie));
    assert_eq!(json(&r.into_string().unwrap())["content"], "second\n");
}
