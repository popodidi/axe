//! Multi-node services and tunnels (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, "Services and
//! tunnels": ST-1 A, ST-2 B, ST-3 A and the bugs reproduced in its review)
//! against a real server with two enrolled nodes, `a` and `b`, each
//! speaking with its own key (`node_binding = "enforce"`). Bot `x` is
//! allowed on both, bot `y` on `a` only.
//!
//! - T1 / ST-3 A: an ad-hoc tunnel opened from a run binds to the run's
//!   node, and naming another is refused; the owner names one of the bot's
//!   allowed nodes when it has several.
//! - S2a + T3a / T3b: a service moves only once its old node stopped it;
//!   the old node's reports (at a stale fence) never take its status or its
//!   tunnel back; an unbound service's tunnel closes and stays closed.
//! - S2b: a node raises a service notice only for a service it runs, of
//!   the bot the notice names.
//! - T2: disallowing a node closes the bot's tunnels on that node only.
//! - S3: a service token records its node and dies when the bot leaves the
//!   node, when the node is removed, and when its lease lapses.
//! - ST-1 A: services never float: disallowing their node leaves them
//!   unbound, and the bot is told how the owner moves them.
//! - A service does not leave a node that is away and was never told that
//!   another one may run it, until the owner says that it stopped there.
//! - ST-2 B, partition: a real node that loses the server for the
//!   self-fence time kills the services it runs under a fence (a bot on
//!   two nodes), keeps the others (single-node parity), and runs them again
//!   once the server is back.
mod common;

use std::path::Path;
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

/// A request with `bearer` (and a JSON body for writes): its status and body.
fn call(srv: &Server, method: &str, path: &str, bearer: &str, body: Option<Value>) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"))
        .set("Host", "axe.lan");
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

fn start(dir: &Path, env: &[(&str, &str)]) -> Server {
    let config = dir.join("config.toml");
    std::fs::write(
        &config,
        "[server]\nnode_binding = \"enforce\"\ndomain = \"axe.lan\"\n",
    )
    .unwrap();
    Server::start_with(dir, &config, Some(TOKEN), &[], env)
}

/// A registered stand-in node: its id, key and generation.
struct Node {
    id: &'static str,
    key: String,
    generation: String,
}

impl Node {
    fn register(srv: &Server, id: &'static str, key: String) -> Node {
        let (s, reg) = call(
            srv,
            "POST",
            "/api/dispatcher/register",
            &key,
            Some(json!({"protocol":axe::version::PROTOCOL,"id": id, "generation": ""})),
        );
        assert_eq!(s, 200, "{reg}");
        Node {
            id,
            key,
            generation: reg["generation"].as_str().unwrap().to_string(),
        }
    }

    /// The server takes the node's report of `statuses` at `fences`
    /// (`service::sync`, as for a `service_status` on its link: the link
    /// itself is `push_services.rs`'s); its declarations by name.
    fn report(
        &self,
        srv: &Server,
        statuses: Value,
        fences: Value,
    ) -> std::collections::BTreeMap<String, Value> {
        let mut c = axe::db::open(&srv.db).unwrap();
        let synced = axe::service::sync(
            &mut c,
            self.id,
            &self.generation,
            &serde_json::from_value(statuses).unwrap(),
            &axe::service::Leases {
                fences: serde_json::from_value(fences).unwrap(),
                ..Default::default()
            },
            &axe::node_bind::Scope {
                enforce: true,
                ..axe::node_bind::Scope::unbound(self.id)
            },
            Some(&axe::service::Tunnels {
                ttl: 3600,
                caps: Default::default(),
                node: None,
            }),
            axe::remote::epoch(),
        )
        .unwrap();
        synced
            .services
            .into_iter()
            .map(|s| (s.name.clone(), json!(s)))
            .collect()
    }

    fn mint(&self, srv: &Server, service: &str, fence: Option<i64>) -> (u16, Value) {
        call(
            srv,
            "POST",
            "/api/dispatcher/service-token",
            &self.key,
            Some(json!({"id": self.id, "generation": self.generation,
                "service": service, "fence": fence})),
        )
    }
}

fn running(pid: u32) -> Value {
    json!({"state": "running", "pid": pid, "started_at": format!("p{pid}")})
}

fn enroll(srv: &Server, name: &str) -> String {
    let v: Value = serde_json::from_str(&srv.ok(&["node", "add", name, "--json"])).unwrap();
    v["secret"].as_str().unwrap().to_string()
}

fn bot_spec(base: &Path, name: &str) -> std::path::PathBuf {
    let spec = base.join(format!("{name}.json"));
    std::fs::write(
        &spec,
        json!({"name": name, "agent": "codex", "identity": "I", "conduct": "C",
            "notes": "", "nudge_after": null})
        .to_string(),
    )
    .unwrap();
    spec
}

/// Nodes `a` and `b` enrolled and registered; bot `x` allowed on [a, b],
/// bot `y` on [a].
fn two_nodes(srv: &Server, base: &Path) -> (Node, Node) {
    let ka = enroll(srv, "a");
    let kb = enroll(srv, "b");
    for bot in ["x", "y"] {
        let spec = bot_spec(base, bot);
        srv.ok(&[
            "bot",
            "add",
            "--file",
            spec.to_str().unwrap(),
            "--node",
            "a",
        ]);
    }
    srv.ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    (Node::register(srv, "a", ka), Node::register(srv, "b", kb))
}

fn tunnel(srv: &Server, id: &str) -> Value {
    srv.get(&format!("/api/tunnels/{id}"))
}

fn service(srv: &Server, name: &str) -> Value {
    srv.get(&format!("/api/services/{name}"))
}

/// A live bot run of `bot` on node `node` and its run token.
fn run_token(srv: &Server, bot: &str, node: &str) -> String {
    let c = axe::db::open(&srv.db).unwrap();
    c.execute(
        "INSERT INTO bot_runs (bot_id, agent, mode, claim, dispatcher, generation, started_at)
         SELECT id, 'botrun', 'fresh', ?2, ?3, 'g', '2026-12-20T00:00:00Z' FROM bots WHERE name=?1",
        rusqlite::params![bot, format!("c-{node}"), node],
    )
    .unwrap();
    let run = c.last_insert_rowid();
    axe::iam::mint(
        &c,
        &axe::iam::NewToken {
            principal: format!("bot:{bot}"),
            kind: axe::iam::RUN.into(),
            run_id: Some(run),
            node: Some(format!("node:{node}")),
            ..Default::default()
        },
        &axe::iam::By::system(),
        axe::remote::epoch(),
    )
    .unwrap()
    .1
}

/// T1 / ST-3 A and T2.
#[test]
fn ad_hoc_tunnels_follow_their_runs_node_and_close_only_where_the_bot_left() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (_a, _b) = two_nodes(&srv, &base);
    let add = |bearer: &str, body: Value| call(&srv, "POST", "/api/tunnels", bearer, Some(body));
    // The owner names the node of a bot allowed on two (G3 checked).
    let (s, v) = add(TOKEN, json!({"target": "3000", "owner": "bot:x"}));
    assert_eq!(s, 400, "{v}");
    assert!(v["error"].as_str().unwrap().contains("--node"), "{v}");
    let (s, v) = add(
        TOKEN,
        json!({"target": "3000", "owner": "bot:x", "node": "c"}),
    );
    assert_eq!(s, 403, "{v}");
    let (s, on_a) = add(
        TOKEN,
        json!({"target": "3000", "owner": "bot:x", "node": "a"}),
    );
    assert_eq!(s, 201, "{on_a}");
    assert_eq!(on_a["node"], "a");
    // y lives on one node: no --node needed.
    let (s, v) = add(TOKEN, json!({"target": "3000", "owner": "bot:y"}));
    assert_eq!((s, v["node"].clone()), (201, json!("a")), "{v}");
    // T1: x's run on b (spilled over) opens a tunnel: bound to b.
    let rb = run_token(&srv, "x", "b");
    let (s, on_b) = add(&rb, json!({"target": "3000", "owner": "bot:x"}));
    assert_eq!(s, 201, "{on_b}");
    assert_eq!(on_b["node"], "b", "a run's tunnel binds to the run's node");
    let (s, v) = add(
        &rb,
        json!({"target": "3000", "owner": "bot:x", "node": "a"}),
    );
    assert_eq!(s, 403, "a run never binds a tunnel to another node: {v}");
    assert!(v["error"].as_str().unwrap().contains("node:b"), "{v}");
    let (s, v) = add(
        &rb,
        json!({"target": "3000", "owner": "bot:x", "node": "b"}),
    );
    assert_eq!(s, 201, "{v}");
    let id = |t: &Value| t["id"].as_str().unwrap().to_string();
    axe::db::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE bot_runs SET ended_at='2026-12-20T00:01:00Z', exit_code=0",
            [],
        )
        .unwrap();
    // T2.1: disallowing b closes x's tunnels on b, not on a.
    srv.ok(&["bot", "set", "x", "--disallow-node", "b", "--why", "test"]);
    assert_eq!(tunnel(&srv, &id(&on_b))["state"], "closed");
    assert_eq!(tunnel(&srv, &id(&on_a))["state"], "open");
    // T2.2: disallowing a (the first) closes x's tunnels on a only.
    srv.ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    let (_, on_b) = add(
        TOKEN,
        json!({"target": "3000", "owner": "bot:x", "node": "b"}),
    );
    srv.ok(&["bot", "set", "x", "--disallow-node", "a", "--why", "test"]);
    assert_eq!(tunnel(&srv, &id(&on_a))["state"], "closed");
    assert_eq!(tunnel(&srv, &id(&on_b))["state"], "open");
}

/// S2a + T3a / T3b and ST-1 A.
#[test]
fn a_moved_service_runs_on_one_node_and_stale_reports_change_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    // A bot on two nodes names its service's node.
    let out = srv.run(&[
        "service",
        "set",
        "web",
        "--owner",
        "bot:x",
        "--command",
        "sleep 30",
        "--tunnel",
        "5173",
    ]);
    assert!(!out.status.success());
    srv.ok(&[
        "service",
        "set",
        "web",
        "--owner",
        "bot:x",
        "--command",
        "sleep 30",
        "--tunnel",
        "5173",
        "--node",
        "a",
    ]);
    let tid = service(&srv, "web")["tunnel_id"]
        .as_str()
        .unwrap()
        .to_string();
    let d = a.report(&srv, json!({}), json!({}));
    let fa = d["web"]["fence"]
        .as_i64()
        .expect("a fence for a bot on two nodes");
    assert!(d["web"].get("node").is_none(), "{}", d["web"]);
    assert!(!b.report(&srv, json!({}), json!({})).contains_key("web"));
    a.report(&srv, json!({"web": running(10)}), json!({"web": fa}));
    assert_eq!(service(&srv, "web")["status"]["dispatcher"], "a");
    assert_eq!(tunnel(&srv, &tid)["node"], "a");
    // Moved to b: the tunnel follows at once under the same id, but b
    // waits until a stopped it.
    let web = |node: &str| {
        srv.ok(&[
            "service",
            "set",
            "web",
            "--owner",
            "bot:x",
            "--command",
            "sleep 30",
            "--tunnel",
            "5173",
            "--node",
            node,
        ]);
    };
    web("b");
    assert_eq!(tunnel(&srv, &tid)["node"], "b");
    assert!(!b.report(&srv, json!({}), json!({})).contains_key("web"));
    // a still runs it: its report counts, but takes nothing back (T3a).
    let d = a.report(&srv, json!({"web": running(10)}), json!({"web": fa}));
    assert!(!d.contains_key("web"), "a stops it");
    assert_eq!(tunnel(&srv, &tid)["node"], "b");
    a.report(
        &srv,
        json!({"web": {"state": "stopped"}}),
        json!({"web": fa}),
    );
    let d = b.report(&srv, json!({}), json!({}));
    let fb = d["web"]["fence"].as_i64().unwrap();
    assert!(fb > fa);
    b.report(&srv, json!({"web": running(20)}), json!({"web": fb}));
    // S2a: a's late report (at its old fence) is ignored.
    a.report(&srv, json!({"web": running(10)}), json!({"web": fa}));
    let st = service(&srv, "web")["status"].clone();
    assert_eq!(
        (st["dispatcher"].clone(), st["pid"].clone()),
        (json!("b"), json!(20))
    );
    assert_eq!(tunnel(&srv, &tid)["node"], "b");
    // a token for the stale fence is refused (409 stale_fence).
    let (s, v) = a.mint(&srv, "web", Some(fa));
    assert_eq!(s, 409, "{v}");
    // ST-1 A + T3b: b is disallowed: web is unbound (it never floats to
    // a), its tunnel closes and no report opens it again.
    srv.ok(&["bot", "set", "x", "--disallow-node", "b", "--why", "test"]);
    assert_eq!(tunnel(&srv, &tid)["state"], "closed");
    let events = srv.get("/api/bots/x/events");
    assert!(
        events
            .to_string()
            .contains("\\\"action\\\":\\\"unbound\\\""),
        "x hears that web is unbound: {events}"
    );
    let wakes = srv.get("/api/bots/x/wakes");
    assert!(
        wakes.to_string().contains("axe service set web --command"),
        "{wakes}"
    );
    assert!(!a.report(&srv, json!({}), json!({})).contains_key("web"));
    assert_eq!(tunnel(&srv, &tid)["state"], "closed");
    // The owner moves it: open again under the same id, on a.
    web("a");
    assert_eq!(service(&srv, "web")["tunnel_id"], tid);
    let t = tunnel(&srv, &tid);
    assert_eq!(
        (t["state"].clone(), t["node"].clone()),
        (json!("open"), json!("a"))
    );
}

/// Node `a` is away (it has no link here) and was told to run the services of
/// a bot that lived on it alone: it may run them for good. Every way to move
/// one says so and changes nothing; the owner's word moves it.
#[test]
fn a_service_leaves_a_node_that_may_keep_it_only_on_the_owners_word() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    let set = |name: &str, owner: &str, more: &[&str]| {
        let mut args = vec!["service", "set", name, "--owner", owner];
        args.extend(["--command", "sleep 30"]);
        args.extend(more);
        srv.run(&args)
    };
    let said = |o: std::process::Output| {
        assert!(!o.status.success());
        String::from_utf8_lossy(&o.stderr).into_owned()
    };
    let gets = |n: &Node, name: &str| n.report(&srv, json!({}), json!({})).contains_key(name);
    assert!(set("ys", "bot:y", &[]).status.success());
    assert!(a.report(&srv, json!({}), json!({})).contains_key("ys"));
    a.report(&srv, json!({"ys": running(7)}), json!({}));
    assert_eq!(service(&srv, "ys")["may_still_run"], "a");

    // The bot moves, alone or with all of its node.
    let refused = |e: &str| {
        for part in [
            "node a is not connected",
            "ys",
            "axe node rm a",
            "--old-node-stopped",
        ] {
            assert!(e.contains(part), "{part}: {e}");
        }
    };
    refused(&said(
        srv.run(&["bot", "set", "y", "--node", "b", "--why", "t"]),
    ));
    let plan = |more: &[&str]| {
        let mut args = vec!["node", "migrate", "a", "b", "--why", "t"];
        args.extend(["--dry-run", "--json"]);
        args.extend(more);
        let v: Value = serde_json::from_slice(&srv.run(&args).stdout).unwrap();
        let mut of = v["bots"].as_array().unwrap().iter();
        of.find(|m| m["bot"] == "y").cloned().unwrap()
    };
    let ask = plan(&[]);
    assert_eq!(ask["may_still_run"], json!(["ys"]), "{ask}");
    let named = |m: &Value| m["problems"].to_string().contains("--old-node-stopped");
    assert!(named(&ask), "{ask}");
    let sure = plan(&["--old-node-stopped"]);
    assert_eq!(sure["may_still_run"], json!(["ys"]), "still said: {sure}");
    assert!(!named(&sure), "{sure}");

    // A second node is allowed, and the service alone moves.
    srv.ok(&["bot", "set", "y", "--allow-node", "b", "--why", "t"]);
    refused(&said(set("ys", "bot:y", &["--node", "b"])));
    let path = "/api/services/ys";
    let body = json!({"service": {"command": "sleep 30", "restart": "always"}, "owner": "bot:y", "node": "b"});
    let (s, v) = call(&srv, "PUT", path, TOKEN, Some(body.clone()));
    assert_eq!((s, &v["code"]), (409, &json!("node_may_still_run")), "{v}");
    assert_eq!((&v["node"], &v["services"]), (&json!("a"), &json!(["ys"])));
    // Gone and declared anew is the same service to that node.
    srv.ok(&["service", "rm", "ys"]);
    refused(&said(set("ys", "bot:y", &["--node", "b"])));
    // Where it is, it can be declared as often as one likes.
    assert!(set("ys", "bot:y", &["--node", "a"]).status.success());
    assert!(!gets(&b, "ys"), "nothing moved");

    // Only the owner knows; its bot does not.
    let mut sure = body;
    sure["old_node_stopped"] = json!(true);
    let bot = run_token(&srv, "y", "b");
    let (s, v) = call(&srv, "PUT", path, &bot, Some(sure.clone()));
    assert_eq!(s, 403, "{v}");
    assert!(!gets(&b, "ys"), "a bot's word moves nothing");
    let (s, v) = call(&srv, "PUT", path, TOKEN, Some(sure));
    assert_eq!(s, 200, "{v}");
    assert!(gets(&b, "ys"), "the owner's word moves it at once");
    assert!(service(&srv, "ys").get("waiting").is_none());
}

/// Sets a service's lease, as an event this test has no node for would.
fn lease(srv: &Server, sql: &str) {
    let n = axe::db::open(&srv.db).unwrap().execute(sql, []).unwrap();
    assert_eq!(n, 1, "{sql}");
}

/// The owner's word is for the node they were told of. A service that waits
/// for a node from before goes on waiting for that one.
#[test]
fn the_owners_word_frees_only_what_the_node_just_left_may_run() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    let c = Node::register(&srv, "c", enroll(&srv, "c"));
    let set = |name: &str| {
        srv.ok(&[
            "service",
            "set",
            name,
            "--owner",
            "bot:y",
            "--command",
            "sleep 30",
        ]);
    };
    let got = |n: &Node| n.report(&srv, json!({}), json!({}));
    set("first");
    assert!(got(&a).contains_key("first"));
    // The bot moves to b just before anybody knows that a is away.
    lease(
        &srv,
        "UPDATE work_leases SET state='shared' WHERE work_id='first'",
    );
    srv.ok(&["bot", "set", "y", "--node", "b", "--why", "t"]);
    lease(
        &srv,
        "UPDATE work_leases SET state='running' WHERE work_id='first'",
    );
    set("second");
    let on_b = got(&b);
    assert!(on_b.contains_key("second") && !on_b.contains_key("first"));
    // Then b is away too.
    let to_c = |more: &[&str]| {
        let mut args = vec!["bot", "set", "y", "--node", "c", "--why", "t"];
        args.extend(more);
        srv.run(&args)
    };
    let said = String::from_utf8_lossy(&to_c(&[]).stderr).into_owned();
    assert!(said.contains("node b is not connected"), "{said}");
    assert!(said.contains("second") && !said.contains("first"), "{said}");
    assert!(to_c(&["--old-node-stopped"]).status.success());
    let on_c = got(&c);
    assert!(on_c.contains_key("second"));
    assert!(!on_c.contains_key("first"), "a may still run it");
    let first = service(&srv, "first");
    let why = first["waiting"].as_str().unwrap();
    assert!(why.contains("node a is not connected"), "{why}");
}

/// A server from before this rule dropped the lease of a node that was away
/// for a minute, whatever it ran. This one gives it back at its start, but not
/// one that it freed itself.
#[test]
fn a_new_server_knows_what_an_old_one_forgot() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    srv.ok(&[
        "service",
        "set",
        "ys",
        "--owner",
        "bot:y",
        "--command",
        "sleep 30",
    ]);
    a.report(&srv, json!({}), json!({}));
    a.report(&srv, json!({"ys": running(7)}), json!({}));
    lease(&srv, "DELETE FROM work_leases WHERE work_id='ys'");
    srv.ok(&["bot", "set", "y", "--allow-node", "b", "--why", "t"]);
    drop(srv);

    let srv = start(&base, &[]);
    assert_eq!(service(&srv, "ys")["may_still_run"], "a");
    let to_b = |more: &[&str]| {
        let mut args = vec!["service", "set", "ys", "--owner", "bot:y"];
        args.extend(["--command", "sleep 30", "--node", "b"]);
        args.extend(more);
        srv.run(&args).status.success()
    };
    assert!(!to_b(&[]));
    assert!(to_b(&["--old-node-stopped"]));
    drop(srv);

    let srv = start(&base, &[]);
    let got = b.report(&srv, json!({}), json!({}));
    assert!(
        got.contains_key("ys"),
        "the owner's word outlasts a restart"
    );
}

/// A node that knows that another one may run the service stops it by itself:
/// it moves with no question, and says what it waits for meanwhile.
#[test]
fn a_service_leaves_a_node_that_knows_it_is_shared_unasked_and_says_why_it_waits() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    let set = |node: &str| {
        srv.ok(&[
            "service",
            "set",
            "xs",
            "--owner",
            "bot:x",
            "--command",
            "sleep 30",
            "--node",
            node,
        ]);
    };
    set("a");
    let fence = a.report(&srv, json!({}), json!({}))["xs"]["fence"].clone();
    a.report(&srv, json!({"xs": running(7)}), json!({ "xs": fence }));
    assert!(service(&srv, "xs").get("may_still_run").is_none());
    set("b");
    assert!(!b.report(&srv, json!({}), json!({})).contains_key("xs"));
    let why = service(&srv, "xs")["waiting"].to_string();
    assert!(
        why.contains("node a may still run it, for a minute"),
        "{why}"
    );
    let list = srv.ok(&["service", "list", "--all"]);
    assert!(list.contains("waiting: node a"), "{list}");
}

/// S2b: notices only from the node that runs the services.
#[test]
fn a_node_raises_notices_only_for_services_it_runs() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    srv.ok(&[
        "service",
        "set",
        "ys",
        "--owner",
        "bot:y",
        "--command",
        "sleep 30",
    ]);
    let wakes = |srv: &Server| srv.get("/api/bots/y/wakes").as_array().unwrap().len();
    let before = wakes(&srv);
    let notice = |n: &Node, id: Option<&str>, bot: &str| {
        let mut body = json!({"bot": bot, "kind": "escalate", "services": ["ys"],
            "text": "keeps crashing", "key": format!("k-{}-{id:?}", n.id)});
        if let Some(id) = id {
            body["id"] = json!(id);
        }
        call(
            &srv,
            "POST",
            "/api/dispatcher/service-notice",
            &n.key,
            Some(body),
        )
    };
    // No node holds ys yet, and it is a's: refused, not failed. The node
    // sends a failed notice again, and its later ones wait behind it.
    let (s, v) = notice(&b, Some("b"), "y");
    assert_eq!(s, 403, "{v}");
    let fa = a.report(&srv, json!({}), json!({}))["ys"]["fence"].clone();
    assert!(fa.is_null(), "a bot on one node runs no fence: {fa}");
    // b does not run ys: refused, by its own id, by none (its key's node)
    // or naming a (the node gate).
    for id in [Some("b"), None, Some("a")] {
        let (s, v) = notice(&b, id, "y");
        assert!(s == 403 || s == 409, "b's notice ({id:?}) got {s}: {v}");
    }
    // a may not wake another bot with y's service.
    let (s, v) = notice(&a, Some("a"), "x");
    assert_eq!(s, 403, "{v}");
    assert_eq!(wakes(&srv), before, "no refused notice woke y");
    let (s, v) = notice(&a, Some("a"), "y");
    assert_eq!(s, 200, "{v}");
    assert_eq!(wakes(&srv), before + 1);
}

/// S3: a service token records its node and dies with it.
#[test]
fn service_tokens_die_when_their_node_goes() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (_a, b) = two_nodes(&srv, &base);
    srv.ok(&[
        "service",
        "set",
        "xs",
        "--owner",
        "bot:x",
        "--command",
        "sleep 30",
        "--api-token",
        "--node",
        "b",
    ]);
    let mint = |srv: &Server| -> String {
        let f = b.report(srv, json!({}), json!({}))["xs"]["fence"]
            .as_i64()
            .unwrap();
        let (s, v) = b.mint(srv, "xs", Some(f));
        assert_eq!(s, 200, "{v}");
        v["token"].as_str().unwrap().to_string()
    };
    let works = |t: &str| call(&srv, "GET", "/api/bots/x", t, None).0 == 200;
    let t = mint(&srv);
    assert!(works(&t));
    let c = axe::db::open(&srv.db).unwrap();
    let node: Option<String> = c
        .query_row(
            "SELECT node FROM tokens WHERE context_id='service:xs' AND revoked_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(node.as_deref(), Some("node:b"));
    // A service token is no node key: b's node view still counts one key.
    assert_eq!(srv.get("/api/nodes/b")["keys"], 1);
    srv.ok(&["bot", "set", "x", "--disallow-node", "b", "--why", "test"]);
    assert!(!works(&t), "disallowing the node revokes it");
    srv.ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    srv.ok(&[
        "service",
        "set",
        "xs",
        "--owner",
        "bot:x",
        "--command",
        "sleep 30",
        "--api-token",
        "--node",
        "b",
    ]);
    let t = mint(&srv);
    assert!(works(&t));
    srv.ok(&["node", "rm", "b", "--force", "--note", "test"]);
    assert!(!works(&t), "removing the node revokes it");
}

/// A removed node that says nothing more may still run its service: nobody
/// gets it before its lease ran out. Not by removing the node again, nor by
/// declaring the service anew, nor by a new node of the same name; and a
/// server that starts in between still knows.
#[test]
fn a_removed_nodes_service_waits_until_its_lease_ran_out() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(&base, &[]);
    let (a, b) = two_nodes(&srv, &base);
    let set = |srv: &Server, node: &str| {
        srv.ok(&[
            "service",
            "set",
            "xs",
            "--owner",
            "bot:x",
            "--command",
            "sleep 30",
            "--node",
            node,
        ]);
    };
    let gets = |srv: &Server, n: &Node| n.report(srv, json!({}), json!({})).contains_key("xs");
    let until = |srv: &Server| -> i64 {
        axe::db::open(&srv.db)
            .unwrap()
            .query_row(
                "SELECT expires_at FROM work_leases WHERE work_kind='service' AND work_id='xs'",
                [],
                |r| r.get(0),
            )
            .unwrap()
    };
    set(&srv, "b");
    let old = b.report(&srv, json!({}), json!({}))["xs"]["fence"].clone();
    b.report(&srv, json!({"xs": running(7)}), json!({ "xs": old }));
    let ends = until(&srv);
    srv.ok(&["node", "rm", "b", "--force", "--note", "test"]);
    set(&srv, "a");
    assert!(!gets(&srv, &a), "b may still run it");
    let out = srv.run(&["node", "rm", "b", "--force", "--note", "again"]);
    assert!(!out.status.success());
    assert!(!gets(&srv, &a), "removed twice");
    srv.ok(&["service", "stop", "xs"]);
    srv.ok(&["service", "start", "xs"]);
    assert!(!gets(&srv, &a), "switched off and on");
    srv.ok(&["service", "rm", "xs"]);
    assert!(!gets(&srv, &a), "deleted");
    set(&srv, "a");
    assert!(!gets(&srv, &a), "declared anew");
    drop(srv);
    let srv = start(&base, &[]);
    assert!(!gets(&srv, &a), "the server started again");
    // Another machine under the removed node's name is not that node.
    let b = Node::register(&srv, "b", enroll(&srv, "b"));
    srv.ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    set(&srv, "b");
    assert!(!gets(&srv, &b), "a new node of the same name");
    assert_eq!(until(&srv), ends, "none of it makes the wait longer");
    // The time is over.
    axe::db::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE work_leases SET expires_at=?1",
            [axe::remote::epoch()],
        )
        .unwrap();
    wait("the new node gets it", 30, || gets(&srv, &b));
}

/// S3 and ST-2 B: a node that stops reporting loses its service leases
/// after the lease time; the token goes with them and the service's node
/// takes it again under a new fence.
#[test]
fn a_lapsed_service_lease_revokes_its_token() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let srv = start(
        &base,
        &[
            ("AXE_LEASE_TTL_SECONDS", "2"),
            ("AXE_REATTACH_GRACE_SECONDS", "0"),
        ],
    );
    let (a, b) = two_nodes(&srv, &base);
    srv.ok(&[
        "service",
        "set",
        "xs",
        "--owner",
        "bot:x",
        "--command",
        "sleep 30",
        "--api-token",
        "--node",
        "b",
    ]);
    let f1 = b.report(&srv, json!({}), json!({}))["xs"]["fence"]
        .as_i64()
        .unwrap();
    let (s, v) = b.mint(&srv, "xs", Some(f1));
    assert_eq!(s, 200, "{v}");
    let t = v["token"].as_str().unwrap().to_string();
    srv.ok(&[
        "service",
        "set",
        "ys",
        "--owner",
        "bot:y",
        "--command",
        "sleep 30",
        "--api-token",
    ]);
    assert!(a.report(&srv, json!({}), json!({}))["ys"]["fence"].is_null());
    let (s, v) = a.mint(&srv, "ys", None);
    assert_eq!(s, 200, "{v}");
    let ty = v["token"].as_str().unwrap().to_string();
    b.report(&srv, json!({"xs": running(7)}), json!({ "xs": f1 }));
    a.report(&srv, json!({"ys": running(8)}), json!({}));
    // Neither node says anything more: the time of both leases is over.
    axe::db::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE work_leases SET expires_at=?1",
            [axe::remote::epoch() + 1],
        )
        .unwrap();
    wait("the lease lapses and its token goes", 30, || {
        call(&srv, "GET", "/api/bots/x", &t, None).0 == 401
    });
    // A one-node bot's service is never fenced: it keeps running on its
    // node, and keeps its lease and its token.
    assert_eq!(call(&srv, "GET", "/api/bots/y", &ty, None).0, 200);
    assert_eq!(service(&srv, "ys")["may_still_run"], "a");
    let f2 = b.report(&srv, json!({}), json!({}))["xs"]["fence"]
        .as_i64()
        .unwrap();
    assert!(f2 > f1);
    let (s, _) = b.mint(&srv, "xs", Some(f1));
    assert_eq!(s, 409, "the old fence mints nothing");
}

/// The config of real node `name` under `base`.
fn node_config(base: &Path, name: &str) -> std::path::PathBuf {
    let dir = base.join(name);
    std::fs::create_dir_all(dir.join("home")).unwrap();
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            "workspace_root={ws:?}\nlog_dir={logs:?}\npoll_seconds=1\n",
            ws = dir.join("ws").to_str().unwrap(),
            logs = dir.join("logs").to_str().unwrap(),
        ),
    )
    .unwrap();
    common::test_runtimes(&cfg);
    cfg
}

/// ST-2 B partition: a real node that hears nothing from the server for
/// the self-fence time kills the services it runs under a fence (bot x,
/// on two nodes) and keeps a one-node bot's (y); back in touch, it runs
/// them again.
#[test]
fn a_node_cut_off_from_the_server_fences_its_multi_node_services() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let cfg = node_config(&base, "server");
    let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);
    let ka = enroll(&srv, "a");
    enroll(&srv, "b");
    for bot in ["x", "y"] {
        let spec = bot_spec(&base, bot);
        srv.ok(&[
            "bot",
            "add",
            "--file",
            spec.to_str().unwrap(),
            "--node",
            "a",
        ]);
    }
    srv.ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    for (name, owner) in [("xs", "bot:x"), ("ys", "bot:y")] {
        let cmd = format!("echo $$ > {}/{name}.pid; exec sleep 300", base.display());
        srv.ok(&[
            "service",
            "set",
            name,
            "--owner",
            owner,
            "--command",
            &cmd,
            "--node",
            "a",
        ]);
    }
    let home = base.join("a").join("home");
    let node_cfg = node_config(&base, "a");
    let node = srv.dispatcher(
        &[],
        &[
            ("AXE_CONFIG", node_cfg.to_str().unwrap()),
            ("AXE_TOKEN", &ka),
            ("HOME", home.to_str().unwrap()),
            ("AXE_SELF_FENCE_SECONDS", "15"),
        ],
    );
    let pid = |name: &str| -> Option<i32> {
        std::fs::read_to_string(base.join(format!("{name}.pid")))
            .ok()?
            .trim()
            .parse()
            .ok()
    };
    let alive = |p: i32| {
        std::fs::read_to_string(format!("/proc/{p}/stat")).is_ok_and(|s| {
            s.rsplit(')')
                .next()
                .is_some_and(|r| !r.trim_start().starts_with('Z'))
        })
    };
    wait("both services start", 60, || {
        pid("xs").is_some_and(alive) && pid("ys").is_some_and(alive)
    });
    let (xs, ys) = (pid("xs").unwrap(), pid("ys").unwrap());
    let server = srv.child.id() as i32;
    unsafe { libc::kill(server, libc::SIGSTOP) };
    let fenced = {
        let deadline = Instant::now() + Duration::from_secs(35);
        while alive(xs) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        !alive(xs)
    };
    let kept = alive(ys);
    unsafe { libc::kill(server, libc::SIGCONT) };
    if !fenced {
        drop(srv);
        unsafe { libc::kill(node.0.id() as i32, libc::SIGKILL) };
        let out = node.wait();
        panic!(
            "the node did not fence xs: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    assert!(kept, "a one-node bot's service keeps running");
    wait("xs runs again once the server is back", 60, || {
        pid("xs").is_some_and(|p| p != xs && alive(p))
    });
    assert_eq!(pid("ys"), Some(ys));
    drop(node);
}
