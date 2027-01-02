//! The owner's pins (`axe_core::pin`): the list a new server starts with,
//! its changes over the API and the CLI, changes made at the same time, who
//! may make them, and the event a connected app gets.
mod common;

use std::io::{BufRead, BufReader, Write};

use axe::{db, iam, pin};
use common::{Server, TOKEN};
use serde_json::{json, Value};

const PULSE: &str = "widget:axe.pulse";

fn call(srv: &Server, token: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(body);
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap()),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// `/api/pins/<item>`, the item as one path segment.
fn at(item: &str) -> String {
    format!("/api/pins/{}", axe_service::encode_segment(item))
}

fn pins(v: &Value) -> Vec<(String, String)> {
    let text = |p: &Value, k: &str| p[k].as_str().unwrap().to_string();
    v["pins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (text(p, "item"), text(p, "size")))
        .collect()
}

fn items(v: &Value) -> Vec<String> {
    pins(v).into_iter().map(|(item, _)| item).collect()
}

#[test]
fn the_list_starts_with_pulse_and_stays_empty_when_emptied() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let start = json!({"pins": [{"item": PULSE, "size": "wide"}]});
    assert_eq!(srv.get("/api/pins"), start);
    let (s, v) = call(&srv, TOKEN, "DELETE", &at(PULSE), json!({}));
    assert_eq!((s, v), (200, json!({"pins": []})));
    let path = srv.db.clone();
    drop(srv);
    // Neither a restart nor the next upgrade brings it back.
    let c = db::open(&path).unwrap();
    assert_eq!(pin::list(&c).unwrap().pins, []);
    c.pragma_update(None, "user_version", db::SCHEMA_VERSION - 1)
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(pin::list(&c).unwrap().pins, []);
}

#[test]
fn a_change_answers_the_whole_list() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let post = |body| call(&srv, TOKEN, "POST", "/api/pins", body);
    let patch = |item: &str, body| call(&srv, TOKEN, "PATCH", &at(item), body);

    // Small and last, unless it says otherwise.
    let (s, v) = post(json!({"item": "widget:sales"}));
    assert_eq!(s, 201, "{v}");
    assert_eq!(pins(&v)[1], ("widget:sales".into(), "small".into()));
    let (s, v) = post(json!({"item": "doc:notes/plan.md", "size": "large", "before": PULSE}));
    assert_eq!(s, 201, "{v}");
    assert_eq!(items(&v), ["doc:notes/plan.md", PULSE, "widget:sales"]);
    assert_eq!(pins(&v)[0].1, "large");

    let (s, v) = patch("widget:sales", json!({"size": "2x1"}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(pins(&v)[2].1, "2x1");
    let (s, v) = patch("widget:sales", json!({"size": "2x2"}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(pins(&v)[2].1, "2x2");
    let (s, v) = patch("widget:sales", json!({"size": "wide"}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(items(&v), ["doc:notes/plan.md", PULSE, "widget:sales"]);
    assert_eq!(pins(&v)[2].1, "wide");
    // A move keeps the size, `null` is the end, and both go in one change.
    let (_, v) = patch("widget:sales", json!({"before": "doc:notes/plan.md"}));
    assert_eq!(items(&v), ["widget:sales", "doc:notes/plan.md", PULSE]);
    assert_eq!(pins(&v)[0].1, "wide");
    let (_, v) = patch("widget:sales", json!({"before": null, "size": "small"}));
    assert_eq!(items(&v), ["doc:notes/plan.md", PULSE, "widget:sales"]);
    assert_eq!(pins(&v)[2].1, "small");
    let (s, same) = patch(PULSE, json!({"before": PULSE}));
    assert_eq!((s, &same), (200, &v));
    assert_eq!(srv.get("/api/pins"), v);

    let (s, v) = call(&srv, TOKEN, "DELETE", &at("doc:notes/plan.md"), json!({}));
    assert_eq!(s, 200, "{v}");
    assert_eq!(items(&v), [PULSE, "widget:sales"]);
}

#[test]
fn a_change_the_list_does_not_allow_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    for (method, path, body, status) in [
        ("POST", "/api/pins".to_string(), json!({}), 400),
        ("POST", "/api/pins".into(), json!({"item": "pulse"}), 400),
        ("POST", "/api/pins".into(), json!({"item": "task:12"}), 400),
        ("POST", "/api/pins".into(), json!({"item": "doc:../x"}), 400),
        (
            "POST",
            "/api/pins".into(),
            json!({"item": "widget:a", "size": "huge"}),
            400,
        ),
        // A double, also under another spelling.
        ("POST", "/api/pins".into(), json!({"item": PULSE}), 409),
        (
            "POST",
            "/api/pins".into(),
            json!({"item": "Widget:axe.pulse"}),
            409,
        ),
        (
            "POST",
            "/api/pins".into(),
            json!({"item": "widget:a", "before": "widget:gone"}),
            409,
        ),
        ("PATCH", at(PULSE), json!({}), 400),
        ("PATCH", at(PULSE), json!({"size": "huge"}), 400),
        ("PATCH", at(PULSE), json!({"before": "widget:gone"}), 409),
        ("PATCH", at("widget:gone"), json!({"size": "wide"}), 404),
        ("DELETE", at("widget:gone"), json!({}), 404),
        ("DELETE", at("nonsense"), json!({}), 400),
    ] {
        let (s, v) = call(&srv, TOKEN, method, &path, body.clone());
        assert_eq!(s, status, "{method} {path} {body}: {v}");
    }
    assert_eq!(items(&srv.get("/api/pins")), [PULSE]);

    for i in 1..pin::MAX {
        let (s, v) = call(
            &srv,
            TOKEN,
            "POST",
            "/api/pins",
            json!({"item": format!("widget:w{i}")}),
        );
        assert_eq!(s, 201, "{v}");
    }
    let one_more = json!({"item": "widget:one-more"});
    let (s, v) = call(&srv, TOKEN, "POST", "/api/pins", one_more);
    assert_eq!(s, 409, "{v}");
    assert_eq!(items(&srv.get("/api/pins")).len(), pin::MAX);
}

/// Several devices at once: every pin stays, none is there twice, and one of
/// those who pin the same thing is told that it is pinned already.
#[test]
fn changes_at_the_same_time_all_count() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let done: Vec<(u16, u16)> = std::thread::scope(|s| {
        let devices: Vec<_> = (0..8)
            .map(|d| {
                let srv = &srv;
                s.spawn(move || {
                    let own = format!("widget:own{d}");
                    let (added, _) = call(srv, TOKEN, "POST", "/api/pins", json!({"item": own}));
                    let (same, _) = call(
                        srv,
                        TOKEN,
                        "POST",
                        "/api/pins",
                        json!({"item": "doc:same.md"}),
                    );
                    let (moved, v) = call(srv, TOKEN, "PATCH", &at(&own), json!({"before": PULSE}));
                    assert_eq!(moved, 200, "{v}");
                    (added, same)
                })
            })
            .collect();
        devices.into_iter().map(|d| d.join().unwrap()).collect()
    });
    assert!(done.iter().all(|(own, _)| *own == 201), "{done:?}");
    let same: Vec<u16> = done.iter().map(|(_, same)| *same).collect();
    assert_eq!(same.iter().filter(|s| **s == 201).count(), 1, "{same:?}");
    assert_eq!(same.iter().filter(|s| **s == 409).count(), 7, "{same:?}");

    let mut got = items(&srv.get("/api/pins"));
    assert_eq!(got.len(), 10, "{got:?}");
    // Each device moved its own before Pulse; the shared one was not moved.
    assert_eq!(got[8..], [PULSE, "doc:same.md"]);
    got.sort();
    got.dedup();
    assert_eq!(got.len(), 10);
}

/// Two processes on one database, as the server's lock on its own writer does
/// not cover them: the write lock is taken before the list is read.
#[test]
fn a_second_connection_loses_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pins.db");
    drop(db::open(&path).unwrap());
    std::thread::scope(|s| {
        for d in 0..4 {
            let path = &path;
            s.spawn(move || {
                let mut c = db::open(path).unwrap();
                for i in 0..10 {
                    let item = format!("widget:d{d}-{i}");
                    pin::add(&mut c, &item, pin::Size::Small, &pin::Place::Last).unwrap();
                }
            });
        }
    });
    let list = pin::list(&db::open(&path).unwrap()).unwrap();
    assert_eq!(list.pins.len(), 41);
}

#[test]
fn bots_and_task_runs_read_the_list_and_change_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let before = srv.get("/api/pins");
    for who in ["bot:reader", iam::AGENT] {
        let key = common::key_for(&srv.db, who);
        assert_eq!(
            call(&srv, &key, "GET", "/api/pins", Value::Null),
            (200, before.clone())
        );
        for (method, path, body) in [
            ("POST", "/api/pins".to_string(), json!({"item": "widget:a"})),
            ("PATCH", at(PULSE), json!({"size": "small"})),
            ("DELETE", at(PULSE), json!({})),
        ] {
            let (s, v) = call(&srv, &key, method, &path, body);
            assert_eq!(s, 403, "{who} {method}: {v}");
            assert_eq!(v["missing_perm"], "pin.rw", "{who} {method}: {v}");
        }
        let out = srv.run_as(who, &["pin", "rm", PULSE]);
        assert!(!out.status.success(), "{who}: {out:?}");
    }
    assert_eq!(srv.get("/api/pins"), before);
}

/// A connected app hears of a change on the stream it already follows, and
/// only that the pins changed; a refused change says nothing.
#[test]
fn a_change_reaches_the_change_stream() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let host = srv.url.trim_start_matches("http://");
    let mut stream = std::net::TcpStream::connect(host).unwrap();
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(20)))
        .unwrap();
    write!(
        stream,
        "GET /api/stream HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
    )
    .unwrap();
    let mut lines = BufReader::new(stream).lines();
    let mut topics = || loop {
        let line = lines.next().unwrap().unwrap();
        if let Some(data) = line.strip_prefix("data: ") {
            return serde_json::from_str::<Value>(data).unwrap()["topics"].clone();
        }
    };
    assert_eq!(topics(), json!([]));
    let (s, _) = call(&srv, TOKEN, "POST", "/api/pins", json!({"item": PULSE}));
    assert_eq!(s, 409);
    for (method, path, body) in [
        ("POST", "/api/pins".to_string(), json!({"item": "widget:a"})),
        ("PATCH", at("widget:a"), json!({"size": "wide"})),
        ("DELETE", at("widget:a"), json!({})),
    ] {
        let (s, v) = call(&srv, TOKEN, method, &path, body);
        assert!(s < 300, "{method}: {v}");
        // Other changes may come between, never one that names no topic.
        while topics() != json!(["pins"]) {}
    }
}

#[test]
fn the_cli_changes_the_same_list() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    assert_eq!(srv.ok(&["pin", "list"]), "widget:axe.pulse\twide\n");
    srv.ok(&["pin", "add", "doc:notes/plan.md"]);
    srv.ok(&[
        "pin",
        "add",
        "widget:sales",
        "--size",
        "wide",
        "--before",
        PULSE,
    ]);
    assert_eq!(
        srv.ok(&["pin", "set", PULSE, "--size", "large", "--last"]),
        "widget:sales\twide\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\tlarge\n"
    );
    // Grid labels (1x1, 2x1, 2x2, 3x1, 3x2) map to canonical DB values.
    assert_eq!(
        srv.ok(&["pin", "set", PULSE, "--size", "2x2"]),
        "widget:sales\twide\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\t2x2\n"
    );
    assert_eq!(
        srv.ok(&["pin", "set", "widget:sales", "--size", "2x1"]),
        "widget:sales\t2x1\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\t2x2\n"
    );
    assert_eq!(
        srv.ok(&["pin", "set", "widget:sales", "--size", "3x1"]),
        "widget:sales\twide\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\t2x2\n"
    );
    assert_eq!(
        srv.ok(&["pin", "set", PULSE, "--size", "3x2"]),
        "widget:sales\twide\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\tlarge\n"
    );
    assert_eq!(
        srv.ok(&["pin", "set", "doc:notes/plan.md", "--size", "1x1"]),
        "widget:sales\twide\ndoc:notes/plan.md\tsmall\nwidget:axe.pulse\tlarge\n"
    );
    srv.ok(&["pin", "set", PULSE, "--before", "doc:notes/plan.md"]);
    let shown: Value = serde_json::from_str(&srv.ok(&["pin", "list", "--json"])).unwrap();
    assert_eq!(shown, srv.get("/api/pins"));
    assert_eq!(items(&shown), ["widget:sales", PULSE, "doc:notes/plan.md"]);
    for bad in [
        &["pin", "set", PULSE] as &[&str],
        &["pin", "set", PULSE, "--last", "--before", "widget:sales"],
        &["pin", "add", "widget:a", "--size", "huge"],
        &["pin", "add", PULSE],
    ] {
        assert!(!srv.run(bad).status.success(), "{bad:?}");
    }
    for item in ["widget:sales", PULSE, "doc:notes/plan.md"] {
        srv.ok(&["pin", "rm", item]);
    }
    assert!(srv.ok(&["pin", "list"]).starts_with("nothing pinned"));
}
