//! The service layer's registry (`axe_service::OPS`) against every surface
//! derived from it: each operation is well formed (a unique id, a known
//! permission, a class and owned item that fit its kind), its HTTP method
//! matches its `OpKind`, the server mounts its routes, the CLI has its
//! command and `docs/user/reference/api.md` lists it.
//!
//! Two allowlists only ever shrink: legacy aliases whose method contradicts
//! their operation's kind ([`LEGACY_ALIASES`], until older clients are
//! gone), and the server's own route arms that no operation serves yet
//! ([`UNMIGRATED`]). A new route is an operation; a migrated route leaves
//! the list in the same change (the test fails until it does).
mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use axe::cli::Cli;
use axe_service::{Class, Op, OpKind, Route, OPS};
use clap::CommandFactory;

/// Legacy routes kept as aliases whose method does not match their
/// operation's kind: `"<op id> <METHOD> <path>"`.
const LEGACY_ALIASES: &[&str] = &[
    "rule.rm POST /api/rules/{id}/remove",
    "goal.rm POST /api/goals/{name}/drop",
    "routine.rm POST /api/routines/{id}/archive",
];

fn workspace() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

/// The ways `op` breaks the registry's rules (none: it is well formed).
fn violations(op: &Op) -> Vec<String> {
    let mut v = Vec::new();
    let id = op.id;
    if !axe_core::iam::PERMS.contains(&op.perm) {
        v.push(format!("{id}: unknown permission {:?}", op.perm));
    }
    if !op.kind.methods().contains(&op.http.method) {
        v.push(format!(
            "{id}: its route {} {} contradicts its kind {:?} (which takes {})",
            op.http.method,
            op.http.path,
            op.kind,
            op.kind.methods().join("|")
        ));
    }
    for r in op.legacy {
        let entry = format!("{id} {} {}", r.method, r.path);
        if !op.kind.methods().contains(&r.method) && !LEGACY_ALIASES.contains(&entry.as_str()) {
            v.push(format!(
                "{id}: legacy route {} {} contradicts its kind {:?} and is not in LEGACY_ALIASES",
                r.method, r.path, op.kind
            ));
        }
    }
    match (op.kind, op.class) {
        (OpKind::Read, Some(c)) => v.push(format!("{id}: a read has no class, not {c:?}")),
        (OpKind::Write | OpKind::Destructive, None) => {
            v.push(format!("{id}: a {:?} op declares its class", op.kind))
        }
        _ => {}
    }
    if (op.class == Some(Class::Work)) != op.work_of.is_some() {
        v.push(format!(
            "{id}: work_of is given exactly when its class is Work"
        ));
    }
    // A security op's permission is its gate (`Service::dispatch`): no bot
    // role may hold it.
    let bot = axe_core::iam::role_perms(axe_core::iam::ROLE_BOT).unwrap();
    if op.class == Some(Class::Security) && bot.contains(&op.perm) {
        v.push(format!(
            "{id}: a security op needs a permission bots do not hold, not {}",
            op.perm
        ));
    }
    // A read-only role (`roles/stats.reader`) reaches reads only.
    let stats = axe_core::iam::role_perms(axe_core::iam::ROLE_STATS).unwrap();
    if op.kind != OpKind::Read && stats.contains(&op.perm) {
        v.push(format!(
            "{id}: a change needs more than {} (roles/stats.reader holds it)",
            op.perm
        ));
    }
    if let Some([noun, verb]) = op.cli {
        if id != format!("{noun}.{verb}") {
            v.push(format!("{id}: its CLI command is axe {noun} {verb}"));
        }
    }
    v
}

#[test]
fn every_op_is_well_formed() {
    let mut errors = Vec::new();
    let mut ids = BTreeSet::new();
    for op in OPS {
        if !ids.insert(op.id) {
            errors.push(format!("{}: id used twice", op.id));
        }
        let (noun, verb) = op.id.split_once('.').unwrap_or_default();
        if noun.is_empty() || verb.is_empty() {
            errors.push(format!("{}: an id is <noun>.<verb>", op.id));
        }
        errors.extend(violations(op));
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The kind guard itself: a destructive op on `POST`, a read on `DELETE`
/// and a write on `GET` are each refused.
#[test]
fn a_route_method_that_contradicts_the_kind_fails() {
    for (kind, method, class) in [
        (OpKind::Destructive, "POST", Some(Class::Security)),
        (OpKind::Read, "DELETE", None),
        (OpKind::Write, "GET", Some(Class::Security)),
    ] {
        let op = Op {
            http: Route {
                method,
                path: "/api/repos/{name}",
            },
            kind,
            class,
            ..fake(&axe_service::ops::repo::RM)
        };
        let v = violations(&op);
        assert!(
            v.iter().any(|e| e.contains("contradicts its kind")),
            "{kind:?} on {method}: {v:?}"
        );
    }
    assert!(violations(&axe_service::ops::repo::RM).is_empty());
}

/// A copy of `op`'s fields, to vary in a test.
fn fake(op: &Op) -> Op {
    Op {
        id: op.id,
        kind: op.kind,
        summary: op.summary,
        http: op.http,
        legacy: op.legacy,
        cli: op.cli,
        perm: op.perm,
        class: op.class,
        work_of: op.work_of,
        handler: op.handler,
    }
}

/// `path` with each `{param}` as `1`.
fn sample(r: &Route) -> Vec<String> {
    r.segments()
        .map(|s| if s.starts_with('{') { "1" } else { s }.to_string())
        .collect()
}

/// Every route resolves to its own operation, no two operations share one,
/// and every allowlisted alias still exists.
#[test]
fn every_route_resolves_to_its_op() {
    let mut seen = BTreeMap::new();
    let mut aliases = BTreeSet::new();
    for op in OPS {
        for r in op.routes() {
            let key = format!("{} {}", r.method, r.path);
            if let Some(other) = seen.insert(key.clone(), op.id) {
                panic!("{key}: served by both {other} and {}", op.id);
            }
            let p = sample(r);
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let found = axe_service::route(r.method, &p).map(|(o, _)| o.id);
            assert_eq!(found, Some(op.id), "{key}");
            aliases.insert(format!("{} {key}", op.id));
        }
    }
    for a in LEGACY_ALIASES {
        assert!(
            aliases.contains(*a),
            "LEGACY_ALIASES: {a} is no longer a route; drop it"
        );
    }
}

/// The server's `("METHOD", [...])` route arms, as `METHOD /a/x/b` (a
/// binding or `_` is `x`, alternatives their first, `..` nothing).
fn server_arms() -> BTreeSet<String> {
    let dir = workspace().join("crates/axe-server/src");
    let mut files = vec![dir.join("server.rs")];
    for e in std::fs::read_dir(dir.join("server")).unwrap() {
        let p = e.unwrap().path();
        // access.rs matches routes to check them, it serves none.
        if p.extension().is_some_and(|x| x == "rs") && !p.ends_with("access.rs") {
            files.push(p);
        }
    }
    let mut arms = BTreeSet::new();
    for f in files {
        let text = std::fs::read_to_string(&f).unwrap();
        let code = text.split("#[cfg(test)]").next().unwrap();
        let flat = code.split_whitespace().collect::<Vec<_>>().join(" ");
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            let open = format!("(\"{method}\", [");
            let mut rest = flat.as_str();
            while let Some(i) = rest.find(&open) {
                let body = &rest[i + open.len()..];
                let mut depth = 1;
                let mut end = 0;
                for (j, c) in body.char_indices() {
                    match c {
                        '[' => depth += 1,
                        ']' => {
                            depth -= 1;
                            if depth == 0 {
                                end = j;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                arms.insert(format!("{method} /{}", arm_path(&body[..end]).join("/")));
                rest = &body[end..];
            }
        }
    }
    assert!(arms.len() > 150, "found only {} route arms", arms.len());
    arms
}

/// A pattern's sample path: `"api", "bots", name, action @ ("a" | "b"), ..`.
fn arm_path(pattern: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0;
    let mut item = String::new();
    for c in pattern.chars().chain([',']) {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            ',' if depth == 0 => {
                let it = item.trim().to_string();
                item.clear();
                if it.is_empty() || it == ".." {
                    continue;
                }
                out.push(it.split('"').nth(1).unwrap_or("x").to_string());
                continue;
            }
            _ => {}
        }
        item.push(c);
    }
    out
}

/// No server route arm serves what an operation does (an adapter does not
/// bypass the service layer), and every other arm is a known, unmigrated
/// route: the list only shrinks.
#[test]
fn the_server_serves_migrated_nouns_only_through_the_service() {
    let arms = server_arms();
    let mut errors = Vec::new();
    for arm in &arms {
        let (method, path) = arm.split_once(' ').unwrap();
        let p: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        if let Some((op, _)) = axe_service::route(method, &p) {
            errors.push(format!(
                "{arm}: a server route arm serves what {} does; route it through the service",
                op.id
            ));
        } else if !UNMIGRATED.contains(&arm.as_str()) {
            errors.push(format!(
                "{arm}: a new route is an operation of the service layer (crates/axe-service), \
                 not a server route arm"
            ));
        }
    }
    for u in UNMIGRATED {
        if !arms.contains(*u) {
            errors.push(format!(
                "UNMIGRATED: {u} is no longer a server route arm; drop it"
            ));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
    let server =
        std::fs::read_to_string(workspace().join("crates/axe-server/src/server.rs")).unwrap();
    assert!(
        server.contains("axe_service::route(&req.method, &path)"),
        "server.rs routes requests to the service layer"
    );
}

/// The `rc` relay (`crates/axe-service/src/rc_ops.rs`): reads take
/// `rc.read`, changes `rc.drive`, and its writes are collaboration (the
/// client is their gate, not the owned-work gate). The bot role holds both,
/// so removing one from a bot's role turns remote control off for it; the
/// stats reader and the node hold neither. `crates/axe/tests/rc.rs` runs
/// them against a connected client.
#[test]
fn the_rc_ops_take_their_own_perms() {
    let ids: Vec<&str> = OPS
        .iter()
        .filter(|op| op.id.starts_with("rc."))
        .map(|op| op.id)
        .collect();
    assert_eq!(ids, ["rc.list", "rc.show", "rc.set", "rc.do"]);
    for op in OPS.iter().filter(|op| op.id.starts_with("rc.")) {
        let (perm, class) = match op.kind {
            OpKind::Read => ("rc.read", None),
            _ => ("rc.drive", Some(Class::Collaboration)),
        };
        assert_eq!((op.perm, op.class), (perm, class), "{}", op.id);
        assert!(op.http.path.starts_with("/api/rc/clients"), "{}", op.id);
    }
    let role = |r| axe_core::iam::role_perms(r).unwrap();
    for p in ["rc.read", "rc.drive"] {
        assert!(axe_core::iam::PERMS.contains(&p));
        assert!(role(axe_core::iam::ROLE_BOT).contains(&p));
        assert!(!role(axe_core::iam::ROLE_STATS).contains(&p));
        assert!(!role(axe_core::iam::ROLE_NODE).contains(&p));
    }
}

/// The server mounts every route of every operation: as the owner, none
/// answers "no route".
#[test]
fn the_server_mounts_every_route() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    for op in OPS {
        for r in op.routes() {
            let url = format!("{}/{}", srv.url, sample(r).join("/"));
            let req = ureq::request(r.method, &url)
                .set("Authorization", &format!("Bearer {}", common::TOKEN));
            let body: serde_json::Value = match req.send_string("{}") {
                Ok(resp) => resp.into_json().unwrap_or_default(),
                Err(ureq::Error::Status(_, resp)) => resp.into_json().unwrap_or_default(),
                Err(e) => panic!("{} {url}: {e}", r.method),
            };
            let err = body["error"].as_str().unwrap_or_default();
            assert!(
                !err.starts_with("no route"),
                "{} {}: not mounted ({err})",
                r.method,
                r.path
            );
        }
    }
}

/// Every operation with a CLI outlet has its `axe <noun> <verb>` command.
#[test]
fn every_cli_op_has_its_command() {
    let cli = Cli::command();
    for op in OPS {
        let Some([noun, verb]) = op.cli else {
            continue;
        };
        let found = cli
            .find_subcommand(noun)
            .and_then(|n| n.find_subcommand(verb));
        assert!(found.is_some(), "{}: no `axe {noun} {verb}`", op.id);
    }
}

/// `docs/user/reference/api.md` lists every operation: its id, its kind and
/// each of its routes on the operation's row.
#[test]
fn the_api_reference_lists_every_op() {
    let doc = std::fs::read_to_string(workspace().join("docs/user/reference/api.md")).unwrap();
    let mut errors = Vec::new();
    for op in OPS {
        let tag = format!("| `{}` |", op.id);
        let Some(row) = doc.lines().find(|l| l.starts_with(&tag)) else {
            errors.push(format!("{}: no row starting {tag}", op.id));
            continue;
        };
        let kind = format!("{:?}", op.kind);
        if !row.contains(&format!("| {kind} |")) {
            errors.push(format!("{}: its row does not say {kind}", op.id));
        }
        for r in op.routes() {
            let route = format!("`{} {}`", r.method, r.path);
            if !row.contains(&route) {
                errors.push(format!("{}: its row does not list {route}", op.id));
            }
        }
        if !row.contains(&format!("`{}`", op.perm)) {
            errors.push(format!("{}: its row does not name `{}`", op.id, op.perm));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The server's route arms that no operation serves yet. Only shrinks.
const UNMIGRATED: &[&str] = &[
    "DELETE /api/admission/hold",
    "DELETE /api/bot-wakes/x",
    "DELETE /api/bots/x/channels/x",
    "DELETE /api/bots/x/services/x",
    "DELETE /api/chats/x/members/x",
    "DELETE /api/nodes/x",
    "DELETE /api/owner/identities/x",
    "DELETE /api/runtimes/x",
    "DELETE /api/services/x",
    "DELETE /api/setup/dismissals/x",
    "DELETE /api/tunnels/x",
    "GET /api/admission",
    "GET /api/asks",
    "GET /api/asks/retro",
    "GET /api/asks/stats",
    "GET /api/asks/x",
    "GET /api/blobs",
    "GET /api/blobs/resolve",
    "GET /api/blobs/x",
    "GET /api/bot-runs",
    "GET /api/bot-runs/x",
    "GET /api/bot-runs/x/log",
    "GET /api/bot-runs/x/meta",
    "GET /api/bots",
    "GET /api/bots/x",
    "GET /api/bots/x/activity",
    "GET /api/bots/x/board",
    "GET /api/bots/x/board/items",
    "GET /api/bots/x/board/views",
    "GET /api/bots/x/channels",
    "GET /api/bots/x/channels/x/events",
    "GET /api/bots/x/contexts",
    "GET /api/bots/x/events",
    "GET /api/bots/x/schedules",
    "GET /api/bots/x/services",
    "GET /api/bots/x/services/x",
    "GET /api/bots/x/services/x/logs",
    "GET /api/bots/x/subscriptions",
    "GET /api/bots/x/tg/history",
    "GET /api/bots/x/wakes",
    "GET /api/channels",
    "GET /api/chats",
    "GET /api/chats/x",
    "GET /api/chats/x/members",
    "GET /api/chats/x/messages",
    "GET /api/chats/x/messages/x",
    "GET /api/config",
    "GET /api/dispatcher",
    "GET /api/docs",
    "GET /api/docs/attachments",
    "GET /api/docs/comments",
    "GET /api/docs/comments/x",
    "GET /api/docs/diff",
    "GET /api/docs/file",
    "GET /api/docs/log",
    "GET /api/forms",
    "GET /api/forms/x",
    "GET /api/node",
    "GET /api/node/identity",
    "GET /api/node/metrics",
    "GET /api/node/tunnels",
    "GET /api/nodes",
    "GET /api/nodes/x",
    "GET /api/nodes/x/logs",
    "GET /api/notification-sinks",
    "GET /api/notifications",
    "GET /api/notifications/x",
    "GET /api/overview",
    "GET /api/owner/identities",
    "GET /api/refs",
    "GET /api/routing",
    "GET /api/runs",
    "GET /api/runs/x/log",
    "GET /api/runs/x/meta",
    "GET /api/runtimes",
    "GET /api/services",
    "GET /api/services/x",
    "GET /api/services/x/logs",
    "GET /api/sessions",
    "GET /api/sessions/x",
    "GET /api/setup",
    "GET /api/stats/attention",
    "GET /api/stats/cost",
    "GET /api/stats/flow",
    "GET /api/stats/history",
    "GET /api/subscriptions",
    "GET /api/tunnels",
    "GET /api/tunnels/x",
    "GET /api/usage/catalog",
    "GET /api/version",
    "GET /api/views/x",
    "GET /healthz",
    "PATCH /api/bot-wakes/x",
    "PATCH /api/bots/x",
    "PATCH /api/bots/x/board/items/x",
    "PATCH /api/bots/x/channels/x",
    "PATCH /api/bots/x/schedules/x",
    "PATCH /api/chats/x",
    "PATCH /api/chats/x/messages/x",
    "PATCH /api/nodes/x",
    "POST /api/admission/hold",
    "POST /api/admission/lapsed",
    "POST /api/asks/accept",
    "POST /api/asks/recs",
    "POST /api/asks/x/rate",
    "POST /api/asks/x/rec",
    "POST /api/blobs",
    "POST /api/blobs/x/link",
    "POST /api/bots",
    "POST /api/bots/x/archive",
    "POST /api/bots/x/board/items",
    "POST /api/bots/x/board/park",
    "POST /api/bots/x/channels/x/pair",
    "POST /api/bots/x/inbox",
    "POST /api/bots/x/notes/append",
    "POST /api/bots/x/notes/archive",
    "POST /api/bots/x/pause",
    "POST /api/bots/x/rename",
    "POST /api/bots/x/schedules",
    "POST /api/bots/x/services/x/start",
    "POST /api/bots/x/subscriptions",
    "POST /api/bots/x/subscriptions/remove",
    "POST /api/bots/x/tg/send-file",
    "POST /api/bots/x/tg/x",
    "POST /api/bots/x/wakes",
    "POST /api/chats",
    "POST /api/chats/pair",
    "POST /api/chats/x/members",
    "POST /api/chats/x/messages",
    "POST /api/chats/x/messages/x/press",
    "POST /api/chats/x/messages/x/thread",
    "POST /api/chats/x/read",
    "POST /api/claim",
    "POST /api/dispatcher/admission",
    "POST /api/dispatcher/adopt-logs",
    "POST /api/dispatcher/log-catalog",
    "POST /api/dispatcher/operation",
    "POST /api/dispatcher/reconcile",
    "POST /api/dispatcher/recovery",
    "POST /api/dispatcher/register",
    "POST /api/dispatcher/runtime-alert",
    "POST /api/dispatcher/service-notice",
    "POST /api/dispatcher/service-token",
    "POST /api/dispatcher/services",
    "POST /api/dispatcher/upgrade",
    "POST /api/docs",
    "POST /api/docs/attach",
    "POST /api/docs/comments",
    "POST /api/docs/comments/x/reply",
    "POST /api/docs/comments/x/rm",
    "POST /api/docs/rm",
    "POST /api/forms",
    "POST /api/forms/x/submit",
    "POST /api/labels/x/rename",
    "POST /api/login-links",
    "POST /api/nodes",
    "POST /api/nodes/join",
    "POST /api/nodes/join-codes",
    "POST /api/nodes/x/drain",
    "POST /api/nodes/x/migrate",
    "POST /api/nodes/x/reconcile",
    "POST /api/nodes/x/rotate-key",
    "POST /api/notification-sinks",
    "POST /api/notifications/read",
    "POST /api/notifications/x/read",
    "POST /api/runtimes",
    "POST /api/runtimes/upgrade",
    "POST /api/runtimes/x/check",
    "POST /api/runtimes/x/install",
    "POST /api/runtimes/x/login",
    "POST /api/runtimes/x/retry",
    "POST /api/services/x/start",
    "POST /api/setup/dismissals",
    "POST /api/subscriptions",
    "POST /api/subscriptions/remove",
    "POST /api/tunnels",
    "POST /api/tunnels/x/extend",
    "POST /api/usage/ingest",
    "PUT /api/bots/x/board/views/x/x",
    "PUT /api/bots/x/channels/x",
    "PUT /api/bots/x/notes",
    "PUT /api/bots/x/services/x",
    "PUT /api/services/x",
];
