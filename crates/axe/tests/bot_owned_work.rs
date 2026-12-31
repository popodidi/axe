//! Every work item (task, goal, routine, service, tunnel) is owned by an
//! active bot (store doc harvis/docs/decisions/axe-bot-owned-primitives.md
//! §1-2, task 3390): a caller with no bot names one with `--owner
//! bot:<name>`; `human`, `none`, a bare name, an unknown or archived bot
//! and the removed `service --bot` alias fail loudly with what to pass
//! instead; archiving a bot that owns open work is refused unless
//! `--transfer-to` gives it to another bot.
mod common;

use common::Server;
use serde_json::Value;
use std::process::Output;

fn start() -> (tempfile::TempDir, Server) {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.lan\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(common::TOKEN), &[], &[]);
    (dir, srv)
}

/// The CLI as a plain shell: no task, no bot.
fn shell(srv: &Server, args: &[&str]) -> Output {
    srv.cli_strict(args)
        .env_remove("AXE_TASK")
        .env_remove("AXE_BOT")
        .output()
        .unwrap()
}

fn ok(srv: &Server, args: &[&str]) -> String {
    let out = shell(srv, args);
    assert!(out.status.success(), "{args:?}: {out:?}");
    String::from_utf8(out.stdout).unwrap()
}

/// Runs `args`, asserting it fails with `want` in its error.
fn refused(srv: &Server, args: &[&str], want: &str) {
    let out = shell(srv, args);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success(), "{args:?} succeeded: {out:?}");
    assert!(err.contains(want), "{args:?}: want {want:?} in {err}");
}

const MISSING: &str =
    "missing required --owner bot:<name>: non-bot callers must name an owning bot";

fn invalid(owner: &str) -> String {
    format!(
        "invalid owner \"{owner}\": work must be owned by an active bot in the form bot:<name> (e.g. bot:atlas); \"human\" and \"none\" are not valid work owners"
    )
}

fn not_found(owner: &str, active: &str) -> String {
    format!("owner \"{owner}\" not found (or archived); active bots: {active}")
}

fn write(dir: &std::path::Path, name: &str, body: &str) -> String {
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    p.to_str().unwrap().to_string()
}

#[test]
fn a_shell_must_name_an_active_bot_for_every_work_item() {
    let (dir, srv) = start();
    let d = dir.path();
    let task = ["task", "add", "--title", "t", "--detail", "d"];
    // No bot yet: how to make the first one.
    refused(
        &srv,
        &task,
        &format!("{MISSING}; no bots exist yet; create one first with 'axe bot add atlas'"),
    );
    // `axe bot add NAME` makes one with the defaults.
    assert_eq!(ok(&srv, &["bot", "add", "cos"]).trim(), "cos");
    ok(&srv, &["bot", "add", "old"]);
    ok(&srv, &["bot", "archive", "old"]);

    // Tasks: omitted, human, none, bare, unknown, archived.
    refused(&srv, &task, &format!("{MISSING}; active bots: cos"));
    for o in ["human", "none", "cos"] {
        refused(&srv, &[&task[..], &["--owner", o]].concat(), &invalid(o));
    }
    for o in ["bot:typo", "bot:old"] {
        refused(
            &srv,
            &[&task[..], &["--owner", o]].concat(),
            &not_found(o, "cos"),
        );
    }
    let id = ok(&srv, &[&task[..], &["--owner", "bot:cos"]].concat());
    let id = id.trim();
    let t: Value = serde_json::from_str(&ok(&srv, &["task", "show", id, "--json"])).unwrap();
    assert_eq!(t["owner"], "bot:cos");
    // A task's owner moves only to another active bot.
    refused(
        &srv,
        &["task", "set", id, "--owner", "human"],
        &invalid("human"),
    );
    refused(&srv, &["task", "set", id, "--owner", ""], &invalid(""));
    refused(
        &srv,
        &["task", "set", id, "--owner", "bot:old"],
        &not_found("bot:old", "cos"),
    );

    // Goals.
    let goal = write(d, "g.json", r#"{"name":"g","intent":"i"}"#);
    refused(
        &srv,
        &["goal", "add", "--file", &goal],
        &format!("{MISSING}; active bots: cos"),
    );
    refused(
        &srv,
        &["goal", "add", "--file", &goal, "--owner", "human"],
        &invalid("human"),
    );
    refused(
        &srv,
        &["goal", "add", "--file", &goal, "--owner", "bot:typo"],
        &not_found("bot:typo", "cos"),
    );
    ok(
        &srv,
        &["goal", "add", "--file", &goal, "--owner", "bot:cos"],
    );

    // Routines: the owner is stored on the template.
    let routine = write(
        d,
        "r.json",
        r#"{"name":"r","cron":"0 0 1 1 *","title":"r","detail":"d"}"#,
    );
    refused(
        &srv,
        &["routine", "add", "--file", &routine],
        &format!("{MISSING}; active bots: cos"),
    );
    refused(
        &srv,
        &["routine", "add", "--file", &routine, "--owner", "none"],
        &invalid("none"),
    );
    let r: Value = serde_json::from_str(&ok(
        &srv,
        &["routine", "add", "--file", &routine, "--owner", "bot:cos"],
    ))
    .unwrap();
    assert_eq!(r["owner"], "bot:cos", "{r}");
    // Replaced without an owner, it keeps its own.
    let rid = r["id"].to_string();
    let r: Value =
        serde_json::from_str(&ok(&srv, &["routine", "set", &rid, "--file", &routine])).unwrap();
    assert_eq!(r["owner"], "bot:cos", "{r}");

    // Services.
    let svc = ["service", "set", "web", "--command", "sleep 60"];
    refused(&srv, &svc, &format!("{MISSING}; active bots: cos"));
    for o in ["human", "none", "cos"] {
        refused(&srv, &[&svc[..], &["--owner", o]].concat(), &invalid(o));
    }
    refused(
        &srv,
        &[&svc[..], &["--owner", "bot:old"]].concat(),
        &not_found("bot:old", "cos"),
    );
    ok(&srv, &[&svc[..], &["--owner", "bot:cos"]].concat());
    // A redeclare keeps its owner.
    let out = ok(&srv, &svc);
    assert!(out.contains("owner bot:cos"), "{out}");
    refused(
        &srv,
        &["service", "list", "--owner", "human"],
        "invalid owner filter \"human\": services are owned by bots",
    );

    // Tunnels: a shell names the bot.
    refused(
        &srv,
        &["tunnel", "add", "3000"],
        "missing required --owner bot:<name>: a tunnel opened outside a task",
    );
    refused(
        &srv,
        &["tunnel", "add", "3000", "--owner", "human"],
        "invalid tunnel owner \"human\"",
    );
    refused(
        &srv,
        &["tunnel", "add", "3000", "--owner", "bot:old"],
        &not_found("bot:old", "cos"),
    );
    ok(&srv, &["tunnel", "add", "3000", "--owner", "bot:cos"]);
}

/// `--bot` on `axe service` is gone: one canonical flag, `--owner`.
#[test]
fn service_has_no_bot_alias() {
    let (_dir, srv) = start();
    ok(&srv, &["bot", "add", "cos"]);
    for args in [
        &["service", "set", "web", "--command", "true", "--bot", "cos"][..],
        &["service", "list", "--bot", "cos"],
        &["service", "start", "web", "--bot", "cos"],
        &["service", "stop", "web", "--bot", "cos"],
        &["service", "log", "web", "--bot", "cos"],
        &["service", "rm", "web", "--bot", "cos"],
    ] {
        refused(&srv, args, "unexpected argument '--bot'");
    }
}

/// A bot's own runs default to their bot; another active bot is named.
#[test]
fn a_bot_owns_what_it_makes() {
    let (_dir, srv) = start();
    ok(&srv, &["bot", "add", "cos"]);
    let id = srv.ok_as("bot:cos", &["task", "add", "--title", "t", "--detail", "d"]);
    let t: Value = serde_json::from_str(&ok(&srv, &["task", "show", id.trim(), "--json"])).unwrap();
    assert_eq!(t["owner"], "bot:cos");
    let out = srv
        .cli_as(
            "bot:cos",
            &["service", "set", "web", "--command", "sleep 60"],
        )
        .env("AXE_BOT", "cos")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("owner bot:cos"));
    // A bot's typo is refused too.
    let out = srv.run_as(
        "bot:cos",
        &[
            "task", "add", "--title", "t", "--detail", "d", "--owner", "cos",
        ],
    );
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains(&invalid("cos")),
        "{out:?}"
    );
}

#[test]
fn archive_refuses_a_bot_with_open_work_and_transfers_it_on_request() {
    let (dir, srv) = start();
    ok(&srv, &["bot", "add", "foo"]);
    ok(&srv, &["bot", "add", "cos"]);
    let add = |title: &str| {
        ok(
            &srv,
            &[
                "task", "add", "--title", title, "--detail", "d", "--owner", "bot:foo",
            ],
        )
        .trim()
        .to_string()
    };
    let (a, b, done) = (add("a"), add("b"), add("c"));
    ok(&srv, &["task", "done", &done, "--note", "ok"]);
    ok(
        &srv,
        &[
            "service",
            "set",
            "sync",
            "--command",
            "sleep 60",
            "--owner",
            "bot:foo",
        ],
    );
    let routine = write(
        dir.path(),
        "r.json",
        r#"{"name":"r","cron":"0 0 1 1 *","title":"r","detail":"d"}"#,
    );
    let r: Value = serde_json::from_str(&ok(
        &srv,
        &["routine", "add", "--file", &routine, "--owner", "bot:foo"],
    ))
    .unwrap();
    let goal = write(dir.path(), "g.json", r#"{"name":"g","intent":"i"}"#);
    ok(
        &srv,
        &["goal", "add", "--file", &goal, "--owner", "bot:foo"],
    );

    refused(
        &srv,
        &["bot", "archive", "foo"],
        &format!(
            "cannot archive bot:foo: owns 2 open tasks (#{a}, #{b}), 1 open goal (g), 1 routine (#{}) and 1 service (sync); pass --transfer-to bot:<other> to reassign them",
            r["id"]
        ),
    );
    // Nothing moved, the bot is not archived.
    let t: Value = serde_json::from_str(&ok(&srv, &["task", "show", &a, "--json"])).unwrap();
    assert_eq!(t["owner"], "bot:foo");
    // The target is asserted like any owner.
    refused(
        &srv,
        &["bot", "archive", "foo", "--transfer-to", "cos"],
        &invalid("cos"),
    );
    refused(
        &srv,
        &["bot", "archive", "foo", "--transfer-to", "bot:foo"],
        "give the work to another bot than the one archived",
    );

    let out = ok(&srv, &["bot", "archive", "foo", "--transfer-to", "bot:cos"]);
    assert!(out.contains("bot foo: archived"), "{out}");
    assert!(
        out.contains(&format!(
            "transferred 2 open tasks (#{a}, #{b}), 1 open goal (g), 1 routine (#{}) and 1 service (sync) -> bot:cos",
            r["id"]
        )),
        "{out}"
    );
    for id in [&a, &b] {
        let t: Value = serde_json::from_str(&ok(&srv, &["task", "show", id, "--json"])).unwrap();
        assert_eq!(t["owner"], "bot:cos", "task {id}");
    }
    // The done task keeps its history.
    let t: Value = serde_json::from_str(&ok(&srv, &["task", "show", &done, "--json"])).unwrap();
    assert_eq!(t["owner"], "bot:foo");
    let s: Value = serde_json::from_str(&ok(&srv, &["service", "show", "sync", "--json"])).unwrap();
    assert_eq!(s["bot"], "cos", "{s}");
    let rt: Value =
        serde_json::from_str(&ok(&srv, &["routine", "show", &r["id"].to_string()])).unwrap();
    assert_eq!(rt["owner"], "bot:cos", "{rt}");
    let g = ok(&srv, &["goal", "show", "g"]);
    assert!(g.contains("owner=bot:cos"), "{g}");
    // An archived bot owns nothing new.
    refused(
        &srv,
        &[
            "task", "add", "--title", "t", "--detail", "d", "--owner", "bot:foo",
        ],
        &not_found("bot:foo", "cos"),
    );
}
