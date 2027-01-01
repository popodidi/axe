mod common;

#[test]
fn cli_api_filters_attention_and_resume() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "").unwrap();
    let s = common::Server::start_with(dir.path(), &config, Some(common::TOKEN), &[], &[]);
    for title in ["esc-a", "esc-b", "esc-c"] {
        s.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            title,
            "--state",
            "escalated",
        ]);
    }
    s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "external",
        "--state",
        "blocked",
    ]);
    assert!(s
        .ok(&["task", "list", "--state", "escalated"])
        .contains("esc-c"));
    let tasks = s.get("/api/tasks?state=escalated");
    assert_eq!(tasks.as_array().unwrap().len(), 3);
    s.ok(&["task", "set", "1", "--state", "pending"]);
    assert_eq!(
        s.get("/api/tasks?state=escalated")
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(!s
        .run(&["task", "set", "2", "--state", "invalid"])
        .status
        .success());
}
