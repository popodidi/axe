use axe::config::{Config, Prompts, SessionMode, Strategy};

const CFG: &str = r#"
[defaults]
agents = ["claude"]
max_runs = 6

[agents.codex]
cmd = ["codex", "exec", "{prompt}"]
session = "jsonl:thread_id"

[[rule]]
match = { project = "ivy-ops" }
agents = ["codex"]

[[rule]]
agents = ["claude", "codex"]
strategy = "round_robin"

[[rule]]
match = { project = "ivy-ops" }
max_runs = 3

[[rule]]
match = { project = "ivy-ops" }
max_runs = 4
"#;

#[test]
fn missing_file_uses_builtin_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::load(&dir.path().join("nope.toml")).unwrap();
    assert_eq!(
        cfg.agents.keys().collect::<Vec<_>>(),
        ["antigravity", "claude", "codex", "opencode", "pi"]
    );
    assert_eq!(
        cfg.agents["antigravity"].session_mode().unwrap(),
        SessionMode::Jsonl("conversation_id".into())
    );
    assert_eq!(
        cfg.agents["opencode"].session_mode().unwrap(),
        SessionMode::Preset
    );
    assert_eq!(
        cfg.agents["pi"].session_mode().unwrap(),
        SessionMode::Preset
    );
    assert_eq!(
        cfg.agents["claude"].session_mode().unwrap(),
        SessionMode::Preset
    );
    assert_eq!(
        cfg.agents["codex"].session_mode().unwrap(),
        SessionMode::Jsonl("thread_id".into())
    );
    let r = cfg.resolve(&["orchid".into()], None);
    assert_eq!(r.max_runs, 6);
    assert_eq!(r.max_resumes, None);
    assert_eq!(cfg.pool_total(), 1);
}

#[test]
fn builtin_claude_has_no_system_prompt() {
    let cfg = Config::default();
    let claude = &cfg.agents["claude"];
    assert_eq!(
        args(&claude.cmd),
        [
            "claude",
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--session-id",
            "{session_id}",
            "--permission-mode",
            "bypassPermissions",
            "{prompt}"
        ]
    );
    assert_eq!(
        args(claude.resume_cmd.as_deref().unwrap()),
        [
            "claude",
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--resume",
            "{session_id}",
            "--permission-mode",
            "bypassPermissions",
            "{prompt}"
        ]
    );
}

#[test]
fn project_rules_override_catch_all_rules_fieldwise() {
    let cfg = Config::parse(CFG).unwrap();

    // Catch-all rule only.
    assert_eq!(cfg.resolve(&["orchid".into()], None).max_runs, 6);

    // The last project rule wins max_runs.
    assert_eq!(cfg.resolve(&["ivy-ops".into()], None).max_runs, 4);

    // No rules: defaults.
    assert_eq!(
        Config::default().resolve(&["fern".into()], None).max_runs,
        6
    );
}

#[test]
fn max_resumes_resolves_fieldwise() {
    let cfg = Config::parse(
        r#"
[defaults]
max_resumes = 8
[[rule]]
match = { project = "a" }
max_resumes = 2
"#,
    )
    .unwrap();
    assert_eq!(cfg.resolve(&["a".into()], None).max_resumes, Some(2));
    assert_eq!(cfg.resolve(&["b".into()], None).max_resumes, Some(8));
    assert!(Config::parse("[defaults]\nmax_resumes = -1").is_err());
}

#[test]
fn pool_total_must_be_positive() {
    assert_eq!(Config::parse("[pool]\ntotal = 5").unwrap().pool_total(), 5);
    let err = Config::parse("[pool]\ntotal = 0").unwrap_err();
    assert_eq!(format!("{err:#}"), "pool.total must be >= 1");
    assert!(Config::parse("[pool]\ntotal = -1").is_err());
}

#[test]
fn pool_bots_is_optional_positive_and_separate() {
    // Omitted: one slot per active bot, task total unchanged.
    let cfg = Config::parse("[pool]\ntotal = 5").unwrap();
    assert_eq!((cfg.pool_total(), cfg.pool_bots()), (5, None));
    assert_eq!(Config::parse("").unwrap().pool_bots(), None);
    let cfg = Config::parse("[pool]\ntotal = 5\nbots = 2").unwrap();
    assert_eq!((cfg.pool_total(), cfg.pool_bots()), (5, Some(2)));
    let err = Config::parse("[pool]\nbots = 0").unwrap_err();
    assert_eq!(
        format!("{err:#}"),
        "pool.bots must be >= 1 (omit it for one slot per active bot)"
    );
    assert!(Config::parse("[pool]\nbots = -1").is_err());
    assert!(Config::parse("[pool]\nbots = \"auto\"").is_err());
    // deny_unknown_fields still rejects a misspelt key next to it.
    assert!(Config::parse("[pool]\nbots = 2\nbot = 2").is_err());
    // Round-trips through serialization (the node config the tests write).
    let back = Config::parse(&toml::to_string(&cfg).unwrap()).unwrap();
    assert_eq!(back.pool, cfg.pool);
    let none = Config::parse("").unwrap();
    assert!(!toml::to_string(&none).unwrap().contains("bots"));
}

#[test]
fn retired_keys_are_rejected() {
    for old in [
        "personas = [\"builder\"]",
        "looped = [\"builder\"]",
        "persona_dir = \"~/p\"",
        "[pool]\ntotal = 3\npriority = [\"builder\"]",
        "[defaults]\ncontinuity = \"resume\"",
        "[defaults]\nconcurrency = 1",
        "[[rule]]\nmatch = { persona = \"builder\" }\nmax_runs = 1",
        "[[rule]]\ncontinuity = \"resume\"",
    ] {
        assert!(Config::parse(old).is_err(), "{old}");
    }
}

#[test]
fn unknown_template_variables_are_rejected() {
    for var in ["persona_file", "prompt_with_persona", "persona", "bogus"] {
        let cfg = format!("[agents.x]\ncmd = [\"x\", \"--f={{{var}}}\"]");
        let err = Config::parse(&cfg).unwrap_err();
        assert!(
            format!("{err:#}").contains("unknown template variable"),
            "{var}: {err:#}"
        );
        let resume = format!("[agents.x]\ncmd = [\"x\"]\nresume_cmd = [\"x\", \"{{{var}}}\"]");
        assert!(Config::parse(&resume).is_err(), "{var}");
    }
    // Known variables and non-identifier braces (inline JSON) are accepted.
    Config::parse(
        r#"[agents.x]
cmd = ["x", "{session_id}", "{prompt}", "{cwd}", "{task_id}", "{project}", "{\"a\":1}"]"#,
    )
    .unwrap();
}

#[test]
fn validation_errors() {
    assert!(Config::parse("[defaults]\nagents = [\"nope\"]").is_err());
    assert!(Config::parse("[defaults]\nagents = []").is_err());
    assert!(Config::parse("[[rule]]\nmatch = { project = \"a\" }\nagents = [\"ghost\"]").is_err());
    assert!(Config::parse("[agents.x]\ncmd = [\"x\"]\nsession = \"bogus\"").is_err());
    assert!(Config::parse("[agents.x]\ncmd = ['x']\nresume_cmd = []").is_err());
    assert!(Config::parse("poll_seconds = 0").is_err());
    assert!(Config::parse("unknown_key = 1").is_err());
}

#[test]
fn deployment_config_parses() {
    let cfg = Config::parse(
        r#"
workspace_root = "~/workspace"
log_dir = "~/.local/state/axe/logs"

[defaults]
agents = ["claude"]
max_runs = 20

[agents.codex]
cmd = ["codex", "exec", "--json", "{prompt}"]
resume_cmd = ["codex", "exec", "--json", "resume", "{session_id}", "{prompt}"]
session = "jsonl:thread_id"

[pool]
total = 5
bots = 2

[worktrees]
branch_prefix = "agent/"

[otel]
prefix = "acme"
resource = { "service.namespace" = "acme", "deployment.environment" = "lab" }

[metrics]
projects = ["alpha", "beta"]

[prompts]
fresh = "Do task {id} of {project}."
"#,
    )
    .unwrap();
    assert_eq!(cfg.pool_total(), 5);
    assert_eq!(cfg.pool_bots(), Some(2));
    assert!(cfg.rules.is_empty());
    assert_eq!(cfg.worktrees.as_ref().unwrap().branch_prefix, "agent/");
    assert_eq!(cfg.defaults.agents, ["claude"]);
    assert_eq!(cfg.defaults.strategy, Strategy::Fixed);
    assert_eq!(cfg.defaults.max_runs, 20);
    assert_eq!(
        cfg.agents["codex"].session_mode().unwrap(),
        SessionMode::Jsonl("thread_id".into())
    );
    for a in cfg.agents.values() {
        assert!(a.resume_cmd.is_some());
    }
    assert_eq!(cfg.metrics.labels, ["alpha", "beta"]);
    assert_eq!(
        cfg.otel.attributes(&[("task_id", "7")]),
        [
            ("deployment.environment".to_string(), "lab".to_string()),
            ("service.namespace".into(), "acme".into()),
            ("acme.task_id".into(), "7".into()),
        ]
    );
    assert_eq!(
        Prompts::render(&cfg.prompts.fresh, 7, "alpha"),
        "Do task 7 of alpha."
    );
    assert_eq!(cfg.prompts.resume, Prompts::default().resume);
}

#[test]
fn neutral_defaults() {
    let cfg = Config::default();
    assert!(cfg.server.cors_origins.is_empty());
    assert!(cfg.metrics.labels.is_empty());
    assert!(cfg.otel.resource.is_empty());
    assert_eq!(
        cfg.otel.attributes(&[("run", "dispatch:1")]),
        [("axe.run".to_string(), "dispatch:1".to_string())]
    );
    assert_eq!(
        Config::parse("[worktrees]\n")
            .unwrap()
            .worktrees
            .unwrap()
            .branch_prefix,
        "axe/"
    );
    assert_eq!(
        Prompts::render(&cfg.prompts.fresh, 3, "alpha"),
        "Work axe task 3: run axe task show 3 and axe task log 3, then carry it to done. Around a merge or deploy: axe task protect 3, then --clear."
    );
    assert_eq!(axe::client::DEFAULT_SERVER, "http://127.0.0.1:8790");
}

#[test]
fn metrics_owners_and_labels_are_validated() {
    assert!(Config::parse("[metrics]\nowners = [\"unowned\"]").is_err());
    assert!(Config::parse("[metrics]\nowners = [\"bot:ops\", \"a@b.c\"]").is_ok());
    assert!(Config::parse("[metrics]\nowners = [\"a\\\"b\"]").is_err());
    assert!(Config::parse("[metrics]\nlabels = [\"a:b\"]").is_err());
    assert!(Config::parse("[metrics]\nlabels = [\"all\"]").is_err());
    // `projects` is the deprecated name of `labels`.
    assert!(Config::parse("[metrics]\nprojects = [\"other\"]").is_err());
    assert!(Config::parse("[metrics]\nprojects = [\"all\"]").is_err());
    assert!(Config::parse("[metrics]\nprojects = [\"a\\\"b\"]").is_err());
    assert!(Config::parse("[metrics]\nprojects = [\"\"]").is_err());
    assert!(Config::parse("[metrics]\nprojects = [\"a-b_c.d\"]").is_ok());
    assert!(Config::parse("[otel]\nbogus = 1").is_err());
    assert!(Config::parse("[prompts]\nbogus = \"x\"").is_err());
}

#[test]
fn worktrees_table_is_optional_and_ignores_retired_keys() {
    assert!(Config::parse("").unwrap().worktrees.is_none());
    assert!(Config::parse("[worktrees]\n").unwrap().worktrees.is_some());
    let old = "[worktrees]\nkeeper_config = \"k\"\nobserver_config = \"o\"\n";
    assert!(Config::parse(old).unwrap().worktrees.is_some());
}

fn args(c: &[String]) -> Vec<&str> {
    c.iter().map(String::as_str).collect()
}

#[test]
fn repo_url_is_optional_and_never_embeds_credentials() {
    let cfg = Config::parse(
        "[repos.a]\nurl = \"https://github.com/o/a.git\"\n[repos.b]\npath = \"/x/b\"\n[repos.c]\nurl = \"git@github.com:o/c.git\"",
    )
    .unwrap();
    assert_eq!(cfg.repo_url("a"), Some("https://github.com/o/a.git"));
    assert_eq!(cfg.repo_url("b"), None);
    assert_eq!(cfg.repo_url("c"), Some("git@github.com:o/c.git"));
    assert_eq!(cfg.repo_url("unlisted"), None);
    let back = Config::parse(&toml::to_string(&cfg).unwrap()).unwrap();
    assert_eq!(back.repos, cfg.repos);
    for bad in [
        "https://user:ghp_secret@github.com/o/a.git",
        "",
        "--upload-pack=x",
    ] {
        let err = Config::parse(&format!("[repos.a]\nurl = \"{bad}\"")).unwrap_err();
        assert!(format!("{err:#}").contains("repos.a"), "{bad}: {err:#}");
    }
    // A user name alone (no secret) is an ordinary remote.
    Config::parse("[repos.a]\nurl = \"ssh://git@github.com/o/a.git\"").unwrap();
}

/// The one-time rule import, each agent standing for its own harness.
fn import(cfg: &Config) -> Result<Vec<axe::rule::NewRule>, String> {
    cfg.rules_to_import_with(&|a| {
        cfg.agents
            .get(a)
            .and_then(|x| x.harness())
            .map(String::from)
            .ok_or(format!("agent {a:?} has no harness"))
    })
}

#[test]
fn agents_infer_their_harness_and_configs_import_as_rules() {
    // A claude agent and a codex agent, claude by default: one default rule.
    let cfg = Config::parse(
        r#"
[defaults]
agents = ["claude"]
strategy = "fixed"
max_runs = 20

[agents.codex]
cmd = ["codex", "exec", "--json", "{prompt}"]
session = "jsonl:thread_id"
"#,
    )
    .unwrap();
    assert_eq!(cfg.agents["claude"].harness(), Some("claude-code"));
    assert_eq!(cfg.agents["codex"].harness(), Some("codex"));
    let rules = import(&cfg).unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].matcher, axe::rule::Match::default());
    assert_eq!(rules[0].uses, ["claude-code".parse().unwrap()]);
    assert!(!cfg.sets_legacy_selection(), "the built-in default");

    // CFG: a project rule becomes a label rule; round-robin cannot import.
    let cfg = Config::parse(CFG).unwrap();
    let err = import(&cfg).unwrap_err();
    assert!(err.contains("round_robin"), "{err}");
    assert!(cfg.sets_legacy_selection());
    let cfg = Config::parse(&CFG.replace("strategy = \"round_robin\"", "")).unwrap();
    let rules = import(&cfg).unwrap();
    let got: Vec<(Option<&str>, Vec<String>, i64)> = rules
        .iter()
        .map(|r| {
            (
                r.matcher.label.as_deref(),
                r.uses.iter().map(|u| u.to_string()).collect(),
                r.priority,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (None, vec!["claude-code".to_string()], 0),
            (Some("ivy-ops"), vec!["codex".to_string()], 1),
            (
                None,
                vec!["claude-code".to_string(), "codex".to_string()],
                2
            ),
        ]
    );

    // A custom command has no harness unless it says so.
    let cfg = Config::parse("[agents.x]\ncmd = [\"sh\"]\n[defaults]\nagents = [\"x\"]").unwrap();
    assert_eq!(cfg.agents["x"].harness(), None);
    assert!(import(&cfg).unwrap_err().contains("no harness"));
    let cfg = Config::parse("[agents.x]\ncmd = [\"/opt/bin/codex\"]\n").unwrap();
    assert_eq!(cfg.agents["x"].harness(), Some("codex"));
    // `x` drives codex, so the built-in `codex` agent stays out and the
    // import still sees one agent per harness.
    assert_eq!(
        cfg.agents.keys().collect::<Vec<_>>(),
        ["antigravity", "claude", "opencode", "pi", "x"]
    );
    assert!(Config::parse("[agents.x]\ncmd = [\"sh\"]\nharness = \"claude\"").is_err());
}

/// `[dispatcher] housekeep` (or `[node]`) is removed: for one release it
/// loads with a warning (hlab's `housekeep = "apply"`), the server and the
/// node print it, and nothing else may sit in the section.
#[test]
fn removed_housekeep_key_warns() {
    for section in ["dispatcher", "node"] {
        let cfg = Config::parse(&format!("[{section}]\nhousekeep = \"apply\"\n")).unwrap();
        assert_eq!(cfg.deprecated.len(), 1, "{section}");
        assert!(
            cfg.deprecated[0].contains("housekeep"),
            "{:?}",
            cfg.deprecated
        );
        assert!(Config::parse(&format!("[{section}]\nhousekeep = \"off\"\nx = 1\n")).is_err());
    }
}

/// `[blobs.s3]` authenticates with the key files or `bearer_token_url`,
/// never both or neither.
#[test]
fn blobs_s3_takes_keys_or_a_bearer_token_url() {
    let s3 = |rest: &str| {
        Config::parse(&format!(
            "[blobs.s3]\nendpoint = \"https://s3.example\"\nbucket = \"b\"\n{rest}"
        ))
    };
    let keys = "access_key_id_file = \"/k\"\nsecret_access_key_file = \"/s\"\n";
    let bearer = "bearer_token_url = \"http://metadata.example/token\"\n";
    assert!(s3(keys).is_ok());
    let c = s3(&format!(
        "{bearer}bearer_token_headers = {{ \"Metadata-Flavor\" = \"Google\" }}\n"
    ))
    .unwrap();
    let got = c.blobs.s3.unwrap();
    assert_eq!(got.bearer_token_headers["Metadata-Flavor"], "Google");
    assert_eq!(got.access_key_id_file, None);
    for bad in [
        String::new(),
        format!("{keys}{bearer}"),
        "access_key_id_file = \"/k\"\n".to_string(),
        format!("{keys}bearer_token_headers = {{ \"A\" = \"b\" }}\n"),
        "bearer_token_url = \"metadata.example/token\"\n".to_string(),
    ] {
        assert!(s3(&bad).is_err(), "{bad}");
    }
}

/// `[server] domain` (with an optional port), `host_sep` and `scheme` are
/// the one source of every link; the old `[blobs] public_url` and
/// `link_url` still load for one release, ignored, with a warning.
#[test]
fn server_domain_is_the_one_link_source() {
    let portal = |s: &str| {
        let c = Config::parse(s).unwrap();
        c.server
            .hosts()
            .unwrap()
            .map(|h| (h.portal_url(), h.blob_url()))
    };
    let some = |a: &str, b: &str| Some((a.to_string(), b.to_string()));
    assert_eq!(
        portal("[server]\ndomain = \"axe.lan\"\n"),
        some("http://axe.lan", "http://b.axe.lan")
    );
    assert_eq!(
        portal("[server]\ndomain = \"u1.axe.example\"\nhost_sep = \"-\"\nscheme = \"https\"\n"),
        some("https://u1.axe.example", "https://b-u1.axe.example")
    );
    assert_eq!(
        portal("[server]\ndomain = \"localhost:8790\"\n"),
        some("http://localhost:8790", "http://b.localhost:8790")
    );
    assert_eq!(portal(""), None);
    // `axe config` prints a config that parses again, without the old keys.
    let printed = toml::to_string_pretty(
        &Config::parse("[server]\ndomain = \"axe.lan\"\n[blobs]\npublic_url = \"http://x\"\n")
            .unwrap(),
    )
    .unwrap();
    assert!(!printed.contains("public_url"), "{printed}");
    assert_eq!(portal(&printed), some("http://axe.lan", "http://b.axe.lan"));

    // Deprecated: they load, do nothing, and say so.
    let c = Config::parse(
        "[server]\ndomain = \"axe.lan\"\n[blobs]\npublic_url = \"http://other.lan\"\nlink_url = \"http://axe-blob.lan\"\n",
    )
    .unwrap();
    let w = c.deprecation_warnings();
    assert_eq!(w.len(), 2, "{w:?}");
    assert!(w[0].starts_with("[blobs] public_url is ignored"), "{w:?}");
    assert!(w[1].starts_with("[blobs] link_url is ignored"), "{w:?}");
    assert!(Config::parse("").unwrap().deprecation_warnings().is_empty());

    for bad in [
        "[server]\nhost_sep = \"-\"\n",
        "[server]\nscheme = \"https\"\n",
        "[server]\ndomain = \"axe.lan\"\nhost_sep = \"/\"\n",
        "[server]\ndomain = \"axe.lan\"\nscheme = \"ftp\"\n",
        "[server]\ndomain = \"http://axe.lan\"\n",
        "[server]\ndomain = \"axe.lan:0\"\n",
        "[server]\ndomain = \"axe.lan:8790/x\"\n",
    ] {
        assert!(Config::parse(bad).is_err(), "{bad}");
    }
}

/// `[tunnels] enabled = true` needs `[server] domain`: a config error, not
/// a warning; unset or `false` without a domain loads (tunnels off).
#[test]
fn tunnels_enabled_without_a_domain_fails_to_load() {
    let err = Config::parse("[tunnels]\nenabled = true\n").unwrap_err();
    assert!(
        format!("{err:#}").contains("needs server.domain"),
        "{err:#}"
    );
    for ok in [
        "",
        "[tunnels]\nenabled = false\n",
        "[server]\ndomain = \"axe.lan\"\n[tunnels]\nenabled = true\n",
    ] {
        assert!(Config::parse(ok).is_ok(), "{ok}");
    }
    let c = Config::parse("[server]\ndomain = \"axe.lan\"\n").unwrap();
    assert!(c.tunnels_enabled());
    assert!(!Config::parse("").unwrap().tunnels_enabled());
}

/// `[metrics] enabled` defaults to on.
#[test]
fn metrics_enabled_defaults_on() {
    assert!(Config::parse("").unwrap().metrics.enabled);
    assert!(
        Config::parse("[metrics]\nprojects = [\"a\"]\n")
            .unwrap()
            .metrics
            .enabled
    );
    assert!(
        !Config::parse("[metrics]\nenabled = false\n")
            .unwrap()
            .metrics
            .enabled
    );
}
