//! Labels on bots, goals and services (schema v32) and the uniform list
//! filters: `--label` (repeat = AND), `--owner` and `--repo` on `task`, `bot`,
//! `goal`, `routine` and `service list`, through the CLI and the API.
mod common;

use serde_json::Value;

fn names(v: &str, key: &str) -> Vec<String> {
    let list: Vec<Value> = serde_json::from_str(v).unwrap();
    let mut out: Vec<String> = list
        .iter()
        .map(|i| match &i[key] {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .collect();
    out.sort();
    out
}

#[test]
fn every_list_filters_by_labels_with_and_owner_and_repo() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let file = dir.path().join("in.json");
    let f = file.to_str().unwrap();
    let write = |s: &str| std::fs::write(&file, s).unwrap();

    // Bots: a file's legacy `project` is its first label, `--label` adds
    // after the file's.
    write(r#"{"name":"alpha","project":"p","labels":["x"]}"#);
    srv.ok(&["bot", "add", "--file", f, "--label", "y"]);
    write(r#"{"name":"beta","project":"p"}"#);
    srv.ok(&["bot", "add", "--file", f, "--label", "x"]);
    write(r#"{"name":"gamma","project":"q"}"#);
    srv.ok(&["bot", "add", "--file", f]);
    srv.ok(&["bot", "set", "alpha", "--repo", "axe", "--why", "code"]);
    let bots = |args: &[&str]| {
        let mut a = vec!["bot", "list", "--json"];
        a.extend_from_slice(args);
        names(&srv.ok(&a), "name")
    };
    assert_eq!(bots(&[]), ["alpha", "beta", "gamma"]);
    assert_eq!(bots(&["--label", "x"]), ["alpha", "beta"]);
    assert_eq!(bots(&["--label", "x", "--label", "y"]), ["alpha"]);
    assert_eq!(bots(&["--label", "x,y"]), ["alpha"]);
    assert_eq!(bots(&["--label", "p", "--repo", "axe"]), ["alpha"]);
    assert_eq!(
        bots(&["--label", "q", "--label", "x"]),
        Vec::<String>::new()
    );
    let alpha = srv.get("/api/bots/alpha");
    assert_eq!(alpha["labels"], serde_json::json!(["p", "x", "y"]));
    // set --label/--unlabel, recorded as a `labels` event.
    srv.ok(&[
        "bot",
        "set",
        "beta",
        "--label",
        "y",
        "--unlabel",
        "p",
        "--why",
        "split",
    ]);
    assert_eq!(
        srv.get("/api/bots/beta")["labels"],
        serde_json::json!(["x", "y"])
    );
    assert_eq!(bots(&["--label", "x", "--label", "y"]), ["alpha", "beta"]);
    let events = srv.get("/api/bots/beta/events");
    let labels = events
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "labels")
        .unwrap();
    assert_eq!(labels["body"], "why: split\np,x -> x,y");
    assert!(srv.ok(&["bot", "show", "beta"]).contains("\nlabels: x,y\n"));
    // A bad label is refused.
    let out = srv.run(&["bot", "list", "--label", "no spaces"]);
    assert!(!out.status.success(), "{out:?}");

    // Goals.
    write(r#"{"name":"g1","project":"p","labels":["x"]}"#);
    srv.ok(&[
        "goal",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        f,
        "--label",
        "y",
    ]);
    write(r#"{"name":"g2","project":"p","bots":["gamma"]}"#);
    srv.ok(&["goal", "add", "--owner", common::OWNER, "--file", f]);
    let goals = |args: &[&str]| {
        let mut a = vec!["goal", "list", "--json"];
        a.extend_from_slice(args);
        names(&srv.ok(&a), "name")
    };
    assert_eq!(goals(&["--label", "p"]), ["g1", "g2"]);
    assert_eq!(goals(&["--label", "p", "--label", "y"]), ["g1"]);
    assert_eq!(
        goals(&["--label", "y", "--bot", "gamma"]),
        Vec::<String>::new()
    );
    assert_eq!(goals(&["--label", "p", "--bot", "gamma"]), ["g2"]);
    srv.ok(&["goal", "set", "g2", "--label", "y", "--why", "same theme"]);
    assert_eq!(goals(&["--label", "x"]), ["g1"]);
    assert_eq!(goals(&["--label", "y"]), ["g1", "g2"]);
    assert!(srv
        .ok(&["goal", "list"])
        .contains("g2  proposed  labels=p,y"));

    // Tasks: repeated --label is AND; `--project` is an alias of `--label`.
    let add = |title: &str, extra: &[&str]| {
        let mut a = vec!["task", "add", "--project", "p", "--title", title];
        if !extra.contains(&"--owner") {
            a.extend(["--owner", common::OWNER]);
        }
        a.extend_from_slice(extra);
        srv.ok(&a).trim().to_string()
    };
    let t1 = add(
        "one",
        &["--label", "a,b", "--repo", "axe", "--owner", "bot:alpha"],
    );
    let t2 = add("two", &["--label", "a"]);
    let t3 = add("three", &["--label", "b", "--repo", "web"]);
    let tasks = |args: &[&str]| {
        let mut a = vec!["task", "list", "--json"];
        a.extend_from_slice(args);
        names(&srv.ok(&a), "id")
    };
    let sorted = |mut v: Vec<String>| {
        v.sort();
        v
    };
    assert_eq!(
        tasks(&["--label", "a"]),
        sorted(vec![t1.clone(), t2.clone()])
    );
    assert_eq!(
        tasks(&["--label", "a", "--label", "b"]),
        std::slice::from_ref(&t1)
    );
    assert_eq!(
        tasks(&["--label", "p", "--label", "b"]),
        sorted(vec![t1.clone(), t3.clone()])
    );
    assert_eq!(tasks(&["--repo", "web"]), std::slice::from_ref(&t3));
    assert_eq!(
        tasks(&["--label", "b", "--repo", "axe", "--owner", "bot:alpha"]),
        std::slice::from_ref(&t1)
    );
    assert_eq!(
        tasks(&["--label", "a", "--repo", "web"]),
        Vec::<String>::new()
    );

    // Routines: the template's owner, labels (a legacy `project` is the
    // first) and repos.
    let routine = |name: &str, extra: &str| {
        write(&format!(
            r#"{{"name":"{name}","project":"p","cron":"0 0 1 1 *","title":"t","detail":"d"{extra}}}"#
        ));
        srv.ok(&["routine", "add", "--file", f]);
    };
    routine(
        "r1",
        r#","owner":"bot:alpha","labels":["a","b"],"repos":["axe"]"#,
    );
    routine("r2", r#","owner":"bot:fixture","labels":["a"]"#);
    routine("r3", r#","owner":"bot:alpha""#);
    let routines = |args: &[&str]| {
        let mut a = vec!["routine", "list", "--json"];
        a.extend_from_slice(args);
        names(&srv.ok(&a), "name")
    };
    assert_eq!(routines(&[]), ["r1", "r2", "r3"]);
    assert_eq!(routines(&["--label", "a"]), ["r1", "r2"]);
    assert_eq!(routines(&["--label", "a", "--label", "b"]), ["r1"]);
    assert_eq!(routines(&["--label", "p", "--label", "a"]), ["r1", "r2"]);
    assert_eq!(routines(&["--owner", common::OWNER]), ["r2"]);
    assert_eq!(routines(&["--owner", "bot:alpha"]), ["r1", "r3"]);
    assert_eq!(routines(&["--owner", "bot:alpha", "--repo", "axe"]), ["r1"]);
    assert_eq!(routines(&["--repo", "web"]), Vec::<String>::new());

    // Services: labels on `service set`, filters on `service list`.
    let set = |bot: &str, name: &str, extra: &[&str]| {
        let owner = format!("bot:{bot}");
        let mut a = vec![
            "service",
            "set",
            name,
            "--command",
            "sleep 60",
            "--owner",
            &owner,
        ];
        a.extend_from_slice(extra);
        srv.ok(&a);
    };
    set("alpha", "s1", &["--label", "a", "--label", "b"]);
    set("alpha", "s2", &["--label", "a"]);
    set("beta", "s3", &["--label", "a,b"]);
    let services = |args: &[&str]| {
        let mut a = vec!["service", "list", "--json"];
        a.extend_from_slice(args);
        let v: Vec<Value> = serde_json::from_str(&srv.ok(&a)).unwrap();
        let mut out: Vec<String> = v
            .iter()
            .map(|s| {
                format!(
                    "{}/{}",
                    s["bot"].as_str().unwrap(),
                    s["name"].as_str().unwrap()
                )
            })
            .collect();
        out.sort();
        out
    };
    assert_eq!(
        services(&["--all", "--label", "a"]),
        ["alpha/s1", "alpha/s2", "beta/s3"]
    );
    assert_eq!(
        services(&["--all", "--label", "a", "--label", "b"]),
        ["alpha/s1", "beta/s3"]
    );
    assert_eq!(
        services(&["--owner", "bot:alpha", "--label", "b"]),
        ["alpha/s1"]
    );
    assert_eq!(
        services(&["--owner", "bot:beta", "--label", "a"]),
        ["beta/s3"]
    );
    // Redeclaring keeps the labels; --unlabel takes one out.
    set("alpha", "s1", &[]);
    assert_eq!(
        services(&["--all", "--label", "b"]),
        ["alpha/s1", "beta/s3"]
    );
    set("alpha", "s1", &["--unlabel", "b"]);
    assert_eq!(services(&["--all", "--label", "b"]), ["beta/s3"]);
    assert!(srv
        .ok(&["service", "list", "--owner", "bot:beta"])
        .contains("\tlabels a,b"));
    // Services no bot owns have their own owners: none here.
    assert!(srv
        .ok(&["service", "list", "--owner", common::OWNER])
        .starts_with("no services"));

    // `axe context explain --bot`: the bot's scopes, its labels in order.
    let explain: Value =
        serde_json::from_str(&srv.ok(&["context", "explain", "--bot", "alpha", "--json"])).unwrap();
    let scopes: Vec<&str> = explain["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap())
        .collect();
    assert_eq!(
        scopes,
        [
            "repo:axe",
            "owner:bot:alpha",
            "label:p",
            "label:x",
            "label:y",
            "global"
        ]
    );
}

/// `axe label rename` moves the label in bot, goal and service label lists
/// too.
#[test]
fn label_rename_moves_the_label_in_bot_goal_and_service_labels() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let file = dir.path().join("in.json");
    let f = file.to_str().unwrap();
    std::fs::write(&file, r#"{"name":"alpha","project":"p","labels":["x"]}"#).unwrap();
    srv.ok(&["bot", "add", "--file", f]);
    std::fs::write(&file, r#"{"name":"g","project":"p"}"#).unwrap();
    srv.ok(&["goal", "add", "--owner", common::OWNER, "--file", f]);
    srv.ok(&[
        "service",
        "set",
        "s",
        "--command",
        "sleep 60",
        "--owner",
        "bot:alpha",
        "--label",
        "p",
    ]);
    srv.ok(&["label", "rename", "p", "n", "--why", "rename"]);
    assert_eq!(
        srv.get("/api/bots/alpha")["labels"],
        serde_json::json!(["n", "x"])
    );
    assert_eq!(srv.get("/api/goals/g")["labels"], serde_json::json!(["n"]));
    assert_eq!(
        srv.get("/api/bots/alpha/services/s")["labels"],
        serde_json::json!(["n"])
    );
}
