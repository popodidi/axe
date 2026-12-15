//! One verb grammar against a real server: task verbs live under `axe task`
//! only, `task done` closes a task, and a usage error says what was wrong,
//! what the command takes and which `--help` to read, without guessing.
mod common;

use common::Server;
use serde_json::Value;

fn stderr(srv: &Server, args: &[&str]) -> String {
    let out = srv.run(args);
    assert_eq!(out.status.code(), Some(2), "{args:?}: {out:?}");
    String::from_utf8(out.stderr).unwrap()
}

#[test]
fn task_done_closes_a_task_with_a_note() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let id = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--project",
            "p",
            "--title",
            "t",
        ])
        .trim()
        .to_string();
    srv.ok(&["task", "done", &id, "--note", "shipped"]);
    let t: Value = serde_json::from_str(&srv.ok(&["task", "show", &id, "--json"])).unwrap();
    assert_eq!(t["state"], "done", "{t}");
    assert!(srv.ok(&["task", "log", &id]).contains("shipped"));
}

#[test]
fn old_verbs_and_top_level_task_forms_are_gone() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    for old in [
        &["show", "1"][..],
        &["note", "1", "x"],
        &["done", "1"],
        &["doc", "put", "a", "f"],
        &["doc", "ls"],
        &["blob", "ls"],
        &["repo", "ls"],
        &["service", "ls"],
        &["service", "remove", "x"],
        &["routine", "save", "--file", "r.json"],
        &["bot", "create", "--file", "b.json"],
        &["bot", "edit", "b", "--why", "w"],
        &["bot", "notes", "b"],
        &["goal", "propose", "--file", "g.json"],
        &["goal", "drop", "g"],
        &["bot", "tg", "history"],
        &["skill", "status"],
    ] {
        let err = stderr(&srv, old);
        assert!(
            err.contains("error: unrecognized subcommand"),
            "{old:?}: {err}"
        );
    }
}

#[test]
fn usage_errors_list_what_the_command_takes_and_its_help() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let help = srv.ok(&["--help"]);
    for section in ["Primitives:", "Store:", "Ops and admin:"] {
        assert!(help.contains(section), "{help}");
    }
    assert!(!help.contains("\n  add "), "{help}");

    // An unknown subcommand: every subcommand of the noun, then its --help.
    let err = stderr(&srv, &["task", "finish", "7"]);
    assert!(err.contains("unrecognized subcommand 'finish'"), "{err}");
    assert!(err.contains("`axe task` takes these subcommands:"), "{err}");
    assert!(err.contains("\n  done "), "{err}");
    assert!(err.contains("Run `axe task --help`"), "{err}");
    // No color codes when stderr is not a terminal.
    assert!(!err.contains('\u{1b}'), "{err}");

    // Nested nouns name the full path.
    let err = stderr(&srv, &["bot", "tg", "history", "--limit", "5"]);
    assert!(
        err.contains("`axe bot tg` takes these subcommands:"),
        "{err}"
    );
    assert!(err.contains("\n  log "), "{err}");

    // A missing flag: the subcommand's arguments, required ones marked.
    let err = stderr(&srv, &["task", "wait", "7", "--for", "15m"]);
    assert!(err.contains("--note <NOTE>"), "{err}");
    assert!(err.contains("`axe task wait` takes:"), "{err}");
    assert!(
        err.contains("--note <NOTE>    (required) What to check"),
        "{err}"
    );
    assert!(
        err.contains("Run `axe task wait --help` for details."),
        "{err}"
    );

    // An unknown flag after a global flag with a value, before or after the noun.
    for args in [
        &["--actor", "a", "task", "list", "--limit", "5"][..],
        &["task", "--actor", "a", "list", "--limit", "5"],
    ] {
        let err = stderr(&srv, args);
        assert!(err.contains("`axe task list` takes:"), "{args:?}: {err}");
    }

    // The top level: the help sections, names only.
    let err = stderr(&srv, &["finish", "7"]);
    assert!(err.contains("Primitives: task, bot,"), "{err}");
    assert!(err.contains("Run `axe --help`"), "{err}");
}
