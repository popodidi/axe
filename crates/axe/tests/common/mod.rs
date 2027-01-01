//! Starts `axe server` on an ephemeral port and drives the real CLI against it.
#![allow(dead_code)]

pub mod gate;
pub mod terminal;

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

use axe::harness_cli::write_script;

pub const BIN: &str = env!("CARGO_BIN_EXE_axe");
/// The owner's API key in every test server's database ([`seed_keys`]):
/// the server has no instance token (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §7 step 9).
pub const TOKEN: &str = "axe_k_test-owner-key-0123456789abcdefghijklmnopqr";
/// The node's own API key (`node:default`, as `axe mono` gives its node).
pub const NODE_TOKEN: &str = "axe_k_test-node-key--0123456789abcdefghijklmnopqr";

/// The bot that owns the work a test makes from a plain shell: every work
/// item is owned by an active bot (task 3390), and a shell names it. Made on
/// first use, paused ([`ensure_owner_bot`]): it owns work but never runs,
/// so bot counts, slots and wakes stay the test's own.
pub const OWNER: &str = "bot:fixture";

/// A transaction that holds the write lock from its start, for a test that
/// writes to the database of a running server. One that began as a reader (a
/// claim reads before it writes) fails with "database is locked", without
/// waiting, once the server has written in between.
pub fn write_tx(conn: &mut rusqlite::Connection) -> rusqlite::Transaction<'_> {
    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap()
}

/// Creates [`OWNER`], paused, on `c` unless it exists; returns its name.
pub fn ensure_owner_bot(c: &mut rusqlite::Connection) -> String {
    ensure_paused_bot(c, OWNER)
}

/// Creates bot `owner` (`bot:<name>`), paused, on `c` unless it exists: a
/// fixture's owner that no test step made, owning work without running.
pub fn ensure_paused_bot(c: &mut rusqlite::Connection, owner: &str) -> String {
    let name = owner.trim_start_matches("bot:");
    if axe_core::bot::id_of(c, name).unwrap().is_none() {
        ensure_bot(c, name);
        c.execute("UPDATE bots SET state='paused' WHERE name=?1", [name])
            .unwrap();
    }
    owner.to_string()
}

/// [`ensure_paused_bot`] in the database at `db` (a running server's).
pub fn seed_owner_bot(db: &Path, owner: &str) {
    let mut conn = rusqlite::Connection::open(db).unwrap();
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    ensure_paused_bot(&mut conn, owner);
}

/// Creates bot `name` in the database at `db` (a running server's, as
/// [`seed_key`]) unless it exists.
pub fn seed_bot(db: &Path, name: &str) {
    let mut conn = rusqlite::Connection::open(db).unwrap();
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    ensure_bot(&mut conn, name);
}

/// Creates bot `name` on `c` unless it exists; returns `bot:<name>`.
pub fn ensure_bot(c: &mut rusqlite::Connection, name: &str) -> String {
    if axe_core::bot::id_of(c, name).unwrap().is_none() {
        let b: axe_core::bot::NewBot =
            serde_json::from_value(serde_json::json!({ "name": name })).unwrap();
        // With several nodes a bot names one: the first, as a test's default.
        let first = axe_core::node_bind::placed(c).unwrap().into_iter().next();
        let node = (axe_core::node_bind::placed(c).unwrap().len() > 1)
            .then_some(first)
            .flatten();
        axe_core::bot::create_on(
            c,
            &axe_core::db::Actor::new("human"),
            &b,
            node.as_deref(),
            0,
        )
        .unwrap();
    }
    format!("bot:{name}")
}

/// The fence of an offer of `work` to node `node`, made now as the
/// scheduler makes it, or the one the node already holds; 0 (no lease's
/// fence) when another node holds the work.
pub fn offer(c: &rusqlite::Connection, node: &str, kind: &str, work: i64) -> i64 {
    use axe_core::lease;
    let work = work.to_string();
    if let Some(l) = lease::get(c, kind, &work).unwrap() {
        return if l.node == node { l.fence } else { 0 };
    }
    let generation: String = c
        .query_row(
            "SELECT generation FROM dispatcher WHERE id=?1",
            [node],
            |r| r.get(0),
        )
        .unwrap();
    let now = axe_core::remote::epoch();
    lease::offer(c, kind, &work, node, &generation, now, lease::DISPATCH_TTL)
        .unwrap()
        .unwrap()
}

/// The work the scheduler could offer node `node` now, by placement: task
/// ids and bot names.
pub fn offerable(c: &rusqlite::Connection, node: &str) -> (Vec<i64>, Vec<String>) {
    use axe_core::lease;
    let me = axe_core::node_bind::of_dispatcher(node);
    let (mut tasks, mut bots) = (Vec::new(), Vec::new());
    for r in lease::ready(c, axe_core::remote::epoch() * 1000).unwrap() {
        if !r
            .plan
            .nodes
            .iter()
            .any(|n| axe_core::node_bind::runs_on(n, &me))
        {
            continue;
        }
        match r.kind == lease::TASK {
            true => tasks.push(r.subject.parse().unwrap()),
            false => bots.push(r.subject),
        }
    }
    (tasks, bots)
}

/// SQLite VM steps `f` runs on `conn` (its progress handler).
pub fn vm_steps(conn: &rusqlite::Connection, f: impl FnOnce()) -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    let n = std::sync::Arc::new(AtomicU64::new(0));
    let counter = std::sync::Arc::clone(&n);
    conn.progress_handler(
        1,
        Some(move || {
            counter.fetch_add(1, Ordering::Relaxed);
            false
        }),
    );
    f();
    conn.progress_handler(1, None::<fn() -> bool>);
    n.load(Ordering::Relaxed)
}

/// The body of operation `op` as a stand-in node sends it: a `claim` or
/// `bot_claim` naming no fence gets that of an offer ([`offer`]) of its
/// task or context, by default the first one ready for `node`.
pub fn dispatched(
    c: &rusqlite::Connection,
    node: &str,
    op: &str,
    mut body: serde_json::Value,
) -> serde_json::Value {
    use axe_core::{bot, lease};
    use serde_json::json;
    if body.get("fence").is_some() {
        return body;
    }
    match op {
        "claim" => {
            let task = body["task"]
                .as_i64()
                .or_else(|| offerable(c, node).0.first().copied());
            body["task"] = json!(task.unwrap_or(0));
            body["fence"] = json!(task.map_or(0, |t| offer(c, node, lease::TASK, t)));
        }
        "bot_claim" => {
            let name = body["bot"].as_str().unwrap().to_string();
            let now = axe_core::remote::epoch_ms();
            let key = bot::ready_contexts_ms(c, &name, now)
                .unwrap()
                .into_iter()
                .next()
                .unwrap_or("background".into());
            let ctx = lease::context_id(c, &name, &key).unwrap();
            body["context"] = json!(key);
            body["fence"] = json!(ctx.map_or(0, |x| offer(c, node, lease::BOT, x)));
        }
        _ => {}
    }
    body
}

/// [`dispatched`] on the database at `db` (a running server's).
pub fn dispatched_at(
    db: &Path,
    node: &str,
    op: &str,
    body: serde_json::Value,
) -> serde_json::Value {
    let c = rusqlite::Connection::open(db).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
    dispatched(&c, node, op, body)
}

/// The owner a test's task gets when it names none: the caller's own bot
/// (created if missing), else [`OWNER`] (created if missing).
fn owner_for(c: &mut rusqlite::Connection, actor: &axe_core::db::Actor) -> Option<String> {
    match axe_core::db::caller_bot(c, actor).unwrap() {
        Some(b) => {
            ensure_bot(c, b.trim_start_matches("bot:"));
            None
        }
        None => Some(ensure_owner_bot(c)),
    }
}

/// `db::add_task_full` with the owner a test means ([`owner_for`] when
/// `f.owner` is unset).
pub fn add_task_full(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    t: &axe_core::db::NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
    goal: Option<&str>,
    f: &axe_core::db::Fields,
) -> anyhow::Result<i64> {
    let mut f = f.clone();
    match &f.owner {
        None => f.owner = owner_for(c, actor),
        Some(o) if o.starts_with("bot:") && o.len() > 4 => {
            ensure_paused_bot(c, o);
        }
        Some(_) => {}
    }
    axe_core::db::add_task_full(c, actor, t, blocked_by, workload, goal, &f)
}

/// Makes task `id` a row from before every task had a bot (task 3390):
/// owned by `human`, which no write accepts any more. For tests of how
/// such history is still read (asks, cards, attention).
pub fn legacy_unowned(c: &rusqlite::Connection, id: i64) {
    c.execute("UPDATE tasks SET owner='human' WHERE id=?1", [id])
        .unwrap();
}

/// `db::add_task` with [`add_task_full`]'s owner.
pub fn add_task(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    t: &axe_core::db::NewTask,
) -> anyhow::Result<i64> {
    add_task_full(c, actor, t, &[], None, None, &Default::default())
}

/// `db::add_task_with_deps` with [`add_task_full`]'s owner.
pub fn add_task_with_deps(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    t: &axe_core::db::NewTask,
    blocked_by: &[i64],
) -> anyhow::Result<i64> {
    add_task_full(c, actor, t, blocked_by, None, None, &Default::default())
}

/// `db::add_linked_task` with [`add_task_full`]'s owner.
pub fn add_linked_task(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    t: &axe_core::db::NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
    goal: Option<&str>,
) -> anyhow::Result<i64> {
    add_task_full(c, actor, t, blocked_by, workload, goal, &Default::default())
}

/// `goal::propose` with the owner a test means when the goal names none:
/// the caller's own bot, else its first linked bot, else [`OWNER`].
pub fn propose_goal(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    g: &axe_core::goal::NewGoal,
    owner_ref: Option<&str>,
    now: i64,
) -> anyhow::Result<axe_core::goal::Goal> {
    let mut g = g.clone();
    if g.owner.is_none() && axe_core::db::caller_bot(c, actor)?.is_none() {
        g.owner = Some(match g.bots.first() {
            Some(b) => format!("bot:{b}"),
            None => ensure_owner_bot(c),
        });
    }
    axe_core::goal::propose(c, actor, &g, owner_ref, now)
}

/// `routine::save` with [`OWNER`] (created if missing) when neither the
/// template, the routine saved before nor the caller has a bot.
pub fn save_routine(
    c: &mut rusqlite::Connection,
    actor: &axe_core::db::Actor,
    id: Option<i64>,
    t: &axe_core::routine::Template,
    now: i64,
) -> anyhow::Result<i64> {
    let mut t = t.clone();
    if let Some(o) = t
        .owner
        .as_deref()
        .filter(|o| o.starts_with("bot:") && o.len() > 4)
    {
        ensure_paused_bot(c, o);
    }
    let kept = match id {
        Some(id) => axe_core::routine::get(c, id)
            .ok()
            .and_then(|r| r.template.owner)
            .is_some(),
        None => false,
    };
    if t.owner.is_none() && !kept {
        match axe_core::db::caller_bot(c, actor)? {
            Some(b) => {
                ensure_bot(c, b.trim_start_matches("bot:"));
            }
            None => t.owner = Some(ensure_owner_bot(c)),
        }
    }
    axe_core::routine::save(c, actor, id, &t, now)
}

/// Adds `secret` as a live API key of `principal` to the database at `db`
/// (a running server's: SQLite takes the second writer), unless it is
/// there already.
pub fn seed_key(db: &Path, principal: &str, secret: &str) {
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    axe_core::iam::ensure_principal(&conn, principal, now).unwrap();
    conn.execute(
        "INSERT INTO tokens(principal_id, kind, label, hash, created_at)
         SELECT ?1, 'api_key', 'test', ?2, ?3
          WHERE NOT EXISTS (SELECT 1 FROM tokens WHERE hash=?2)",
        rusqlite::params![principal, axe_core::iam::hash(secret), now],
    )
    .unwrap();
}

/// A live API key of `principal` (`bot:<name>`, `agent`, `owner`) in the
/// server's database at `db`, the same secret every call: what a bot or a
/// task run writes with now that no credential takes a self-declared actor
/// (store doc harvis/docs/decisions/axe-principal-isolation.md §5 test 9).
pub fn key_for(db: &Path, principal: &str) -> String {
    let name: String = principal
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let mut secret = format!("axe_k_as-{name}-");
    secret.truncate(30);
    while secret.len() < 49 {
        secret.push('x');
    }
    seed_key(db, principal, &secret);
    secret
}

/// Panics when `secret` is in clear in the database at `db` (a running
/// server's): in a column of `dispatch_ops` (stored retry replies), or
/// anywhere else in the file or its write-ahead log.
pub fn assert_not_stored(db: &Path, secret: &str) {
    assert!(secret.len() >= 8, "not a secret: {secret:?}");
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    let kept: i64 = conn
        .query_row(
            "SELECT count(*) FROM dispatch_ops
              WHERE instr(id || dispatcher || request || response, ?1) > 0",
            [secret],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kept, 0, "a stored retry reply holds the secret");
    for file in [db.to_path_buf(), db.with_extension("db-wal")] {
        let bytes = std::fs::read(&file).unwrap_or_default();
        assert!(
            !bytes.windows(secret.len()).any(|w| w == secret.as_bytes()),
            "{} holds the secret",
            file.display()
        );
    }
}

/// The owner's key `token` (when it has an API key's shape) in a started
/// server's database.
pub fn seed_keys(db: &Path, token: Option<&str>) {
    if let Some(t) = token.filter(|t| axe_core::iam::looks_like_token(t)) {
        seed_key(db, axe_core::iam::OWNER, t);
    }
}

pub struct Server {
    pub url: String,
    pub child: Child,
    pub db: PathBuf,
    pub config: PathBuf,
    pub token_file: PathBuf,
    /// The node's key file ([`NODE_TOKEN`]), for [`Server::node_cmd`].
    pub node_token_file: PathBuf,
}

/// Ask the kernel to kill the child if its parent test thread/process dies
/// (e.g. `SIGTERM`/`SIGKILL` from `timeout`, `pkill`, or a rollout drain,
/// where Rust `Drop` does not run).
pub fn die_with_parent(cmd: &mut Command) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt as _;
        let ppid = unsafe { libc::getpid() };
        // Safety: only async-signal-safe syscalls (prctl, getppid, _exit) run
        // between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                // Close the fork-to-prctl race: if the parent died before
                // prctl ran, getppid() is no longer `ppid`.
                if libc::getppid() != ppid {
                    libc::_exit(1);
                }
                Ok(())
            });
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = cmd;
    }
}

/// Kills and reaps a child process on drop so startup panics or mid-test
/// assertion failures never leak fixture processes.
pub struct ChildGuard(Option<Child>);

impl ChildGuard {
    pub fn new(child: Child) -> Self {
        Self(Some(child))
    }

    pub fn into_inner(mut self) -> Child {
        self.0.take().unwrap()
    }
}

impl std::ops::Deref for ChildGuard {
    type Target = Child;

    fn deref(&self) -> &Self::Target {
        self.0.as_ref().unwrap()
    }
}

impl std::ops::DerefMut for ChildGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().unwrap()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Base server command with an isolated db, config, and token file.
pub fn server_cmd(db: &Path, config: &Path, token_file: &Path, args: &[&str]) -> Command {
    let mut c = Command::new(BIN);
    c.arg("server")
        .args(args)
        .env("AXE_DB", db)
        .env("AXE_CONFIG", config)
        .env("AXE_TOKEN_FILE", token_file)
        .env("AXE_BIN", BIN)
        .env(
            "AXE_ADMISSION_HOLD",
            db.with_file_name("admission-hold.json"),
        )
        .env_remove("AXE_ACTOR")
        .env_remove("AXE_SESSION")
        .env_remove("AXE_TASK")
        .env_remove("AXE_SERVER")
        .env_remove("AXE_TOKEN")
        .env_remove("OTEL_RESOURCE_ATTRIBUTES");
    die_with_parent(&mut c);
    c
}

/// Claims the oldest ready task at server `url` ([`Server::claim`]).
pub fn claim(url: &str, by: &str) -> Option<i64> {
    let v: serde_json::Value = ureq::post(&format!("{url}/api/claim"))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(serde_json::json!({ "by": by, "actor": "human" }))
        .unwrap()
        .into_json()
        .unwrap();
    v["task"]["id"].as_i64()
}

impl Server {
    /// Starts a server with `extra` args (e.g. `--once`) and `env` overrides.
    pub fn start_with(
        dir: &Path,
        config: &Path,
        token: Option<&str>,
        extra: &[&str],
        env: &[(&str, &str)],
    ) -> Server {
        let db = dir.join("t.db");
        let token_file = dir.join("token");
        match token {
            Some(t) => std::fs::write(&token_file, format!("{t}\n")).unwrap(),
            None => {
                let _ = std::fs::remove_file(&token_file);
            }
        }
        let mut args = vec!["--listen", "127.0.0.1:0"];
        args.extend_from_slice(extra);
        let mut cmd = server_cmd(&db, config, &token_file, &args);
        cmd.envs(env.iter().copied())
            .current_dir(dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = ChildGuard::new(cmd.spawn().unwrap());
        let mut line = String::new();
        BufReader::new(child.stdout.as_mut().unwrap())
            .read_line(&mut line)
            .unwrap();
        let url = line
            .trim()
            .strip_prefix("axe server listening on ")
            .unwrap_or_else(|| panic!("unexpected server output {line:?}"))
            .to_string();
        seed_keys(&db, token);
        // What the CLI keeps (`.docs`) stays in the test's folder.
        let logs = format!("log_dir = {:?}\n", dir.join("client-logs"));
        std::fs::write(dir.join("client.toml"), logs).unwrap();
        let node_token_file = dir.join("node.token");
        std::fs::write(&node_token_file, format!("{NODE_TOKEN}\n")).unwrap();
        Server {
            url,
            child: child.into_inner(),
            db,
            config: config.to_path_buf(),
            token_file,
            node_token_file,
        }
    }

    /// A server with the default config and the test token.
    pub fn start(dir: &Path) -> Server {
        let config = dir.join("config.toml");
        std::fs::write(&config, "").unwrap();
        Server::start_with(dir, &config, Some(TOKEN), &[], &[])
    }

    pub fn dispatcher(&self, args: &[&str], env: &[(&str, &str)]) -> Worker {
        let mut c = self.node_cmd(Path::new(BIN), args, env);
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        Worker(c.spawn().unwrap())
    }

    /// The node command [`Server::dispatcher`] runs, from binary `bin`,
    /// with stdout and stderr left to the caller.
    pub fn node_cmd(&self, bin: &Path, args: &[&str], env: &[(&str, &str)]) -> Command {
        test_runtimes(&self.config);
        self.node_key();
        let mut c = self.cli(&["node"]);
        c = {
            let mut n = Command::new(bin);
            n.args(c.get_args());
            for (k, v) in c.get_envs() {
                match v {
                    Some(v) => n.env(k, v),
                    None => n.env_remove(k),
                };
            }
            n
        };
        c.args(args)
            .env("AXE_CONFIG", &self.config)
            .env("AXE_TOKEN_FILE", &self.node_token_file)
            .env("AXE_DB", "/nonexistent/forbidden.sqlite")
            .env("AXE_BIN", BIN)
            // The node's own CLI installs stay in the test's folder (task 2735).
            .env("AXE_CLI_DIR", self.config.with_file_name("clis"))
            .envs(env.iter().copied())
            .env("PATH", self.harness_path(env));
        die_with_parent(&mut c);
        c
    }
    /// The node's `PATH`: the test's own (`env`'s `PATH`, else the
    /// process's), then a directory with a stub (exits 1: signed out, and
    /// prints no version, so the node uses it as it is) for every harness
    /// CLI. A node offers no login for a CLI it lacks (task
    /// 2734), so tests behave the same on hosts with and without the real
    /// CLIs; a test's own fakes, earlier on the PATH, still win.
    fn harness_path(&self, env: &[(&str, &str)]) -> String {
        let dir = self.config.with_file_name("harness-stubs");
        std::fs::create_dir_all(&dir).unwrap();
        for h in axe::harness::HARNESSES {
            let stub = dir.join(h.bin);
            if !stub.exists() {
                write_script(&stub, "#!/bin/sh\nexit 1\n");
            }
        }
        let path = env
            .iter()
            .find(|(k, _)| *k == "PATH")
            .map(|(_, v)| v.to_string())
            .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
        format!("{path}:{}", dir.display())
    }

    /// CLI command pointed at this server; writes authenticate via the token file.
    /// The bot a fixture's `--owner bot:<name>` names is made first
    /// ([`seed_owner_bot`]); [`Server::cli_strict`] makes none.
    pub fn cli(&self, args: &[&str]) -> Command {
        for w in args.windows(2) {
            if w[0] == "--owner" && w[1].starts_with("bot:") && w[1].len() > 4 {
                seed_owner_bot(&self.db, w[1]);
            }
        }
        self.cli_strict(args)
    }

    /// [`Server::cli`] without making the bots its `--owner` names: for
    /// tests of the owner checks themselves.
    pub fn cli_strict(&self, args: &[&str]) -> Command {
        let mut c = Command::new(BIN);
        c.args(args)
            .env("AXE_SERVER", &self.url)
            .env("AXE_TOKEN_FILE", &self.token_file)
            .env(
                "AXE_ADMISSION_HOLD",
                self.db.with_file_name("admission-hold.json"),
            )
            .env("AXE_CONFIG", self.db.with_file_name("client.toml"))
            .env_remove("AXE_DB")
            .env_remove("AXE_ACTOR")
            .env_remove("AXE_SESSION")
            .env_remove("AXE_TOKEN");
        c
    }

    /// The CLI as `principal` (`bot:<name>`, `agent`), with its own API
    /// key ([`key_for`]).
    pub fn cli_as(&self, principal: &str, args: &[&str]) -> Command {
        let mut c = self.cli(args);
        c.env("AXE_TOKEN", key_for(&self.db, principal))
            .env("AXE_ACTOR", principal);
        c
    }

    /// [`Server::cli_as`], asserting success; its stdout.
    pub fn ok_as(&self, principal: &str, args: &[&str]) -> String {
        let out = self.cli_as(principal, args).output().unwrap();
        assert!(out.status.success(), "{principal} {args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// [`Server::cli_as`]'s output.
    pub fn run_as(&self, principal: &str, args: &[&str]) -> Output {
        self.cli_as(principal, args).output().unwrap()
    }

    /// The node's own key ([`NODE_TOKEN`], `node:default`), added to the
    /// database on first use, as `axe mono` gives its node one.
    pub fn node_key(&self) -> &'static str {
        seed_key(&self.db, axe_core::iam::NODE_DEFAULT, NODE_TOKEN);
        NODE_TOKEN
    }

    pub fn run(&self, args: &[&str]) -> Output {
        self.cli(args).output().unwrap()
    }

    /// Runs the CLI and returns stdout, asserting success.
    pub fn ok(&self, args: &[&str]) -> String {
        let out = self.run(args);
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// The server's token, when it has one (reads need it).
    pub fn token(&self) -> Option<String> {
        std::fs::read_to_string(&self.token_file)
            .ok()
            .map(|t| t.trim().to_string())
    }

    /// A GET with the token, when the server has one.
    pub fn request(&self, path: &str) -> ureq::Request {
        let r = ureq::get(&format!("{}{path}", self.url));
        match self.token() {
            Some(t) => r.set("Authorization", &format!("Bearer {t}")),
            None => r,
        }
    }

    pub fn get(&self, path: &str) -> serde_json::Value {
        self.request(path).call().unwrap().into_json().unwrap()
    }

    /// Claims the oldest ready task for `by` as `human` (`POST /api/claim`).
    pub fn claim(&self, by: &str) -> Option<i64> {
        claim(&self.url, by)
    }

    /// The owner's chat with the paused fixture bot ([`OWNER`]), created on
    /// first use: an `axe form ask --channel chat` target that wakes no one.
    pub fn form_chat(&self) -> String {
        seed_owner_bot(&self.db, OWNER);
        let name = OWNER.trim_start_matches("bot:");
        let chats = self.get("/api/chats");
        let found = chats["chats"].as_array().and_then(|a| {
            a.iter().find(|c| {
                c["members"]
                    .as_array()
                    .is_some_and(|m| m.iter().any(|m| m["principal"] == OWNER))
            })
        });
        let id = match found {
            Some(c) => c["id"].as_i64().unwrap(),
            None => {
                let made = self.ok(&["chat", "new", "--with", name, "--json"]);
                serde_json::from_str::<serde_json::Value>(&made).unwrap()["id"]
                    .as_i64()
                    .unwrap()
            }
        };
        id.to_string()
    }

    /// Stops the server (SIGTERM) and returns its stdout and stderr.
    pub fn wait_stop(self) -> String {
        unsafe {
            libc::kill(self.child.id() as i32, libc::SIGTERM);
        }
        let out = self.wait();
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    }

    /// Waits for a `--once` server to exit and returns its output.
    pub fn wait(mut self) -> Output {
        let status = self.child.wait().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        self.child
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut stdout)
            .unwrap();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_end(&mut stderr)
            .unwrap();
        Output {
            status,
            stdout,
            stderr,
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Worker(pub Child);
impl Worker {
    pub fn wait(mut self) -> Output {
        let status = self.0.wait().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        self.0
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut stdout)
            .unwrap();
        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_end(&mut stderr)
            .unwrap();
        Output {
            status,
            stdout,
            stderr,
        }
    }

    /// Stops a node as `axe node` is stopped in service (SIGTERM) and waits
    /// for it to exit, which leaves its journal resolved. Use this, not drop
    /// (SIGKILL, a crash), before another node starts on the same server: a
    /// kill that lands between a server operation and the journal write
    /// after it makes the next node refuse to start until reconciled.
    pub fn stop(self) -> Output {
        unsafe {
            libc::kill(self.0.id() as i32, libc::SIGTERM);
        }
        let out = self.wait();
        assert!(out.status.success(), "node stop: {out:?}");
        out
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Remote log fixture: owns files in the test's dispatcher directory, not in the API.
pub struct LogRelay {
    pub id: String,
    pub generation: String,
    pub logs: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<i64, (PathBuf, bool)>>>,
    /// The runtime changes it was asked for, as `<kind> <runtime or harness>`.
    pub changes: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    socket: std::net::TcpStream,
}
impl LogRelay {
    pub fn start(srv: &Server) -> Self {
        Self::start_as(srv, "fixture")
    }
    /// [`LogRelay::start`] as node `id`.
    pub fn start_as(srv: &Server, id: &str) -> Self {
        use tungstenite::client::IntoClientRequest;
        let id = id.to_string();
        let r: serde_json::Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(
                serde_json::json!({"protocol":axe::version::PROTOCOL,"id":id,"generation":""}),
            )
            .unwrap()
            .into_json()
            .unwrap();
        let generation = r["generation"].as_str().unwrap().to_string();
        let mut req = format!(
            "{}/api/dispatcher/connect?id={id}&generation={generation}",
            srv.url.replacen("http", "ws", 1)
        )
        .into_client_request()
        .unwrap();
        req.headers_mut()
            .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (mut ws, _) = tungstenite::connect(req).unwrap();
        let socket = match ws.get_ref() {
            tungstenite::stream::MaybeTlsStream::Plain(s) => s.try_clone().unwrap(),
            _ => panic!("local socket"),
        };
        let logs = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
            i64,
            (PathBuf, bool),
        >::new()));
        let shared = logs.clone();
        let changes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let asked = changes.clone();
        std::thread::spawn(move || {
            while let Ok(m) = ws.read() {
                if !m.is_text() {
                    continue;
                }
                let q: serde_json::Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
                if let Some(kind @ ("runtime_retry" | "runtime_add")) = q["kind"].as_str() {
                    let what = q["runtime"].as_str().or(q["harness"].as_str());
                    let what = what.unwrap_or_default();
                    asked.lock().unwrap().push(format!("{kind} {what}"));
                }
                let response = if q["kind"] == "log" {
                    let entry = shared
                        .lock()
                        .unwrap()
                        .get(&q["run"].as_i64().unwrap())
                        .cloned();
                    match entry {
                        Some((path, done)) => match axe::run_log::read(
                            &path,
                            q["after"].as_u64(),
                            q["before"].as_u64(),
                            q["generation"].as_str(),
                            done,
                        ) {
                            Ok(page) => serde_json::json!({"page":page,"log_complete":done}),
                            Err(e) => serde_json::json!({"unavailable":e.to_string()}),
                        },
                        None => serde_json::json!({"unavailable":"unknown run"}),
                    }
                } else if q["kind"] == "log_meta" {
                    let entry = shared
                        .lock()
                        .unwrap()
                        .get(&q["run"].as_i64().unwrap())
                        .cloned();
                    match entry {
                        Some((path, _)) => axe::run_log::run_files(&path),
                        None => serde_json::json!({"unavailable":"unknown run"}),
                    }
                } else if q["kind"] == "runtime_retry" {
                    // The node's answer to a retry (`Registry::retry`).
                    let name = q["runtime"].as_str().unwrap_or_default();
                    serde_json::json!({"runtime":name,"note":format!("runtime {name} is ok again")})
                } else if q["kind"] == "runtime_add" {
                    serde_json::json!({"runtime":"codex-1"})
                } else {
                    serde_json::json!({"ok":true})
                };
                if ws
                    .send(tungstenite::Message::text(response.to_string()))
                    .is_err()
                {
                    break;
                }
            }
        });
        Self {
            id,
            generation,
            logs,
            changes,
            socket,
        }
    }
    pub fn add(&self, conn: &rusqlite::Connection, id: i64, path: &Path, done: bool) {
        conn.execute(
            "INSERT OR REPLACE INTO dispatch_runs VALUES(?1,?2,?3,'running')",
            rusqlite::params![id, self.id, self.generation],
        )
        .unwrap();
        self.logs
            .lock()
            .unwrap()
            .insert(id, (path.to_owned(), done));
    }
}
impl Drop for LogRelay {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

/// A node runs only the runtimes in its registry. For a config whose
/// registry does not exist yet, writes one runtime per agent the file sets
/// (`agent = "<name>"`; one of a harness gets its own login directory and
/// no login probe), so a rig's fake agents run as before; a test that sets
/// up its own registry, or wants none, makes the directory first. A config
/// that does not load is left to the node.
pub fn test_runtimes(config: &Path) {
    let Ok(text) = std::fs::read_to_string(config) else {
        return;
    };
    let Ok(cfg) = axe::config::Config::parse(&text) else {
        return;
    };
    let dir = match &cfg.runtimes.dir {
        Some(d) => axe::config::expand_tilde(d),
        None => config.with_file_name("runtimes"),
    };
    if dir.exists() {
        return;
    }
    for (name, a) in cfg.agents.iter().filter(|(_, a)| !a.builtin) {
        let rt = dir.join(name);
        std::fs::create_dir_all(&rt).unwrap();
        let login = match a.harness() {
            Some(_) => format!(
                "probe = []\nlogin_dir = {:?}\n",
                rt.join("home").display().to_string()
            ),
            None => String::new(),
        };
        std::fs::write(
            rt.join("runtime.toml"),
            format!("agent = {name:?}\n{login}"),
        )
        .unwrap();
    }
    std::fs::create_dir_all(&dir).unwrap();
}
