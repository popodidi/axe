//! Layering guards (store doc harvis/docs/decisions/axe-layering-review.md,
//! section 4): channel code reaches the database only through core actions,
//! and the CLI reaches the server only through the HTTP API.
//!
//! Both start as allowlists of today's violations. An allowlist only ever
//! shrinks: a new violation fails, and so does a removed one until its entry
//! is dropped here, so the list always matches the code.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The `src/` folders of the workspace's crates. A file name is unique
/// across them, so a guard names a file without its crate.
fn src_dirs() -> Vec<PathBuf> {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    ["axe", "axe-core", "axe-telegram", "axe-node", "axe-server"]
        .iter()
        .map(|c| crates.join(c).join("src"))
        .collect()
}

/// `file` by its name in a crate's `src/` (`db.rs`), or by its path under
/// `crates/` (`axe-core/src/lib.rs`).
fn src(file: &str) -> String {
    let direct = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(file);
    if file.contains("/src/") && direct.exists() {
        return std::fs::read_to_string(&direct).unwrap();
    }
    let found: Vec<PathBuf> = src_dirs()
        .into_iter()
        .map(|d| d.join(file))
        .filter(|p| p.exists())
        .collect();
    let [p] = found.as_slice() else {
        panic!("{file}: in {} crates' src/, want one", found.len());
    };
    std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// The lines of `file` outside its `#[cfg(test)]` module and comments.
fn code_lines(file: &str) -> Vec<(usize, String)> {
    let text = src(file);
    text.lines()
        .enumerate()
        .take_while(|(_, l)| !l.starts_with("#[cfg(test)]"))
        .filter(|(_, l)| !l.trim_start().starts_with("//"))
        .map(|(i, l)| (i + 1, l.to_string()))
        .collect()
}

/// Database access in channel code: SQL calls, and a raw connection.
const SQL: &[&str] = &[
    "rusqlite",
    ".execute(",
    ".execute_batch(",
    ".prepare(",
    ".query_row(",
    ".query_map(",
    ".transaction(",
];
const CONN: &[&str] = &[".conn()"];
/// Bot edits and changes that skip their `core::Axe` actions
/// (`Axe::bot_edit`, `Axe::bot_change`).
const BOT_WRITE: &[&str] = &["bot::edit(", "bot::change("];

/// Counts per file. Telegram reaches the database only through `core::Axe`
/// actions since step 6 (zero). `channel.rs`, `board.rs` and `owner_views.rs`
/// are the storage and queries those actions call (`bot_messages`, the
/// board, the views): their SQL stays there, counted so it moves only on
/// purpose. Server route
/// arms call storage modules, never SQL: the one line left is the
/// `rusqlite::Connection` import the shared connection needs. Its one bot
/// write outside `Axe` is `runtime_add`'s primary, which checks a runtime the
/// node has just created.
const CHANNEL_ALLOWLIST: &[(&str, &str, usize)] = &[
    ("telegram.rs", "sql", 0),
    ("telegram.rs", "conn", 0),
    ("owner_views.rs", "sql", 1),
    ("board.rs", "sql", 42),
    ("channel.rs", "sql", 38),
    ("server.rs", "sql", 1),
    ("server.rs", "bot_write", 1),
];

/// The core's own hooks: only `core.rs` actions call them.
const CORE_HOOKS: &[&str] = &[
    ".db()",
    ".read_db()",
    "Axe::read_db(",
    ".changed()",
    ".changed_on(",
    ".changed_bot(",
    ".changed_message(",
    "Axe::db(",
    "Axe::changed",
];

#[test]
fn telegram_calls_core_actions_not_the_database_hooks() {
    let (n, hits) = count("telegram.rs", CORE_HOOKS);
    assert_eq!(
        n,
        0,
        "telegram.rs calls the core's database hooks; add a core::Axe action instead:\n  {}",
        hits.join("\n  ")
    );
}

/// Migrated S4 operations in `axe-telegram` must go through
/// `axe_service::Service::dispatch`, never bypassing it via `core::Axe`.
const TELEGRAM_MIGRATED_BYPASS: &[&str] = &[
    ".bot_change(",
    ".bot_change_in(",
    ".bot_edit(",
    ".board_view_set(",
    ".board_views(",
    ".board(",
    ".bot_runs(",
    ".get_bot(",
    ".rate(",
    ".accept_recs(",
    ".bot_retro(",
    ".form_submit(",
    ".login_link(",
    ".add_wake(",
];

#[test]
fn telegram_dispatches_migrated_ops_through_service() {
    let text = src("telegram.rs");
    assert!(
        text.contains("axe_service::Service::new("),
        "telegram.rs must dispatch migrated operations through axe_service::Service::dispatch"
    );
    let (n, hits) = count("telegram.rs", TELEGRAM_MIGRATED_BYPASS);
    assert_eq!(
        n,
        0,
        "telegram.rs bypasses axe_service::Service::dispatch for migrated ops:\n  {}",
        hits.join("\n  ")
    );
}

fn count(file: &str, pats: &[&str]) -> (usize, Vec<String>) {
    let hits: Vec<String> = code_lines(file)
        .into_iter()
        .filter(|(_, l)| pats.iter().any(|p| l.contains(p)))
        .map(|(n, l)| format!("{file}:{n}: {}", l.trim()))
        .collect();
    (hits.len(), hits)
}

#[test]
fn channel_code_does_not_touch_the_database() {
    let mut errors = Vec::new();
    for (file, class, allowed) in CHANNEL_ALLOWLIST {
        let pats = match *class {
            "sql" => SQL,
            "conn" => CONN,
            "bot_write" => BOT_WRITE,
            c => panic!("unknown class {c}"),
        };
        let (n, hits) = count(file, pats);
        if n > *allowed {
            errors.push(format!(
                "{file}: {n} {class} lines, allowed {allowed}: call a core action instead \
                 of the database\n  {}",
                hits.join("\n  ")
            ));
        } else if n < *allowed {
            errors.push(format!(
                "{file}: {n} {class} lines, the allowlist says {allowed}: lower it in \
                 tests/layering.rs"
            ));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// Local state a CLI command must not touch: the config, the database, the
/// node's files. Only the entrypoints below run on the host they manage.
const LOCAL: &[&str] = &[
    "Config::load",
    "db::open",
    "rusqlite",
    "fs::write",
    "fs::remove_file",
    "fs::create_dir",
    "OpenOptions",
    // A server-owned type is checked where it is stored: the CLI sends the
    // request and shows the server's 400.
    ".validate()",
];

/// `(enclosing fn, trimmed line, why it is local)`: today's allowed uses.
/// Entrypoints that run where they act (server, node, init, config, skill,
/// upgrade, repo sync, workspace, form key) and client-side downloads stay;
/// nothing else.
const CLI_ALLOWLIST: &[(&str, &str, &str)] = &[
    (
        "run_doc",
        "Some(p) => std::fs::write(p, content)?,",
        "download to a local file",
    ),
    (
        "run_doc",
        "std::fs::create_dir_all(parent)?;",
        "download to a local folder",
    ),
    (
        "run_doc",
        "std::fs::write(&p, f[\"content\"].as_str().unwrap_or(\"\"))?;",
        "download to a local folder",
    ),
    (
        "run_doc",
        "let cfg = config::default_path().and_then(|p| Config::load(&p));",
        "the local folder that keeps downloaded docs; each read asks the API",
    ),
    (
        "run_blob",
        "let _ = std::fs::remove_file(&tmp);",
        "download to a local file",
    ),
    (
        "send_sealed",
        "let cfg = Config::load(&config::default_path()?).unwrap_or_default();",
        "form send encrypts on the node host",
    ),
    (
        "print_telemetry",
        "let cfg = Config::load(&config::default_path()?)?.telemetry;",
        "the activity log is in files on this machine, never on the server",
    ),
    (
        "run_web",
        "let cfg = Config::load(&config::default_path()?).unwrap_or_default();",
        "the public URL of this host",
    ),
    (
        "run_form",
        "let cfg = Config::load(&config::default_path()?).unwrap_or_default();",
        "form key: the node's key",
    ),
    (
        "run_tg",
        "std::fs::create_dir_all(&dir).with_context(|| format!(\"create {}\", dir.display()))?;",
        "download to a local folder",
    ),
    (
        "run_tg",
        "std::fs::write(&file, &bytes).with_context(|| format!(\"write {}\", file.display()))?;",
        "download to a local file",
    ),
    (
        "run_chat",
        "std::fs::create_dir_all(&dir).with_context(|| format!(\"create {}\", dir.display()))?;",
        "download an attachment to a local folder",
    ),
    (
        "run_cmd",
        ".and_then(|p| Config::load(&p).ok());",
        "context explain reads the local run workspace",
    ),
    (
        "run_cmd",
        "let cfg = Config::load(&config::default_path()?)?;",
        "workspace: the local run workspace",
    ),
    (
        "run_cmd",
        "let cfg = Config::load(&config::default_path()?)?;",
        "housekeeping: runs on its host",
    ),
    (
        "run_cmd",
        "let loaded = config::default_path().and_then(|p| Config::load(&p));",
        "node (its start check after a self-upgrade)",
    ),
    (
        "run_cmd",
        "let cfg = Config::load(&config_path)?;",
        "server",
    ),
    ("run_cmd", "let cfg = Config::load(&cfg_path)?;", "config"),
    (
        "run_mono",
        "let cfg = Config::load(&config_path)?;",
        "mono: server and node on this host",
    ),
    (
        "mono",
        "std::fs::create_dir_all(dir).with_context(|| format!(\"create {}\", dir.display()))?;",
        "mono: the database folder on this host",
    ),
    (
        "mono",
        "let client = match db::open(&node_db)",
        "mono: the co-located node's own key, minted on this host's database",
    ),
    (
        "ensure_owner_key",
        "let conn = db::open(db_path)?;",
        "mono --auth: mints this host's owner key in its own database",
    ),
    (
        "write_token_file",
        "use std::os::unix::fs::OpenOptionsExt as _;",
        "mono --auth: this host's token file",
    ),
    (
        "write_token_file",
        "std::fs::create_dir_all(dir).with_context(|| format!(\"create {}\", dir.display()))?;",
        "mono --auth: this host's token file",
    ),
    (
        "write_token_file",
        "let mut f = std::fs::OpenOptions::new()",
        "mono --auth: this host's token file",
    ),
    ("run_cmd", "std::fs::create_dir_all(dir)", "init"),
    (
        "run_cmd",
        "std::fs::create_dir_all(dir)",
        "init: the stub agent's runtime",
    ),
    (
        "run_cmd",
        "std::fs::write(&rt, config::STARTER_RUNTIME)",
        "init: the stub agent's runtime",
    ),
    ("run_cmd", "std::fs::OpenOptions::new()", "init"),
    (
        "run_usage",
        "let cfg = Config::load(&config::default_path()?);",
        "usage backfill reads local logs and Codex transcripts",
    ),
];

/// The function each line of `file` is in (the nearest `fn` above it).
fn with_fn(file: &str) -> Vec<(String, usize, String)> {
    let mut current = String::new();
    code_lines(file)
        .into_iter()
        .map(|(n, l)| {
            let t = l.trim_start();
            let t = t
                .strip_prefix("pub(crate) ")
                .or(t.strip_prefix("pub "))
                .unwrap_or(t);
            if let Some(rest) = t.strip_prefix("fn ") {
                current = rest.split(['(', '<']).next().unwrap_or("").to_string();
            }
            (current.clone(), n, l.trim().to_string())
        })
        .collect()
}

#[test]
fn cli_reaches_the_server_only_through_the_api() {
    let mut allowed: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    for (f, line, _) in CLI_ALLOWLIST {
        *allowed.entry((f, line)).or_default() += 1;
    }
    let mut seen: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut errors = Vec::new();
    for (f, n, line) in with_fn("cli.rs") {
        if !LOCAL.iter().any(|p| line.contains(p)) {
            continue;
        }
        let k = seen.entry((f.clone(), line.clone())).or_default();
        *k += 1;
        if *k
            > allowed
                .get(&(f.as_str(), line.as_str()))
                .copied()
                .unwrap_or(0)
        {
            errors.push(format!(
                "cli.rs:{n} (fn {f}): {line}\n  a CLI command acts through the HTTP API; \
                 local state only in a host entrypoint (tests/layering.rs CLI_ALLOWLIST)"
            ));
        }
    }
    for ((f, line), want) in &allowed {
        let got = seen
            .get(&(f.to_string(), line.to_string()))
            .copied()
            .unwrap_or(0);
        if got < *want {
            errors.push(format!(
                "stale CLI_ALLOWLIST entry (fn {f}): {line}: drop it from tests/layering.rs"
            ));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The `core::Axe` methods `core.rs` declares.
fn axe_methods() -> Vec<String> {
    let text = src("core.rs");
    let start = text.find("pub trait Axe").expect("core.rs: pub trait Axe");
    let body = &text[start..];
    let end = body.find("\n}\n").expect("core.rs: end of trait Axe");
    body[..end]
        .lines()
        .filter_map(|l| l.trim_start().strip_prefix("fn "))
        .map(|r| r.split(['(', '<']).next().unwrap_or("").to_string())
        .collect()
}

/// Each `core::Axe` method `telegram.rs` calls (`store.<method>(`).
fn telegram_axe_calls() -> std::collections::BTreeSet<String> {
    let methods = axe_methods();
    let mut called = std::collections::BTreeSet::new();
    for (_, l) in code_lines("telegram.rs") {
        for (i, _) in l.match_indices("store.") {
            let rest = &l[i + "store.".len()..];
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if rest[name.len()..].starts_with('(') && methods.contains(&name) {
                called.insert(name);
            }
        }
    }
    called
}

/// `(Axe method, its HTTP route arm in server.rs)`: an action or query the
/// owner can take in Telegram has a twin on the API, so the CLI and the web
/// can do it too (store doc harvis/research/20261128-axe-core-interface-review.md,
/// step P1).
const TWINS: &[(&str, &str)] = &[
    ("ratings", r#"("GET", ["api", "asks"])"#),
    ("runtimes", r#"("GET", ["api", "runtimes"])"#),
    // A bot's node as the runtime routes' target: their `?node=`.
    (
        "on_bot_node",
        r#"["api", "runtimes" | "runtime-config" | "admission" | "node" | "setup", ..]"#,
    ),
    ("node_restarting", r#"("GET", ["api", "admission"])"#),
    ("routing", r#"("GET", ["api", "routing"])"#),
    (
        "runtime_login",
        r#"("POST", ["api", "runtimes", name, "login"])"#,
    ),
    ("runtime_add", r#"("POST", ["api", "runtimes"])"#),
    ("runtime_remove", r#"("DELETE", ["api", "runtimes", name])"#),
    // `?pending=1` on the same route.
    (
        "runtime_cancel_add",
        r#"("DELETE", ["api", "runtimes", name])"#,
    ),
    (
        "runtime_install",
        r#"("POST", ["api", "runtimes", target, "install"])"#,
    ),
    (
        "runtime_check",
        r#"("POST", ["api", "runtimes", name, "check"])"#,
    ),
    (
        "runtime_retry",
        r#"("POST", ["api", "runtimes", name, "retry"])"#,
    ),
    ("view", r#"("GET", ["api", "views", view])"#),
    ("node_view", r#"("GET", ["api", "views", view])"#),
    ("task_exists", r#"("GET", ["api", "tasks", id])"#),
];

/// `core::Axe` methods Telegram calls that are the channel's own
/// bookkeeping (its messages, flags, cards, pins, voice acks, the board's
/// pins and the loops' clock): no API twin.
const CHANNEL_ONLY: &[&str] = &[
    // Messages and their flags.
    "bot_id",
    "message",
    "message_at",
    "record_message",
    "record_inbound",
    "record_press",
    "record_reaction",
    "record_edit",
    "record_pin",
    "record_react",
    "mark_deleted",
    "set_text_edited",
    "set_flag",
    "live_chats",
    "message_wake",
    "last_bot_event",
    "bot_event",
    "attention_since",
    "bot_timezone",
    // The channel's own state: owner pairing and its poller's health.
    "channel_pair",
    "channel_pairing_open",
    "channel_report",
    // Cards and voice acks.
    "card_needs",
    "card_wake",
    "claim_close",
    "parked_cards",
    "open_runtime_cards",
    "mark_runtime_alert",
    "due_voice_acks",
    "settle_voice_ack",
    "retro_schedules",
    "desktop_retro",
    "post_retro",
    "update_retro",
    "previous_retro",
    "form_close",
    // Notification deliveries (the Telegram subscriber).
    "due_notifications",
    "settle_notification",
    // Board pins.
    "board_home",
    "board_pins",
    "board_view_default",
    "set_board_text",
    "drop_board_pin",
    // The gateway loops.
    "stopping",
    "seq",
    "wait_changed",
    "board_topics",
    "board_passed",
];

/// Whether an operation of the service layer serves `arm`, a route arm
/// as `TWINS` writes it (`("GET", ["api", "tasks", id])`): a migrated
/// route has no arm in server.rs.
fn op_serves(arm: &str) -> bool {
    let Some((method, path)) = arm
        .trim_start_matches('(')
        .trim_end_matches(')')
        .split_once(", [")
    else {
        return false;
    };
    let method = method.trim_matches('"');
    let path: Vec<&str> = path
        .trim_end_matches(']')
        .split(", ")
        .map(|p| match p.strip_prefix('"') {
            Some(lit) => lit.trim_end_matches('"'),
            None => "1",
        })
        .collect();
    axe_service::route(method, &path).is_some()
}

#[test]
fn every_core_action_telegram_calls_has_an_api_route() {
    // Route arms, rustfmt's line breaks and trailing commas aside.
    let flat = |s: &str| s.split_whitespace().collect::<String>().replace(",)", ")");
    let server = flat(&src("server.rs"));
    let called = telegram_axe_calls();
    let mut errors = Vec::new();
    for m in &called {
        let twin = TWINS.iter().find(|(t, _)| t == m);
        match (twin, CHANNEL_ONLY.contains(&m.as_str())) {
            (Some(_), true) => errors.push(format!(
                "{m}: in both TWINS and CHANNEL_ONLY in tests/layering.rs"
            )),
            (None, false) => errors.push(format!(
                "telegram.rs calls Axe::{m} with no API twin: add its route to server.rs \
                 and to TWINS (or, if it is channel bookkeeping, to CHANNEL_ONLY)"
            )),
            (Some((_, route)), false) => {
                if !server.contains(&flat(route)) && !op_serves(route) {
                    errors.push(format!(
                        "Axe::{m}, which telegram.rs calls, has no route {route} in server.rs"
                    ));
                }
            }
            (None, true) => {}
        }
    }
    for m in TWINS
        .iter()
        .map(|(m, _)| *m)
        .chain(CHANNEL_ONLY.iter().copied())
    {
        if !called.contains(m) {
            errors.push(format!(
                "stale entry {m}: telegram.rs no longer calls it; drop it from tests/layering.rs"
            ));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// Telegram HTML (the tags its parse mode accepts) and its escaper.
const TG_HTML: &[&str] = &[
    "<b>",
    "</b>",
    "<strong>",
    "<i>",
    "</i>",
    "<em>",
    "<u>",
    "<s>",
    "<tg-",
    "<span",
    "<a ",
    "</a>",
    "<code",
    "</code>",
    "<pre",
    "</pre>",
    "<blockquote",
    "board::escape",
];
/// Owner text runtime.rs once held, now in `runtime_views.rs`.
const OWNER_TEXT_FNS: &[&str] = &["fn render(", "fn alert_text("];

/// `runtime.rs` is the registry and its JSON; the owner's words for it
/// (`axe runtimes`, `/runtimes`, runtime cards) live in `runtime_views.rs`.
#[test]
fn runtime_holds_no_owner_text() {
    let (n, hits) = count("runtime.rs", TG_HTML);
    assert_eq!(
        n,
        0,
        "runtime.rs holds Telegram HTML; render it in runtime_views.rs:\n  {}",
        hits.join("\n  ")
    );
    let (n, hits) = count("runtime.rs", OWNER_TEXT_FNS);
    assert_eq!(
        n,
        0,
        "runtime.rs renders owner text; move it to runtime_views.rs:\n  {}",
        hits.join("\n  ")
    );
    let (n, _) = count("runtime_views.rs", OWNER_TEXT_FNS);
    assert_eq!(n, 2, "runtime_views.rs should hold render and alert_text");
}

/// Every `.rs` file under the crates' `src/`, as its path under `crates/`.
fn all_src_files() -> Vec<String> {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut out = Vec::new();
    for root in src_dirs() {
        src_files(&crates, &root, &mut out);
    }
    out.sort();
    out
}

fn src_files(root: &Path, dir: &Path, out: &mut Vec<String>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            src_files(root, &p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p.strip_prefix(root).unwrap().display().to_string());
        }
    }
}

/// Telegram acts as the sender it verified as the owner (session
/// `tg:<user id>`), never a hard-coded owner, and storage takes that actor
/// as a parameter. The one bare owner actor left for portal sessions lives
/// in `axe-service/src/caller.rs` (`Caller::writer`), nowhere in the
/// adapters or storage.
#[test]
fn telegram_owner_actor_comes_from_the_verified_sender() {
    let files = all_src_files();
    let mut hits = Vec::new();
    for f in &files {
        hits.extend(count(f, &[r#"Actor::new("owner")"#]).1);
    }
    assert!(
        hits.is_empty(),
        "no Actor::new(\"owner\") outside axe-service Caller::writer; Telegram builds the owner from the verified sender:\n  {}",
        hits.join("\n  ")
    );
    let (n, _) = count("telegram.rs", &[r#"name: "owner".into()"#]);
    assert_eq!(
        n, 1,
        "telegram.rs builds the owner actor only in verified_owner"
    );
}

/// P6: the runtime registry is the node's. The config (read by the server
/// and the CLI too) never loads it; the server checks bot runtimes against
/// the node's report (`server.rs` `bot_runtime_ok`), and `axe node` checks
/// the registry files at startup.
#[test]
fn config_does_not_load_the_node_registry() {
    let (n, hits) = count("config.rs", &["runtime::Registry", "Registry::load"]);
    assert_eq!(
        n,
        0,
        "config.rs names the node's runtime registry; check runtimes in the node \
         or against its report instead:\n  {}",
        hits.join("\n  ")
    );
}

/// P8: storage writes task events but does not choose who hears them. It
/// passes each event to the sink bound at the crate root (`lib.rs`
/// `EVENT_SINK`); subscriptions are one listener, never named by `db.rs`.
/// Every event goes through `db::write_event`, so no writer skips the sink.
#[test]
fn storage_does_not_name_its_event_listeners() {
    let (n, hits) = count("db.rs", &["subscription"]);
    assert_eq!(
        n,
        0,
        "db.rs names subscriptions; pass events to crate::EVENT_SINK instead:\n  {}",
        hits.join("\n  ")
    );
    let files = all_src_files();
    let writers: Vec<_> = files
        .iter()
        .filter(|f| !f.ends_with("/src/db.rs") && !count(f, &["INTO events"]).1.is_empty())
        .collect();
    assert!(
        writers.is_empty(),
        "task events written outside db::write_event skip the event sink: {writers:?}"
    );
}

/// The server and the node start programs only through
/// `axe_core::telemetry::child::Start`, so the local activity log sees every
/// child process begin and end.
#[test]
fn child_processes_start_through_the_recorded_wrapper() {
    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                rust_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }
    let mut files = Vec::new();
    for c in [
        "axe-core",
        "axe-service",
        "axe-telegram",
        "axe-node",
        "axe-server",
    ] {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        rust_files(&dir.join("..").join(c).join("src"), &mut files);
    }
    let mut hits = Vec::new();
    // The wrapper itself, and a file that is a test as a whole.
    let not = ["telemetry/child.rs", "node_link/real_node_mbt.rs"];
    for f in files.iter().filter(|f| !not.iter().any(|n| f.ends_with(n))) {
        let text = std::fs::read_to_string(f).unwrap();
        for (i, l) in text.lines().enumerate() {
            if l.starts_with("#[cfg(test)]") {
                break;
            }
            let l = l.trim_start();
            let plain = l.contains(".spawn()")
                || l.contains(".output()")
                // On its own line: a `Command` chain, not an HTTP response's.
                || l.starts_with(".status()");
            if plain && !l.starts_with("//") {
                hits.push(format!("{}:{}: {l}", f.display(), i + 1));
            }
        }
    }
    assert!(
        hits.is_empty(),
        "use `spawn_as`, `output_as` or `status_as` (axe_core::telemetry::child):\n  {}",
        hits.join("\n  ")
    );
}
