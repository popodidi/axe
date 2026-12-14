mod common;

use std::path::Path;
use std::process::Command;

use common::{Server, BIN, TOKEN};

#[test]
fn init_writes_a_starter_config_whose_stub_agent_finishes_a_first_task() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().to_str().unwrap();
    let cfg = d.path().join("conf/axe/config.toml");
    let init = |args: &[&str]| {
        Command::new(BIN)
            .arg("init")
            .args(args)
            .env("AXE_CONFIG", &cfg)
            .env("HOME", home)
            .output()
            .unwrap()
    };
    let out = init(&[]);
    assert!(out.status.success(), "{out:?}");
    let stdout = String::from_utf8(out.stdout).unwrap();
    // Tasks run in generated run folders: no project folder to create.
    assert!(!stdout.contains("mkdir"), "{stdout}");
    assert!(stdout.contains("axe node --once"), "{stdout}");
    let written = std::fs::read_to_string(&cfg).unwrap();
    assert_eq!(
        String::from_utf8(init(&["--print"]).stdout).unwrap(),
        written
    );
    // Never overwrites.
    let again = init(&[]);
    assert!(!again.status.success());
    assert!(String::from_utf8_lossy(&again.stderr).contains("exists"));
    assert_eq!(std::fs::read_to_string(&cfg).unwrap(), written);

    // The printed first task, run line by line as printed (the test's own
    // server stands in for the `axe server` line): the stub agent runs
    // `axe` from PATH.
    let path = format!(
        "{}:{}",
        Path::new(BIN).parent().unwrap().display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let env = [("HOME", home), ("PATH", path.as_str())];
    let s = Server::start_with(d.path(), &cfg, Some(TOKEN), &[], &env);
    let hint: Vec<Vec<String>> = stdout
        .lines()
        .filter_map(|l| l.strip_prefix("  axe "))
        .map(words)
        .collect();
    assert_eq!(hint[0], ["server", "--no-auth", "&"], "{stdout}");
    let mut id = String::new();
    for args in &hint[1..] {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        if args[0] == "node" {
            assert!(s.dispatcher(&args[1..], &env).wait().status.success());
        } else {
            let out = s.ok(&args);
            if args[..2] == ["task", "add"] {
                id = out.trim().to_string();
            }
        }
    }
    assert!(!id.is_empty(), "{stdout}");
    assert_eq!(s.get(&format!("/api/tasks/{id}"))["state"], "done");
    assert!(s
        .ok(&["task", "log", &id, "--full"])
        .contains("stub agent ran in"));
    assert!(!d.path().join("workspace/demo").exists());
}

/// Shell words of a printed hint line: spaces split, double quotes group.
fn words(line: &str) -> Vec<String> {
    let (mut out, mut cur, mut quoted) = (Vec::new(), String::new(), false);
    for c in line.chars() {
        match c {
            '"' => quoted = !quoted,
            ' ' if !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}
