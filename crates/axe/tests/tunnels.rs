//! Tunnels (Milestone 2): gating on `[server] domain` and `[tunnels]
//! enabled`, the `axe tunnel` verbs, `t-<id>{sep}D` routing and the owner
//! hand-off through the portal's `/tunnel/auth` to the tunnel host's
//! `/__axe_tunnel_auth`.
mod common;

use std::collections::HashMap;

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn start(cfg: &str) -> (tempfile::TempDir, Server) {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, cfg).unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    (dir, srv)
}

/// A raw request to the test server: (status, lowercased headers, body).
fn raw(srv: &Server, head: &str) -> (u16, HashMap<String, String>, String) {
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

fn get(
    srv: &Server,
    host: &str,
    target: &str,
    extra: &str,
) -> (u16, HashMap<String, String>, String) {
    raw(
        srv,
        &format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n{extra}\r\n"),
    )
}

const NAVIGATE: &str = "Sec-Fetch-Mode: navigate\r\nAccept: text/html\r\n";

fn add(srv: &Server, args: &[&str], env: &[(&str, &str)]) -> std::process::Output {
    let mut c = srv.cli(&[&["tunnel", "add"], args].concat());
    c.env_remove("AXE_TASK").env_remove("AXE_BOT");
    c.envs(env.iter().copied());
    c.output().unwrap()
}

fn add_ok(srv: &Server, args: &[&str], env: &[(&str, &str)]) -> String {
    let out = add(srv, args, env);
    assert!(out.status.success(), "{args:?}: {out:?}");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn task(srv: &Server) -> String {
    let out = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "t",
    ]);
    out.split_whitespace()
        .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
        .unwrap_or_else(|| panic!("{out}"))
        .to_string()
}

/// The portal's read-session cookie (`name=value`) from a token sign-in.
fn session(srv: &Server, portal: &str) -> String {
    let (status, h, _) = raw(
        srv,
        &format!(
            "POST /api/session HTTP/1.1\r\nHost: {portal}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    assert_eq!(status, 200);
    h["set-cookie"].split(';').next().unwrap().to_string()
}

fn query(location: &str) -> HashMap<String, String> {
    location
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("")
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.to_string(), axe::url::pct_decode(v, true)))
        .collect()
}

/// Tunnels are off without `[server] domain` (a Telegram-only install) and
/// with `[tunnels] enabled = false`: `axe tunnel add` says so, there is no
/// `/tunnel/auth`, and `t-*` hosts are not tunnels.
#[test]
fn tunnels_are_off_without_a_domain_or_when_disabled() {
    for (cfg, portal) in [
        // `enabled = true` without a domain no longer loads
        // (`tunnels_enabled_without_a_domain_fails_to_load`).
        ("", "127.0.0.1"),
        (
            "[server]\ndomain = \"axe.lan\"\n[tunnels]\nenabled = false\n",
            "axe.lan",
        ),
    ] {
        let (_dir, srv) = start(cfg);
        let n = task(&srv);
        let out = add(&srv, &["3000"], &[("AXE_TASK", &n)]);
        assert!(!out.status.success(), "{cfg}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            err.contains("tunnels are not enabled on this server"),
            "{cfg}: {err}"
        );
        assert!(!srv.run(&["tunnel", "list"]).status.success(), "{cfg}");
        let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
        let (status, _, body) = get(&srv, portal, "/tunnel/auth?tunnel=abc&next=/", &bearer);
        assert_eq!(status, 404, "{cfg}");
        assert!(body.contains("not enabled"), "{cfg}: {body}");
        // The Node view's tunnel charts are off too.
        let (status, _, body) = get(&srv, portal, "/api/node/tunnels?range=1h", &bearer);
        assert_eq!(status, 404, "{cfg}");
        assert!(body.contains("not enabled"), "{cfg}: {body}");
        // A t-<id> host: unknown with a domain; the portal without one.
        let host = if portal == "axe.lan" {
            "t-abc.axe.lan"
        } else {
            "t-abc.example"
        };
        for path in ["/", "/__axe_tunnel_auth?code=x"] {
            let (status, h, _) = get(&srv, host, path, NAVIGATE);
            assert_ne!(status, 302, "{cfg} {path}");
            assert_ne!(status, 501, "{cfg} {path}");
            assert!(!h.contains_key("set-cookie"), "{cfg} {path}");
            if portal == "axe.lan" {
                assert_eq!(status, 404, "{cfg} {path}");
            }
        }
    }
}

/// `axe tunnel` verbs: the owner from $AXE_TASK/--task or $AXE_BOT, the
/// printed URL, list/show/extend/rm, expiry, and close on task done.
#[test]
fn tunnel_verbs_and_lifecycle() {
    let (dir, srv) = start("[server]\ndomain = \"axe.lan\"\n");
    // No owner: refused before reaching the server.
    let out = add(&srv, &["3000"], &[]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("missing required --owner bot:<name>"));

    let n = task(&srv);
    let url = add_ok(&srv, &["5173", "--name", "vite"], &[("AXE_TASK", &n)]);
    let id = url
        .strip_prefix("http://t-")
        .and_then(|r| r.strip_suffix(".axe.lan/"))
        .unwrap_or_else(|| panic!("{url}"))
        .to_string();
    assert_eq!(id.len(), 10, "{id}");
    assert!(
        id.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()),
        "{id}"
    );
    let list = srv.ok(&["tunnel", "list"]);
    assert!(
        list.contains(&id) && list.contains("http://127.0.0.1:5173"),
        "{list}"
    );
    assert!(
        list.contains(&format!("task:{n}")) && list.contains("vite"),
        "{list}"
    );
    // The Node view's tunnel charts: the open tunnel on the range's grid.
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    let (status, _, body) = get(&srv, "axe.lan", "/api/node/tunnels?range=1h", &bearer);
    assert_eq!(status, 200, "{body}");
    let stats: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(stats["range"], "1h");
    let points = stats["points"].as_array().unwrap();
    assert_eq!(
        points.len() as i64,
        (stats["to"].as_i64().unwrap() - stats["from"].as_i64().unwrap())
            / stats["step_seconds"].as_i64().unwrap()
    );
    assert_eq!(points.last().unwrap()["open"], 1, "{body}");
    assert_eq!(stats["requests_kept"], 1000);
    let (status, _, _) = get(&srv, "axe.lan", "/api/node/tunnels?range=2y", &bearer);
    assert_eq!(status, 400);

    // --task wins over $AXE_BOT; a bot owner must exist.
    let other = task(&srv);
    let url2 = add_ok(&srv, &["8080", "--task", &other], &[("AXE_BOT", "nobody")]);
    let id2 = url2
        .strip_prefix("http://t-")
        .unwrap()
        .strip_suffix(".axe.lan/")
        .unwrap()
        .to_string();
    let out = add(&srv, &["3000"], &[("AXE_BOT", "nobody")]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr)
        .contains("owner \"bot:nobody\" not found (or archived)"));
    let bot = dir.path().join("bot.json");
    std::fs::write(
        &bot,
        json!({"name":"ops","labels":["p"],"agent":"claude","identity":"I","conduct":"C"})
            .to_string(),
    )
    .unwrap();
    srv.ok(&["bot", "add", "--file", bot.to_str().unwrap()]);
    let v: Value = serde_json::from_str(&add_ok(
        &srv,
        &["devbox.lan:9000", "--ttl", "2h", "--json"],
        &[("AXE_BOT", "ops")],
    ))
    .unwrap();
    assert_eq!(v["owner"], "bot:ops");
    assert_eq!(v["target"], "http://devbox.lan:9000");
    assert_eq!(v["host_header"], "target");
    assert_eq!(v["state"], "open");
    // Bad targets and ttls never reach the table.
    for bad in [&["0"][..], &["x:y"], &["3000", "--ttl", "0s"]] {
        assert!(
            !add(&srv, bad, &[("AXE_BOT", "ops")]).status.success(),
            "{bad:?}"
        );
    }

    // Show: fields and the add event with its actor.
    let show = srv.ok(&["tunnel", "show", &id]);
    for want in [
        "state: open",
        "target: http://127.0.0.1:5173",
        "name: vite",
        " add ",
    ] {
        assert!(show.contains(want), "{want}: {show}");
    }
    srv.ok(&["tunnel", "extend", &id, "--ttl", "3d"]);
    let shown: Value = serde_json::from_str(&srv.ok(&["tunnel", "show", &id, "--json"])).unwrap();
    let kinds: Vec<_> = shown["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["add", "extend"]);

    // rm closes now; the host is gone.
    let out = srv.ok(&["tunnel", "rm", &id2]);
    assert!(out.contains("closed"), "{out}");
    let (status, _, _) = get(&srv, &format!("t-{id2}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 404);
    assert!(!srv
        .run(&["tunnel", "extend", &id2, "--ttl", "1h"])
        .status
        .success());

    // The task done closes its tunnel, recorded with the actor.
    srv.ok(&["task", "set", &n, "--state", "done"]);
    let shown: Value = serde_json::from_str(&srv.ok(&["tunnel", "show", &id, "--json"])).unwrap();
    assert_eq!(shown["state"], "closed");
    let last = shown["events"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["kind"], "close");
    assert_eq!(last["body"], format!("task {n} done"));
    let out = add(&srv, &["3000"], &[("AXE_TASK", &n)]);
    assert!(!out.status.success(), "a done task takes no new tunnel");

    // Expiry: past its ttl a tunnel is expired and its host gone.
    let t = task(&srv);
    let short = add_ok(&srv, &["4000", "--ttl", "1s"], &[("AXE_TASK", &t)]);
    let short = short
        .strip_prefix("http://t-")
        .unwrap()
        .strip_suffix(".axe.lan/")
        .unwrap()
        .to_string();
    std::thread::sleep(std::time::Duration::from_millis(2100));
    let (status, _, _) = get(&srv, &format!("t-{short}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 404);
    let all: Value = serde_json::from_str(&srv.ok(&["tunnel", "list", "--all", "--json"])).unwrap();
    let state = |id: &str| {
        all.as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .map(|t| t["state"].as_str().unwrap().to_string())
    };
    assert_eq!(state(&short).as_deref(), Some("expired"));
    assert_eq!(state(&id).as_deref(), Some("closed"));
    assert_eq!(state(&id2).as_deref(), Some("closed"));
    let open = srv.ok(&["tunnel", "list"]);
    assert!(!open.contains(&short) && !open.contains(&id), "{open}");
}

/// The owner hand-off on both host layouts: a navigation goes to the
/// portal, the portal (signed in, else through /login) mints a one-time code
/// bound to the tunnel, the tunnel host redeems it for a host-only cookie
/// and goes on to a relative `next`; other requests get 401.
#[test]
fn owner_hand_off_on_both_host_layouts() {
    for (cfg, portal, scheme, host_of) in [
        (
            "[server]\ndomain = \"axe.lan\"\n",
            "axe.lan",
            "http",
            (|id: &str| format!("t-{id}.axe.lan")) as fn(&str) -> String,
        ),
        (
            "[server]\ndomain = \"u1.axe.example\"\nhost_sep = \"-\"\nscheme = \"https\"\n",
            "u1.axe.example",
            "https",
            (|id: &str| format!("t-{id}-u1.axe.example")) as fn(&str) -> String,
        ),
    ] {
        let (_dir, srv) = start(cfg);
        let n = task(&srv);
        let url = add_ok(&srv, &["5173"], &[("AXE_TASK", &n)]);
        let id = url
            .strip_prefix(&format!("{scheme}://t-"))
            .unwrap_or_else(|| panic!("{url}"))
            .split(['.', '-'])
            .next()
            .unwrap()
            .to_string();
        let host = host_of(&id);
        assert_eq!(url, format!("{scheme}://{host}/"));
        let other = add_ok(&srv, &["5174"], &[("AXE_TASK", &n)]);
        let other_id = other
            .strip_prefix(&format!("{scheme}://t-"))
            .unwrap()
            .split(['.', '-'])
            .next()
            .unwrap()
            .to_string();
        let other_host = host_of(&other_id);

        // 1. A navigation without the cookie goes to the portal's hand-off.
        let (status, h, _) = get(&srv, &host, "/app?x=1", NAVIGATE);
        assert_eq!(status, 302, "{cfg}");
        let loc = &h["location"];
        assert!(
            loc.starts_with(&format!("{scheme}://{portal}/tunnel/auth?")),
            "{loc}"
        );
        let q = query(loc);
        assert_eq!(
            (q["tunnel"].as_str(), q["next"].as_str()),
            (id.as_str(), "/app?x=1")
        );
        // Older browsers: GET/HEAD accepting HTML is a navigation too.
        let head = raw(
            &srv,
            &format!("HEAD / HTTP/1.1\r\nHost: {host}\r\nAccept: text/html\r\n\r\n"),
        );
        assert_eq!(head.0, 302);
        // Non-navigation requests: 401, never a redirect.
        for extra in [
            "Sec-Fetch-Mode: cors\r\nAccept: */*\r\n",
            "Sec-Fetch-Mode: no-cors\r\nAccept: text/html\r\n",
            "Accept: application/json\r\n",
            "Accept: text/html\r\nX-Requested-With: XMLHttpRequest\r\n",
            "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-Fetch-Mode: websocket\r\n",
            "Upgrade: websocket\r\nConnection: Upgrade\r\nAccept: text/html\r\n",
        ] {
            let (status, h, _) = get(&srv, &host, "/api/x", extra);
            assert_eq!(status, 401, "{extra}");
            assert!(!h.contains_key("location"), "{extra}");
        }
        let (status, _, _) = raw(
            &srv,
            &format!("POST / HTTP/1.1\r\nHost: {host}\r\n{NAVIGATE}Content-Length: 0\r\n\r\n"),
        );
        assert_eq!(status, 401);
        // Unknown ids on the tunnel layout: 404.
        let (status, _, _) = get(&srv, &host_of("zzzzzzzzzz"), "/", NAVIGATE);
        assert_eq!(status, 404);

        // 2. The portal: signed out, through /login and back.
        let auth = format!(
            "/tunnel/auth?tunnel={id}&next={}",
            axe::channel::pct_encode("/app?x=1")
        );
        let (status, h, _) = get(&srv, portal, &auth, "");
        assert_eq!(status, 302);
        let login = &h["location"];
        assert!(login.starts_with("/login?next="), "{login}");
        assert_eq!(
            query(login)["next"],
            format!("/tunnel/auth?tunnel={id}&next=%2Fapp%3Fx%3D1")
        );
        // An unknown or closed tunnel: 404 on the portal too.
        let (status, _, _) = get(&srv, portal, "/tunnel/auth?tunnel=zzzzzzzzzz", "");
        assert_eq!(status, 404);

        // 3. Signed in: a one-time code bound to the tunnel, to its callback.
        let cookie = session(&srv, portal);
        let mint = |next: &str| {
            let (status, h, _) = get(
                &srv,
                portal,
                &format!(
                    "/tunnel/auth?tunnel={id}&next={}",
                    axe::channel::pct_encode(next)
                ),
                &format!("Cookie: {cookie}\r\n"),
            );
            assert_eq!(status, 302);
            let loc = h["location"].clone();
            assert!(
                loc.starts_with(&format!("{scheme}://{host}/__axe_tunnel_auth?code=")),
                "{loc}"
            );
            loc
        };
        let callback = mint("/app?x=1");
        let path = callback
            .strip_prefix(&format!("{scheme}://{host}"))
            .unwrap();
        let code = query(&callback)["code"].clone();
        assert_eq!(query(&callback)["next"], "/app?x=1");

        // A code works only on its own tunnel, and a miss uses it up.
        let (status, h, _) = get(&srv, &other_host, path, "");
        assert_eq!(status, 401);
        assert!(!h.contains_key("set-cookie"));
        let (status, _, _) = get(&srv, &host, path, "");
        assert_eq!(status, 401, "used up on the other tunnel");

        // 4. Redeem: a host-only cookie and a 303 to next.
        let callback = mint("/app?x=1");
        let path = callback
            .strip_prefix(&format!("{scheme}://{host}"))
            .unwrap();
        assert_ne!(query(&callback)["code"], code);
        let (status, h, _) = get(&srv, &host, path, "");
        assert_eq!(status, 303, "{cfg}");
        assert_eq!(h["location"], "/app?x=1");
        let set = h["set-cookie"].clone();
        let (name, secure) = if scheme == "https" {
            ("__Host-axe_tunnel=", true)
        } else {
            ("axe_tunnel=", false)
        };
        assert!(set.starts_with(name), "{set}");
        for attr in ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age="] {
            assert!(set.contains(attr), "{attr}: {set}");
        }
        assert!(!set.contains("Domain"), "{set}");
        assert_eq!(set.contains("Secure"), secure, "{set}");
        // Single use.
        let (status, h, _) = get(&srv, &host, path, "");
        assert_eq!(status, 401);
        assert!(!h.contains_key("set-cookie"));

        // 5. With the cookie: the app, on this tunnel only (502 here: no
        // node is connected to reach it; `tunnel_transport.rs` has one);
        // the portal cookie opens nothing here.
        let tunnel_cookie = set.split(';').next().unwrap().to_string();
        let with =
            |host: &str, c: &str| get(&srv, host, "/app", &format!("{NAVIGATE}Cookie: {c}\r\n")).0;
        assert_eq!(with(&host, &tunnel_cookie), 502);
        assert_eq!(
            get(
                &srv,
                &host,
                "/api/x",
                &format!("Accept: */*\r\nCookie: {tunnel_cookie}\r\n")
            )
            .0,
            502
        );
        assert_eq!(with(&other_host, &tunnel_cookie), 302);
        assert_eq!(with(&host, &cookie), 302);
        // The portal does not take a tunnel cookie as a session.
        let (status, _, _) = get(
            &srv,
            portal,
            "/api/tasks",
            &format!("Cookie: {tunnel_cookie}\r\n"),
        );
        assert_eq!(status, 401);

        // 6. `next` must be a path on the tunnel host: anything else is `/`.
        for bad in [
            "//evil.example/x",
            "https://evil.example/",
            "/\\evil.example",
            "evil",
        ] {
            let callback = mint(bad);
            let path = callback
                .strip_prefix(&format!("{scheme}://{host}"))
                .unwrap();
            let (status, h, _) = get(&srv, &host, path, "");
            assert_eq!(status, 303, "{bad}");
            assert_eq!(h["location"], "/", "{bad}");
        }
        // A forged next on the callback itself is checked the same way.
        let callback = mint("/");
        let code = query(&callback)["code"].clone();
        let (status, h, _) = get(
            &srv,
            &host,
            &format!(
                "/__axe_tunnel_auth?code={}&next=%2F%2Fevil.example",
                axe::channel::pct_encode(&code)
            ),
            "",
        );
        assert_eq!(status, 303);
        assert_eq!(h["location"], "/");

        // A closed tunnel's host and hand-off are gone, cookie or not.
        srv.ok(&["tunnel", "rm", &id]);
        assert_eq!(with(&host, &tunnel_cookie), 404);
        let (status, _, _) = get(&srv, portal, &auth, &format!("Cookie: {cookie}\r\n"));
        assert_eq!(status, 404);
    }
}

fn ops_bot(srv: &Server, dir: &std::path::Path) {
    let bot = dir.join("bot.json");
    std::fs::write(
        &bot,
        json!({"name":"ops","labels":["p"],"agent":"claude","identity":"I","conduct":"C"})
            .to_string(),
    )
    .unwrap();
    srv.ok(&["bot", "add", "--file", bot.to_str().unwrap()]);
}

fn service(srv: &Server, name: &str) -> Value {
    serde_json::from_str::<Value>(&srv.ok(&["service", "list", "--owner", "bot:ops", "--json"]))
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == name)
        .cloned()
        .unwrap_or_else(|| panic!("no service {name}"))
}

fn tunnel_state(srv: &Server, id: &str) -> Value {
    serde_json::from_str(&srv.ok(&["tunnel", "show", id, "--json"])).unwrap()
}

/// Milestone 5: `axe service set --tunnel <port>` declares a tunnel named
/// `<bot>-<service>` with one id for the service's life: a changed
/// definition, a stop and a start keep it (so a link sent in chat stays
/// good), the service gets its address as `tunnel_url` (the node's
/// `AXE_TUNNEL_URL`), and removing the tunnel or the service closes it.
#[test]
fn a_service_tunnel_keeps_its_id_across_restarts() {
    let (dir, srv) = start("[server]\ndomain = \"axe.lan\"\n");
    ops_bot(&srv, dir.path());
    let out = srv.ok(&[
        "service",
        "set",
        "web",
        "--command",
        "sleep 30",
        "--tunnel",
        "5173",
        "--owner",
        "bot:ops",
    ]);
    let s = service(&srv, "web");
    let id = s["tunnel_id"].as_str().unwrap().to_string();
    let url = format!("http://t-{id}.axe.lan/");
    assert_eq!(s["tunnel"], 5173);
    assert_eq!(s["tunnel_url"], url.as_str());
    assert!(out.contains(&format!("tunnel {url}")), "{out}");
    let t = tunnel_state(&srv, &id);
    assert_eq!(
        (&t["name"], &t["owner"], &t["target"], &t["state"]),
        (
            &json!("ops-web"),
            &json!("bot:ops"),
            &json!("http://127.0.0.1:5173"),
            &json!("open")
        )
    );
    assert_eq!(t["service"], "web");

    // A changed definition keeps the id; a new port retargets it.
    srv.ok(&[
        "service",
        "set",
        "web",
        "--command",
        "sleep 60",
        "--tunnel",
        "5174",
        "--owner",
        "bot:ops",
    ]);
    assert_eq!(service(&srv, "web")["tunnel_id"], id.as_str());
    assert_eq!(tunnel_state(&srv, &id)["target"], "http://127.0.0.1:5174");

    // Stop closes it; start opens the same id again.
    srv.ok(&["service", "stop", "web"]);
    assert_eq!(tunnel_state(&srv, &id)["state"], "closed");
    let (status, _, _) = get(&srv, &format!("t-{id}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 404);
    let out = srv.ok(&["service", "start", "web"]);
    assert!(out.contains(&url), "{out}");
    let t = tunnel_state(&srv, &id);
    assert_eq!(t["state"], "open");
    let kinds: Vec<_> = t["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["add", "add", "close", "add"]);
    let (status, _, _) = get(&srv, &format!("t-{id}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 302, "the owner hand-off, as any open tunnel");

    // The tunnel list the portal reads: the service and the access summary.
    let list = srv.get("/api/tunnels");
    let row = list
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id.as_str())
        .unwrap()
        .clone();
    assert_eq!(row["service"], "web");
    assert_eq!(row["url"], url.as_str());
    assert_eq!(row["access"]["requests"], 0);

    // Dropping --tunnel closes it and forgets the id; a new one is new.
    srv.ok(&[
        "service",
        "set",
        "web",
        "--command",
        "sleep 60",
        "--owner",
        "bot:ops",
    ]);
    let s = service(&srv, "web");
    assert!(
        s.get("tunnel_id").is_none() && s.get("tunnel_url").is_none(),
        "{s}"
    );
    assert_eq!(tunnel_state(&srv, &id)["state"], "closed");
    srv.ok(&[
        "service",
        "set",
        "web",
        "--command",
        "sleep 60",
        "--tunnel",
        "5173",
        "--owner",
        "bot:ops",
    ]);
    let id2 = service(&srv, "web")["tunnel_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(id2, id);

    // Removing the service closes its tunnel.
    srv.ok(&["service", "rm", "web"]);
    let t = tunnel_state(&srv, &id2);
    assert_eq!(t["state"], "closed");
    assert_eq!(
        t["events"].as_array().unwrap().last().unwrap()["body"],
        "service removed"
    );
}

/// `--tunnel` is refused on a scheduled service (by the CLI and by the
/// server) and on a server with tunnels off, with a clear error; nothing is
/// declared.
#[test]
fn a_service_tunnel_needs_a_long_running_service_and_tunnels_on() {
    let (dir, srv) = start("[server]\ndomain = \"axe.lan\"\n");
    ops_bot(&srv, dir.path());
    let out = srv.run(&[
        "service",
        "set",
        "job",
        "--command",
        "true",
        "--cron",
        "*/5 * * * *",
        "--tunnel",
        "3000",
        "--owner",
        "bot:ops",
    ]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("--tunnel"),
        "{out:?}"
    );
    let r = ureq::put(&format!("{}/api/services/job", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"service":{"command":"true","tunnel":3000,
            "schedule":{"cron":"*/5 * * * *"}},"owner":"bot:ops"}));
    let ureq::Error::Status(400, r) = r.unwrap_err() else {
        panic!("want 400")
    };
    let err = r.into_string().unwrap();
    assert!(
        err.contains("a scheduled service cannot declare a tunnel"),
        "{err}"
    );
    assert!(srv
        .ok(&["service", "list", "--owner", "bot:ops"])
        .contains("no services"));

    for cfg in [
        "",
        "[server]\ndomain = \"axe.lan\"\n[tunnels]\nenabled = false\n",
    ] {
        let (dir, srv) = start(cfg);
        ops_bot(&srv, dir.path());
        let out = srv.run(&[
            "service",
            "set",
            "web",
            "--command",
            "sleep 30",
            "--tunnel",
            "3000",
            "--owner",
            "bot:ops",
        ]);
        assert!(!out.status.success(), "{cfg}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            err.contains("tunnels are not enabled on this server"),
            "{cfg}: {err}"
        );
        assert!(srv
            .ok(&["service", "list", "--owner", "bot:ops"])
            .contains("no services"));
        // Without --tunnel a service is fine.
        srv.ok(&[
            "service",
            "set",
            "web",
            "--command",
            "sleep 30",
            "--owner",
            "bot:ops",
        ]);
    }
}

/// `axe service set --tunnel PORT --public` declares a public tunnel:
/// marked in the service and the tunnel, reached with no sign-in (no
/// hand-off, no cookie). Switching visibility gives the service a new
/// tunnel (a new address) and closes the old one with the reason, so an
/// address shared while private never turns public. `--public` without
/// `--tunnel` is refused.
#[test]
fn a_service_tunnel_can_be_public_and_switching_gives_a_new_address() {
    let (dir, srv) = start("[server]\ndomain = \"axe.lan\"\n");
    ops_bot(&srv, dir.path());
    let set = |extra: &[&str]| {
        let base = [
            "service",
            "set",
            "web",
            "--command",
            "sleep 30",
            "--tunnel",
            "5173",
            "--owner",
            "bot:ops",
        ];
        srv.ok(&[&base[..], extra].concat())
    };
    let out = set(&[]);
    assert!(!out.contains(" public"), "{out}");
    let private = service(&srv, "web")["tunnel_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(tunnel_state(&srv, &private)["visibility"], "private");
    assert!(service(&srv, "web").get("tunnel_public").is_none());

    let out = set(&["--public"]);
    let s = service(&srv, "web");
    assert_eq!(s["tunnel_public"], true);
    let public = s["tunnel_id"].as_str().unwrap().to_string();
    assert_ne!(public, private, "a new address for a new visibility");
    assert!(
        out.contains(&format!("tunnel http://t-{public}.axe.lan/ public")),
        "{out}"
    );
    let old = tunnel_state(&srv, &private);
    assert_eq!(old["state"], "closed");
    assert_eq!(
        old["events"].as_array().unwrap().last().unwrap()["body"],
        "visibility changed to public"
    );
    let t = tunnel_state(&srv, &public);
    assert_eq!(
        (&t["visibility"], &t["state"]),
        (&json!("public"), &json!("open"))
    );
    assert_eq!(
        t["events"][0]["body"], "http://127.0.0.1:5173, public",
        "the audit marks it public"
    );
    // No node here: no sign-in is asked (no hand-off, no 401); the server
    // goes straight to the app, which no node binds (502/504).
    let (status, h, _) = get(&srv, &format!("t-{public}.axe.lan"), "/", NAVIGATE);
    assert!(!matches!(status, 302 | 401), "{status} {h:?}");
    assert!(!h.contains_key("set-cookie"), "{h:?}");
    // The old private address is gone, not opened.
    let (status, _, _) = get(&srv, &format!("t-{private}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 404);
    // A plain redeclaration keeps the public id.
    set(&["--public"]);
    assert_eq!(service(&srv, "web")["tunnel_id"], public.as_str());
    let text = srv.ok(&["tunnel", "list"]);
    let row = text.lines().find(|l| l.starts_with(&public)).unwrap();
    assert!(row.contains("\tpublic\t"), "{row}");
    let show = srv.ok(&["tunnel", "show", &public]);
    assert!(show.contains("visibility: public"), "{show}");

    // Back to private: another new address, the public one closed.
    set(&[]);
    let back = service(&srv, "web")["tunnel_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(back != public && back != private);
    assert_eq!(tunnel_state(&srv, &back)["visibility"], "private");
    assert_eq!(tunnel_state(&srv, &public)["state"], "closed");
    let (status, _, _) = get(&srv, &format!("t-{back}.axe.lan"), "/", NAVIGATE);
    assert_eq!(status, 302, "a private one hands off to the portal again");

    // --public needs --tunnel: the CLI and the server refuse it.
    let out = srv.run(&[
        "service",
        "set",
        "bare",
        "--command",
        "true",
        "--public",
        "--owner",
        "bot:ops",
    ]);
    assert!(!out.status.success());
    let out = srv.run(&[
        "service",
        "set",
        "bare",
        "--command",
        "true",
        "--owner",
        "bot:ops",
    ]);
    assert!(out.status.success());
    let r = ureq::put(&format!("{}/api/services/bare", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"service":{"command":"true","tunnel_public":true},"owner":"bot:ops"}));
    let Err(ureq::Error::Status(code, resp)) = r else {
        panic!("accepted: {r:?}");
    };
    let body = resp.into_string().unwrap();
    assert_eq!(code, 400, "{body}");
    assert!(body.contains("needs a tunnel"), "{body}");
}
