//! Remote control through the server's relay: a fake client connects the
//! chat WebSocket with `?rc=1`, registers with `rc_hello` and answers the
//! `rc_req` frames the server relays from `axe rc`; the server lists it,
//! relays each call with the verified caller and fails fast when it is gone.
mod common;

use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

type Ws = tungstenite::WebSocket<TcpStream>;

/// Opens `GET /api/chat/ws?<query>` with `bearer`: the socket, or the
/// refusal's status.
fn socket(srv: &Server, query: &str, bearer: &str) -> Result<Ws, u16> {
    use tungstenite::client::IntoClientRequest;
    let host = srv.url.trim_start_matches("http://");
    let s = TcpStream::connect(host).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let mut req = format!("ws://{host}/api/chat/ws?{query}")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {bearer}").parse().unwrap());
    match tungstenite::client(req, s) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            Err(r.status().as_u16())
        }
        Err(e) => panic!("{e}"),
    }
}

fn frame(ws: &mut Ws) -> Value {
    loop {
        let m = ws.read().unwrap();
        if m.is_text() {
            return serde_json::from_str(m.to_text().unwrap()).unwrap();
        }
    }
}

/// What the fake client saw: each request's verb, path and actor.
type Seen = Arc<Mutex<Vec<Value>>>;

/// A fake Desktop: one path, `companion.form`, validated like the real
/// client does, and one action. Answers until the socket closes.
fn fake_client(
    srv: &Server,
    id: &str,
    name: &str,
) -> (Seen, std::thread::JoinHandle<()>, TcpStream) {
    let mut ws = socket(srv, "rc=1", TOKEN).unwrap();
    let hello = frame(&mut ws);
    assert_eq!(hello["type"], "hello");
    assert!(
        hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("rc")),
        "{hello}"
    );
    ws.send(tungstenite::Message::text(
        json!({"type": "rc_hello", "client_id": id, "name": name, "rc": 1, "app_version": "0.0.0-test"})
            .to_string(),
    ))
    .unwrap();
    let raw = ws.get_ref().try_clone().unwrap();
    let seen: Seen = Arc::default();
    let log = Arc::clone(&seen);
    let t = std::thread::spawn(move || {
        let mut form = "card".to_string();
        loop {
            let m = match ws.read() {
                Ok(m) => m,
                Err(_) => return,
            };
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            if q["type"] != "rc_req" {
                continue;
            }
            log.lock().unwrap().push(q.clone());
            let res = match q["verb"].as_str().unwrap() {
                "show" => json!({"ok": true, "body": {
                    "schema_rev": "r1",
                    "manifest": [
                        {"name": "companion.form", "kind": "write", "scope": "view",
                         "summary": "the companion's form",
                         "schema": {"enum": ["pill", "card", "focus", "side"]}},
                        {"name": "search.open", "action": true, "kind": "write", "scope": "view",
                         "summary": "open search", "schema": {"type": "object"}}
                    ],
                    "state": {"companion.form": form}}}),
                "set" => match q["body"]["companion.form"].as_str() {
                    Some(f @ ("pill" | "card" | "focus" | "side")) => {
                        form = f.to_string();
                        json!({"ok": true, "body": {"state": {"companion.form": form}}})
                    }
                    _ => json!({"ok": false, "error": {"status": 400, "code": "rc_invalid",
                        "message": "companion.form: must be one of pill, card, focus, side"}}),
                },
                "do" => json!({"ok": true, "body": {}}),
                v => panic!("verb {v}"),
            };
            let mut res = res;
            res["type"] = json!("rc_res");
            res["rid"] = q["rid"].clone();
            if ws
                .send(tungstenite::Message::text(res.to_string()))
                .is_err()
            {
                return;
            }
        }
    });
    (seen, t, raw)
}

/// Waits until `axe rc list` names `name` (the hello is registered on
/// the server's side of the socket, after the client sent it).
fn wait_listed(srv: &Server, name: &str) -> String {
    let start = Instant::now();
    loop {
        let out = srv.ok(&["rc", "list"]);
        if out.contains(name) {
            return out;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "not listed: {out}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn axe_rc_lists_the_client_relays_each_call_and_fails_fast_once_it_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    // Nobody connected: an immediate rc_offline, not a wait or a retry.
    let t = Instant::now();
    let out = srv.run(&["rc", "show"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("rc_offline"), "{err}");
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    assert!(srv.ok(&["rc", "list"]).contains("no rc clients connected"));

    let (seen, client, raw) = fake_client(&srv, "c-1", "test-mac");
    let listed = wait_listed(&srv, "test-mac");
    assert!(
        listed.contains("c-1") && listed.contains("axe_desktop_app"),
        "{listed}"
    );
    let v: Value = serde_json::from_str(&srv.ok(&["rc", "list", "--json"])).unwrap();
    assert_eq!(v["clients"][0]["client_id"], "c-1");

    // show: the client's own manifest and state, rendered.
    let shown = srv.ok(&["rc", "show"]);
    assert!(shown.contains("path companion.form = \"card\""), "{shown}");
    assert!(shown.contains("pill|card|focus|side"), "{shown}");
    assert!(shown.contains("action search.open"), "{shown}");
    // set: applied by the client, named by name or by id.
    let set = srv.ok(&["rc", "set", "companion.form=side", "--client", "test-mac"]);
    assert_eq!(set.trim(), "companion.form = \"side\"");
    let v: Value =
        serde_json::from_str(&srv.ok(&["rc", "show", "--json", "--client", "c-1"])).unwrap();
    assert_eq!(v["state"]["companion.form"], "side");
    // The client validates: its error comes back as a 4xx with its code.
    let out = srv.run(&["rc", "set", "companion.form=sideways"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("rc_invalid: companion.form"), "{err}");
    assert!(srv
        .ok(&["rc", "do", "search.open"])
        .contains("search.open: done"));
    // A name that is not connected.
    let out = srv.run(&["rc", "show", "--client", "other"]);
    assert!(String::from_utf8_lossy(&out.stderr).contains("rc_offline"));

    // Each request carried the verified caller and the body as given.
    {
        let seen = seen.lock().unwrap();
        let set = seen.iter().find(|q| q["verb"] == "set").unwrap();
        assert_eq!(set["body"], json!({"companion.form": "side"}));
        assert_eq!(set["actor"]["kind"], "owner");
        assert_eq!(set["actor"]["principal"], "owner");
        let act = seen.iter().find(|q| q["verb"] == "do").unwrap();
        assert_eq!(
            (act["path"].as_str(), &act["body"]),
            (Some("search.open"), &json!({}))
        );
    }

    // A bot's call reaches the client as the bot's (the client decides).
    common::seed_bot(&srv.db, "fixture");
    srv.ok_as("bot:fixture", &["rc", "show"]);
    let last = seen.lock().unwrap().last().cloned().unwrap();
    assert_eq!(last["actor"]["kind"], "bot");
    assert_eq!(last["actor"]["principal"], "bot:fixture");

    // The client goes away: off the list at once, and calls fail fast.
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();
    let start = Instant::now();
    while srv.ok(&["rc", "list"]).contains("test-mac") {
        assert!(start.elapsed() < Duration::from_secs(10), "still listed");
        std::thread::sleep(Duration::from_millis(50));
    }
    let t = Instant::now();
    let out = srv.run(&["rc", "set", "companion.form=card"]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("rc_offline"));
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
}

#[test]
fn two_clients_need_a_name_and_a_silent_one_times_out() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_a, _ta, _ra) = fake_client(&srv, "c-a", "mac-a");
    // A client that registers and never answers.
    let mut silent = socket(&srv, "rc=1", TOKEN).unwrap();
    frame(&mut silent);
    silent
        .send(tungstenite::Message::text(
            json!({"type": "rc_hello", "client_id": "c-b", "name": "mac-b", "rc": 1}).to_string(),
        ))
        .unwrap();
    wait_listed(&srv, "mac-a");
    wait_listed(&srv, "mac-b");
    let out = srv.run(&["rc", "show"]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains("rc_ambiguous") && err.contains("mac-a") && err.contains("mac-b"),
        "{err}"
    );
    assert!(srv
        .ok(&["rc", "show", "--client", "mac-a"])
        .contains("companion.form"));
    let t = Instant::now();
    let out = srv.run(&["rc", "show", "--client", "c-b", "--timeout", "0.3"]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("rc_timeout"), "{err}");
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
}

#[test]
fn only_the_owner_connects_a_client_and_perms_gate_the_calls() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "fixture");
    let bot = common::key_for(&srv.db, "bot:fixture");
    assert_eq!(socket(&srv, "rc=1", &bot).err(), Some(403));
    assert_eq!(socket(&srv, "topic=changes&rc=1", TOKEN).err(), Some(400));
    // A bot holds rc.read and rc.drive by its role; a node's key holds
    // neither.
    let node = srv.node_key();
    let r = ureq::get(&format!("{}/api/rc/clients", srv.url))
        .set("Authorization", &format!("Bearer {node}"))
        .call();
    match r {
        Err(ureq::Error::Status(403, resp)) => {
            let v: Value = resp.into_json().unwrap();
            assert_eq!(v["missing_perm"], "rc.read", "{v}");
        }
        other => panic!("{other:?}"),
    }
    let r = ureq::get(&format!("{}/api/rc/clients", srv.url))
        .set("Authorization", &format!("Bearer {bot}"))
        .call()
        .unwrap();
    assert_eq!(r.into_json::<Value>().unwrap(), json!({"clients": []}));
    // Node key also lacks rc.read on the watch stream endpoint.
    let r = ureq::get(&format!("{}/api/rc/clients/-/watch", srv.url))
        .set("Authorization", &format!("Bearer {node}"))
        .call();
    match r {
        Err(ureq::Error::Status(403, resp)) => {
            let v: Value = resp.into_json().unwrap();
            assert_eq!(v["missing_perm"], "rc.read", "{v}");
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn axe_rc_watch_streams_snapshot_patches_unwatch_offline_and_denies_bots() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "fixture");

    // Offline before connect: fails fast with rc_offline.
    let out = srv.run(&["rc", "watch"]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("rc_offline"),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    // Fake Desktop that supports rc_watch, rc_unwatch, and rc_event.
    let mut ws = socket(&srv, "rc=1", TOKEN).unwrap();
    let _hello = frame(&mut ws);
    ws.send(tungstenite::Message::text(
        json!({"type": "rc_hello", "client_id": "w-1", "name": "watch-mac", "rc": 1, "app_version": "0.1.0"})
            .to_string(),
    ))
    .unwrap();
    wait_listed(&srv, "watch-mac");

    let raw = ws.get_ref().try_clone().unwrap();
    let unwatched: Arc<Mutex<Vec<u64>>> = Arc::default();
    let unwatched_c = Arc::clone(&unwatched);
    let watched_paths: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
    let watched_paths_c = Arc::clone(&watched_paths);

    // Channel to push simulated state changes to active watchers from the test.
    let (push_tx, push_rx) = std::sync::mpsc::channel::<Value>();
    ws.get_ref()
        .set_read_timeout(Some(Duration::from_millis(50)))
        .unwrap();
    let client_thread = std::thread::spawn(move || {
        let mut active: Vec<u64> = Vec::new();
        let mut rev: u64 = 0;
        let mut flood: Option<(u64, u64)> = None;
        let flood_pad = "x".repeat(32 * 1024);
        loop {
            while let Ok(patch) = push_rx.try_recv() {
                if patch["__flood"].as_bool() == Some(true) {
                    if let Some(&sid) = active.last() {
                        flood = Some((sid, 0));
                        let _ = ws
                            .get_ref()
                            .set_read_timeout(Some(Duration::from_millis(1)));
                    }
                    continue;
                }
                rev += 1;
                for &sid in &active {
                    let ev = json!({"type": "rc_event", "sid": sid, "body": {"type": "patch", "rev": rev, "patch": patch}});
                    if ws.send(tungstenite::Message::text(ev.to_string())).is_err() {
                        return;
                    }
                }
            }
            if let Some((sid, ref mut sent)) = flood {
                // Keep sending sizable events in batches until the server saturates the
                // unconsumed TCP socket buffer, fills WATCH_BUFFER, and sends rc_unwatch.
                for _ in 0..16 {
                    if *sent >= 2048 {
                        flood = None;
                        let _ = ws
                            .get_ref()
                            .set_read_timeout(Some(Duration::from_millis(50)));
                        break;
                    }
                    let i = *sent;
                    *sent += 1;
                    let ev = json!({"type": "rc_event", "sid": sid, "body": {"type": "patch", "rev": i + 100, "patch": {"companion.width": 320 + i, "pad": flood_pad}}});
                    if ws.send(tungstenite::Message::text(ev.to_string())).is_err() {
                        return;
                    }
                }
            }
            match ws.read() {
                Ok(m) if m.is_text() => {
                    let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
                    match q["type"].as_str() {
                        Some("rc_watch") => {
                            let sid = q["sid"].as_u64().unwrap();
                            if q["actor"]["kind"].as_str() != Some("owner") {
                                let err = json!({"type": "rc_event", "sid": sid, "body": {
                                    "type": "error",
                                    "error": {"status": 403, "code": "rc_denied", "message": "owner only"}
                                }});
                                let _ = ws.send(tungstenite::Message::text(err.to_string()));
                                continue;
                            }
                            let paths: Vec<String> = q["paths"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect();
                            watched_paths_c.lock().unwrap().push(paths);
                            active.push(sid);
                            let snap = json!({"type": "rc_event", "sid": sid, "body": {
                                "type": "snapshot",
                                "rev": rev,
                                "state": {"companion.form": "card"}
                            }});
                            let _ = ws.send(tungstenite::Message::text(snap.to_string()));
                        }
                        Some("rc_unwatch") => {
                            let sid = q["sid"].as_u64().unwrap();
                            active.retain(|&s| s != sid);
                            if flood.is_some_and(|(fsid, _)| fsid == sid) {
                                flood = None;
                                let _ = ws
                                    .get_ref()
                                    .set_read_timeout(Some(Duration::from_millis(50)));
                            }
                            unwatched_c.lock().unwrap().push(sid);
                        }
                        _ => {}
                    }
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(_) => return,
            }
        }
    });

    // Bot credential is denied by Desktop before receiving any state.
    let bot_key = common::key_for(&srv.db, "bot:fixture");
    let bot_out = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "watch", "--json"])
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", &bot_key)
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(!bot_out.status.success());
    let bot_err = String::from_utf8_lossy(&bot_out.stderr);
    assert!(bot_err.contains("rc_denied"), "{bot_err}");
    assert!(bot_out.stdout.is_empty());

    // Start CLI `axe rc watch companion.form --json`, verify snapshot + patch + cancellation unwatch.
    let mut child = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "watch", "companion.form", "--json"])
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", TOKEN)
        .env("AXE_RETRY_SECS", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let snap: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(snap["type"], "snapshot");
    assert_eq!(snap["state"]["companion.form"], "card");
    assert_eq!(watched_paths.lock().unwrap()[0], vec!["companion.form"]);

    push_tx.send(json!({"companion.form": "side"})).unwrap();
    line.clear();
    reader.read_line(&mut line).unwrap();
    let patch: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(patch["type"], "patch");
    assert_eq!(patch["patch"]["companion.form"], "side");

    // Killing CLI closes the SSE connection and sends rc_unwatch to Desktop.
    child.kill().unwrap();
    let _ = child.wait();
    let start = Instant::now();
    while unwatched.lock().unwrap().is_empty() {
        assert!(start.elapsed() < Duration::from_secs(5), "no rc_unwatch");
        std::thread::sleep(Duration::from_millis(25));
    }

    // Slow consumer on a raw TCP SSE socket: never read while Desktop floods enough
    // data to fill the loopback TCP socket buffers + WATCH_BUFFER -> rc_unwatch + rc_slow.
    let host = srv.url.trim_start_matches("http://");
    let mut slow = TcpStream::connect(host).unwrap();
    slow.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    write!(
        slow,
        "GET /api/rc/clients/watch-mac/watch HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {TOKEN}\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    // Wait until server registers the slow watch.
    let before_unwatch = unwatched.lock().unwrap().len();
    let start = Instant::now();
    while watched_paths.lock().unwrap().len() < 2 {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(25));
    }
    push_tx.send(json!({"__flood": true})).unwrap();
    let start = Instant::now();
    while unwatched.lock().unwrap().len() <= before_unwatch {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "slow consumer was not evicted with rc_unwatch"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    // Draining the evicted slow socket yields the terminal `rc_slow` error frame.
    let mut slow_reader = BufReader::new(slow);
    let mut saw_rc_slow = false;
    loop {
        line.clear();
        let n = slow_reader.read_line(&mut line).unwrap();
        if n == 0 {
            break;
        }
        if let Some(payload) = line.strip_prefix("data: ") {
            if let Ok(v) = serde_json::from_str::<Value>(payload.trim()) {
                if v["type"] == "error" && v["code"] == "rc_slow" {
                    saw_rc_slow = true;
                    break;
                }
            }
        }
    }
    assert!(
        saw_rc_slow,
        "evicted slow consumer did not receive terminal rc_slow event"
    );
    drop(slow_reader);

    // Start a second CLI watch, then disconnect Desktop -> terminal `offline` event.
    let mut child2 = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "watch", "--json", "--client", "w-1"])
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", TOKEN)
        .env("AXE_RETRY_SECS", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut reader2 = BufReader::new(child2.stdout.take().unwrap());
    line.clear();
    reader2.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "snapshot"
    );

    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client_thread.join().unwrap();

    line.clear();
    reader2.read_line(&mut line).unwrap();
    let off: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(off["type"], "offline");
    assert_eq!(off["code"], "rc_offline");
    let status = child2.wait().unwrap();
    assert!(status.success(), "{status}");
}

#[test]
fn rc_end_spoofed_actor_rejection_old_client_fail_closed_and_structured_errors() {
    use std::process::Command;

    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "cos");

    // 1. Old client (omits `enabled` in rc_hello) fails closed: `enabled: false`.
    let mut old_ws = socket(&srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut old_ws);
    let _ = frame(&mut old_ws);
    old_ws
        .send(tungstenite::Message::text(
            json!({"type": "rc_hello", "client_id": "old-1", "name": "old-mac", "rc": 1})
                .to_string(),
        ))
        .unwrap();
    wait_listed(&srv, "old-mac");
    let list: Value = ureq::get(&format!("{}/api/rc/clients", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(list["clients"][0]["enabled"], false);
    drop(old_ws);

    // 2. New client registers with `enabled: true` and answers rc_req with echo of actor/if_rev/reason.
    let mut ws = socket(&srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut ws);
    let _ = frame(&mut ws);
    ws.send(tungstenite::Message::text(
        json!({"type": "rc_hello", "client_id": "c-p3", "name": "p3-mac", "rc": 1, "enabled": true})
            .to_string(),
    ))
    .unwrap();
    let raw = ws.get_ref().try_clone().unwrap();
    let responder = std::thread::spawn(move || {
        while let Ok(m) = ws.read() {
            if !m.is_text() {
                continue;
            }
            let v: Value = serde_json::from_str(m.to_text().unwrap()).unwrap_or_default();
            if v["type"] != "rc_req" {
                continue;
            }
            let rid = v["rid"].as_u64().unwrap();
            let reply = match v["verb"].as_str() {
                Some("end") => {
                    json!({"type": "rc_res", "rid": rid, "ok": true, "body": {"ended": true, "reason": "ended"}})
                }
                Some("set") if v["if_rev"].as_u64() == Some(0) => json!({
                    "type": "rc_res",
                    "rid": rid,
                    "ok": false,
                    "error": {"status": 409, "code": "rc_conflict", "message": "stale rev", "hint": "run show", "rev": 5}
                }),
                _ => json!({
                    "type": "rc_res",
                    "rid": rid,
                    "ok": true,
                    "body": {"echo_actor": v["actor"], "reason": v["reason"]}
                }),
            };
            if ws
                .send(tungstenite::Message::text(reply.to_string()))
                .is_err()
            {
                return;
            }
        }
    });

    wait_listed(&srv, "p3-mac");
    let list: Value = ureq::get(&format!("{}/api/rc/clients", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert!(
        list["clients"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["client_id"] == "c-p3" && c["enabled"] == true),
        "{list}"
    );

    // Register a test node and claim a real bot run via the server, verifying rc_clients injection!
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"protocol":axe::version::PROTOCOL,"id": "test-node", "generation": ""}))
        .unwrap()
        .into_json()
        .unwrap();
    let gen = reg["generation"].as_str().unwrap();
    srv.ok(&[
        "bot",
        "wake",
        "cos",
        "--at",
        "2020-01-01T00:00:00Z",
        "--note",
        "check window",
    ]);
    let claim_resp: Value = ureq::post(&format!("{}/api/dispatcher/operation", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({
            "op": "bot_claim",
            "operation_id": "claim-p3-1",
            "dispatcher": "test-node",
            "generation": gen,
            "body": common::dispatched_at(&srv.db, "test-node", "bot_claim", json!({"bot": "cos", "claim": "c-1"})),
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let bot_run_id = claim_resp["run"].as_i64().unwrap();
    assert_eq!(
        claim_resp["rc_clients"],
        json!([{"client_id": "c-p3", "name": "p3-mac"}])
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let mut conn = axe::db::open(&srv.db).unwrap();
    let bot_tok = axe::iam::mint_run(&conn, bot_run_id, None, now).unwrap();

    // Mint a real task run token.
    srv.ok(&[
        "task", "add", "--title", "t", "--detail", "d", "--owner", "bot:cos",
    ]);
    let human = axe::db::Actor::new("human");
    let (task_id, task_run_id) = match axe::db::claim(&mut conn, &human, "test-node", None).unwrap()
    {
        axe::db::Claim::Claimed(t) => {
            let run = axe::db::insert_run(
                &conn,
                &axe::db::NewRun {
                    task_id: t.id,
                    agent: "fake",
                    mode: "fresh",
                    session_id: None,
                    claim: "c-t1",
                    log_path: "",
                },
            )
            .unwrap();
            (t.id, run)
        }
        other => panic!("expected claimed task, got {other:?}"),
    };
    let task_tok = axe::iam::mint_run(&conn, task_run_id, Some(task_id), now).unwrap();

    // Spoofed actor in request body is ignored; server attaches verified bot:cos + run id.
    let body: Value = ureq::patch(&format!("{}/api/rc/clients/c-p3/state", srv.url))
        .set("Authorization", &format!("Bearer {bot_tok}"))
        .send_json(json!({
            "state": {"companion.form": "side"},
            "actor": {"principal": "owner", "kind": "owner", "run": null},
            "reason": "dock chat"
        }))
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(
        body["echo_actor"],
        json!({"principal": "bot:cos", "kind": "bot", "run": bot_run_id})
    );
    assert_eq!(body["reason"], "dock chat");

    // Task run token gets verified kind="task" (never spoofable as owner or bot).
    let body: Value = ureq::get(&format!("{}/api/rc/clients/c-p3", srv.url))
        .set("Authorization", &format!("Bearer {task_tok}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(
        body["echo_actor"],
        json!({"principal": "agent", "kind": "task", "run": task_run_id})
    );

    // Optimistic conflict forwards structured `rev` field.
    let conflict = ureq::patch(&format!("{}/api/rc/clients/c-p3/state", srv.url))
        .set("Authorization", &format!("Bearer {bot_tok}"))
        .send_json(json!({"state": {"companion.form": "pill"}, "if_rev": 0}));
    match conflict {
        Err(ureq::Error::Status(409, resp)) => {
            let v: Value = resp.into_json().unwrap();
            assert_eq!(v["code"], "rc_conflict");
            assert_eq!(v["rev"], 5);
        }
        other => panic!("expected 409 rc_conflict, got {other:?}"),
    }

    // `axe rc end` relays verb="end" with verified bot run identity.
    let out = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "end", "--client", "c-p3", "--json"])
        .env("AXE_ACTOR", "bot:cos")
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", &bot_tok)
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ended: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(ended, json!({"ended": true, "reason": "ended"}));

    let _ = raw.shutdown(std::net::Shutdown::Both);
    let _ = responder.join();
}

/// Consent continuation relay: `consent_timeout_ms` / `timeout_ms` propagation,
/// `--no-wait`, caller disconnect -> `rc_cancel { rid }`, `bot_finish` ->
/// `rc_run_ended { run }` (only to clients that saw the run), no duplicate
/// writes on transport drop, and backgrounded CLI termination on run end.
#[test]
fn rc_consent_continuation_cancel_run_ended_and_at_most_once() {
    use std::process::Command;

    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "cos"]);

    // Connect two fake clients: c-a (will see bot run) and c-b (will not).
    let mut ws_a = socket(&srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut ws_a);
    ws_a.send(tungstenite::Message::text(
        json!({"type": "rc_hello", "client_id": "c-a", "name": "mac-a", "rc": 1, "app_version": "0.1.0", "enabled": true})
            .to_string(),
    ))
    .unwrap();
    let raw_a = ws_a.get_ref().try_clone().unwrap();

    let mut ws_b = socket(&srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut ws_b);
    ws_b.send(tungstenite::Message::text(
        json!({"type": "rc_hello", "client_id": "c-b", "name": "mac-b", "rc": 1, "app_version": "0.1.0", "enabled": true})
            .to_string(),
    ))
    .unwrap();
    let raw_b = ws_b.get_ref().try_clone().unwrap();

    wait_listed(&srv, "mac-a");
    wait_listed(&srv, "mac-b");

    // Register node and claim a real bot run.
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(
            json!({"protocol":axe::version::PROTOCOL,"id": "consent-node", "generation": ""}),
        )
        .unwrap()
        .into_json()
        .unwrap();
    let gen = reg["generation"].as_str().unwrap().to_string();
    srv.ok(&[
        "bot",
        "wake",
        "cos",
        "--at",
        "2020-01-01T00:00:00Z",
        "--note",
        "consent",
    ]);
    let claim_resp: Value = ureq::post(&format!("{}/api/dispatcher/operation", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({
            "op": "bot_claim",
            "operation_id": "claim-consent-1",
            "dispatcher": "consent-node",
            "generation": gen,
            "body": common::dispatched_at(&srv.db, "consent-node", "bot_claim", json!({"bot": "cos", "claim": "cc-1"})),
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let bot_run = claim_resp["run"].as_i64().unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let conn = axe::db::open(&srv.db).unwrap();
    let bot_tok = axe::iam::mint_run(&conn, bot_run, None, now).unwrap();

    let next_rc_frame = |ws: &mut Ws| -> Value {
        loop {
            let f = frame(ws);
            if f["type"].as_str().is_some_and(|t| t.starts_with("rc_")) {
                return f;
            }
        }
    };

    // 1. `--no-wait` sends consent_timeout_ms=0 and relays rc_consent_pending immediately.
    let srv_url = srv.url.clone();
    let tok1 = bot_tok.clone();
    let cli_nowait = std::thread::spawn(move || {
        Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(["rc", "--client", "c-a", "--no-wait", "show"])
            .env("AXE_ACTOR", "bot:cos")
            .env("AXE_SERVER", &srv_url)
            .env("AXE_TOKEN", &tok1)
            .output()
            .unwrap()
    });
    let req1 = next_rc_frame(&mut ws_a);
    assert_eq!(req1["type"], "rc_req");
    assert_eq!(req1["consent_timeout_ms"], 0);
    assert_eq!(req1["timeout_ms"], 5000);
    ws_a.send(tungstenite::Message::text(
        json!({"type": "rc_res", "rid": req1["rid"], "ok": false, "error": {
            "status": 409, "code": "rc_consent_pending", "message": "waiting"
        }})
        .to_string(),
    ))
    .unwrap();
    let out1 = cli_nowait.join().unwrap();
    assert!(!out1.status.success());
    assert!(String::from_utf8_lossy(&out1.stderr).contains("rc_consent_pending"));

    // 2. Killing a waiting CLI sends `rc_cancel { rid }` immediately to client A.
    let mut child = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args([
            "rc",
            "--client",
            "c-a",
            "--consent-timeout",
            "30",
            "set",
            "companion.form=side",
        ])
        .env("AXE_ACTOR", "bot:cos")
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", &bot_tok)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let req2 = next_rc_frame(&mut ws_a);
    assert_eq!(req2["type"], "rc_req");
    assert_eq!(req2["consent_timeout_ms"], 30_000);
    let rid2 = req2["rid"].as_u64().unwrap();
    // Kill the waiting CLI process -> TCP close -> gone(peer) -> rc_cancel { rid2 }.
    child.kill().unwrap();
    let _ = child.wait();
    let cancel = next_rc_frame(&mut ws_a);
    assert_eq!(cancel, json!({"type": "rc_cancel", "rid": rid2}));

    // 3. `rc_consent_timeout` (408) is returned cleanly without CLI retry.
    let srv_url = srv.url.clone();
    let tok3 = bot_tok.clone();
    let cli_to = std::thread::spawn(move || {
        Command::new(env!("CARGO_BIN_EXE_axe"))
            .args([
                "rc",
                "--client",
                "c-a",
                "--consent-timeout",
                "10",
                "set",
                "companion.form=pill",
            ])
            .env("AXE_ACTOR", "bot:cos")
            .env("AXE_SERVER", &srv_url)
            .env("AXE_TOKEN", &tok3)
            .env("AXE_RETRY_SECS", "10")
            .output()
            .unwrap()
    });
    let req3 = next_rc_frame(&mut ws_a);
    assert_eq!(req3["type"], "rc_req");
    ws_a.send(tungstenite::Message::text(
        json!({"type": "rc_res", "rid": req3["rid"], "ok": false, "error": {
            "status": 408, "code": "rc_consent_timeout", "message": "consent timed out"
        }})
        .to_string(),
    ))
    .unwrap();
    let out3 = cli_to.join().unwrap();
    assert!(!out3.status.success());
    assert!(String::from_utf8_lossy(&out3.stderr).contains("rc_consent_timeout"));

    // 4. `bot_finish` emits `rc_run_ended { run }` to client A (which saw bot_run),
    //    NOT to client B, and revokes bot_run's token.
    let _fin: Value = ureq::post(&format!("{}/api/dispatcher/operation", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({
            "op": "bot_finish",
            "operation_id": "fin-consent-1",
            "dispatcher": "consent-node",
            "generation": gen,
            "body": {"run": bot_run, "code": 0, "reason": "ok"},
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let ended = next_rc_frame(&mut ws_a);
    assert_eq!(ended, json!({"type": "rc_run_ended", "run": bot_run}));

    // Client B should NOT have received rc_run_ended; send it an owner request to verify its next frame is rc_req.
    let srv_url = srv.url.clone();
    let owner_req = std::thread::spawn(move || {
        Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(["rc", "--client", "c-b", "show", "--json"])
            .env("AXE_SERVER", &srv_url)
            .env("AXE_TOKEN", TOKEN)
            .output()
            .unwrap()
    });
    let req_b = next_rc_frame(&mut ws_b);
    assert_eq!(
        req_b["type"], "rc_req",
        "client B should not receive rc_run_ended for unseen run"
    );
    ws_b.send(tungstenite::Message::text(
        json!({"type": "rc_res", "rid": req_b["rid"], "ok": true, "body": {"manifest": [], "state": {}}})
            .to_string(),
    ))
    .unwrap();
    assert!(owner_req.join().unwrap().status.success());

    // 5. After bot_finish, the revoked bot token is rejected (401) and never revives permission.
    let after_fin = Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "--client", "c-a", "show"])
        .env("AXE_ACTOR", "bot:cos")
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", &bot_tok)
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(!after_fin.status.success());

    // 6. Transport drop during a write must NOT trigger generic HTTP retries (at-most-once).
    let srv_url = srv.url.clone();
    let cli_drop = std::thread::spawn(move || {
        Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(["rc", "--client", "c-a", "set", "companion.form=focus"])
            .env("AXE_SERVER", &srv_url)
            .env("AXE_TOKEN", TOKEN)
            .env("AXE_RETRY_SECS", "15")
            .output()
            .unwrap()
    });
    let req_drop = next_rc_frame(&mut ws_a);
    assert_eq!(req_drop["verb"], "set");
    // Drop client A's socket -> server replies 409 rc_offline immediately (no retry).
    let _ = raw_a.shutdown(std::net::Shutdown::Both);
    let t0 = Instant::now();
    let out_drop = cli_drop.join().unwrap();
    assert!(!out_drop.status.success());
    assert!(String::from_utf8_lossy(&out_drop.stderr).contains("rc_offline"));
    assert!(t0.elapsed() < Duration::from_secs(3));

    let _ = raw_b.shutdown(std::net::Shutdown::Both);
}

/// A fake Desktop that sends `hello` and answers each `rc_req` with what
/// `answer` returns for it (`None`: it stays silent).
fn answering_client(
    srv: &Server,
    hello: Value,
    answer: impl Fn(&Value) -> Option<Value> + Send + 'static,
) -> (Seen, std::thread::JoinHandle<()>, TcpStream) {
    let mut ws = socket(srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut ws);
    let mut hello = hello;
    hello["type"] = json!("rc_hello");
    hello["rc"] = json!(1);
    ws.send(tungstenite::Message::text(hello.to_string()))
        .unwrap();
    let raw = ws.get_ref().try_clone().unwrap();
    let seen: Seen = Arc::default();
    let log = Arc::clone(&seen);
    let t = std::thread::spawn(move || {
        while let Ok(m) = ws.read() {
            let Ok(q) = serde_json::from_str::<Value>(m.to_text().unwrap_or_default()) else {
                continue;
            };
            if q["type"] != "rc_req" {
                continue;
            }
            log.lock().unwrap().push(q.clone());
            if let Some(mut res) = answer(&q) {
                res["type"] = json!("rc_res");
                res["rid"] = q["rid"].clone();
                if ws
                    .send(tungstenite::Message::text(res.to_string()))
                    .is_err()
                {
                    return;
                }
            }
        }
    });
    (seen, t, raw)
}

fn a_window() -> Value {
    json!({
        "chat": {"form": "side", "side": "right", "width": 380, "open": null, "thread": null},
        "canvas": {"tab": "tab_1", "tabs": 1, "focus": "pane_1", "zoom": null,
            "panes": [{"id": "pane_1", "widget": "axe.pulse", "state": "ready"}]},
        "over": null,
    })
}

/// `axe rc run`: one request with every step in it, its results and window
/// printed, exit 1 naming a failed step and what stays, and an immediate
/// refusal by a client from before it.
#[test]
fn axe_rc_run_sends_every_step_in_one_request_and_reports_the_one_that_failed() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let hello = json!({"client_id": "c-1", "name": "new-mac", "app_version": "9.9.9",
        "enabled": true, "features": ["run", "brief", "made-up"]});
    let (seen, client, raw) = answering_client(&srv, hello, |q| {
        let first = json!({"step": 1, "what": "do workspace.pane.open", "result":
            {"paneId": "pane_1", "changed": "opened a pane", "rev": 4}});
        let n = q["body"]["steps"].as_array().unwrap().len();
        let body = if n == 2 {
            json!({"done": 2, "of": 2, "steps": [first,
                {"step": 2, "what": "wait pane_1", "result": {"paneId": "pane_1", "state": "ready"}}],
                "rev": 4, "window": a_window()})
        } else {
            json!({"done": 1, "of": 3, "steps": [first], "rev": 4, "window": a_window(),
                "failed": {"step": 2, "what": "set companion.form", "status": 400,
                    "code": "rc_invalid", "message": "companion.form: must be one of pill, card"}})
        };
        Some(json!({"ok": true, "body": body}))
    });
    wait_listed(&srv, "new-mac");
    let v: Value = serde_json::from_str(&srv.ok(&["rc", "list", "--json"])).unwrap();
    assert_eq!(v["clients"][0]["features"], json!(["run", "brief"]));

    let open = "do workspace.pane.open widget=axe.doc bindings={\"path\": \"a b.md\"}";
    let out = srv.ok(&["rc", "run", open, "wait @1.paneId timeout=2.5"]);
    assert_eq!(
        out,
        "1 do workspace.pane.open: {\"paneId\":\"pane_1\"}\n\
         2 wait pane_1: {\"paneId\":\"pane_1\",\"state\":\"ready\"}\n\
         window: chat side (right, 380 px)\n  \
         canvas: tab tab_1, 1 pane, focus pane_1\n  \
         pane_1: axe.pulse, ready\n"
    );
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "one request for the whole list");
        assert_eq!(seen[0]["verb"], "run");
        assert_eq!(seen[0]["timeout_ms"], 15_000);
        assert_eq!(
            seen[0]["body"]["steps"],
            json!([
                {"do": "workspace.pane.open",
                 "args": {"widget": "axe.doc", "bindings": {"path": "a b.md"}}},
                {"wait": "@1.paneId", "timeout_ms": 2500}
            ])
        );
    }

    let out = srv.run(&[
        "rc",
        "run",
        "do workspace.pane.open widget=axe.pulse",
        "set companion.form=sideways",
        "show canvas.state",
    ]);
    assert_eq!(out.status.code(), Some(1));
    let (o, e) = (
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    assert!(
        o.contains("1 do workspace.pane.open") && o.contains("window: chat side"),
        "{o}"
    );
    assert!(
        e.contains(
            "step 2 of 3 (set companion.form) failed: rc_invalid: companion.form: must be one of \
             pill, card; step 1 was done and stays"
        ),
        "{e}"
    );

    // From a file, with --json: the client's answer as it is, still exit 1.
    let file = dir.path().join("steps.json");
    std::fs::write(
        &file,
        r#"[{"set": {"a": 1}}, {"set": {"b": 2}}, {"show": ["a"]}]"#,
    )
    .unwrap();
    let out = srv.run(&["rc", "run", "--json", "--file", file.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["failed"]["step"], 2);

    // A step that cannot be read is named, and nothing is sent.
    let sent = seen.lock().unwrap().len();
    for (step, why) in [
        ("open axe.pulse", "starts with set, do, show or wait"),
        ("set", "set what?"),
        ("wait pane_1 timeout=soon", "a number of seconds above 0"),
        ("wait pane_1 for=5", "wait takes timeout=SECONDS"),
    ] {
        let out = srv.run(&["rc", "run", "show companion.form", step]);
        let e = String::from_utf8_lossy(&out.stderr);
        assert!(
            !out.status.success() && e.contains("step 2 (") && e.contains(why),
            "{e}"
        );
    }
    assert_eq!(seen.lock().unwrap().len(), sent);
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();

    // An app from before `run` drops an unknown verb unanswered: refused here.
    let hello = json!({"client_id": "c-0", "name": "old-mac", "app_version": "0.17.3"});
    let (seen, client, raw) = answering_client(&srv, hello, |_| None);
    wait_listed(&srv, "old-mac");
    let t = Instant::now();
    let out = srv.run(&[
        "rc",
        "--client",
        "old-mac",
        "run",
        "set companion.form=side",
    ]);
    let e = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    assert!(
        e.contains("rc_unsupported: Axe 0.17.3 on old-mac is too old for `axe rc run`")
            && e.contains("update Axe there"),
        "{e}"
    );
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    assert!(seen.lock().unwrap().is_empty());
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();
}

/// A server from before `rc.run` has no such route: said as that, at once.
#[test]
fn axe_rc_run_says_when_the_server_is_too_old() {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    std::thread::spawn(move || {
        for s in l.incoming() {
            let mut s = s.unwrap();
            let _ = s.read(&mut [0; 4096]);
            let body = r#"{"error":"not found"}"#;
            let _ = write!(
                s,
                "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["rc", "run", "set companion.form=side"])
        .env("AXE_SERVER", &url)
        .env("AXE_TOKEN", TOKEN)
        .output()
        .unwrap();
    let e = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    assert!(
        e.contains("this axe server is too old for `axe rc run`"),
        "{e}"
    );
}

/// A bot's claim asks each client for its window: only one that answers has
/// it in the prompt; a refusing, silent or old one is still listed, and the
/// claim does not wait for it.
#[test]
fn a_bot_starts_with_the_window_only_where_the_client_gives_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "cos"]);
    let hello = |id: &str, features: Value| {
        json!({"client_id": id, "name": id, "app_version": "1.0.0", "enabled": true,
            "features": features})
    };
    let gives = answering_client(&srv, hello("a-gives", json!(["run", "brief"])), |_| {
        Some(json!({"ok": true, "body": {"window": a_window()}}))
    });
    let refuses = answering_client(&srv, hello("b-refuses", json!(["run", "brief"])), |_| {
        Some(
            json!({"ok": false, "error": {"status": 403, "code": "rc_consent_required",
            "message": "not always allowed"}}),
        )
    });
    let old = answering_client(&srv, hello("c-old", json!([])), |_| None);
    let silent = answering_client(&srv, hello("d-silent", json!(["brief"])), |_| None);
    for c in ["a-gives", "b-refuses", "c-old", "d-silent"] {
        wait_listed(&srv, c);
    }
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let reg = post(
        "/api/dispatcher/register",
        json!({"protocol": axe::version::PROTOCOL, "id": "brief-node", "generation": ""}),
    );
    let at = "2020-01-01T00:00:00Z";
    srv.ok(&["bot", "wake", "cos", "--at", at, "--note", "look"]);
    let body = common::dispatched_at(
        &srv.db,
        "brief-node",
        "bot_claim",
        json!({"bot": "cos", "claim": "b-1"}),
    );
    let t = Instant::now();
    let claim = post(
        "/api/dispatcher/operation",
        json!({"op": "bot_claim", "operation_id": "claim-b-1", "dispatcher": "brief-node",
            "generation": reg["generation"], "body": body}),
    );
    assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    let listed: Vec<(&str, bool)> = claim["rc_clients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["name"].as_str().unwrap(), c["window"].is_object()))
        .collect();
    assert_eq!(
        listed,
        [
            ("a-gives", true),
            ("b-refuses", false),
            ("c-old", false),
            ("d-silent", false)
        ]
    );
    {
        let asked = gives.0.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["verb"], "brief");
        assert_eq!(
            asked[0]["actor"],
            json!({"principal": "bot:cos", "kind": "bot", "run": claim["run"]})
        );
    }
    assert!(old.0.lock().unwrap().is_empty());

    let claimed: axe::bot::Claimed = serde_json::from_value(claim).unwrap();
    let prompt = axe::bot::render_prompt(&claimed, false);
    assert!(
        prompt.contains(
            "The owner's Axe window (a-gives) as this run starts, from `axe rc`:\n\
             window: chat side (right, 380 px)\n"
        ),
        "{prompt}"
    );
    assert_eq!(prompt.matches("The owner's Axe window (").count(), 1);
    for (_, t, raw) in [gives, refuses, old, silent] {
        raw.shutdown(std::net::Shutdown::Both).unwrap();
        t.join().unwrap();
    }
}

/// A run of bot `cos` in context `context` (its own when none), and its credential.
fn a_bot_run(srv: &Server, n: u32, context: Option<&str>) -> String {
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let node = "ask-node";
    let reg = post(
        "/api/dispatcher/register",
        json!({"protocol": axe::version::PROTOCOL, "id": node, "generation": ""}),
    );
    if context.is_none() {
        let at = "2020-01-01T00:00:00Z";
        srv.ok(&["bot", "wake", "cos", "--at", at, "--note", "ask"]);
    }
    let mut claim = json!({"bot": "cos", "claim": format!("ask-{n}")});
    if let Some(c) = context {
        claim["context"] = json!(c);
    }
    let run = post(
        "/api/dispatcher/operation",
        json!({
            "op": "bot_claim",
            "operation_id": format!("claim-ask-{n}"),
            "dispatcher": node,
            "generation": reg["generation"],
            "body": common::dispatched_at(&srv.db, node, "bot_claim", claim),
        }),
    )["run"]
        .as_i64()
        .unwrap();
    let conn = axe::db::open(&srv.db).unwrap();
    axe::iam::mint_run(&conn, run, None, axe::remote::epoch()).unwrap()
}

fn as_bot(srv: &Server, token: &str, args: &[&str]) -> std::process::Output {
    std::process::Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(args)
        .env("AXE_ACTOR", "bot:cos")
        .env("AXE_SERVER", &srv.url)
        .env("AXE_TOKEN", token)
        .output()
        .unwrap()
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

const ASKER: [&str; 3] = ["run", "ask", "brief"];

/// `axe rc ask`: the question goes to the client as written, the answer and
/// a pressed button's steps come back in the same call, exit 1 when a step
/// failed; an app from before it is refused at once.
#[test]
fn axe_rc_ask_returns_the_answer_and_what_the_button_did() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let hello = json!({"client_id": "c-1", "name": "mac", "app_version": "9.9.9",
        "enabled": true, "features": ASKER});
    let (seen, client, raw) = answering_client(&srv, hello, |q| {
        let left = json!({"button": "left", "label": "Left"});
        let done = json!({"step": 1, "what": "set companion.side",
            "result": {"state": {"companion.side": "left"}}});
        let body = match q["body"]["question"].as_str().unwrap() {
            "Which side?" => json!({"answer": left, "window": a_window(),
                "steps": {"done": 1, "of": 1, "steps": [done]}}),
            "Failing?" => json!({"answer": left, "steps": {"done": 0, "of": 1, "steps": [],
                "failed": {"step": 1, "what": "set companion.side", "code": "rc_ended",
                    "message": "the bot's control had ended"}}}),
            "Name?" => json!({"answer": {"text": "Ops"}}),
            "Close?" => json!({"answer": null, "dismissed": true}),
            _ => json!({"answer": null, "unanswered": true}),
        };
        Some(json!({"ok": true, "body": body}))
    });
    wait_listed(&srv, "mac");

    let out = srv.ok(&[
        "rc",
        "ask",
        "Which side?",
        "--buttons",
        "Left=left,Leave it=no",
        "--on",
        "left=set companion.side=left",
        "--on",
        "left=wait pane_1",
        "--at",
        "chat",
    ]);
    assert!(
        out.starts_with("pressed: left (Left)\n1 set companion.side: companion.side = ")
            && out.contains("window: chat side"),
        "{out}"
    );
    {
        let seen = seen.lock().unwrap();
        assert_eq!(
            (&seen[0]["verb"], &seen[0]["timeout_ms"]),
            (&json!("ask"), &json!(60_000))
        );
        assert_eq!(
            seen[0]["body"],
            json!({"question": "Which side?", "at": "chat", "buttons": [
                {"label": "Left", "id": "left",
                 "steps": [{"set": {"companion.side": "left"}}, {"wait": "pane_1"}]},
                {"label": "Leave it", "id": "no"}
            ]})
        );
    }
    let out = srv.run(&["rc", "ask", "Failing?", "--buttons", "Left=left"]);
    let e = text(&out.stderr);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        text(&out.stdout).contains("pressed: left") && e.contains("rc_ended"),
        "{e}"
    );
    assert_eq!(
        srv.ok(&["rc", "ask", "Name?", "--text", "A name"]),
        "text: Ops\n"
    );
    assert_eq!(
        seen.lock().unwrap().last().unwrap()["body"]["text"],
        json!({"placeholder": "A name"})
    );
    assert!(srv
        .ok(&["rc", "ask", "Close?", "--text"])
        .starts_with("dismissed"));
    // The owner's own question has no chat to go to.
    assert_eq!(srv.ok(&["rc", "ask", "Later?", "--text"]), "no answer\n");

    let sent = seen.lock().unwrap().len();
    for (args, why) in [
        (
            vec!["--on", "x=set a=1", "--buttons", "A=a"],
            "no button has the id",
        ),
        (
            vec!["--on", "a=jump", "--buttons", "A=a"],
            "starts with set, do, show or wait",
        ),
    ] {
        let out = srv.run(&[&["rc", "ask", "Q?"][..], &args].concat());
        let e = text(&out.stderr);
        assert!(!out.status.success() && e.contains(why), "{e}");
    }
    assert_eq!(seen.lock().unwrap().len(), sent);
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();

    let hello =
        json!({"client_id": "c-0", "name": "old", "app_version": "0.17.3", "features": ["run"]});
    let (seen, client, raw) = answering_client(&srv, hello, |_| None);
    wait_listed(&srv, "old");
    let e = text(&srv.run(&["rc", "ask", "Q?", "--text"]).stderr);
    assert!(
        e.contains("rc_unsupported: Axe 0.17.3 on old is too old for `axe rc ask`")
            && e.contains("axe chat send --buttons"),
        "{e}"
    );
    assert!(seen.lock().unwrap().is_empty());
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();
}

/// The owner presses a button and the connection drops while its steps run:
/// the press is the one answer the bot gets, and nothing goes to the chat.
#[test]
fn a_press_that_counted_is_the_answer_when_the_connection_drops() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "cos"]);
    let token = a_bot_run(&srv, 1, None);
    let mut ws = socket(&srv, "rc=1", TOKEN).unwrap();
    let _ = frame(&mut ws);
    let send = |ws: &mut Ws, v: Value| {
        ws.send(tungstenite::Message::text(v.to_string())).unwrap();
    };
    send(
        &mut ws,
        json!({"type": "rc_hello", "rc": 1, "client_id": "c-1", "name": "mac",
            "app_version": "9.9.9", "enabled": true, "features": ASKER}),
    );
    wait_listed(&srv, "mac");
    let app = std::thread::spawn(move || {
        let next = |ws: &mut Ws, kind: &str| loop {
            let v = frame(ws);
            if v["type"] == kind {
                return v;
            }
        };
        let rid = next(&mut ws, "rc_req")["rid"].clone();
        let answer = json!({"button": "left", "label": "Left"});
        send(
            &mut ws,
            json!({"type": "rc_claim", "rid": rid, "answer": answer}),
        );
        next(&mut ws, "rc_claimed")
    });
    let ask = ["rc", "ask", "Which side?", "--buttons", "Left=left"];
    let out = as_bot(&srv, &token, &ask);
    assert_eq!(app.join().unwrap()["ok"], true);
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(text(&out.stdout), "pressed: left (Left)\n");
    let e = text(&out.stderr);
    assert!(e.contains("what its steps did is unknown"), "{e}");
    let chats = srv.ok(&["chat", "list", "--json"]);
    assert!(!chats.contains("Which side?"), "{chats}");
}

/// A bot's question that nobody answers becomes one message of the bot with
/// the same buttons, in the chat its run works for, else in its chat with
/// the owner; also when the app goes away or is not open. A press there
/// wakes the bot. An answer in the window posts nothing.
#[test]
fn a_bots_unanswered_question_goes_on_in_the_chat() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "cos"]);
    let log = |chat: &str| -> Vec<Value> {
        let v: Value = serde_json::from_str(&srv.ok(&["chat", "log", chat, "--json"])).unwrap();
        v["messages"].as_array().or(v.as_array()).unwrap().clone()
    };
    let token = a_bot_run(&srv, 1, None);
    let ask = [
        "rc",
        "ask",
        "Which side?",
        "--buttons",
        "Left=left,Leave it=no",
        "--on",
        "left=set companion.side=left",
        "--json",
    ];
    let moved = |out: std::process::Output| -> (String, i64) {
        assert!(out.status.success(), "{}", text(&out.stderr));
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert!(v["answer"].is_null(), "{v}");
        (
            v["moved"]["chat"].to_string(),
            v["moved"]["message"].as_i64().unwrap(),
        )
    };

    // The app is not open.
    let (chat, first) = moved(as_bot(&srv, &token, &ask));
    let m = log(&chat).pop().unwrap();
    assert_eq!((&m["id"], &m["sender"]), (&json!(first), &json!("bot:cos")));
    assert_eq!(m["text"], "Which side?");
    assert_eq!(
        m["flags"]["buttons"],
        json!([["Left", "left"], ["Leave it", "no"]])
    );

    // It says the minute is up; then it answers; then it goes away.
    let hello = json!({"client_id": "c-1", "name": "mac", "app_version": "9.9.9",
        "enabled": true, "features": ASKER});
    let turn = Arc::new(Mutex::new(0));
    let (seen, client, raw) = answering_client(&srv, hello, {
        let turn = Arc::clone(&turn);
        move |_| {
            let mut n = turn.lock().unwrap();
            *n += 1;
            match *n {
                1 => Some(json!({"ok": true, "body": {"answer": null, "unanswered": true}})),
                2 => Some(
                    json!({"ok": true, "body": {"answer": {"button": "no", "label": "Leave it"}}}),
                ),
                _ => None,
            }
        }
    });
    wait_listed(&srv, "mac");
    let (again, second) = moved(as_bot(&srv, &token, &ask));
    assert_eq!(again, chat);
    assert!(second > first);
    let v: Value = serde_json::from_slice(&as_bot(&srv, &token, &ask).stdout).unwrap();
    assert_eq!(v["answer"]["button"], "no");
    assert_eq!(log(&chat).last().unwrap()["id"], json!(second));

    let (url, tok) = (srv.url.clone(), token.clone());
    let gone = std::thread::spawn(move || {
        std::process::Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(["rc", "ask", "Still there?", "--text"])
            .env("AXE_ACTOR", "bot:cos")
            .env("AXE_SERVER", url)
            .env("AXE_TOKEN", tok)
            .output()
            .unwrap()
    });
    let start = Instant::now();
    while *turn.lock().unwrap() < 3 {
        assert!(start.elapsed() < Duration::from_secs(10), "not asked");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(seen.lock().unwrap()[2]["actor"]["principal"], "bot:cos");
    raw.shutdown(std::net::Shutdown::Both).unwrap();
    client.join().unwrap();
    let out = text(&gone.join().unwrap().stdout);
    assert!(
        out.contains("the question is now message") && out.contains(&format!("of chat {chat}")),
        "{out}"
    );
    let last = log(&chat).pop().unwrap();
    assert_eq!(last["text"], "Still there?");

    // The press in the chat is the answer now, and wakes the bot.
    let conn = axe::db::open(&srv.db).unwrap();
    let wakes = || -> i64 {
        conn.query_row(
            "SELECT count(*) FROM bot_wakes WHERE run_id IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    let before = wakes();
    let r = ureq::post(&format!(
        "{}/api/chats/{chat}/messages/{second}/press",
        srv.url
    ))
    .set("Authorization", &format!("Bearer {TOKEN}"))
    .send_json(json!({"data": "left", "client": "test"}));
    assert!(r.is_ok(), "{r:?}");
    assert_eq!(wakes(), before + 1);
}
