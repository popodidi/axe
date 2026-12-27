//! The runtime, model and effort a task or bot run gets: one table of cases
//! across the layers (default, project and label rules, task pin, bot
//! primary and backup) and runtime health, end to end through the server and
//! one node pass. It pins today's picks so the unified runtime config
//! (store doc harvis/docs/decisions/axe-layering-review.md, step 7) keeps
//! every existing task and bot on the runtime it runs on now.
mod common;

use std::path::Path;

use axe::db;
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// Records its arguments (NUL-separated) per run, then finishes its task.
const FAKE: &str = r#"#!/bin/sh
for a in "$@"; do printf '%s\0' "$a"; done > "$PICK_OUT/args-${AXE_TASK:-bot}-${AXE_BOT_RUN:-0}"
if [ -n "$AXE_TASK" ]; then "$AXE_BIN" task set "$AXE_TASK" --state done; fi
"#;

/// Runtimes on the node: (name, harness, agent template).
const RUNTIMES: &[(&str, &str, &str)] = &[
    ("claude-1", "claude-code", "claude"),
    ("claude-2", "claude-code", "claude"),
    ("codex-1", "codex", "codex"),
    ("codex-2", "codex", "codex"),
    ("claude-ds", "claude-code", "claude"),
    ("claude-or", "claude-code", "claude"),
];

/// Runtimes logged in with a provider key instead of an Anthropic login:
/// (runtime, the key's file). Every case runs with them beside the
/// Anthropic and Codex runtimes, so a pick without a provider never moves.
const KEYS: &[(&str, &str)] = &[
    ("claude-ds", "DEEPSEEK_API_KEY"),
    ("claude-or", "OPENROUTER_API_KEY"),
];

struct Rig {
    _tmp: tempfile::TempDir,
    srv: Server,
}

impl Rig {
    fn dir(&self) -> &Path {
        self._tmp.path()
    }

    /// A node with every runtime in [`RUNTIMES`] ok and projects `a`, `b`.
    fn new() -> Rig {
        Rig::build(Some("[]"), Some("[]"), false)
    }

    /// [`Rig::new`] with agents `claude` and `codex` setting `bot_args` to
    /// the given TOML arrays (`None`: unset) and, with `wrapped`, one more
    /// runtime `wrap-1`: harness `codex` driven by agent `wrapped`, whose
    /// command is not named `codex` and which sets no `bot_args`.
    fn build(claude_args: Option<&str>, codex_args: Option<&str>, wrapped: bool) -> Rig {
        use std::os::unix::fs::PermissionsExt as _;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for name in ["claude", "codex", "wrapped"] {
            let p = bin.join(name);
            std::fs::write(&p, FAKE).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let wrap: &[(&str, &str, &str)] = match wrapped {
            true => &[("wrap-1", "codex", "wrapped")],
            false => &[],
        };
        for (name, harness, agent) in RUNTIMES.iter().chain(wrap) {
            let rt = dir.join("runtimes").join(name);
            std::fs::create_dir_all(rt.join("home")).unwrap();
            std::fs::write(
                rt.join("runtime.toml"),
                format!(
                    "harness = \"{harness}\"\nagent = \"{agent}\"\nlogin_dir = \"{}\"\nprobe = []\n",
                    rt.join("home").display()
                ),
            )
            .unwrap();
        }
        for (name, var) in KEYS {
            let login = dir.join("runtimes").join(name).join("login");
            std::fs::create_dir_all(&login).unwrap();
            std::fs::write(login.join(var), "test-key-not-real-0123456789").unwrap();
        }
        for p in ["a", "b"] {
            std::fs::create_dir_all(dir.join("ws").join(p)).unwrap();
        }
        std::fs::create_dir_all(dir.join("out")).unwrap();
        let cfg = format!(
            r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[pool]
total = 8

[worktrees]

[runtimes]
dir = "{runtimes}"

[agents.claude]
cmd = ["{bin}/claude", "-p", "--session-id", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["{bin}/claude", "-p", "--resume", "{{session_id}}", "{{prompt}}"]
session = "preset"
harness = "claude-code"
{claude_args}

[agents.codex]
cmd = ["{bin}/codex", "exec", "{{prompt}}"]
session = "none"
harness = "codex"
{codex_args}

[agents.wrapped]
cmd = ["{bin}/wrapped", "exec", "{{prompt}}"]
session = "none"
harness = "codex"
"#,
            claude_args = claude_args.map_or(String::new(), |a| format!("bot_args = {a}")),
            codex_args = codex_args.map_or(String::new(), |a| format!("bot_args = {a}")),
            ws = dir.join("ws").display(),
            logs = dir.join("logs").display(),
            runtimes = dir.join("runtimes").display(),
            bin = bin.display(),
        );
        let path = dir.join("config.toml");
        std::fs::write(&path, cfg).unwrap();
        let srv = Server::start_with(dir, &path, Some(TOKEN), &[], &[]);
        let rig = Rig { _tmp: tmp, srv };
        for (name, _, _) in RUNTIMES.iter().chain(wrap) {
            rig.health(name, "ok");
        }
        rig
    }

    /// Sets runtime `name`'s health: `ok`, `needs_login`, `limited` for a
    /// long time, or `<provider>=<state>`: the runtime ok, its login for
    /// that provider in that state (its last key check).
    fn health(&self, name: &str, state: &str) {
        let body = match state.split_once('=') {
            _ if state == "model_hold" => {
                json!({"state":"ok","model_limits":{"scope:one":{"model":"Fable","held":true,"resets_at":4_000_000_000i64}}})
            }
            _ if state == "limited" => json!({"state": state, "until": 4_000_000_000i64}),
            Some((p, s)) => json!({"state": "ok", "providers": {p: s}}),
            None => json!({"state": state}),
        };
        std::fs::write(
            self.dir().join("runtimes").join(name).join("state.json"),
            body.to_string(),
        )
        .unwrap();
    }

    fn ok(&self, args: &[&str]) -> String {
        self.srv.ok(args)
    }

    fn dispatch_once(&self) {
        let out = self.dir().join("out").display().to_string();
        let o = self
            .srv
            .dispatcher(&["--once"], &[("PICK_OUT", &out)])
            .wait();
        assert!(o.status.success(), "{o:?}");
    }

    /// Task `id`'s first run: (runtime, rule, model/effort arguments), or
    /// `None` with no run.
    fn task_pick(&self, id: i64) -> Option<(String, String, Vec<String>)> {
        let c = db::open(&self.srv.db).unwrap();
        let start: Value = db::events(&c, id)
            .unwrap()
            .into_iter()
            .find(|e| e.kind == "run_start")
            .map(|e| serde_json::from_str(e.body.as_deref().unwrap()).unwrap())?;
        let cmd: Vec<String> = serde_json::from_value(start["cmd"].clone()).unwrap();
        Some((
            start["agent"].as_str().unwrap().to_string(),
            start["rule"].as_str().unwrap_or("").to_string(),
            model_args(&cmd),
        ))
    }

    /// Bot `b`'s latest run: (runtime, rule, model/effort arguments).
    fn bot_pick(&self) -> Option<(String, String, Vec<String>)> {
        let (start, args) = self.bot_run()?;
        Some((
            start["agent"].as_str().unwrap().to_string(),
            start["rule"].as_str().unwrap_or("").to_string(),
            model_args(&args),
        ))
    }

    /// Bot `b`'s latest run: its `run_start` event and its argv.
    fn bot_run(&self) -> Option<(Value, Vec<String>)> {
        let log = self.ok(&["bot", "log", "b", "--full", "--json"]);
        let events: Vec<Value> = serde_json::from_str(&log).unwrap();
        let start: Value = events
            .iter()
            .filter(|e| e["kind"] == "run_start")
            .map(|e| serde_json::from_str::<Value>(e["body"].as_str().unwrap()).unwrap())
            .next_back()?;
        let run = start["run"].as_i64().unwrap();
        let raw = std::fs::read(self.dir().join(format!("out/args-bot-{run}"))).unwrap();
        let args: Vec<String> = raw
            .split(|b| *b == 0)
            .filter(|a| !a.is_empty())
            .map(|a| String::from_utf8_lossy(a).into_owned())
            .collect();
        Some((start, args))
    }

    /// Adds bot `b` on runtime `primary`, after a node pass so the server
    /// knows the node's runtimes.
    fn add_bot(&self, primary: &str) {
        self.dispatch_once();
        let f = self.dir().join("bot.json");
        std::fs::write(
            &f,
            json!({"name":"b","labels":["a"],"agent":primary}).to_string(),
        )
        .unwrap();
        self.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    }
}

/// The model and effort arguments of a command line (both harnesses).
fn model_args(cmd: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut it = cmd.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--model" | "--effort" | "-m" => {
                out.push(a.clone());
                out.extend(it.next().cloned());
            }
            "-c" => {
                if let Some(v) = it.next() {
                    if v.starts_with("model_reasoning_effort=") {
                        out.extend(["-c".to_string(), v.clone()]);
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// One case: rules (`axe rule add` arguments), runtime health changes, the
/// task's `axe task add` arguments, and the expected
/// (runtime, rule, model/effort arguments); `None`: no run starts.
struct TaskCase {
    name: &'static str,
    rules: &'static [&'static [&'static str]],
    health: &'static [(&'static str, &'static str)],
    task: &'static [&'static str],
    want: Option<(&'static str, &'static str, &'static [&'static str])>,
}

const TASK_CASES: &[TaskCase] = &[
    TaskCase {
        name: "a task's use list goes first, over the rule",
        rules: &[&["--default", "--use", "claude-code:opus"]],
        health: &[],
        task: &["--label", "a", "--use", "codex:gpt-5:high"],
        want: Some((
            "codex-1",
            "task use (codex:gpt-5:high) > rule:1 (default)",
            &["-m", "gpt-5", "-c", "model_reasoning_effort=\"high\""],
        )),
    },
    TaskCase {
        name: "a task's use list exhausted: the rule's entries are its fallbacks",
        rules: &[&["--default", "--use", "claude-code:opus"]],
        health: &[("codex-1", "limited"), ("codex-2", "limited")],
        task: &["--label", "a", "--use", "codex:gpt-5:high"],
        want: Some((
            "claude-1",
            "task use (codex:gpt-5:high) > rule:1 (default)",
            &["--model", "opus"],
        )),
    },
    TaskCase {
        name: "a task pin keeps the runtime and takes the use list's model and effort",
        rules: &[&["--default", "--use", "claude-code:opus"]],
        health: &[],
        task: &[
            "--label",
            "a",
            "--agent",
            "claude",
            "--use",
            "claude-code:sonnet:low",
        ],
        want: Some((
            "claude-1",
            "task agent",
            &["--model", "sonnet", "--effort", "low"],
        )),
    },
    TaskCase {
        name: "no rule: the default harness, least-used runtime by name",
        rules: &[],
        health: &[],
        task: &["--label", "a"],
        want: Some(("claude-1", "no rule", &[])),
    },
    TaskCase {
        name: "default rule with model and effort",
        rules: &[&["--default", "--use", "claude-code:opus:high"]],
        health: &[],
        task: &["--label", "a"],
        want: Some((
            "claude-1",
            "rule:1 (default)",
            &["--model", "opus", "--effort", "high"],
        )),
    },
    TaskCase {
        name: "project rule beats the default",
        rules: &[
            &["--default", "--use", "claude-code:opus"],
            &["--match", "label=b", "--use", "codex:gpt-5:low"],
        ],
        health: &[],
        task: &["--label", "b"],
        want: Some((
            "codex-1",
            "rule:2 (label=b)",
            &["-m", "gpt-5", "-c", "model_reasoning_effort=\"low\""],
        )),
    },
    TaskCase {
        name: "the more specific rule wins whole, over priority",
        rules: &[
            &["--match", "label=b", "--use", "codex", "--priority", "9"],
            &[
                "--match",
                "label=b",
                "--match",
                "workload=feature",
                "--use",
                "claude-code:sonnet",
            ],
        ],
        health: &[],
        task: &["--label", "b", "--workload", "feature"],
        want: Some((
            "claude-1",
            "rule:2 (workload=feature,label=b)",
            &["--model", "sonnet"],
        )),
    },
    TaskCase {
        name: "an unhealthy harness falls to the next use entry",
        rules: &[&[
            "--default",
            "--use",
            "codex:gpt-5",
            "--use",
            "claude-code:opus",
        ]],
        health: &[("codex-1", "limited"), ("codex-2", "limited")],
        task: &["--label", "a"],
        want: Some(("claude-1", "rule:1 (default)", &["--model", "opus"])),
    },
    TaskCase {
        name: "a never-logged-in or limited runtime is skipped for its sibling",
        rules: &[],
        health: &[("claude-1", "needs_login")],
        task: &["--label", "a"],
        want: Some(("claude-2", "no rule", &[])),
    },
    TaskCase {
        name: "no healthy runtime for any entry: no run, the task waits",
        rules: &[&["--default", "--use", "codex"]],
        health: &[("codex-1", "limited"), ("codex-2", "limited")],
        task: &["--label", "a"],
        want: None,
    },
    TaskCase {
        // Task 2246 (axe-willy task #1): the default rule names claude-code
        // only, claude needs a login, codex is healthy.
        name: "every listed runtime needs a login: another harness runs it",
        rules: &[],
        health: &[("claude-1", "needs_login"), ("claude-2", "needs_login")],
        task: &["--label", "a"],
        want: Some((
            "codex-1",
            "no rule failover (claude-1 needs_login, claude-2 needs_login)",
            &[],
        )),
    },
    TaskCase {
        name: "a failover harness runs on its own defaults, not the rule's model",
        rules: &[&["--default", "--use", "codex:gpt-5:low"]],
        health: &[("codex-1", "needs_login"), ("codex-2", "needs_login")],
        task: &["--label", "a"],
        want: Some((
            "claude-1",
            "rule:1 (default) failover (codex-1 needs_login, codex-2 needs_login)",
            &[],
        )),
    },
    TaskCase {
        name: "a listed runtime whose limit lapses: the task waits, no failover",
        rules: &[],
        health: &[("claude-1", "needs_login"), ("claude-2", "limited")],
        task: &["--label", "a"],
        want: None,
    },
    TaskCase {
        name: "a task pin (an agent template) overrides the rule's harness list",
        rules: &[&["--default", "--use", "claude-code:opus:high"]],
        health: &[],
        task: &["--label", "a", "--agent", "codex"],
        want: Some(("codex-1", "task agent", &[])),
    },
    TaskCase {
        // Step 7 (runtime_config): before, a pin dropped the rule's model
        // and effort.
        name: "a pinned task keeps the rule's model/effort",
        rules: &[&[
            "--default",
            "--use",
            "claude-code:opus",
            "--use",
            "codex:gpt-5:low",
        ]],
        health: &[],
        task: &["--label", "a", "--agent", "codex"],
        want: Some((
            "codex-1",
            "task agent",
            &["-m", "gpt-5", "-c", "model_reasoning_effort=\"low\""],
        )),
    },
    TaskCase {
        name: "a pin runs on a healthy runtime of its template",
        rules: &[],
        health: &[("codex-1", "limited")],
        task: &["--label", "a", "--agent", "codex"],
        want: Some(("codex-2", "task agent", &[])),
    },
    TaskCase {
        name: "a pin whose harness needs a login: no failover, the task waits",
        rules: &[],
        health: &[("codex-1", "needs_login"), ("codex-2", "needs_login")],
        task: &["--label", "a", "--agent", "codex"],
        want: None,
    },
    TaskCase {
        name: "a pin with every runtime of its harness down: no run",
        rules: &[],
        health: &[("codex-1", "limited"), ("codex-2", "limited")],
        task: &["--label", "a", "--agent", "codex"],
        want: None,
    },
    // Provider/model rules (plan G4): a rule's model names its provider and
    // runs only on a runtime holding a working login for it.
    TaskCase {
        name: "provider/model: the runtime with that login, the model without its provider",
        rules: &[&[
            "--default",
            "--use",
            "claude-code:deepseek/deepseek-flash:high",
        ]],
        health: &[],
        task: &["--label", "a"],
        want: Some((
            "claude-ds",
            "rule:1 (default)",
            &["--model", "deepseek-flash", "--effort", "high"],
        )),
    },
    TaskCase {
        name: "provider/model: a second provider row picks its own runtime",
        rules: &[&[
            "--default",
            "--use",
            "claude-code:openrouter/~anthropic/claude-sonnet-latest",
        ]],
        health: &[],
        task: &["--label", "a"],
        want: Some((
            "claude-or",
            "rule:1 (default)",
            &["--model", "~anthropic/claude-sonnet-latest"],
        )),
    },
    TaskCase {
        name: "provider/model: its login failed its key check, so the next entry runs",
        rules: &[&[
            "--default",
            "--use",
            "claude-code:deepseek/deepseek-flash",
            "--use",
            "claude-code:opus",
        ]],
        health: &[("claude-ds", "deepseek=needs_login")],
        task: &["--label", "a"],
        want: Some(("claude-1", "rule:1 (default)", &["--model", "opus"])),
    },
    TaskCase {
        name: "provider/model: its login failed and no other runtime holds it: no run, \
               no failover to a runtime without that login",
        rules: &[&["--default", "--use", "claude-code:deepseek/deepseek-flash"]],
        health: &[("claude-ds", "deepseek=needs_login")],
        task: &["--label", "a"],
        want: None,
    },
    TaskCase {
        name: "provider/model: its runtime limited: the task waits",
        rules: &[&["--default", "--use", "claude-code:deepseek/deepseek-flash"]],
        health: &[("claude-ds", "limited")],
        task: &["--label", "a"],
        want: None,
    },
    TaskCase {
        name: "a bare Claude rule never runs on a provider key, even with the Anthropic ones down",
        rules: &[&["--default", "--use", "claude-code:opus"]],
        health: &[("claude-1", "limited"), ("claude-2", "limited")],
        task: &["--label", "a"],
        want: None,
    },
    TaskCase {
        name: "a template pin stays on the harness's own logins, never a provider key",
        rules: &[],
        health: &[("claude-1", "limited"), ("claude-2", "limited")],
        task: &["--label", "a", "--agent", "claude"],
        want: None,
    },
];

#[test]
fn task_runs_pick_their_runtime_model_and_effort() {
    let mut failures = Vec::new();
    for case in TASK_CASES {
        let rig = Rig::new();
        for r in case.rules {
            let mut a = vec!["rule", "add"];
            a.extend_from_slice(r);
            rig.ok(&a);
        }
        // The server checks a pinned runtime against the node's report.
        if case.task.contains(&"--agent") {
            rig.dispatch_once();
        }
        for (name, state) in case.health {
            rig.health(name, state);
        }
        let mut a = vec!["task", "add", "--owner", common::OWNER, "--title", "t"];
        a.extend_from_slice(case.task);
        let id: i64 = rig.ok(&a).trim().parse().unwrap();
        rig.dispatch_once();
        let got = rig.task_pick(id);
        let want = case.want.map(|(rt, rule, args)| {
            (
                rt.to_string(),
                rule.to_string(),
                args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            )
        });
        if got != want {
            failures.push(format!("{}: got {got:?}, want {want:?}", case.name));
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// With no rule for a task, the bot that owns it takes it onto its own login
/// when the default harness has none: a bot on another provider's key, or on
/// Codex, starts tasks that run. A usable default still goes first, and a
/// rule for the task is all it gets.
#[test]
fn a_bots_task_falls_back_to_what_the_bot_runs_on() {
    let start = |rig: &Rig| -> i64 {
        let add = ["task", "add", "--owner", "bot:b", "--title", "t"];
        rig.ok(&add).trim().parse().unwrap()
    };
    let runs_on = |primary: &str, out: &[&str], rule: Option<&str>| {
        let rig = Rig::new();
        rig.add_bot(primary);
        for name in out {
            std::fs::remove_dir_all(rig.dir().join("runtimes").join(name)).unwrap();
        }
        if let Some(harness) = rule {
            rig.ok(&["rule", "add", "--default", "--use", harness]);
        }
        let id = start(&rig);
        rig.dispatch_once();
        (rig.task_pick(id).map(|(runtime, _, _)| runtime), rig, id)
    };
    let anthropic = ["claude-1", "claude-2"];
    let (got, rig, id) = runs_on("claude-ds", &anthropic, None);
    assert_eq!(got.as_deref(), Some("claude-ds"));
    let explain = rig.ok(&["rule", "explain", "--task", &id.to_string()]);
    assert!(explain.contains("then, as its bot runs: "), "{explain}");
    let (got, _rig, _) = runs_on("codex-1", &anthropic, None);
    assert_eq!(got.as_deref(), Some("codex-1"));
    let (got, _rig, _) = runs_on("codex-1", &[], None);
    assert_eq!(got.as_deref(), Some("claude-1"));
    let (got, _rig, _) = runs_on("claude-ds", &anthropic, Some("claude-code"));
    assert_eq!(got, None);
}

/// One bot case: bot `b` with `primary` and `backup`, rules, runtime health,
/// and the expected pick of its first run (`None`: its wake waits).
struct BotCase {
    name: &'static str,
    primary: &'static str,
    backup: Option<&'static str>,
    rules: &'static [&'static [&'static str]],
    health: &'static [(&'static str, &'static str)],
    want: Option<(&'static str, &'static str, &'static [&'static str])>,
}

const BOT_CASES: &[BotCase] = &[
    BotCase {
        name: "a bot spawns the next model on its own runtime",
        primary: "claude-1",
        backup: None,
        rules: &[&[
            "--match",
            "bot=b",
            "--use",
            "claude-code:fable",
            "--use",
            "claude-code:opus",
        ]],
        health: &[("claude-1", "model_hold"), ("claude-2", "model_hold")],
        want: Some(("claude-1", "(bot=b)", &["--model", "opus"])),
    },
    BotCase {
        name: "a bot on the CLI default waits for its own held login",
        primary: "claude-1",
        backup: None,
        rules: &[],
        health: &[("claude-1", "model_hold")],
        want: None,
    },
    BotCase {
        name: "a bot on the CLI default takes its own backup",
        primary: "claude-1",
        backup: Some("claude-2"),
        rules: &[],
        health: &[("claude-1", "model_hold")],
        want: Some(("claude-2", "(bot=b)", &[])),
    },
    BotCase {
        name: "the primary runs it",
        primary: "claude-1",
        backup: None,
        rules: &[],
        health: &[],
        want: Some(("claude-1", "(bot=b)", &[])),
    },
    BotCase {
        name: "a primary naming the agent template runs on its runtime",
        primary: "claude",
        backup: None,
        rules: &[],
        health: &[],
        want: Some(("claude-1", "(bot=b)", &[])),
    },
    BotCase {
        name: "a rule that names no bot does not apply to bots",
        primary: "claude-1",
        backup: None,
        rules: &[&["--default", "--use", "claude-code:opus:high"]],
        health: &[],
        want: Some(("claude-1", "(bot=b)", &[])),
    },
    BotCase {
        name: "a bot rule sets model and effort of the picked harness, not the runtime",
        primary: "claude-1",
        backup: None,
        rules: &[&[
            "--match",
            "bot=b",
            "--use",
            "codex:gpt-5",
            "--use",
            "claude-code:sonnet:low",
        ]],
        health: &[],
        want: Some((
            "claude-1",
            "(bot=b)",
            &["--model", "sonnet", "--effort", "low"],
        )),
    },
    BotCase {
        name: "the backup runs it while the primary is unhealthy",
        primary: "claude-1",
        backup: Some("codex-1"),
        rules: &[],
        health: &[("claude-1", "limited")],
        want: Some(("codex-1", "(bot=b)", &[])),
    },
    BotCase {
        name: "a bot on a provider runtime drops a rule model it has no login for",
        primary: "claude-ds",
        backup: None,
        rules: &[&["--match", "bot=b", "--use", "claude-code:sonnet:low"]],
        health: &[],
        want: Some(("claude-ds", "(bot=b)", &[])),
    },
    BotCase {
        name: "a bot on a provider runtime takes the rule entry for its provider",
        primary: "claude-ds",
        backup: None,
        rules: &[&[
            "--match",
            "bot=b",
            "--use",
            "claude-code:sonnet:low",
            "--use",
            "claude-code:deepseek/deepseek-flash",
        ]],
        health: &[],
        want: Some(("claude-ds", "(bot=b)", &["--model", "deepseek-flash"])),
    },
    BotCase {
        name: "a bot on the claude template never moves to a provider key",
        primary: "claude",
        backup: None,
        rules: &[],
        health: &[("claude-1", "limited"), ("claude-2", "limited")],
        want: None,
    },
    BotCase {
        name: "no backup and the primary down: no run, even with a healthy sibling",
        primary: "claude-1",
        backup: None,
        rules: &[],
        health: &[("claude-1", "limited")],
        want: None,
    },
];

#[test]
fn bot_runs_pick_their_runtime_model_and_effort() {
    let mut failures = Vec::new();
    for case in BOT_CASES {
        let rig = Rig::new();
        for r in case.rules {
            let mut a = vec!["rule", "add"];
            a.extend_from_slice(r);
            rig.ok(&a);
        }
        // The server checks a bot's runtime against the node's report.
        rig.dispatch_once();
        let f = rig.dir().join("bot.json");
        std::fs::write(
            &f,
            json!({"name":"b","labels":["a"],"agent":case.primary}).to_string(),
        )
        .unwrap();
        rig.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
        if let Some(b) = case.backup {
            rig.ok(&["bot", "set", "b", "--backup", b, "--why", "test"]);
        }
        for (name, state) in case.health {
            rig.health(name, state);
        }
        rig.dispatch_once();
        let got = rig.bot_pick();
        let want = case.want.map(|(rt, rule, args)| {
            (
                rt.to_string(),
                rule.to_string(),
                args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            )
        });
        // The rule is the bot's own (`rule:N (bot=b)`): its primary and
        // backup are that rule's first entries.
        let same = match (&got, &want) {
            (Some(g), Some(w)) => g.0 == w.0 && g.1.contains(&w.1) && g.2 == w.2,
            (g, w) => g == w,
        };
        if !same {
            failures.push(format!("{}: got {got:?}, want {want:?}", case.name));
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// One bot-arguments case: agents `claude` and `codex` with `bot_args` set
/// to these TOML arrays (`None`: unset), rules, bot `b` on `primary`, and
/// the arguments its run splices in before the prompt, with this run's
/// files and inlined values as their placeholders.
struct ArgsCase {
    name: &'static str,
    claude: Option<&'static str>,
    codex: Option<&'static str>,
    rules: &'static [&'static [&'static str]],
    primary: &'static str,
    want: &'static [&'static str],
}

const CLAUDE_DEFAULT: &[&str] = &[
    "--system-prompt-snapshot",
    "off",
    "--append-system-prompt-file",
    "{system_prompt_file}",
    "--settings",
    "{settings_file}",
];

const CODEX_DEFAULT: &[&str] = &[
    "--dangerously-bypass-hook-trust",
    "-c",
    "developer_instructions={system_prompt_toml}",
    "-c",
    "hooks={hooks_toml}",
];

const ARGS_CASES: &[ArgsCase] = &[
    ArgsCase {
        name: "claude-code: the harness default",
        claude: None,
        codex: None,
        rules: &[],
        primary: "claude-1",
        want: CLAUDE_DEFAULT,
    },
    ArgsCase {
        name: "codex: the harness default",
        claude: None,
        codex: None,
        rules: &[],
        primary: "codex-1",
        want: CODEX_DEFAULT,
    },
    ArgsCase {
        // The harness is the runtime's, not guessed from the command's name.
        name: "a codex runtime whose command is not named codex: the harness default",
        claude: None,
        codex: None,
        rules: &[],
        primary: "wrap-1",
        want: CODEX_DEFAULT,
    },
    ArgsCase {
        name: "claude-code: the agent's bot_args override the default whole",
        claude: Some(r#"["--bot-x", "{system_prompt_file}"]"#),
        codex: None,
        rules: &[],
        primary: "claude-1",
        want: &["--bot-x", "{system_prompt_file}"],
    },
    ArgsCase {
        name: "codex: the agent's bot_args override the default whole",
        claude: None,
        codex: Some(r#"["--bot-y"]"#),
        rules: &[],
        primary: "codex-1",
        want: &["--bot-y"],
    },
    ArgsCase {
        name: "an override is followed by the bot rule's model and effort",
        claude: Some(r#"["--bot-x"]"#),
        codex: None,
        rules: &[&["--match", "bot=b", "--use", "claude-code:sonnet:low"]],
        primary: "claude-1",
        want: &["--bot-x", "--model", "sonnet", "--effort", "low"],
    },
    ArgsCase {
        name: "the default is followed by the bot rule's model and effort",
        claude: None,
        codex: None,
        rules: &[&["--match", "bot=b", "--use", "codex:gpt-5"]],
        primary: "codex-1",
        want: &[
            "--dangerously-bypass-hook-trust",
            "-c",
            "developer_instructions={system_prompt_toml}",
            "-c",
            "hooks={hooks_toml}",
            "-m",
            "gpt-5",
        ],
    },
];

/// `arg` with this run's files and inlined values back as placeholders.
fn placeholder(arg: &str) -> String {
    if arg.ends_with("system.md") {
        "{system_prompt_file}".into()
    } else if arg.ends_with("/settings.json") {
        "{settings_file}".into()
    } else if arg.starts_with("developer_instructions=") {
        "developer_instructions={system_prompt_toml}".into()
    } else if arg.starts_with("hooks=") {
        "hooks={hooks_toml}".into()
    } else {
        arg.into()
    }
}

/// P7 guard (store doc harvis/research/20261128-axe-core-interface-review.md):
/// a bot run's arguments come from the runtime resolver alone, as the
/// runtime's harness default overridden by the agent's `bot_args`, then the
/// rule's model and effort, spliced in right before the prompt.
#[test]
fn bot_args_come_from_the_resolver() {
    let mut failures = Vec::new();
    for case in ARGS_CASES {
        let rig = Rig::build(case.claude, case.codex, true);
        for r in case.rules {
            let mut a = vec!["rule", "add"];
            a.extend_from_slice(r);
            rig.ok(&a);
        }
        rig.add_bot(case.primary);
        rig.dispatch_once();
        let Some((start, args)) = rig.bot_run() else {
            failures.push(format!("{}: no run", case.name));
            continue;
        };
        if start["agent"] != case.primary {
            failures.push(format!("{}: ran on {}", case.name, start["agent"]));
            continue;
        }
        // The prompt is last; the bot arguments end right before it.
        let before: Vec<String> = args[..args.len() - 1]
            .iter()
            .map(|a| placeholder(a))
            .collect();
        let tail = &before[before.len().saturating_sub(case.want.len())..];
        let leading = &before[..before.len() - tail.len()];
        let defaults = CLAUDE_DEFAULT.iter().chain(CODEX_DEFAULT);
        if tail != case.want
            || leading
                .iter()
                .any(|a| defaults.clone().any(|d| d.starts_with("--") && a == d))
        {
            failures.push(format!(
                "{}: got {before:?}, want ..{:?}",
                case.name, case.want
            ));
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// Models come from rules only (task 2447): an OpenCode runtime on an
/// OpenRouter key runs the model a rule names (`-m provider/model`,
/// declared in its `opencode.json` first), and with a rule naming no model
/// runs the provider row's default from its config; nothing about a model
/// is stored with the runtime.
#[test]
fn opencode_runs_the_rules_model_else_the_providers_default() {
    use std::os::unix::fs::PermissionsExt as _;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join("opencode");
    std::fs::write(&fake, FAKE).unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let rt = dir.join("runtimes/opencode-1");
    std::fs::create_dir_all(rt.join("home")).unwrap();
    std::fs::create_dir_all(rt.join("login")).unwrap();
    std::fs::write(
        rt.join("runtime.toml"),
        format!(
            "harness = \"opencode\"\nagent = \"opencode\"\nlogin_dir = \"{}\"\nprobe = []\n",
            rt.join("home").display()
        ),
    )
    .unwrap();
    std::fs::write(
        rt.join("login/OPENROUTER_API_KEY"),
        format!("sk-or-v1-{}", "2".repeat(64)),
    )
    .unwrap();
    std::fs::write(
        rt.join("state.json"),
        json!({"state": "ok", "providers": {"openrouter": "ok"}}).to_string(),
    )
    .unwrap();
    for p in ["a", "b"] {
        std::fs::create_dir_all(dir.join("ws").join(p)).unwrap();
    }
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let cfg = format!(
        r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[pool]
total = 4

[worktrees]

[runtimes]
dir = "{runtimes}"

[agents.opencode]
cmd = ["{bin}/opencode", "run", "{{prompt}}"]
session = "none"
harness = "opencode"
"#,
        ws = dir.join("ws").display(),
        logs = dir.join("logs").display(),
        runtimes = dir.join("runtimes").display(),
        bin = bin.display(),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    let srv = Server::start_with(dir, &path, Some(TOKEN), &[], &[]);
    let rig = Rig { _tmp: tmp, srv };
    rig.ok(&["rule", "add", "--default", "--use", "opencode"]);
    rig.ok(&[
        "rule",
        "add",
        "--match",
        "label=a",
        "--use",
        "opencode:openrouter/openai/gpt-6.2-sol",
    ]);
    let config = rig
        .dir()
        .join("runtimes/opencode-1/home/config/opencode/opencode.json");
    let read = || -> Value { serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap() };

    // No model in the rule: no -m, the config's default (the row's).
    let id: i64 = rig
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--title",
            "t",
            "--label",
            "b",
        ])
        .trim()
        .parse()
        .unwrap();
    rig.dispatch_once();
    let (runtime, rule, args) = rig.task_pick(id).expect("a run");
    assert_eq!(
        (runtime.as_str(), rule.as_str()),
        ("opencode-1", "rule:1 (default)")
    );
    assert!(args.is_empty(), "{args:?}");
    assert_eq!(
        read()["model"],
        "openrouter/~anthropic/claude-sonnet-latest"
    );

    // The rule's model: passed with -m and declared under its provider.
    let id: i64 = rig
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--title",
            "t",
            "--label",
            "a",
        ])
        .trim()
        .parse()
        .unwrap();
    rig.dispatch_once();
    let (runtime, rule, args) = rig.task_pick(id).expect("a run");
    assert_eq!(
        (runtime.as_str(), rule.as_str()),
        ("opencode-1", "rule:2 (label=a)")
    );
    assert_eq!(args, ["-m", "openrouter/openai/gpt-6.2-sol"]);
    let v = read();
    assert_eq!(v["model"], "openrouter/~anthropic/claude-sonnet-latest");
    assert_eq!(
        v["provider"]["openrouter"]["models"],
        json!({"~anthropic/claude-sonnet-latest": {}, "openai/gpt-6.2-sol": {}})
    );
    let state = std::fs::read_to_string(rig.dir().join("runtimes/opencode-1/state.json")).unwrap();
    assert!(!state.contains("model"), "{state}");
}

/// A wake's `use` list (`axe bot wake --use`) picks the harness of the run
/// that takes it, over the bot's primary; with its runtimes down, the bot's
/// rule entries are the fallbacks; a wake without one runs on the primary.
#[test]
fn a_wake_use_list_picks_the_bot_run_and_falls_back_to_its_rule() {
    let rig = Rig::new();
    rig.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b",
        "--use",
        "claude-code:sonnet",
    ]);
    rig.add_bot("claude-1");
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(
        (rt.as_str(), args),
        ("claude-1", vec!["--model".to_string(), "sonnet".into()])
    );
    assert_eq!(rule, "rule:1 (bot=b)");

    rig.ok(&[
        "bot",
        "wake",
        "b",
        "--now",
        "--note",
        "x",
        "--use",
        "codex:gpt-5:high",
    ]);
    let explain = rig.ok(&["rule", "explain", "--bot", "b"]);
    assert!(explain.contains("use layer: wake "), "{explain}");
    assert!(!explain.contains("runtime: claude-1"), "{explain}");
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "codex-1");
    assert!(
        rule.contains("use (codex:gpt-5:high) > rule:1 (bot=b)"),
        "{rule}"
    );
    assert_eq!(
        args,
        ["-m", "gpt-5", "-c", "model_reasoning_effort=\"high\""]
    );

    rig.health("codex-1", "limited");
    rig.health("codex-2", "limited");
    rig.ok(&[
        "bot",
        "wake",
        "b",
        "--now",
        "--note",
        "y",
        "--use",
        "codex:gpt-5:high",
    ]);
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "claude-1");
    assert!(rule.contains("> rule:1 (bot=b)"), "{rule}");
    assert_eq!(args, ["--model", "sonnet"]);

    rig.ok(&["bot", "wake", "b", "--now", "--note", "z"]);
    rig.dispatch_once();
    assert!(rig.bot_pick().unwrap().1.starts_with("rule:1 (bot=b)"));
}

/// Multi-hop rule-driven failover for bots: the bot's rule entries in order
/// (its primary first, `--backup` right after it),
/// sibling session stickiness, no cross-harness spillover, and wake-hold scoped to
/// candidate runtimes only.
#[test]
fn bot_multi_hop_rule_failover_precedence_stickiness_and_no_spillover() {
    let rig = Rig::new();
    rig.add_bot("claude-1");
    // Prime node report so named runtime entries validate against the node.
    rig.dispatch_once();
    let added = rig.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b",
        "--use",
        "claude-1:opus:medium",
        "--use",
        "codex-1:gpt-5.4:medium",
        "--use",
        "codex-2:gpt-5:low",
    ]);
    let rule_id = added.split_whitespace().nth(1).unwrap().to_string();

    // 1. Primary healthy -> claude-1 + opus/medium.
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h0"]);
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "claude-1");
    assert!(rule.contains("(bot=b)"), "{rule}");
    assert_eq!(args, ["--model", "opus", "--effort", "medium"]);

    // 2. Primary limited -> rule hop #1 (codex-1 + gpt-5.4/medium).
    rig.health("claude-1", "limited");
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h1"]);
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "codex-1");
    assert!(rule.contains("(bot=b)"), "{rule}");
    assert_eq!(
        args,
        ["-m", "gpt-5.4", "-c", "model_reasoning_effort=\"medium\""]
    );

    // 3. Primary + hop #1 limited -> rule hop #2 (codex-2 + gpt-5/low).
    rig.health("codex-1", "limited");
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h2"]);
    rig.dispatch_once();
    let (rt, rule, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "codex-2");
    assert!(rule.contains("(bot=b)"), "{rule}");
    assert_eq!(
        args,
        ["-m", "gpt-5", "-c", "model_reasoning_effort=\"low\""]
    );

    // 4. All 3 candidates needs_login while unrelated claude-2 is ok -> no spillover!
    rig.health("claude-1", "needs_login");
    rig.health("codex-1", "needs_login");
    rig.health("codex-2", "needs_login");
    rig.health("claude-2", "ok");
    let before_run = rig.bot_run().unwrap().0["run"].as_i64().unwrap();
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h3"]);
    rig.dispatch_once();
    let after_run = rig.bot_run().unwrap().0["run"].as_i64().unwrap();
    assert_eq!(
        before_run, after_run,
        "bot must not spill over to unlisted claude-2 when all candidates need login"
    );

    // 5. Hop #1 recovers -> returns to codex-1 + gpt-5.4/medium.
    rig.health("codex-1", "ok");
    rig.dispatch_once();
    let (rt, _, args) = rig.bot_pick().unwrap();
    assert_eq!(rt, "codex-1");
    assert_eq!(
        args,
        ["-m", "gpt-5.4", "-c", "model_reasoning_effort=\"medium\""]
    );

    // 6. Explicit --backup takes precedence over rule fallbacks when primary is down.
    rig.ok(&[
        "bot",
        "set",
        "b",
        "--backup",
        "claude-2",
        "--why",
        "temporary override",
    ]);
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h4"]);
    rig.dispatch_once();
    let (rt, rule, _) = rig.bot_pick().unwrap();
    assert_eq!(rt, "claude-2");
    assert!(rule.contains("(bot=b)"), "{rule}");

    // When --backup is also unhealthy, falls through to rule hop #1 (codex-1).
    rig.health("claude-2", "limited");
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h5"]);
    rig.dispatch_once();
    assert_eq!(rig.bot_pick().unwrap().0, "codex-1");

    // 7. Primary recovers -> returns to claude-1 + opus/medium.
    rig.health("claude-1", "ok");
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h6"]);
    rig.dispatch_once();
    assert_eq!(rig.bot_pick().unwrap().0, "claude-1");

    // 8. Sibling stickiness on harness-level rule entry: with codex-1 and codex-2
    // both healthy and session_agent = codex-2, failover stays on codex-2.
    rig.ok(&["bot", "set", "b", "--backup", "none", "--why", "clear"]);
    rig.ok(&["rule", "rm", &rule_id]);
    rig.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b",
        "--use",
        "codex:gpt-5:medium",
    ]);
    rig.health("claude-1", "limited");
    rig.health("codex-1", "ok");
    rig.health("codex-2", "ok");
    {
        let conn = db::open(&rig.srv.db).unwrap();
        let b_row = axe::bot::get(&conn, "b").unwrap();
        let ctx_id = axe::bot_context::ensure(&conn, b_row.id, "background").unwrap();
        conn.execute(
            "UPDATE bot_contexts SET session_agent='codex-2', session_id='sid-sticky', \
             last_run_at='2099-01-01T00:00:00Z' WHERE id=?1",
            [ctx_id],
        )
        .unwrap();
    }
    rig.ok(&["bot", "wake", "b", "--now", "--note", "h7"]);
    rig.dispatch_once();
    assert_eq!(
        rig.bot_pick().unwrap().0,
        "codex-2",
        "harness rule entry should stay sticky on session_agent codex-2"
    );
}

/// A node that polls picks each ready context on its own channel's rule:
/// two contexts of one bot, claimed in one pass, run on different harnesses.
#[test]
fn a_polling_node_picks_each_context_by_its_channel() {
    let rig = Rig::new();
    rig.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b",
        "--use",
        "claude-code:sonnet",
    ]);
    rig.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b",
        "--match",
        "channel=telegram",
        "--use",
        "codex:gpt-5",
    ]);
    rig.add_bot("claude-1");
    for context in ["background", "telegram:42"] {
        rig.ok(&[
            "bot",
            "wake",
            "b",
            "--now",
            "--note",
            "x",
            "--context",
            context,
        ]);
    }
    rig.dispatch_once();
    let log = rig.ok(&["bot", "log", "b", "--full", "--json"]);
    let events: Vec<Value> = serde_json::from_str(&log).unwrap();
    let mut picks: Vec<(String, String)> = events
        .iter()
        .filter(|e| e["kind"] == "run_start")
        .map(|e| serde_json::from_str::<Value>(e["body"].as_str().unwrap()).unwrap())
        .map(|b| {
            let s = |k: &str| b[k].as_str().unwrap_or("").to_string();
            (s("rule"), s("agent"))
        })
        .collect();
    picks.sort();
    let at = |rule: &str| {
        picks
            .iter()
            .find(|(r, _)| r.ends_with(rule))
            .unwrap_or_else(|| panic!("no run by {rule}: {picks:?}"))
            .1
            .clone()
    };
    assert_eq!(picks.len(), 2, "{picks:?}");
    assert_eq!(at("(bot=b)"), "claude-1", "{picks:?}");
    assert!(
        at("(bot=b,channel=telegram)").starts_with("codex-"),
        "{picks:?}"
    );
}

#[test]
fn claude_model_hold_survives_a_restart_and_skips_only_that_family() {
    let rig = Rig::new();
    rig.dispatch_once();
    let cli = rig.dir().join("bin/claude");
    let report = r#"echo '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day_overage_included","resetsAt":4000000000,"isUsingOverage":true,"unifiedWindows":{"seven_day":{"utilization":0.71,"status":"allowed"}},"usageScopes":{"claimed":{"usage_scope":"one","utilization":1,"at_limit":true}}}}'"#;
    std::fs::write(
        &cli,
        FAKE.replace("for a in", &format!("{report}\nfor a in")),
    )
    .unwrap();
    let run = |args: &[&str]| {
        let mut a = vec!["task", "add", "--owner", common::OWNER, "--title", "test"];
        a.extend_from_slice(args);
        let id = rig.ok(&a).trim().parse().unwrap();
        rig.dispatch_once();
        rig.task_pick(id).unwrap()
    };
    assert_eq!(run(&["--use", "claude-code:claude-fable-5"]).0, "claude-1");
    std::fs::write(&cli, FAKE).unwrap();
    assert_eq!(run(&["--use", "claude-code:fable-6"]).0, "claude-2");
    assert_eq!(run(&["--use", "claude-code:opus"]).0, "claude-1");
    assert_eq!(
        run(&["--agent", "claude-1", "--use", "claude-code:fable"]).0,
        "claude-2"
    );
    rig.ok(&[
        "rule",
        "add",
        "--default",
        "--use",
        "claude-1:fable",
        "--use",
        "claude-1:opus",
    ]);
    let (rt, _, args) = run(&[]);
    assert_eq!(rt, "claude-1");
    assert_eq!(args, ["--model", "opus"]);
}
