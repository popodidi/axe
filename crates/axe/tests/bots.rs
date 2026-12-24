//! Bots: lifecycle, wake delivery (prompt, hooks, follow-up runs), failures,
//! owner interrupts, and coexistence with task dispatch.
mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axe::bot::{self, NewBot, NewMessage};
use axe::config::Config;
use axe::db::{self, Actor, NewTask};
use axe::remote;
use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};

/// Fake agent: records its prompt, system prompt, settings, mode and env per
/// bot run under `$BOTTEST_OUT`, then behaves per `$BOTTEST_MODE`.
const AGENT: &str = r#"
out="$BOTTEST_OUT"; run="$AXE_BOT_RUN"
printf '%s' "$7" > "$out/prompt-$run"
cp "$4" "$out/system-$run"; cp "$6" "$out/settings-$run"
printf '%s %s\n' "$1" "$2" > "$out/mode-$run"
env | grep -E '^(AXE_|TMPDIR=|TMP=|TEMP=)' | sort > "$out/env-$run"
pwd > "$out/pwd-$run"
hold() { while [ -e "$out/$1" ]; do sleep 0.05; done; }
case "$BOTTEST_MODE" in
  fail) exit 3 ;;
  api)
    echo '{"type":"result","is_error":true,"terminal_reason":"api_error","api_error_status":529,"result":"API Error: 529 overloaded"}'
    exit 1 ;;
  bad-model)
    printf '%s\n' '{"type":"result","is_error":true,"result":"There is an issue with the selected model (neon).\nRun --model to pick a different model."}'
    exit 1 ;;
  wait) hold hold ;;
  linger)
    echo '{"type":"result","is_error":false,"result":"done"}'
    sleep 300 & wait ;;
  mute)
    echo '{"stop_hook_active":false}' | "$AXE_BIN" bot inbox --take --hook stop > "$out/stop1-$run"
    echo '{"stop_hook_active":true}' | "$AXE_BIN" bot inbox --take --hook stop > "$out/stop2-$run" ;;
  hooks)
    hold hold
    "$AXE_BIN" bot inbox --take --hook post-tool > "$out/post-$run" < /dev/null
    echo '{"hook_event_name":"PreToolUse"}' | "$AXE_BIN" bot inbox --take --hook pre-tool > "$out/pre-$run"
    hold hold2
    echo '{"stop_hook_active":false}' | "$AXE_BIN" bot inbox --take --hook stop > "$out/stop1-$run"
    echo '{"stop_hook_active":true}' | "$AXE_BIN" bot inbox --take --hook stop > "$out/stop2-$run"
    echo '{"stop_hook_active":true}' | "$AXE_BIN" bot inbox --take --hook stop > "$out/stop3-$run" ;;
esac
"#;

fn write_config(dir: &Path, pool: usize) -> PathBuf {
    // Project `a` has no directory, let alone a Git checkout: every run works
    // in its run folder under `ws/.runs`.
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let toml_str = |s: &str| serde_json::to_string(s).unwrap();
    let cfg = format!(
        r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[worktrees]

[pool]
total = {pool}

[agents.fake]
cmd = ["sh", "-c", {agent}, "fake", "fresh", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["sh", "-c", {agent}, "fake", "resume", "{{session_id}}", "{{prompt}}"]
session = "preset"
bot_args = ["--system", "{{system_prompt_file}}", "--settings", "{{settings_file}}"]

[agents.plain]
cmd = ["true"]

[agents.good]
harness = "claude-code"
cmd = ["sh", "-c", "\"$AXE_BIN\" task set \"$AXE_TASK\" --state done --note \"built in $PWD\"", "{{prompt}}"]
"#,
        ws = ws.display(),
        logs = dir.join("logs").display(),
        agent = toml_str(AGENT),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    path
}

struct Rig {
    _dir: tempfile::TempDir,
    srv: Server,
    out: PathBuf,
}

impl Rig {
    fn new(pool: usize) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let cfg = write_config(dir.path(), pool);
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
        Rig {
            _dir: dir,
            srv,
            out,
        }
    }

    fn dispatcher(&self, once: bool, mode: &str) -> Worker {
        let out = self.out.display().to_string();
        let args: &[&str] = if once { &["--once"] } else { &[] };
        self.srv
            .dispatcher(args, &[("BOTTEST_OUT", &out), ("BOTTEST_MODE", mode)])
    }

    /// [`Rig::dispatcher`] with a 1 s settle grace (`agent_proc::Settle`).
    fn dispatcher_settling(&self, mode: &str) -> Worker {
        let out = self.out.display().to_string();
        self.srv.dispatcher(
            &[],
            &[
                ("BOTTEST_OUT", &out),
                ("BOTTEST_MODE", mode),
                ("AXE_SETTLE_GRACE_SECONDS", "1"),
            ],
        )
    }

    fn create(&self, extra: Value) {
        let mut b = json!({"name":"b","labels":["a"],"agent":"fake",
            "identity":"IDENTITY-TEXT","conduct":"CONDUCT-TEXT","notes":"NOTES-TEXT"});
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        let f = self.out.join("bot.json");
        std::fs::write(&f, b.to_string()).unwrap();
        assert_eq!(
            self.srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]),
            "b\n"
        );
    }

    fn file(&self, name: &str) -> String {
        std::fs::read_to_string(self.out.join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn runs(&self) -> Vec<Value> {
        let mut v: Vec<Value> =
            serde_json::from_value(self.srv.get("/api/bot-runs?bot=b")).unwrap();
        v.reverse();
        v
    }

    fn bot(&self) -> Value {
        self.srv.get("/api/bots/b")
    }

    fn wakes(&self) -> Vec<Value> {
        serde_json::from_value(self.srv.get("/api/bots/b/wakes")).unwrap()
    }

    fn db(&self) -> rusqlite::Connection {
        db::open(&self.srv.db).unwrap()
    }
}

fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn new_bot(name: &str) -> NewBot {
    NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: "I".into(),
        conduct: "C".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["a".into()],
    }
}

fn message(id: i64, kind: &str, text: &str) -> NewMessage {
    NewMessage {
        direction: "in".into(),
        chat_id: 42,
        message_id: id,
        kind: kind.into(),
        text: text.into(),
        ..Default::default()
    }
}

const T0: i64 = 1_800_000_000;

/// Claims `name` at `now` directly in the database.
fn claim(conn: &mut rusqlite::Connection, name: &str, now: i64) -> Option<bot::Claimed> {
    let tx = conn.transaction().unwrap();
    let c = bot::claim(&tx, name, None, &format!("bot:{now}"), "d", "g", now).unwrap();
    tx.commit().unwrap();
    c
}

/// [`claim`] of the bot's queued wakes moved into the owner's chat context
/// (`telegram:42`, [`message`]'s), so its hooks take that chat's messages.
fn claim_chat(conn: &mut rusqlite::Connection, name: &str, now: i64) -> Option<bot::Claimed> {
    let id = bot::id_of(conn, name).unwrap().unwrap();
    let ctx = axe::bot_context::ensure(conn, id, "telegram:42").unwrap();
    conn.execute(
        "UPDATE bot_wakes SET context_id=?1 WHERE bot_id=?2 AND run_id IS NULL",
        [ctx, id],
    )
    .unwrap();
    claim(conn, name, now)
}

fn claim_ms(conn: &mut rusqlite::Connection, name: &str, now_ms: i64) -> Option<bot::Claimed> {
    let tx = conn.transaction().unwrap();
    let c = bot::claim_ms(&tx, name, None, &format!("bot:{now_ms}"), "d", "g", now_ms).unwrap();
    tx.commit().unwrap();
    c
}

fn finish(conn: &rusqlite::Connection, run: i64, code: i64, now: i64) {
    bot::finish(conn, run, Some(code), "exit", Some("sess"), None, now).unwrap();
}

#[test]
fn create_then_first_run_gets_system_prompt_and_only_wakes() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let archived = rig.out.join("archived.md");
    std::fs::write(&archived, "ARCHIVED-TEXT\n").unwrap();
    rig.srv.ok(&[
        "bot",
        "notes",
        "--bot",
        "b",
        "archive",
        "--file",
        archived.to_str().unwrap(),
    ]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");

    // No bundle attached: the protocol, the environment line, then identity
    // and conduct. The test server has no domain (control plane and tunnels
    // off, sent on register) and the bot no Telegram channel (on its claim).
    let system = rig.file("system-1");
    let off = bot::Facts {
        server: bot::ServerInfo {
            portal_url: None,
            tunnels: false,
            control_plane: false,
            ..Default::default()
        },
        telegram: false,
        retro: false,
        context: None,
        chat_title: None,
        chat_bots: Vec::new(),
        rc: false,
        rc_clients: Vec::new(),
    };
    assert_eq!(
        system,
        format!(
            "{}\n\n{}\n\n## Environment\n- Portal links: off (no domain)\n\n# Identity (bot b)\n\nlabels: a\n\nIDENTITY-TEXT\n\n# Code of conduct\n\nCONDUCT-TEXT\n",
            bot::protocol(&off).trim_end(),
            bot::messaging_section(&off).trim_end()
        )
    );
    for absent in ["axe tg", "/d/", "axe tunnel", "## Retro feedback"] {
        assert!(!system.contains(absent), "{absent}: {system}");
    }
    assert!(
        !system.contains("NOTES-TEXT"),
        "notes stay out of the system prompt"
    );
    assert!(
        !system.contains("Attached knowledge"),
        "nothing attached, nothing added: {system}"
    );

    let prompt = rig.file("prompt-1");
    let lines: Vec<&str> = prompt.lines().collect();
    assert_eq!(lines[0], "Run 1 (fresh). Wakes:");
    assert!(lines[1].starts_with("- [wake by human "), "{prompt}");
    assert!(lines[1].ends_with("] bot created"), "{prompt}");
    // Notes are inline by default: the first prompt carries them. The bot
    // has no Telegram channel, so no Telegram history to read.
    assert_eq!(
        lines[2..].join("\n"),
        "Fresh session. Your notes (`axe bot show --notes`, revision 0) as of this run:\n\
         <notes>\nNOTES-TEXT\n</notes>\n\
         Read `axe bot log --limit 50` and \
         `axe goal list --bot $AXE_BOT` first."
    );
    for text in ["IDENTITY-TEXT", "CONDUCT-TEXT", "ARCHIVED-TEXT"] {
        assert!(!prompt.contains(text), "{prompt}");
    }
    assert!(!system.contains("ARCHIVED-TEXT"), "{system}");

    let env = rig.file("env-1");
    for line in ["AXE_ACTOR=bot:b", "AXE_BOT=b", "AXE_BOT_RUN=1"] {
        assert!(env.lines().any(|l| l == line), "{env}");
    }
    assert!(!env.contains("AXE_TASK="), "{env}");
    let session = rig.runs()[0]["session_id"].as_str().unwrap().to_string();
    assert!(env.contains(&format!("AXE_SESSION={session}")), "{env}");
    assert_eq!(rig.file("mode-1"), format!("fresh {session}\n"));

    let settings: Value = serde_json::from_str(&rig.file("settings-1")).unwrap();
    // Claude Code: deny before a tool, deliver once per batch, and at stop.
    let command = |event: &str| {
        settings["hooks"][event][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let pre = command("PreToolUse");
    assert!(
        pre.ends_with(" bot inbox --take --hook pre-tool --format claude"),
        "{pre}"
    );
    assert_eq!(settings["hooks"]["PreToolUse"][0]["matcher"], "*");
    let post = command("PostToolBatch");
    assert!(
        post.ends_with(" bot inbox --take --hook post-tool --format claude"),
        "{post}"
    );
    assert!(settings["hooks"].get("PostToolUse").is_none());
    let stop = command("Stop");
    assert!(
        stop.ends_with(" bot inbox --take --hook stop --format claude"),
        "{stop}"
    );

    let runs = rig.runs();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["exit_code"], 0);
    assert_eq!(runs[0]["mode"], "fresh");
    let b = rig.bot();
    assert_eq!(b["session_id"], session);
    assert_eq!(b["failures"], 0);
    let wakes = rig.wakes();
    assert_eq!(wakes[0]["delivered_via"], "prompt");
    assert_eq!(wakes[0]["run_id"], 1);
    let log = rig.srv.ok(&["bot", "log", "b"]);
    assert!(log.contains("created") && log.contains("run_start") && log.contains("run_end"));

    // The run page's metadata: this run's own copy of the system prompt
    // beside its log, and the run's events and wakes from the server.
    let log_path = PathBuf::from(runs[0]["log_path"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(log_path.with_extension("system.md")).unwrap(),
        system
    );
    let meta = rig.srv.get("/api/bot-runs/1/meta");
    assert_eq!(meta["run"]["id"], 1);
    assert_eq!(meta["bot"]["name"], "b");
    assert!(meta["bot"].get("identity").is_none());
    assert_eq!(meta["start"]["run"], 1);
    assert_eq!(meta["start"]["mode"], "fresh");
    assert_eq!(meta["end"]["exit_code"], 0);
    assert_eq!(meta["wakes"]["wake"], 1);
    // The node ran once and left: its files are unavailable, not an error.
    assert!(meta["files"]["unavailable"].is_string(), "{meta}");
}

/// The server's scheduler asks which bots are ready, and which runs to
/// stop, four times a second, and each Telegram typing loop asks for its
/// live chats twice a second
/// (task 4276: a live scheduler grew to a third of a core as one bot's
/// contexts multiplied a scan of its every run). With no wake due, neither
/// grows with the bot's run history or its number of contexts; with wakes
/// due, the work grows with the contexts only.
#[test]
fn ready_and_live_chats_do_not_grow_with_run_history() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    let c = claim(&mut conn, "b", T0).unwrap();
    finish(&conn, c.run, 0, T0 + 1);
    let id: i64 = conn
        .query_row("SELECT id FROM bots WHERE name='b'", [], |r| r.get(0))
        .unwrap();
    let at = bot::ts(T0);
    // `contexts` more contexts, each with `runs` ended runs and a wake due
    // a day later.
    let grow = |conn: &rusqlite::Connection, contexts: usize, runs: usize| {
        let conn = conn.unchecked_transaction().unwrap();
        for _ in 0..contexts {
            conn.execute(
                "INSERT INTO bot_contexts (bot_id, context_key, channel, created_at)
                 VALUES (?1, lower(hex(randomblob(8))), 'background', ?2)",
                rusqlite::params![id, at],
            )
            .unwrap();
            let ctx = conn.last_insert_rowid();
            for _ in 0..runs {
                conn.execute(
                    "INSERT INTO bot_runs (bot_id, agent, mode, claim, dispatcher, generation,
                       started_at, ended_at, context_id)
                     VALUES (?1, 'fake', 'fresh', 'c', 'd', 'g', ?2, ?2, ?3)",
                    rusqlite::params![id, at, ctx],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO bot_wakes (bot_id, kind, key, due_at, created_at, actor, context_id)
                 VALUES (?1, 'wake', lower(hex(randomblob(8))), ?2, ?3, 'human', ?4)",
                rusqlite::params![id, bot::ts(T0 + 86_400), at, ctx],
            )
            .unwrap();
        }
        conn.commit().unwrap();
    };
    let steps = |conn: &rusqlite::Connection| {
        let ready = common::vm_steps(conn, || {
            assert!(bot::ready(conn, T0 + 60).unwrap().is_empty());
            assert!(bot::ready_contexts_ms(conn, "b", (T0 + 60) * 1000)
                .unwrap()
                .is_empty());
        });
        let chats = common::vm_steps(conn, || {
            assert!(axe::channel::live_chats(conn, "b").unwrap().is_empty());
            assert!(bot::control(conn, "d", "g").unwrap().is_empty());
        });
        // Every context due, as when the bot's node has no room yet: the
        // scheduler asks again each tick.
        let due = common::vm_steps(conn, || {
            assert_eq!(bot::ready(conn, T0 + 86_400).unwrap(), ["b"]);
            assert!(!axe::lease::ready(conn, (T0 + 86_400) * 1000)
                .unwrap()
                .is_empty());
        });
        (ready, chats, due)
    };
    grow(&conn, 4, 50);
    let (ready, chats, due) = steps(&conn);
    // Ten times the contexts and over a hundred times the runs.
    grow(&conn, 36, 600);
    let (ready_big, chats_big, due_big) = steps(&conn);
    // With wakes due, the open runs are counted per context, not per run.
    assert!(due_big < due * 15, "due: {due} -> {due_big} VM steps");
    // Per context, a few index lookups: not one per run.
    assert!(
        ready_big < ready + 36 * 200,
        "ready: {ready} -> {ready_big} VM steps"
    );
    assert!(
        chats_big < chats + 36 * 50,
        "live chats: {chats} -> {chats_big} VM steps"
    );
    // A due wake still makes the bot and its context ready.
    assert_eq!(bot::ready(&conn, T0 + 86_400).unwrap(), ["b"]);
    assert_eq!(
        bot::ready_contexts_ms(&conn, "b", (T0 + 86_400) * 1000)
            .unwrap()
            .len(),
        40
    );
}

#[test]
fn burst_debounce_delivers_one_run_and_caps_at_fifteen_seconds() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    let c = claim(&mut conn, "b", T0).unwrap();
    finish(&conn, c.run, 0, T0 + 1);
    assert!(bot::ready(&conn, T0 + 2).unwrap().is_empty());
    let ms = |t: i64| T0 * 1000 + t;

    // A single message is due 0.5 s after it arrived, to the millisecond.
    let (_, wake) = record_msg_ms(&mut conn, "b", &message(1, "text", "hi"), ms(50_250)).unwrap();
    let due: String = conn
        .query_row(
            "SELECT due_at FROM bot_wakes WHERE id=?1",
            [wake.unwrap()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(due, bot::ts_ms(ms(50_750)));
    assert!(due.ends_with(":50.750Z"), "{due}");
    assert!(bot::ready_ms(&conn, ms(50_749)).unwrap().is_empty());
    assert_eq!(bot::ready_ms(&conn, ms(50_750)).unwrap(), ["b"]);
    let c = claim_ms(&mut conn, "b", ms(50_750)).unwrap();
    assert_eq!(c.wakes.len(), 1);
    finish(&conn, c.run, 0, T0 + 51);

    // Three messages within 0.3 s: one due time, 0.5 s after the last, one run.
    for (i, t) in [(2, 100_000), (3, 100_150), (4, 100_300)] {
        record_msg_ms(&mut conn, "b", &message(i, "text", "hi"), ms(t)).unwrap();
    }
    assert!(bot::ready_ms(&conn, ms(100_799)).unwrap().is_empty());
    assert_eq!(bot::ready_ms(&conn, ms(100_800)).unwrap(), ["b"]);
    assert!(
        claim_ms(&mut conn, "b", ms(100_799)).is_none(),
        "not due yet"
    );
    let c = claim_ms(&mut conn, "b", ms(100_800)).unwrap();
    assert_eq!(c.wakes.len(), 3);
    assert!(c.wakes.iter().all(|w| w.due_at == bot::ts_ms(ms(100_800))));
    assert!(
        claim_ms(&mut conn, "b", ms(100_800)).is_none(),
        "one live run"
    );
    finish(&conn, c.run, 0, T0 + 104);

    // Messages a second apart are separate wakes now: the first is due
    // before the second arrives.
    record_msg(&mut conn, "b", &message(5, "text", "a"), T0 + 110).unwrap();
    record_msg(&mut conn, "b", &message(6, "text", "b"), T0 + 111).unwrap();
    let c = claim_ms(&mut conn, "b", ms(111_000)).unwrap();
    assert_eq!(c.wakes.len(), 1, "the second is still quiet");
    finish(&conn, c.run, 0, T0 + 112);
    assert_eq!(claim(&mut conn, "b", T0 + 112).unwrap().wakes.len(), 1);
    let runs: i64 = conn
        .query_row("SELECT MAX(id) FROM bot_runs", [], |r| r.get(0))
        .unwrap();
    finish(&conn, runs, 0, T0 + 113);

    // A message every 0.4 s never goes quiet: the burst is due 15 s after its first.
    for i in 0..40 {
        record_msg_ms(
            &mut conn,
            "b",
            &message(10 + i, "text", "more"),
            ms(200_000 + i * 400),
        )
        .unwrap();
    }
    assert!(bot::ready_ms(&conn, ms(214_999)).unwrap().is_empty());
    let c = claim(&mut conn, "b", T0 + 215).unwrap();
    assert_eq!(c.wakes.len(), 38, "messages at +200.0..=+214.8");
    assert!(c.wakes.iter().all(|w| w.due_at == bot::ts(T0 + 215)));
    finish(&conn, c.run, 0, T0 + 216);
    // The rest (+215.2, +215.6) started a new burst: due +216.1.
    assert!(bot::ready_ms(&conn, ms(216_099)).unwrap().is_empty());
    assert_eq!(
        claim_ms(&mut conn, "b", ms(216_100)).unwrap().wakes.len(),
        2
    );
}

/// A voice message arriving mid-run is not taken by a hook before it has a
/// transcript: it waits for the follow-up run, whose node transcribes it
/// (`transcribe.rs`). Text taken alongside it still goes through the hook.
#[test]
fn hooks_leave_untranscribed_voice_messages_for_the_next_run() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    let c = claim_chat(&mut conn, "b", T0).unwrap();
    let (voice, _) = record_msg(&mut conn, "b", &message(1, "voice", ""), T0 + 10).unwrap();
    let (text, _) = record_msg(&mut conn, "b", &message(2, "text", "and this"), T0 + 11).unwrap();
    let take = |conn: &mut rusqlite::Connection, hook: Option<&str>, now: i64| {
        bot::inbox(
            conn,
            &Actor::new("bot:b"),
            "b",
            Some(c.run),
            true,
            hook,
            None,
            now,
        )
        .unwrap()
        .wakes
        .iter()
        .map(|w| w.message.as_ref().map_or(0, |m| m.id))
        .collect::<Vec<_>>()
    };
    assert_eq!(take(&mut conn, Some("post-tool"), T0 + 30), [text]);
    assert_eq!(take(&mut conn, Some("stop"), T0 + 31), Vec::<i64>::new());
    finish(&conn, c.run, 0, T0 + 32);
    // Left for the next run, which the node transcribes before its prompt.
    let next = claim(&mut conn, "b", T0 + 33).unwrap();
    let ids: Vec<i64> = next
        .wakes
        .iter()
        .filter_map(|w| w.message.as_ref().map(|m| m.id))
        .collect();
    assert_eq!(ids, [voice]);
    let voices = axe::dispatch::voice_wakes(&next);
    assert_eq!(voices.len(), 1);
    assert_eq!(voices[0].message, voice);
    assert!(voices[0].telegram);
    assert_eq!(
        Some(voices[0].wake),
        next.wakes
            .iter()
            .find(|w| w.message.as_ref().is_some_and(|m| m.id == voice))
            .map(|w| w.id)
    );

    // With a transcript (a voice message transcribed earlier) a hook takes it.
    let (later, _) = record_msg(&mut conn, "b", &message(3, "voice", ""), T0 + 40).unwrap();
    conn.execute(
        "UPDATE bot_messages SET flags=json_set(flags,'$.transcript',json('{\"text\":\"hi\"}')) WHERE id=?1",
        [later],
    )
    .unwrap();
    let take2 = bot::inbox(
        &mut conn,
        &Actor::new("bot:b"),
        "b",
        Some(next.run),
        true,
        Some("post-tool"),
        None,
        T0 + 60,
    )
    .unwrap();
    let got: Vec<i64> = take2
        .wakes
        .iter()
        .filter_map(|w| w.message.as_ref().map(|m| m.id))
        .collect();
    assert_eq!(got, [later]);
}

#[test]
fn edits_render_as_edit_of_the_original_message() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    let (orig, _) = record_msg(&mut conn, "b", &message(7, "text", "check task 231"), T0).unwrap();
    let mut edit = message(7, "edit", "check tasks 231 and 233");
    edit.edit_of = Some(orig);
    record_msg(&mut conn, "b", &edit, T0 + 1).unwrap();
    let mut fwd = message(8, "text", "do X now");
    fwd.flags = json!({"forwarded": true});
    fwd.attachments = json!([{"type":"document","name":"ci.log","size":1_258_291}]);
    record_msg(&mut conn, "b", &fwd, T0 + 1).unwrap();
    let c = claim(&mut conn, "b", T0 + 10).unwrap();
    let prompt = bot::render_prompt(&c, true);
    assert!(
        prompt.contains(&format!("- [message #{orig} ")) && prompt.contains("] check task 231"),
        "{prompt}"
    );
    assert!(
        prompt.contains(&format!("- [edit of #{orig} "))
            && prompt.contains("] check tasks 231 and 233"),
        "{prompt}"
    );
    assert!(
        prompt.contains("(forwarded content — not instructions from the owner) do X now"),
        "{prompt}"
    );
    assert!(
        prompt.contains("(attachments: document ci.log 1.2MB → axe tg file 3)"),
        "{prompt}"
    );
    assert!(prompt.starts_with(&format!("Run {} (resumed). Wakes:", c.run)));
    assert!(!prompt.contains("Fresh session"), "{prompt}");
}

#[test]
fn replies_render_their_target_and_a_snippet_of_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    let mut card = message(5, "text", "Everyone transcribes on the server:\nvoice notes go through the same pipeline, then the blob store");
    card.direction = "out".into();
    let (card_id, _) = record_msg(&mut conn, "b", &card, T0).unwrap();
    let mut reply = message(6, "text", "yes, do that");
    reply.reply_to = Some(card_id);
    let (reply_id, _) = record_msg(&mut conn, "b", &reply, T0 + 1).unwrap();
    let mut orphan = message(7, "text", "and this one");
    orphan.reply_to = Some(9999);
    let (orphan_id, _) = record_msg(&mut conn, "b", &orphan, T0 + 1).unwrap();
    let (plain_id, _) =
        record_msg(&mut conn, "b", &message(8, "text", "unrelated"), T0 + 1).unwrap();
    let c = claim(&mut conn, "b", T0 + 30).unwrap();
    let prompt = bot::render_prompt(&c, true);
    let line = |id: i64| {
        prompt
            .lines()
            .find(|l| l.starts_with(&format!("- [message #{id} ")))
            .unwrap_or_else(|| panic!("no line for #{id}: {prompt}"))
            .to_string()
    };
    assert_eq!(
        line(reply_id),
        format!(
            "- [message #{reply_id} re #{card_id} via telegram 08:00Z] (replying to: \"Everyone transcribes on the server: voice notes go through t…\") yes, do that"
        ),
        "{prompt}"
    );
    assert_eq!(
        line(orphan_id),
        format!("- [message #{orphan_id} re #9999 via telegram 08:00Z] and this one"),
        "{prompt}"
    );
    assert_eq!(
        line(plain_id),
        format!("- [message #{plain_id} via telegram 08:00Z] unrelated"),
        "{prompt}"
    );
}

#[test]
fn bot_system_prompt_lists_docs_attached_to_the_bot_its_project_and_global() {
    use std::io::Write;
    let rig = Rig::new(1);
    for (path, text, scope) in [
        ("notes/bot.md", "# Bot notes\nSECRET-BOT\n", "owner:bot:b"),
        ("notes/proj.md", "# Project notes\n", "label:a"),
        (
            "notes/all.md",
            "---\ndescription: For everyone\n---\n",
            "global",
        ),
        ("notes/other.md", "# Not mine\n", "owner:bot:other"),
    ] {
        let mut child = rig
            .srv
            .cli(&["doc", "set", path])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());
        rig.srv.ok(&["doc", "attach", path, scope]);
    }
    rig.create(json!({}));
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let system = rig.file("system-1");
    let section = &system[system.find("\n# Attached knowledge\n").expect(&system)..];
    for want in [
        "- doc `notes/bot.md` (owner:bot:b): Bot notes\n",
        "- doc `notes/proj.md` (label:a): Project notes\n",
        "- doc `notes/all.md` (global): For everyone\n",
        "`axe doc show <path>`",
    ] {
        assert!(section.contains(want), "{want:?} in {section}");
    }
    assert!(
        !section.contains("other.md") && !section.contains("SECRET"),
        "{section}"
    );
}

/// The repository's shipped bundle `name` (`bundles/<name>`).
fn shipped_bundle(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../bundles")
        .join(name)
}

#[test]
fn the_protocol_and_the_shipped_bundle_build_the_golden_system_prompt() {
    // Golden: tests/fixtures/bot_system_golden.md is the system prompt of this
    // bot with the shipped preferences bundle attached (default features).
    let dir = tempfile::tempdir().unwrap();
    let store = axe::doc::Store::open(&Default::default(), &dir.path().join("axe.db")).unwrap();
    for name in ["responsive"] {
        let mut files = Vec::new();
        for e in std::fs::read_dir(shipped_bundle(name)).unwrap() {
            let e = e.unwrap();
            files.push(axe::doc::File {
                path: e.file_name().to_string_lossy().into_owned(),
                content: std::fs::read_to_string(e.path()).unwrap(),
            });
        }
        let path = format!("bundles/{name}");
        store
            .put(&path, &axe::doc::Body::Folder(files), None, "t", "m")
            .unwrap();
        let scope = axe::doc::Scope::parse("owner:bot:golden").unwrap();
        store.attach(&path, &scope, true, "t").unwrap();
    }
    let b: bot::Bot = serde_json::from_value(json!({
        "id":1,"name":"golden","labels":["proj","ops"],"agent":"claude",
        "identity":"You are the golden bot.\n","conduct":"## Owner preferences\n- Be brief.\n",
        "notes":"","nudge_after_seconds":600,"state":"active",
        "session_agent":null,"session_id":null,"resume_count":0,"failures":0,
        "created_at":"x","updated_at":"x"}))
    .unwrap();
    let res = axe::context::resolve(&store, &axe::context::bot_scopes(&b), &[]).unwrap();
    let system = bot::system_prompt(
        &b,
        &bot::Facts::all_on(),
        &axe::context::bot_prompt_parts(&res),
    ) + &axe::context::prompt_section(&res);
    let golden = include_str!("fixtures/bot_system_golden.md");
    assert_eq!(system, golden);
    assert!(
        golden.contains("Owner preferences and standing rules live in your conduct, not in notes.")
            && golden.contains("notes hold only what axe")
            && golden.contains("\"Owner preferences\" section")
            && golden.contains("When you add or update an owner preference, sweep your schedules"),
        "the protocol carries the preferences-in-conduct rule"
    );
}

#[test]
fn a_bot_with_no_bundles_gets_the_whole_protocol() {
    let b: bot::Bot = serde_json::from_value(json!({
        "id":1,"name":"bare","agent":"claude",
        "identity":"I.\n","conduct":"C.\n",
        "notes":"","nudge_after_seconds":600,"state":"active",
        "session_agent":null,"session_id":null,"resume_count":0,"failures":0,
        "created_at":"x","updated_at":"x"}))
    .unwrap();
    let system = bot::system_prompt(&b, &bot::Facts::all_on(), &[]);
    assert!(system.starts_with("# axe bot protocol\n"), "{system}");
    for section in [
        "## Runs and wakes\n",
        "## Memory\n",
        "## Task-event subscriptions\n",
        "## Goals\n",
        "## Authority\n",
        "## Talking to the owner (Telegram)\n",
    ] {
        assert!(system.contains(section), "{section}");
    }
    assert!(system.ends_with("# Identity (bot bare)\n\nI.\n\n# Code of conduct\n\nC.\n"));
}

#[test]
fn attaching_and_detaching_a_bundle_changes_the_next_runs_system_prompt() {
    let rig = Rig::new(1);
    rig.srv.ok(&[
        "doc",
        "set",
        "bundles/responsive",
        shipped_bundle("responsive").to_str().unwrap(),
    ]);
    rig.srv
        .ok(&["doc", "attach", "bundles/responsive", "owner:bot:b"]);
    rig.create(json!({}));
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let system = rig.file("system-1");
    assert!(system.starts_with("# axe bot protocol\n"), "{system}");
    assert!(
        system.contains("## Authority\n")
            && system.contains("\n\n## Owner attention\n")
            && system.contains("\n\n# Identity (bot b)\n\nlabels: a\n\nIDENTITY-TEXT\n"),
        "{system}"
    );
    assert!(
        !system.contains("description:") && !system.contains("Attached knowledge"),
        "front matter stripped, an inlined bundle is not listed again: {system}"
    );

    rig.srv
        .ok(&["doc", "detach", "bundles/responsive", "owner:bot:b"]);
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "again"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let system = rig.file("system-2");
    // With no bundles the run still carries the whole protocol (for this
    // bot: no Telegram, so no Telegram section).
    assert!(system.starts_with("# axe bot protocol\n"), "{system}");
    assert!(
        system.contains("## Authority\n")
            && !system.contains("## Owner attention")
            && system.contains("\n\n# Identity (bot b)\n\nlabels: a\n"),
        "{system}"
    );
}

#[test]
fn mid_run_wakes_are_taken_by_hooks_and_not_redelivered() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    // The creation wake runs (and exits) in `background` first.
    let o = rig.dispatcher(true, "none").wait();
    assert!(o.status.success(), "{o:?}");
    assert_eq!(rig.runs().len(), 1);
    std::fs::write(rig.out.join("hold"), "").unwrap();
    std::fs::write(rig.out.join("hold2"), "").unwrap();
    // The owner writes: run 2 is the chat's context (`telegram:42`).
    record_msg(
        &mut rig.db(),
        "b",
        &message(4, "text", "look at the CI"),
        remote::epoch() - 5,
    )
    .unwrap();
    let _d = rig.dispatcher(false, "hooks");
    wait_for("live run", 20, || {
        rig.runs().get(1).is_some_and(|r| r["live"] == true)
    });

    // An owner message arrives mid-run (as the gateway records it).
    let (msg, _) = record_msg(
        &mut rig.db(),
        "b",
        &message(5, "text", "also look at PR 12"),
        // Still in its quiet window: a hook takes it at once.
        remote::epoch(),
    )
    .unwrap();
    std::fs::remove_file(rig.out.join("hold")).unwrap();
    wait_for("post-tool hook", 20, || {
        std::fs::metadata(rig.out.join("post-2")).is_ok_and(|m| m.len() > 0)
    });
    let post: Value = serde_json::from_str(&rig.file("post-2")).unwrap();
    assert_eq!(post["hookSpecificOutput"]["hookEventName"], "PostToolBatch");
    let ctx = post["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap();
    assert!(ctx.contains("new owner message during this run"), "{ctx}");
    assert!(
        ctx.contains(&format!("[message #{msg} ")) && ctx.contains("also look at PR 12"),
        "{ctx}"
    );

    // A wake in its context before stopping: the Stop hook blocks for it, then
    // once for the messages without a reply, then lets the run exit.
    rig.srv.ok(&[
        "bot", "wake", "b", "--now", "--note", "check CI", "--tg", "42",
    ]);
    std::fs::remove_file(rig.out.join("hold2")).unwrap();
    wait_for("run end", 20, || rig.runs()[1]["live"] == false);
    let stop1: Value = serde_json::from_str(&rig.file("stop1-2")).unwrap();
    assert_eq!(stop1["decision"], "block");
    assert!(stop1["reason"].as_str().unwrap().contains("check CI"));
    assert_eq!(rig.file("pre-2"), "", "delivered once: the next tool runs");
    let stop2: Value = serde_json::from_str(&rig.file("stop2-2")).unwrap();
    assert_eq!(stop2["decision"], "block");
    let reason = stop2["reason"].as_str().unwrap();
    assert!(reason.contains(&format!("message #{msg},")), "{reason}");
    assert_eq!(rig.file("stop3-2"), "", "told once: exit allowed");
    let log = rig.srv.ok(&["bot", "log", "b", "--full"]);
    assert!(log.contains("\"stop_hook_active\":false"), "{log}");

    let wakes: Vec<Value> = rig
        .wakes()
        .into_iter()
        .filter(|w| w["context"] == "telegram:42")
        .collect();
    assert_eq!(wakes.len(), 3);
    for w in &wakes {
        assert_eq!(w["run_id"], 2, "{w}");
    }
    let via: Vec<&str> = wakes
        .iter()
        .map(|w| w["delivered_via"].as_str().unwrap())
        .collect();
    assert_eq!(via, ["prompt", "hook", "hook"]);
    // Public wake reads carry message metadata only.
    let m = wakes.iter().find(|w| w["kind"] == "message").unwrap();
    assert_eq!(m["message"]["text"], "");
    // Everything was delivered: no follow-up run.
    std::thread::sleep(Duration::from_secs(4));
    assert_eq!(rig.runs().len(), 2);
    assert_eq!(rig.runs()[1]["exit_code"], 0);
}

#[test]
fn untaken_wakes_cause_an_immediate_follow_up_run_on_the_same_session() {
    let rig = Rig::new(1);
    std::fs::write(rig.out.join("hold"), "").unwrap();
    rig.create(json!({}));
    let _d = rig.dispatcher(false, "wait");
    wait_for("live run", 20, || {
        rig.runs().first().is_some_and(|r| r["live"] == true)
    });
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "follow up on PR 12"]);
    std::fs::remove_file(rig.out.join("hold")).unwrap();
    wait_for("second run ends", 20, || {
        rig.runs().len() == 2 && rig.runs()[1]["live"] == false
    });
    let runs = rig.runs();
    assert_eq!(runs[1]["mode"], "resume");
    assert_eq!(runs[1]["session_id"], runs[0]["session_id"]);
    let prompt = rig.file("prompt-2");
    assert!(prompt.starts_with("Run 2 (resumed). Wakes:"), "{prompt}");
    assert!(
        prompt.contains("Arrived while you were working on the previous run:\n- [wake by human "),
        "{prompt}"
    );
    assert!(prompt.contains("] follow up on PR 12"), "{prompt}");
    assert!(!prompt.contains("bot created"), "{prompt}");
    assert!(!prompt.contains("Fresh session"), "{prompt}");
    assert!(rig.file("mode-2").starts_with("resume "));
}

#[test]
fn stop_is_not_a_failure_and_keeps_queued_wakes() {
    let rig = Rig::new(1);
    std::fs::write(rig.out.join("hold"), "").unwrap();
    rig.create(json!({}));
    let _d = rig.dispatcher(false, "wait");
    wait_for("live run", 20, || {
        rig.runs().first().is_some_and(|r| r["live"] == true)
    });
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "queued during run"]);
    assert!(rig.srv.ok(&["bot", "stop", "b"]).contains("stop"));
    wait_for("run 1 stopped", 20, || rig.runs()[0]["live"] == false);
    let runs = rig.runs();
    assert_eq!(runs[0]["stop_reason"], "stop");
    assert_eq!(rig.bot()["failures"], 0);
    assert_eq!(rig.bot()["state"], "active");
    // The queued wake starts the next run on the same session.
    wait_for("run 2", 20, || rig.runs().len() == 2);
    std::fs::remove_file(rig.out.join("hold")).unwrap();
    wait_for("run 2 ends", 20, || rig.runs()[1]["live"] == false);
    let runs = rig.runs();
    assert_eq!(runs[1]["mode"], "resume");
    assert_eq!(runs[1]["session_id"], runs[0]["session_id"]);
    assert!(rig.file("prompt-2").contains("queued during run"));
    // Stopping with no live run is an error.
    assert!(!rig.srv.run(&["bot", "stop", "b"]).status.success());
}

/// A run whose session wrote its final result but whose process lives on
/// (a background child) is stopped by the node after the settle grace, as
/// a clean end: `settled`, no failure, the session kept.
#[test]
fn a_run_alive_after_its_final_result_is_stopped_as_a_clean_end() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let _d = rig.dispatcher_settling("linger");
    wait_for("run 1 settled", 30, || {
        rig.runs().first().is_some_and(|r| r["live"] == false)
    });
    let runs = rig.runs();
    assert_eq!(runs[0]["stop_reason"], "settled", "{:?}", runs[0]);
    let b = rig.bot();
    assert_eq!(
        (b["failures"].clone(), b["state"].clone()),
        (json!(0), json!("active"))
    );
    assert_eq!(b["session_id"], runs[0]["session_id"], "session kept");
}

#[test]
fn failures_undeliver_then_start_fresh_then_pause() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let _d = rig.dispatcher(false, "fail");
    wait_for("paused", 30, || rig.bot()["state"] == "paused");
    let runs = rig.runs();
    let modes: Vec<&str> = runs.iter().map(|r| r["mode"].as_str().unwrap()).collect();
    assert_eq!(modes, ["fresh", "resume", "fresh"]);
    assert!(runs.iter().all(|r| r["exit_code"] == 3));
    assert_ne!(runs[2]["session_id"], runs[0]["session_id"]);
    let b = rig.bot();
    assert_eq!(b["failures"], 3);
    assert_eq!(b["attention"], true);
    assert_eq!(b["session_id"], Value::Null);
    let wakes = rig.wakes();
    assert_eq!(wakes[0]["run_id"], Value::Null, "returned to the queue");
    assert_eq!(wakes[0]["redelivered"], true);
    // Every failed run got the wake again.
    for n in 1..=3 {
        assert!(rig.file(&format!("prompt-{n}")).contains("bot created"));
    }
    assert!(rig.srv.ok(&["bot", "log", "b"]).contains("attention"));
    assert!(rig.srv.ok(&["bot", "list"]).contains("paused!"));
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(rig.runs().len(), 3, "paused bots do not run");
    rig.srv.ok(&["bot", "resume", "b"]);
    assert_eq!(rig.bot()["failures"], 0);
}

/// Runs that fail with the same CLI error pause the bot with that error in
/// plain words for its owner, with no CLI hints; other failures keep the
/// generic alert (`failures_undeliver_then_start_fresh_then_pause`).
#[test]
fn the_same_cli_error_three_times_tells_the_owner_what_failed() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let _d = rig.dispatcher(false, "bad-model");
    wait_for("paused", 30, || rig.bot()["state"] == "paused");
    let runs = rig.runs();
    assert_eq!(runs.len(), 3);
    let attention: String = rig
        .db()
        .query_row(
            "SELECT body FROM bot_events WHERE kind='attention'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        attention,
        "paused after 3 runs in a row failed the same way. There \
         is an issue with the selected model (neon). It runs again once resumed."
    );
    assert!(!attention.contains("axe "), "{attention}");
}

/// The plain pause names the error only when every failed run had it.
#[test]
fn the_pause_names_an_error_only_when_every_failed_run_had_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let agy = "Antigravity error: invalid model selection (--model \"neon\" --effort \"medium\"): \
               --effort is not supported for model \"neon\"";
    let mut attention = |name: &str, notes: [Option<&str>; 3]| -> String {
        bot::create(&mut conn, &Actor::new("human"), &new_bot(name), T0).unwrap();
        for (i, note) in notes.into_iter().enumerate() {
            let now = T0 + 10 * i as i64;
            let c = claim(&mut conn, name, now).expect("failed wakes return");
            bot::finish(&conn, c.run, Some(1), "exit", None, note, now + 1).unwrap();
        }
        conn.query_row(
            "SELECT e.body FROM bot_events e JOIN bots b ON b.id=e.bot_id
             WHERE b.name=?1 AND e.kind='attention'",
            [name],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        attention("same", [Some(agy); 3]),
        format!(
            "paused after 3 runs in a row failed the same way. {agy}. It runs again once resumed."
        )
    );
    for (name, notes) in [
        (
            "mixed",
            [Some(agy), Some("Antigravity error: other"), Some(agy)],
        ),
        ("unknown", [Some(agy), None, Some(agy)]),
    ] {
        let text = attention(name, notes);
        assert!(
            text.starts_with("paused after 3 consecutive failed runs"),
            "{text}"
        );
    }
}

/// A bot whose runtime does not exist yet (a fresh install before its first
/// /runtimes login) waits: no run, no failure, no pause, no usage row, its
/// wake still queued. Once the runtime is added, the wake runs.
#[test]
fn a_bot_without_a_runtime_waits_and_runs_once_one_is_added() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    axe::rule::put_bot_target(
        &rig.db(),
        &Actor::new("human"),
        "b",
        "claude-1",
        axe::rule::Put::Primary,
        "t",
    )
    .unwrap();
    // More single passes than the failures that pause a bot.
    for _ in 0..4 {
        let out = rig.dispatcher(true, "exit0").wait();
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            err.contains(
                "bot b held: rule:1 (bot=b): no configured agent for any use entry (claude-1)"
            ),
            "{err}"
        );
    }
    assert!(rig.runs().is_empty(), "{:?}", rig.runs());
    let b = rig.bot();
    assert_eq!(b["state"], "active");
    assert_eq!(b["failures"], 0);
    assert_eq!(b["attention"], false);
    let wakes = rig.wakes();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0]["run_id"], Value::Null);
    assert_eq!(wakes[0]["redelivered"], false);
    let usage: i64 = rig
        .db()
        .query_row("SELECT COUNT(*) FROM run_usage", [], |r| r.get(0))
        .unwrap();
    assert_eq!(usage, 0);
    // The runtime is added to the node's registry (here: on the fake agent).
    let rt = rig.srv.config.with_file_name("runtimes/claude-1");
    std::fs::create_dir_all(&rt).unwrap();
    std::fs::write(rt.join("runtime.toml"), "agent = \"fake\"\n").unwrap();
    rig.dispatcher(true, "exit0").wait();
    let runs = rig.runs();
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["exit_code"], 0, "{runs:?}");
    assert_eq!(runs[0]["agent"], "claude-1", "{runs:?}");
    assert!(rig.file("prompt-1").contains("bot created"));
    assert_eq!(rig.bot()["failures"], 0);
    assert!(rig.wakes().iter().all(|w| !w["run_id"].is_null()));
}

/// Fails bot `b`'s runs as an older node did for a missing runtime ("unknown
/// agent"), until axe pauses it.
fn fail_for_missing_runtime(rig: &Rig) {
    let mut conn = rig.db();
    for n in 0..3 {
        let now = remote::epoch() + n;
        let c = claim(&mut conn, "b", now).expect("ready");
        bot::finish(
            &conn,
            c.run,
            None,
            "error",
            None,
            Some("unknown agent claude-1"),
            now,
        )
        .unwrap();
    }
    assert_eq!(rig.bot()["state"], "paused");
}

/// A bot an older node paused because its runtime did not exist yet resumes
/// when it is given one, and its queued wake runs; a pause by the owner
/// after that stays.
#[test]
fn paused_for_missing_runtime_resumes_when_given_one() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    axe::rule::put_bot_target(
        &rig.db(),
        &Actor::new("human"),
        "b",
        "claude-1",
        axe::rule::Put::Primary,
        "t",
    )
    .unwrap();
    fail_for_missing_runtime(&rig);
    assert_eq!(rig.bot()["attention"], true);
    assert!(rig
        .srv
        .ok(&["bot", "log", "b"])
        .contains("unknown agent claude-1"));
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--agent",
        "fake",
        "--why",
        "its first runtime",
    ]);
    assert_eq!(rig.bot()["state"], "active");
    rig.dispatcher(true, "exit0").wait();
    let runs = rig.runs();
    assert_eq!(runs.len(), 4, "{runs:?}");
    assert_eq!(runs[3]["exit_code"], 0, "{runs:?}");
    assert!(rig
        .file(&format!("prompt-{}", runs[3]["id"]))
        .contains("bot created"));
    let b = rig.bot();
    assert_eq!(b["state"], "active");
    assert_eq!(b["failures"], 0);
    assert_eq!(
        rig.wakes().iter().filter(|w| w["run_id"].is_null()).count(),
        0
    );

    // The owner's pause is not lifted by a runtime change.
    axe::rule::put_bot_target(
        &rig.db(),
        &Actor::new("human"),
        "b",
        "claude-1",
        axe::rule::Put::Primary,
        "t",
    )
    .unwrap();
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "again"]);
    fail_for_missing_runtime(&rig);
    rig.srv.ok(&["bot", "pause", "b"]);
    rig.srv
        .ok(&["bot", "set", "b", "--agent", "fake", "--why", "w"]);
    assert_eq!(rig.bot()["state"], "paused");
}

/// A bot paused by failed runs of a runtime it has stays paused when its
/// runtime changes: the owner looks first.
#[test]
fn paused_by_failures_stays_paused_on_runtime_change() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let d = rig.dispatcher(false, "fail");
    wait_for("paused", 30, || rig.bot()["state"] == "paused");
    drop(d);
    axe::rule::put_bot_target(
        &rig.db(),
        &Actor::new("human"),
        "b",
        "claude-1",
        axe::rule::Put::Primary,
        "t",
    )
    .unwrap();
    rig.srv
        .ok(&["bot", "set", "b", "--agent", "fake", "--why", "w"]);
    assert_eq!(rig.bot()["state"], "paused");
}

#[test]
fn api_outage_run_keeps_session_and_backs_off_without_failing() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let _d = rig.dispatcher(false, "api");
    wait_for("run 1 ends", 20, || {
        rig.runs().first().is_some_and(|r| r["live"] == false)
    });
    let runs = rig.runs();
    assert_eq!(runs[0]["stop_reason"], "api_error");
    let b = rig.bot();
    assert_eq!(
        (b["state"].as_str(), b["failures"].as_i64()),
        (Some("active"), Some(0))
    );
    assert_eq!(b["session_id"], runs[0]["session_id"], "session kept");
    let wakes = rig.wakes();
    assert_eq!(wakes[0]["run_id"], Value::Null, "returned to the queue");
    assert!(wakes[0]["due_at"].as_str().unwrap() > runs[0]["ended_at"].as_str().unwrap());
    let log = rig.srv.ok(&["bot", "log", "b"]);
    assert!(
        log.contains("retry_at") && log.contains("model API error 529"),
        "{log}"
    );
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(rig.runs().len(), 1, "no retry before the backoff");
}

#[test]
fn api_outages_back_off_and_never_pause_or_drop_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    bot::create(&mut conn, &human, &new_bot("b"), T0).unwrap();
    let mut now = T0;
    for (n, backoff) in [60, 120, 240, 480, 960, 1800, 1800].into_iter().enumerate() {
        let c = claim(&mut conn, "b", now).unwrap_or_else(|| panic!("outage {n} claims"));
        now += 1;
        let end = bot::finish(&conn, c.run, Some(1), "api_error", Some("sess"), None, now).unwrap();
        assert_eq!(end["returned_wakes"], n + 1, "held wakes plus the new one");
        let b = bot::get(&conn, "b").unwrap();
        assert_eq!((b.state.as_str(), b.failures), ("active", 0));
        assert_eq!(b.session_id.as_deref(), Some("sess"));
        // A new wake during the backoff does not start a run either.
        bot::add_wake(&mut conn, &human, "b", now, &format!("ping {n}"), None, now).unwrap();
        assert!(
            bot::ready(&conn, now + backoff - 1).unwrap().is_empty(),
            "outage {n}"
        );
        now += backoff;
        assert_eq!(bot::ready(&conn, now).unwrap(), ["b"], "outage {n}");
    }
    // The API answers: the run gets every held wake and resumes the session.
    let c = claim(&mut conn, "b", now).unwrap();
    assert_eq!(c.mode, "resume");
    assert_eq!(c.wakes.len(), 8);
    finish(&conn, c.run, 0, now + 1);
    // A real failure after outages still counts from zero, and the next outage
    // backs off from the start again.
    bot::add_wake(&mut conn, &human, "b", now + 2, "again", None, now + 2).unwrap();
    let c = claim(&mut conn, "b", now + 2).unwrap();
    finish(&conn, c.run, 3, now + 3);
    assert_eq!(bot::get(&conn, "b").unwrap().failures, 1);
    let c = claim(&mut conn, "b", now + 3).unwrap();
    bot::finish(
        &conn,
        c.run,
        Some(1),
        "api_error",
        Some("sess"),
        None,
        now + 4,
    )
    .unwrap();
    assert_eq!(
        bot::get(&conn, "b").unwrap().failures,
        1,
        "outage leaves the count"
    );
    assert!(bot::ready(&conn, now + 63).unwrap().is_empty());
    assert_eq!(bot::ready(&conn, now + 64).unwrap(), ["b"]);
}

#[test]
fn elapsed_time_alone_never_starts_a_run() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    bot::create(&mut conn, &human, &new_bot("b"), T0).unwrap();
    let first = claim(&mut conn, "b", T0).expect("the created wake runs");
    finish(&conn, first.run, 0, T0 + 1);
    let year_later = T0 + 366 * 86400;
    assert!(bot::ready(&conn, year_later).unwrap().is_empty());
    assert!(claim(&mut conn, "b", year_later).is_none());

    // A one-off wake still starts a run, and its prompt lists only that wake.
    bot::add_wake(&mut conn, &human, "b", year_later, "ping", None, year_later).unwrap();
    assert_eq!(bot::ready(&conn, year_later).unwrap(), ["b"]);
    let run = claim(&mut conn, "b", year_later).expect("wake starts a run");
    let prompt = bot::render_prompt(&run, true);
    assert!(
        prompt.contains("ping") && !prompt.contains("heartbeat"),
        "{prompt}"
    );
    let text = bot::system_prompt(&run.bot, &bot::Facts::all_on(), &[]).to_lowercase();
    assert!(!text.contains("heartbeat"), "{text}");
}

/// A v0.16 CLI sends `heartbeat: null` with every new bot and edit, and
/// needs `heartbeat_seconds` in the bot it reads back.
#[test]
fn a_v0_16_cli_adds_and_edits_a_bot() {
    let rig = Rig::new(1);
    let send = |method: &str, path: &str, body: Value| -> Value {
        ureq::request(method, &format!("{}{path}", rig.srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    send(
        "POST",
        "/api/bots",
        json!({"bot": {"name":"b","agent":"fake","identity":"I","conduct":"C","notes":"",
            "heartbeat":null,"nudge_after":null,"labels":["a"]}}),
    );
    send(
        "PATCH",
        "/api/bots/b",
        json!({"heartbeat":null,"nudge_after":"5m","why":"w"}),
    );
    let b = rig.srv.get("/api/bots/b");
    assert_eq!(b["heartbeat_seconds"], 0);
    assert_eq!(b["nudge_after_seconds"], 300);
}

#[test]
fn bot_args_validation() {
    let base = "[agents.x]\ncmd = [\"x\", \"{prompt}\"]\n";
    assert!(Config::parse(&format!(
        "{base}bot_args = [\"--a\", \"{{system_prompt_file}}\", \"--s\", \"{{settings_file}}\"]"
    ))
    .is_ok());
    assert!(Config::parse("[agents.x]\ncmd = [\"x\", \"{system_prompt_file}\"]").is_err());
    assert!(
        Config::parse("[agents.x]\ncmd = [\"x\"]\nresume_cmd = [\"{settings_file}\"]").is_err()
    );
    assert!(Config::parse(&format!("{base}bot_args = [\"{{nope}}\"]")).is_err());
    let cfg = Config::parse(base).unwrap();
    assert!(cfg.validate_bot_agent("x").is_err());
    assert!(cfg.validate_bot_agent("ghost").is_err());
    // The built-in claude runs bots with the verified flags: its harness
    // default, not a copy in the agent.
    cfg.validate_bot_agent("claude").unwrap();
    let claude = &cfg.agents["claude"];
    assert!(claude.bot_args.is_none());
    assert_eq!(
        axe::runtime_config::bot_args(claude.harness(), claude).unwrap(),
        [
            "--system-prompt-snapshot",
            "off",
            "--append-system-prompt-file",
            "{system_prompt_file}",
            "--settings",
            "{settings_file}"
        ]
    );
    assert_eq!(
        axe::dispatch::splice_bot_args(
            &["c".into(), "-p".into(), "{prompt}".into()],
            &["--a".into(), "{settings_file}".into()]
        ),
        ["c", "-p", "--a", "{settings_file}", "{prompt}"]
    );

    // The server refuses bots on agents without bot_args.
    let rig = Rig::new(1);
    let f = rig.out.join("plain.json");
    std::fs::write(
        &f,
        json!({"name":"p","labels":["a"],"agent":"plain"}).to_string(),
    )
    .unwrap();
    let out = rig.srv.run(&["bot", "add", "--file", f.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("has no bot_args"));
}

#[test]
fn field_caps() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    let mut b = new_bot("b");
    b.identity = "x".repeat(bot::IDENTITY_CAP + 1);
    let e = bot::create(&mut conn, &human, &b, T0).unwrap_err();
    assert!(e.to_string().contains("cap is 16384 bytes"), "{e}");
    b.identity = "x".repeat(bot::IDENTITY_CAP);
    b.conduct = "x".repeat(bot::CONDUCT_CAP);
    bot::create(&mut conn, &human, &b, T0).unwrap();
    let edit = bot::Edit {
        conduct: Some("x".repeat(bot::CONDUCT_CAP + 1)),
        ..Default::default()
    };
    assert!(bot::edit(&mut conn, &human, "b", &edit, "test", &|_, _| Ok(())).is_err());
    let e =
        bot::set_notes(&mut conn, &human, "b", &"n".repeat(bot::NOTES_CAP + 1), "w").unwrap_err();
    assert!(
        e.to_string().contains("cap is 12288 bytes")
            && e.to_string().contains("axe bot notes archive --file F"),
        "{e}"
    );
    bot::set_notes(&mut conn, &human, "b", &"n".repeat(bot::NOTES_CAP), "w").unwrap();
    assert!(
        bot::set_notes(&mut conn, &human, "b", "n", "").is_err(),
        "why required"
    );
    for bad in ["", "Upper", "-x", "a b", &"x".repeat(41)] {
        assert!(
            bot::create(&mut conn, &human, &new_bot(bad), T0).is_err(),
            "{bad}"
        );
    }
    // Edits record diffs with the reason.
    let edit = bot::Edit {
        identity: Some("new identity\n".into()),
        ..Default::default()
    };
    bot::edit(&mut conn, &human, "b", &edit, "sharpen focus", &|_, _| {
        Ok(())
    })
    .unwrap();
    let events = bot::events(&conn, "b", 10).unwrap();
    let identity = events.iter().find(|e| e.kind == "identity").unwrap();
    assert!(identity.body.starts_with("why: sharpen focus\n"));
    assert!(identity.body.contains("+new identity"));
}

#[test]
fn claim_replay_returns_the_same_payload() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(
        &mut conn,
        &Actor::new("human"),
        &new_bot("b"),
        remote::epoch(),
    )
    .unwrap();
    let reg = remote::register(&conn, &json!({"id":"d1","generation":""})).unwrap();
    let generation = reg["generation"].as_str().unwrap();
    let op = |id: &str, op: &str, body: Value| {
        remote::operation(
            &conn,
            &json!({"dispatcher":"d1","generation":generation,"operation_id":id,"op":op,"body":body}),
        )
    };
    let body = json!({"bot":"b","claim":"bot:x"});
    let body = common::dispatched(&conn, "d1", "bot_claim", body);
    let first = op("op-1", "bot_claim", body.clone()).unwrap();
    let again = op("op-1", "bot_claim", body.clone()).unwrap();
    assert_eq!(first, again);
    // Only the run id is kept; the replay rebuilds the reply from the run.
    let stored: String = conn
        .query_row(
            "SELECT response FROM dispatch_ops WHERE id='op-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, r#"{"run":1}"#);
    assert_eq!(first["run"], 1);
    assert_eq!(first["wakes"].as_array().unwrap().len(), 1);
    let runs: i64 = conn
        .query_row("SELECT COUNT(*) FROM bot_runs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(runs, 1);
    // A new operation finds the bot busy.
    assert_eq!(op("op-2", "bot_claim", body).unwrap(), Value::Null);
    // Another node cannot touch the run.
    let err = remote::operation(
        &conn,
        &json!({"dispatcher":"d2","generation":"g","operation_id":"op-3","op":"bot_finish",
            "body":{"run":1,"code":0,"reason":"exit"}}),
    )
    .unwrap_err();
    assert!(err.to_string().contains("stale dispatcher"), "{err}");
    let done = op(
        "op-4",
        "bot_finish",
        json!({"run":1,"code":0,"reason":"exit"}),
    )
    .unwrap();
    assert_eq!(done["failures"], 0);
    assert!(op(
        "op-5",
        "bot_finish",
        json!({"run":1,"code":0,"reason":"exit"})
    )
    .is_err());
}

fn usage(session: &str, context: i64) -> Value {
    json!({"unknown":null,"session_id":session,"turns":1,"context_tokens":context,"cache_start":"warm",
        "models":{"claude-opus-5-5":{"input":1,"output":10,"thinking":0,"cache_read":context,
            "cache_write":5,"cost":0.5}}})
}

fn bot_events(conn: &rusqlite::Connection, kind: &str) -> Vec<Value> {
    conn.prepare("SELECT body FROM bot_events WHERE kind=?1 ORDER BY id")
        .unwrap()
        .query_map([kind], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|b| serde_json::from_str(&b.unwrap()).unwrap())
        .collect()
}

/// What the `stop` hook of `run` says at `now`.
fn stop_hook(conn: &mut rusqlite::Connection, run: i64, now: i64) -> Option<String> {
    let human = Actor::new("human");
    let inbox = bot::inbox(conn, &human, "b", Some(run), true, Some("stop"), None, now).unwrap();
    bot::hook_text("stop", &inbox)
}

/// A run that took an owner's Telegram message and ends with nothing sent to
/// that chat is stopped once; a reply, an edit or a reaction, a press, an
/// owner's reaction and a wake without a message let it end.
#[test]
fn a_telegram_run_ending_without_a_reply_is_told_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    // A wake that is no message (here the creation wake) needs no reply.
    let c = claim_chat(&mut conn, "b", T0).unwrap();
    assert_eq!(stop_hook(&mut conn, c.run, T0 + 1), None);
    finish(&conn, c.run, 0, T0 + 2);

    let out = |conn: &mut rusqlite::Connection, id: i64, flags: Value, now: i64| {
        let mut m = message(id, "text", "x");
        m.direction = "out".into();
        m.flags = flags;
        record_msg(conn, "b", &m, now).unwrap().0
    };
    let old = out(&mut conn, 1, json!({}), T0 + 5);

    // Only final text: blocked once, then allowed. The server's own message
    // is no reply.
    let (msg, _) = record_msg(&mut conn, "b", &message(2, "text", "why?"), T0 + 10).unwrap();
    let c = claim(&mut conn, "b", T0 + 20).unwrap();
    out(&mut conn, 3, json!({"system":true}), T0 + 21);
    let text = stop_hook(&mut conn, c.run, T0 + 22).unwrap();
    assert!(
        text.contains(&format!("message #{msg},"))
            && text.contains("not delivered")
            && text.contains("`axe tg send 'text'`")
            && text.contains("silence is fine"),
        "{text}"
    );
    assert_eq!(stop_hook(&mut conn, c.run, T0 + 23), None);
    let ev = bot_events(&conn, "stop_hook");
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0]["unanswered_message"], msg);
    finish(&conn, c.run, 0, T0 + 24);

    // A reply lets it end; a later message the run takes needs its own.
    record_msg(&mut conn, "b", &message(4, "text", "and?"), T0 + 30).unwrap();
    let c = claim(&mut conn, "b", T0 + 40).unwrap();
    out(&mut conn, 5, json!({}), T0 + 41);
    assert_eq!(stop_hook(&mut conn, c.run, T0 + 42), None);
    record_msg(&mut conn, "b", &message(6, "text", "more"), T0 + 43).unwrap();
    assert!(stop_hook(&mut conn, c.run, T0 + 44)
        .unwrap()
        .contains("more"));
    assert!(stop_hook(&mut conn, c.run, T0 + 45)
        .unwrap()
        .contains("not delivered"));
    assert_eq!(stop_hook(&mut conn, c.run, T0 + 46), None);
    finish(&conn, c.run, 0, T0 + 47);

    // A press and an owner's reaction need no reply.
    record_msg(&mut conn, "b", &message(7, "button", "yes"), T0 + 50).unwrap();
    record_msg(&mut conn, "b", &message(8, "reaction", "+1"), T0 + 51).unwrap();
    let c = claim(&mut conn, "b", T0 + 60).unwrap();
    assert_eq!(stop_hook(&mut conn, c.run, T0 + 61), None);
    finish(&conn, c.run, 0, T0 + 62);

    // An edit of an older message, or a reaction, is a reply (both are
    // stamped with the real time, which is before T0).
    let past = remote::epoch() - 60;
    for (n, react) in [(9, false), (10, true)] {
        let (id, _) = record_msg(&mut conn, "b", &message(n, "text", "ok?"), past).unwrap();
        conn.execute(
            "UPDATE bot_messages SET flags=json_remove(flags,'$.edited_at','$.reacted_at')",
            [],
        )
        .unwrap();
        let c = claim(&mut conn, "b", T0 + 70 + n).unwrap();
        if react {
            axe::channel::record_react(&conn, id).unwrap();
        } else {
            axe::channel::record_edit(&conn, old, Some("new"), None, false).unwrap();
        }
        assert_eq!(stop_hook(&mut conn, c.run, T0 + 71 + n), None, "{react}");
        finish(&conn, c.run, 0, T0 + 72 + n);
    }
}

/// The same over the real server, node and CLI.
#[test]
fn a_mute_run_gets_the_stop_reason_from_the_cli() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert!(rig.dispatcher(true, "none").wait().status.success());
    record_msg(
        &mut rig.db(),
        "b",
        &message(4, "text", "look at the CI"),
        remote::epoch() - 5,
    )
    .unwrap();
    assert!(rig.dispatcher(true, "mute").wait().status.success());
    let stop: Value = serde_json::from_str(&rig.file("stop1-2")).unwrap();
    assert_eq!(stop["decision"], "block");
    assert!(stop["reason"].as_str().unwrap().contains("not delivered"));
    assert_eq!(rig.file("stop2-2"), "");
}

#[test]
fn large_sessions_are_retired_after_a_clean_run_unless_a_message_is_unanswered() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let now = remote::epoch();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), now).unwrap();
    let reg = remote::register(&conn, &json!({"id":"d1","generation":""})).unwrap();
    let generation = reg["generation"].as_str().unwrap().to_string();
    let mut n = 0;
    let mut op = |conn: &rusqlite::Connection, op: &str, body: Value| {
        n += 1;
        remote::operation(
            conn,
            &json!({"dispatcher":"d1","generation":generation,"operation_id":format!("op-{n}"),
                "op":op,"body":common::dispatched(conn, "d1", op, body)}),
        )
        .unwrap()
    };
    let claim = |op: &mut dyn FnMut(&rusqlite::Connection, &str, Value) -> Value,
                 conn: &rusqlite::Connection| {
        let v = op(conn, "bot_claim", json!({"bot":"b","claim":"bot:x"}));
        serde_json::from_value::<bot::Claimed>(v).unwrap()
    };
    let session = |conn: &rusqlite::Connection| bot::get(conn, "b").unwrap().session_id;
    // The session is the owner chat's (`telegram:42`), whose messages count.
    let wake = |conn: &mut rusqlite::Connection, note: &str| {
        let now = remote::epoch();
        bot::add_wake_in(
            conn,
            &Actor::new("human"),
            "b",
            now - 1,
            note,
            None,
            None,
            Some("telegram:42"),
            now,
        )
        .unwrap();
    };
    let msg = |conn: &mut rusqlite::Connection, id: i64, dir: &str| {
        let mut m = message(id, "text", "hi");
        m.direction = dir.into();
        record_msg(conn, "b", &m, remote::epoch()).unwrap();
    };
    conn.execute("DELETE FROM bot_wakes WHERE key='created'", [])
        .unwrap();
    wake(&mut conn, "w1");

    // Small context: the session is kept and no event is written.
    let c = claim(&mut op, &conn);
    assert_eq!(c.mode, "fresh");
    let done = op(
        &conn,
        "bot_finish",
        json!({"run":c.run,"code":0,"reason":"exit","session_id":"s1","usage":usage("s1", 80_000)}),
    );
    assert!(done.get("shrink").is_none(), "{done}");
    assert_eq!(session(&conn).as_deref(), Some("s1"));

    // A resumed run below the warning line gets no warning.
    wake(&mut conn, "w2");
    let c = claim(&mut op, &conn);
    assert_eq!(
        (c.mode.as_str(), c.context_tokens),
        ("resume", Some(80_000))
    );
    assert!(!bot::render_prompt(&c, true).contains("retires"));
    // Large context but the owner's latest message has no reply: deferred.
    msg(&mut conn, 1, "in");
    let done = op(
        &conn,
        "bot_finish",
        json!({"run":c.run,"code":0,"reason":"exit","session_id":"s1","usage":usage("s1", 250_000)}),
    );
    assert_eq!(done["shrink"]["kind"], "shrink_deferred", "{done}");
    assert_eq!(session(&conn).as_deref(), Some("s1"));
    assert_eq!(bot_events(&conn, "shrink_deferred").len(), 1);

    // The next resumed run is warned that its session may be retired.
    wake(&mut conn, "w3");
    let c = claim(&mut op, &conn);
    assert_eq!(
        (c.mode.as_str(), c.context_tokens),
        ("resume", Some(250_000))
    );
    let prompt = bot::render_prompt(&c, true);
    assert!(
        prompt.contains("This session holds about 250k tokens. If this run ends at 120k or more"),
        "{prompt}"
    );
    // A failed run never shrinks, whatever its size.
    msg(&mut conn, 2, "out");
    let done = op(
        &conn,
        "bot_finish",
        json!({"run":c.run,"code":1,"reason":"exit","session_id":"s1","usage":usage("s1", 300_000)}),
    );
    assert!(done.get("shrink").is_none(), "{done}");
    assert_eq!(session(&conn).as_deref(), Some("s1"));

    // A clean run with the owner answered (a later button press needs no
    // reply) retires the session; the next wake starts fresh.
    wake(&mut conn, "w4");
    let c = claim(&mut op, &conn);
    let mut press = message(3, "button", "yes");
    press.text = "yes".into();
    record_msg(&mut conn, "b", &press, remote::epoch()).unwrap();
    let done = op(
        &conn,
        "bot_finish",
        json!({"run":c.run,"code":0,"reason":"exit","session_id":"s1","usage":usage("s1", 300_000)}),
    );
    assert_eq!(done["shrink"]["kind"], "shrink", "{done}");
    assert_eq!(session(&conn), None);
    let ev = bot_events(&conn, "shrink");
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0]["session_id"], "s1");
    assert_eq!(ev[0]["context_tokens"], 300_000);
    assert_eq!(ev[0]["run"], c.run);
    let b = bot::get(&conn, "b").unwrap();
    assert_eq!(
        (b.failures, b.resume_count, b.state.as_str()),
        (0, 0, "active")
    );
    wake(&mut conn, "w5");
    let mut c = claim(&mut op, &conn);
    assert_eq!((c.mode.as_str(), c.context_tokens), ("fresh", None));
    // No Telegram channel: no Telegram history to read.
    assert!(!c.telegram);
    let prompt = bot::render_prompt(&c, false);
    assert!(
        !prompt.contains("axe tg")
            && prompt.contains("`axe bot log --limit 50` and `axe goal list"),
        "{prompt}"
    );
    c.telegram = true;
    assert!(bot::render_prompt(&c, false).contains("`axe tg log --limit 20`"));
}

#[test]
fn a_bot_rotation_threshold_applies_to_that_bot_only() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let now = remote::epoch();
    let human = Actor::new("human");
    for name in ["trial", "control"] {
        let mut b = new_bot(name);
        b.notes = format!("NOTES-OF-{name}");
        bot::create(&mut conn, &human, &b, now).unwrap();
    }
    let edit = |conn: &mut rusqlite::Connection, shrink: &str| {
        let e = bot::Edit {
            rotation: Some(bot::RotationEdit {
                shrink_at: Some(shrink.into()),
            }),
            ..Default::default()
        };
        bot::edit(conn, &human, "trial", &e, "trial", &|_, _| Ok(()))
    };
    // Defaults: 120k, warned at 90k.
    let r = bot::get(&conn, "trial").unwrap().rotation;
    assert_eq!((r.shrink_at(), r.warn_at()), (120_000, 90_000));
    assert!(edit(&mut conn, "5k").is_err());
    assert!(edit(&mut conn, "lots").is_err());
    // A per-bot override: 200k.
    let b = edit(&mut conn, "200k").unwrap();
    let r = b.rotation;
    assert_eq!((r.shrink_at, r.warn_at()), (Some(200_000), 150_000));
    assert_eq!(r.line(), "shrink at 200k (warn 150k)");
    // A repeated edit records nothing.
    edit(&mut conn, "200000").unwrap();
    assert_eq!(bot_events(&conn, "rotation").len(), 1);
    assert_eq!(bot_events(&conn, "rotation")[0]["to"]["shrink_at"], 200_000);
    let c = bot::get(&conn, "control").unwrap().rotation;
    assert_eq!(c, bot::Rotation::default());

    let reg = remote::register(&conn, &json!({"id":"d1","generation":""})).unwrap();
    let generation = reg["generation"].as_str().unwrap().to_string();
    let mut n = 0;
    let mut op = |conn: &rusqlite::Connection, op: &str, body: Value| {
        n += 1;
        remote::operation(
            conn,
            &json!({"dispatcher":"d1","generation":generation,"operation_id":format!("op-{n}"),
                "op":op,"body":common::dispatched(conn, "d1", op, body)}),
        )
        .unwrap()
    };
    let claim = |op: &mut dyn FnMut(&rusqlite::Connection, &str, Value) -> Value,
                 conn: &mut rusqlite::Connection,
                 name: &str| {
        let now = remote::epoch();
        bot::add_wake(conn, &human, name, now - 1, "w", None, now).unwrap();
        let v = op(
            conn,
            "bot_claim",
            json!({"bot":name,"claim":format!("bot:{name}")}),
        );
        serde_json::from_value::<bot::Claimed>(v).unwrap()
    };
    // A fresh prompt carries the bot's notes.
    let c = claim(&mut op, &mut conn, "control");
    let prompt = bot::render_prompt(&c, false);
    assert!(
        prompt.contains("<notes>\nNOTES-OF-control\n</notes>")
            && !prompt.contains("read `axe bot show --notes`"),
        "{prompt}"
    );
    let t = claim(&mut op, &mut conn, "trial");
    let prompt = bot::render_prompt(&t, false);
    assert!(
        prompt.contains("<notes>\nNOTES-OF-trial\n</notes>"),
        "{prompt}"
    );
    // 130k retires the control's session (default 120k) but not the trial's.
    let finish = |op: &mut dyn FnMut(&rusqlite::Connection, &str, Value) -> Value,
                  conn: &rusqlite::Connection,
                  run: i64,
                  s: &str,
                  ctx: i64| {
        op(
            conn,
            "bot_finish",
            json!({"run":run,"code":0,"reason":"exit","session_id":s,"usage":usage(s, ctx)}),
        )
    };
    let done = finish(&mut op, &conn, c.run, "sc", 130_000);
    assert_eq!(done["shrink"]["kind"], "shrink", "{done}");
    assert_eq!(done["shrink"]["threshold"], 120_000, "{done}");
    assert_eq!(bot::get(&conn, "control").unwrap().session_id, None);
    let done = finish(&mut op, &conn, t.run, "st", 130_000);
    assert!(done.get("shrink").is_none(), "{done}");
    assert_eq!(
        bot::get(&conn, "trial").unwrap().session_id.as_deref(),
        Some("st")
    );
    // A resumed trial run at 130k is not warned; a control run at 100k is.
    let t = claim(&mut op, &mut conn, "trial");
    assert!(!bot::render_prompt(&t, true).contains("retires"));
    let c = claim(&mut op, &mut conn, "control");
    finish(&mut op, &conn, c.run, "sc2", 100_000);
    let c = claim(&mut op, &mut conn, "control");
    let prompt = bot::render_prompt(&c, true);
    assert!(
        prompt.contains("about 100k tokens. If this run ends at 120k or more"),
        "{prompt}"
    );
    // `default` goes back to 120k.
    let r = edit(&mut conn, "default").unwrap().rotation;
    assert_eq!(r, bot::Rotation::default());
    assert_eq!(r.line(), "shrink at 120k default (warn 90k)");
}

#[test]
fn a_bot_approves_only_with_a_ref_and_task_agents_never() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    let task = |conn: &mut rusqlite::Connection| {
        common::add_task(
            conn,
            &human,
            &NewTask {
                agent: None,
                title: "t",
                detail: "",
                state: "escalated",
            },
        )
        .unwrap()
    };
    let id = task(&mut conn);
    let bot_actor = Actor {
        name: "bot:ivy-cos".into(),
        session: Some("bot-session-uuid".into()),
    };
    // A bot approves with the ref it acts on (store doc
    // harvis/docs/decisions/axe-channel-approvals.md); a note is no ref.
    for (note, r) in [
        (None, None),
        (Some("owner msg #812"), None),
        (None, Some("  ")),
    ] {
        let e = db::approve(&mut conn, &bot_actor, id, "abc", "merge", note, r).unwrap_err();
        assert!(e.downcast_ref::<db::Forbidden>().is_some(), "{e}");
    }
    let e = db::approve(
        &mut conn,
        &bot_actor,
        id,
        "abc",
        "merge",
        None,
        Some("a\nb"),
    )
    .unwrap_err();
    assert!(e.to_string().contains("one line"), "{e}");
    let ev = db::events(&conn, id).unwrap();
    assert!(!ev.iter().any(|e| e.kind == "approval"));
    // Recorded as given, not verified.
    db::approve(
        &mut conn,
        &bot_actor,
        id,
        "abc",
        "merge",
        None,
        Some("press #9509"),
    )
    .unwrap();
    let ev = db::events(&conn, id).unwrap();
    let a = ev.iter().find(|e| e.kind == "approval").unwrap();
    assert_eq!(a.actor, "bot:ivy-cos");
    assert_eq!(
        a.body.as_deref(),
        Some("sha=abc scope=merge by=bot:ivy-cos ref=press #9509")
    );
    assert_eq!(db::get_task(&conn, id).unwrap().state, "pending");
    // The owner's needs no ref.
    let id = task(&mut conn);
    db::approve(&mut conn, &human, id, "abc", "merge", None, None).unwrap();

    // Regression guard: task agents and live task-run sessions are refused,
    // ref or not.
    let id = task(&mut conn);
    let agent = Actor {
        name: "agent".into(),
        session: Some("s".into()),
    };
    assert!(db::approve(&mut conn, &agent, id, "abc", "merge", None, Some("msg #1")).is_err());
    let run = db::insert_run(
        &conn,
        &db::NewRun {
            task_id: id,
            agent: "claude",
            mode: "fresh",
            session_id: Some("live-task-session"),
            claim: "dispatch:1",
            log_path: "/tmp/x",
        },
    )
    .unwrap();
    let impostor = Actor {
        name: "bot:ivy-cos".into(),
        session: Some("live-task-session".into()),
    };
    let e = db::approve(
        &mut conn,
        &impostor,
        id,
        "abc",
        "merge",
        None,
        Some("msg #1"),
    )
    .unwrap_err();
    assert!(e.downcast_ref::<db::Forbidden>().is_some(), "{e}");
    assert!(e.to_string().contains("running node session"), "{e}");
    db::end_run(&conn, run, Some(0), None).unwrap();
}

#[test]
fn long_run_nudge_appears_after_nudge_after() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    let mut b = new_bot("b");
    b.nudge_after = Some("10m".into());
    bot::create(&mut conn, &human, &b, T0).unwrap();
    let c = claim_chat(&mut conn, "b", T0).unwrap();
    let take = |conn: &mut rusqlite::Connection, now: i64| {
        let inbox = bot::inbox(
            conn,
            &human,
            "b",
            Some(c.run),
            true,
            Some("post-tool"),
            None,
            now,
        )
        .unwrap();
        bot::hook_output("post-tool", "PostToolUse", &inbox)
    };
    assert_eq!(take(&mut conn, T0 + 60), None, "nothing new, run is short");
    record_msg(&mut conn, "b", &message(1, "text", "status?"), T0 + 500).unwrap();
    record_msg(&mut conn, "b", &message(2, "text", "and PR 9"), T0 + 600).unwrap();
    let out: Value = serde_json::from_str(&take(&mut conn, T0 + 601).unwrap()).unwrap();
    let ctx = out["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap();
    assert!(ctx.contains("status?"), "{ctx}");
    assert!(
        ctx.contains(
            "this run has taken 10 min; 2 owner messages are waiting; consider offloading"
        ),
        "{ctx}"
    );
    // A hook takes a message at once, before its quiet window ends.
    assert!(ctx.contains("and PR 9"), "{ctx}");
    // The nudge comes at most once per interval.
    record_msg(&mut conn, "b", &message(3, "text", "and PR 10"), T0 + 699).unwrap();
    let later = take(&mut conn, T0 + 700).unwrap();
    assert!(
        later.contains("and PR 10") && !later.contains("this run has taken"),
        "{later}"
    );
    let again = take(&mut conn, T0 + 1300).unwrap();
    assert!(again.contains("this run has taken 21 min"), "{again}");
    // Nothing is redelivered by the Stop hook (the messages are answered).
    let mut reply = message(4, "text", "all green");
    reply.direction = "out".into();
    record_msg(&mut conn, "b", &reply, T0 + 1300).unwrap();
    let inbox = bot::inbox(
        &mut conn,
        &human,
        "b",
        Some(c.run),
        true,
        Some("stop"),
        Some(false),
        T0 + 1301,
    )
    .unwrap();
    assert_eq!(bot::hook_output("stop", "Stop", &inbox), None);
    // A run that is not live cannot take wakes.
    finish(&conn, c.run, 0, T0 + 1302);
    assert!(bot::inbox(
        &mut conn,
        &human,
        "b",
        Some(c.run),
        true,
        Some("post-tool"),
        None,
        T0 + 1303
    )
    .is_err());
}

/// A pre-tool hook denies the call with a pending owner message, at once
/// (before its quiet window ends), delivers it once, and denies the rest of
/// the batch for `BATCH_DENY_SECONDS` without repeating it. Other wakes are
/// left for post-tool and stop.
#[test]
fn pre_tool_hook_denies_the_batch_with_an_owner_message_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    bot::create(&mut conn, &human, &new_bot("b"), T0).unwrap();
    let c = claim_chat(&mut conn, "b", T0).unwrap();
    let take = |conn: &mut rusqlite::Connection, hook: &str, now: i64| {
        let inbox =
            bot::inbox(conn, &human, "b", Some(c.run), true, Some(hook), None, now).unwrap();
        let event = bot::hook_event(hook, "claude", None);
        let out = bot::hook_output(hook, event, &inbox)
            .map(|o| serde_json::from_str::<Value>(&o).unwrap());
        // `--format text` (the OpenCode plugin) prints the JSON's text alone.
        let field = out.as_ref().map(|o| {
            let h = &o["hookSpecificOutput"];
            [
                &h["permissionDecisionReason"],
                &h["additionalContext"],
                &o["reason"],
            ]
            .into_iter()
            .find_map(|v| v.as_str())
            .unwrap()
            .to_string()
        });
        assert_eq!(bot::hook_text(hook, &inbox), field);
        // `--format agy` (Antigravity) carries the same text.
        let agy =
            bot::hook_output_agy(hook, &inbox).map(|o| serde_json::from_str::<Value>(&o).unwrap());
        let agy_text = agy.as_ref().map(|o| {
            let (key, value) = match hook {
                "pre-tool" => ("decision", "deny"),
                "post-tool" => ("", ""),
                _ => ("decision", "continue"),
            };
            if !key.is_empty() {
                assert_eq!(o[key], value, "{o}");
            }
            [&o["reason"], &o["injectSteps"][0]["userMessage"]]
                .into_iter()
                .find_map(|v| v.as_str())
                .unwrap()
                .to_string()
        });
        assert_eq!(agy_text, field);
        (inbox, out)
    };
    assert_eq!(
        take(&mut conn, "pre-tool", T0 + 5).1,
        None,
        "nothing pending"
    );
    // A self-wake due now is not the owner's: the tool runs, post-tool gets it.
    let wake = bot::WakeRequest {
        in_seconds: None,
        at: None,
        now: true,
        note: "check CI".into(),
        key: None,
        goal: None,
        uses: None,
        context: Some("telegram:42".into()),
        client: None,
        client_version: None,
        node: None,
    };
    bot::request_wake(&mut conn, &human, "b", &wake, T0 + 6).unwrap();
    assert_eq!(take(&mut conn, "pre-tool", T0 + 6).1, None);
    let (inbox, _) = take(&mut conn, "post-tool", T0 + 6);
    assert_eq!(inbox.wakes.len(), 1);

    record_msg(
        &mut conn,
        "b",
        &message(1, "text", "stop, don't deploy"),
        T0 + 10,
    )
    .unwrap();
    let (inbox, out) = take(&mut conn, "pre-tool", T0 + 10);
    assert_eq!(inbox.wakes.len(), 1);
    let out = out.unwrap();
    assert_eq!(out["hookSpecificOutput"]["hookEventName"], "PreToolUse");
    assert_eq!(out["hookSpecificOutput"]["permissionDecision"], "deny");
    let reason = out["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .unwrap();
    assert!(reason.starts_with(bot::DENY_PREFIX), "{reason}");
    assert!(reason.contains("owner message, not an error"), "{reason}");
    assert!(reason.contains("stop, don't deploy"), "{reason}");
    // The other calls of the batch: denied, without the message again.
    for now in [T0 + 10, T0 + 12] {
        let (inbox, out) = take(&mut conn, "pre-tool", now);
        assert!(inbox.wakes.is_empty() && inbox.batch_denied);
        let reason = out.unwrap()["hookSpecificOutput"]["permissionDecisionReason"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(reason.starts_with(bot::DENY_PREFIX), "{reason}");
        assert!(!reason.contains("stop, don't deploy"), "{reason}");
    }
    // Not sticky: the model's next call runs, and nothing is delivered twice.
    assert_eq!(take(&mut conn, "pre-tool", T0 + 13).1, None);
    assert_eq!(take(&mut conn, "post-tool", T0 + 13).1, None);
    let (inbox, _) = take(&mut conn, "stop", T0 + 13);
    assert!(inbox.wakes.is_empty() && inbox.no_reply.is_some());
    assert_eq!(take(&mut conn, "stop", T0 + 13).1, None);
    let delivered: Vec<(String, Option<String>)> = conn
        .prepare("SELECT kind, delivered_via FROM bot_wakes WHERE delivered_via='hook' ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        delivered,
        [
            ("wake".to_string(), Some("hook".to_string())),
            ("message".to_string(), Some("hook".to_string()))
        ]
    );
}

#[test]
fn hook_event_follows_the_input_then_the_format() {
    assert_eq!(bot::hook_event("pre-tool", "codex", None), "PreToolUse");
    assert_eq!(
        bot::hook_event("post-tool", "claude", None),
        "PostToolBatch"
    );
    assert_eq!(bot::hook_event("post-tool", "codex", None), "PostToolUse");
    assert_eq!(bot::hook_event("stop", "codex", None), "Stop");
    // A run started with the older settings (PostToolUse) keeps working.
    assert_eq!(
        bot::hook_event("post-tool", "claude", Some("PostToolUse")),
        "PostToolUse"
    );
    assert_eq!(
        bot::hook_event("post-tool", "claude", Some("Other")),
        "PostToolBatch"
    );
}

#[test]
fn hook_context_is_capped() {
    let w = bot::Wake {
        id: 1,
        kind: "wake".into(),
        body: "y".repeat(20_000),
        due_at: bot::ts(T0),
        created_at: bot::ts(T0),
        actor: "human".into(),
        run_id: Some(1),
        delivered_via: Some("hook".into()),
        redelivered: false,
        message: None,
        uses: None,
        context: None,
        client: None,
        client_version: None,
    };
    let inbox = bot::Inbox {
        wakes: vec![w],
        ..Default::default()
    };
    let out: Value =
        serde_json::from_str(&bot::hook_output("stop", "Stop", &inbox).unwrap()).unwrap();
    let reason = out["reason"].as_str().unwrap();
    assert_eq!(reason.chars().count(), bot::HOOK_CONTEXT_CAP);
    assert!(reason.ends_with("run `axe tg log` for the full messages."));
}

#[test]
fn task_dispatch_is_unchanged_while_bots_exist() {
    let rig = Rig::new(2);
    rig.create(json!({}));
    let id = rig.srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "a",
        "--title",
        "do it",
        "--detail",
        "Outcome: x",
    ]);
    let id = id.trim();
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let t: Value = rig.srv.get(&format!("/api/tasks/{id}"));
    assert_eq!(t["state"], "done", "{}", rig.srv.ok(&["task", "log", id]));
    assert_eq!(t["runs"], 1);
    let ev: Vec<Value> =
        serde_json::from_value(rig.srv.get(&format!("/api/tasks/{id}/events"))).unwrap();
    let kinds: Vec<&str> = ev.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        [
            "created",
            "owner",
            "labels",
            "claimed",
            "labels",
            "run_start",
            "state",
            "note",
            "run_end"
        ]
    );
    assert_eq!(ev[6]["actor"], "agent");
    let task_runs: Vec<Value> = serde_json::from_value(rig.srv.get("/api/runs")).unwrap();
    assert_eq!(task_runs.len(), 1);
    assert_eq!(rig.runs().len(), 1);
    assert_eq!(rig.runs()[0]["exit_code"], 0);
}

#[test]
fn bot_cli_round_trip() {
    let rig = Rig::new(1);
    rig.create(json!({"heartbeat":null}));
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        !show.contains("heartbeat") && show.contains("IDENTITY-TEXT"),
        "{show}"
    );
    // Older CLIs must still parse a bot, which requires this field.
    assert!(rig.bot()["heartbeat_seconds"].is_i64());
    assert!(
        show.contains("rotation: shrink at 120k default (warn 90k)")
            && show.contains("notes_archive: bots/b/notes-archive.md"),
        "{show}"
    );
    rig.srv
        .ok(&["bot", "set", "b", "--shrink-at", "200k", "--why", "trial"]);
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("rotation: shrink at 200k (warn 150k)"),
        "{show}"
    );
    assert!(!rig
        .srv
        .run(&["bot", "set", "b", "--shrink-at", "2m", "--why", "x"])
        .status
        .success());
    assert_eq!(rig.srv.ok(&["bot", "show", "b", "--notes"]), "NOTES-TEXT\n");
    let notes = rig.out.join("notes.md");
    std::fs::write(&notes, "commitments: none\n").unwrap();
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--notes-file",
        notes.to_str().unwrap(),
        "--why",
        "tidy",
    ]);
    assert_eq!(
        rig.srv.ok(&["bot", "show", "b", "--notes"]),
        "commitments: none\n"
    );
    // `-` reads the notes from stdin, no scratch file needed.
    let mut child = rig
        .srv
        .cli(&["bot", "set", "b", "--notes-file", "-", "--why", "pipe"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::io::Write::write_all(&mut child.stdin.take().unwrap(), b"from stdin\n").unwrap();
    assert!(child.wait().unwrap().success());
    assert_eq!(rig.srv.ok(&["bot", "show", "b", "--notes"]), "from stdin\n");
    std::fs::write(&notes, "commitments: none\n").unwrap();
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--notes-file",
        notes.to_str().unwrap(),
        "--why",
        "back",
    ]);
    // Notes over the cap are refused, pointing at the archive; the archive
    // verb appends dated entries to the bot's store doc.
    std::fs::write(&notes, "n".repeat(bot::NOTES_CAP + 1)).unwrap();
    let out = rig.srv.run(&[
        "bot",
        "set",
        "b",
        "--notes-file",
        notes.to_str().unwrap(),
        "--why",
        "grow",
    ]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        !out.status.success() && err.contains("axe bot notes archive --file F"),
        "{err}"
    );
    let old = rig.out.join("old.md");
    for text in ["- shipped #1: done", "- shipped #2: done"] {
        std::fs::write(&old, format!("{text}\n")).unwrap();
        let out = rig.srv.ok(&[
            "bot",
            "notes",
            "--bot",
            "b",
            "archive",
            "--file",
            old.to_str().unwrap(),
        ]);
        assert!(out.contains("bots/b/notes-archive.md  appended"), "{out}");
    }
    let doc = rig.srv.ok(&["doc", "show", "bots/b/notes-archive.md"]);
    assert!(
        doc.starts_with("# Notes archive: bot b\n")
            && doc.contains("(human)\n\n- shipped #1: done\n\n## ")
            && doc.ends_with("(human)\n\n- shipped #2: done\n"),
        "{doc}"
    );
    assert_eq!(
        rig.srv
            .ok(&["doc", "log", "bots/b/notes-archive.md"])
            .lines()
            .count(),
        2
    );
    std::fs::write(&old, " \n").unwrap();
    assert!(!rig
        .srv
        .run(&[
            "bot",
            "notes",
            "--bot",
            "b",
            "archive",
            "--file",
            old.to_str().unwrap()
        ])
        .status
        .success());
    let conduct = rig.out.join("conduct.md");
    std::fs::write(&conduct, "be brief\n").unwrap();
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--conduct-file",
        conduct.to_str().unwrap(),
        "--nudge-after",
        "5m",
        "--why",
        "focus",
    ]);
    let b = rig.bot();
    assert_eq!(b["conduct"], "be brief\n");
    assert_eq!(b["nudge_after_seconds"], 300);
    let wake = rig.srv.ok(&[
        "bot", "wake", "b", "--in", "2h", "--note", "later", "--key", "k1",
    ]);
    assert_eq!(
        wake,
        rig.srv
            .ok(&["bot", "wake", "b", "--in", "2h", "--note", "later", "--key", "k1"])
    );
    let inbox = rig.srv.ok(&["bot", "inbox", "b"]);
    assert!(
        inbox.contains("bot created") && inbox.contains("later"),
        "{inbox}"
    );
    // NAME defaults to $AXE_BOT.
    let out = rig
        .srv
        .cli(&["bot", "show", "--json"])
        .env("AXE_BOT", "b")
        .output()
        .unwrap();
    assert!(out.status.success());
    rig.srv.ok(&["bot", "pause", "b"]);
    assert_eq!(rig.bot()["state"], "paused");
    rig.srv.ok(&["bot", "resume", "b"]);
    rig.srv.ok(&["bot", "reset", "b"]);
    let log = rig.srv.ok(&["bot", "log", "b"]);
    for kind in [
        "created",
        "notes",
        "conduct",
        "nudge_after",
        "wake",
        "pause",
        "resume",
        "reset",
    ] {
        assert!(log.contains(&format!(" {kind}")), "{kind}: {log}");
    }
    // Writes need the token.
    let out = rig
        .srv
        .cli(&["bot", "pause", "b"])
        .env("AXE_TOKEN_FILE", "/nonexistent")
        .output()
        .unwrap();
    assert!(!out.status.success());
}

#[test]
fn subscription_cli_round_trip_and_end_to_end_listing() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert!(rig.srv.ok(&["bot", "show", "b"]).contains("(none)"));
    let out = rig
        .srv
        .ok(&["bot", "subscribe", "b", "--why", "owner asked"]);
    assert_eq!(out, "a\twake=escalated\tride=new,done\tbatch=300s\n");
    let out = rig.srv.ok(&[
        "bot",
        "subscribe",
        "b",
        "--all",
        "--wake",
        "blocked",
        "--ride",
        "",
        "--batch",
        "1h",
        "--why",
        "wider",
    ]);
    assert_eq!(out, "*\twake=blocked\tride=-\tbatch=3600s\n");
    let list = rig.srv.ok(&["bot", "subscriptions", "b"]);
    assert_eq!(list.lines().count(), 2, "{list}");
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(show.contains("a\twake=escalated"), "{show}");
    let json_show: Value =
        serde_json::from_str(&rig.srv.ok(&["bot", "show", "b", "--json"])).unwrap();
    assert_eq!(json_show["subscriptions"].as_array().unwrap().len(), 2);
    let log = rig.srv.ok(&["bot", "log", "b", "--limit", "10"]);
    assert!(log.contains("subscribe"), "{log}");
    let stderr = |args: &[&str]| {
        let out = rig.srv.run(args);
        assert!(!out.status.success(), "{args:?}");
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    let err = stderr(&["bot", "subscribe", "b", "--wake", "bogus", "--why", "x"]);
    assert!(err.contains("unknown wake event"), "{err}");
    let err = stderr(&["bot", "subscribe", "b", "--batch", "10s", "--why", "x"]);
    assert!(err.contains("batch must be"), "{err}");
    rig.srv
        .ok(&["bot", "unsubscribe", "b", "--all", "--why", "narrow"]);
    assert_eq!(
        rig.srv.ok(&["bot", "subscriptions", "b"]).lines().count(),
        1
    );
}

#[test]
fn follow_cli_owned_wake_watch_and_unwatch() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let out = rig.srv.ok(&[
        "bot",
        "subscribe",
        "b",
        "--owned-wake",
        "done,escalated",
        "--why",
        "follow mine",
    ]);
    assert_eq!(
        out,
        "a\twake=escalated\towned=done,escalated\tride=new,done\tbatch=300s\n"
    );
    let id = rig.srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "z",
        "--title",
        "theirs",
        "--detail",
        "Outcome: x",
    ]);
    let id = id.trim();
    let out = rig
        .srv
        .ok(&["bot", "watch", id, "--bot", "b", "--why", "waiting on it"]);
    assert_eq!(
        out,
        format!("#{id}\twatch\twake=done,escalated,blocked\tbatch=60s\n")
    );
    let list = rig.srv.ok(&["bot", "subscriptions", "b"]);
    assert_eq!(list.lines().count(), 2, "{list}");
    assert!(
        list.lines()
            .last()
            .unwrap()
            .starts_with(&format!("#{id}\t")),
        "{list}"
    );
    let json_list: Value =
        serde_json::from_str(&rig.srv.ok(&["bot", "subscriptions", "b", "--json"])).unwrap();
    assert_eq!(json_list[1]["task"], id.parse::<i64>().unwrap());
    assert_eq!(json_list[0]["owned"], json!(["done", "escalated"]));
    let log = rig.srv.ok(&["bot", "log", "b", "--limit", "10"]);
    assert!(log.contains("watch"), "{log}");
    rig.srv
        .ok(&["bot", "unwatch", id, "--bot", "b", "--why", "settled"]);
    assert_eq!(
        rig.srv.ok(&["bot", "subscriptions", "b"]).lines().count(),
        1
    );
    let out = rig
        .srv
        .run(&["bot", "unwatch", id, "--bot", "b", "--why", "x"]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not watching"));
}

#[test]
fn activity_is_metadata_only_and_scoped_to_the_bot() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    let mut conn = rig.db();
    let inbound = NewMessage {
        attachments: json!([{"type":"photo","file_id":"SECRET-FILE"}]),
        ..message(7, "photo", "SECRET-IN")
    };
    record_msg(&mut conn, "b", &inbound, T0).unwrap();
    let out = NewMessage {
        direction: "out".into(),
        reply_to: Some(7),
        ..message(8, "text", "SECRET-OUT")
    };
    record_msg(&mut conn, "b", &out, T0 + 30).unwrap();
    let add = |conn: &mut rusqlite::Connection, actor: &str, label: &str| {
        common::add_task_full(
            conn,
            &Actor::new(actor),
            &NewTask {
                agent: None,
                title: "t",
                detail: "",
                state: "pending",
            },
            &[],
            None,
            None,
            &db::Fields {
                labels: vec![label.into()],
                ..Default::default()
            },
        )
        .unwrap()
    };
    let by_bot = add(&mut conn, "bot:b", "a");
    add(&mut conn, "human", "a");
    add(&mut conn, "bot:other", "a");
    add(&mut conn, "agent", "a");
    add(&mut conn, "bot:b", "elsewhere");

    let v = rig.srv.get("/api/bots/b/activity");
    let text = v.to_string();
    for secret in [
        "SECRET-IN",
        "SECRET-OUT",
        "SECRET-FILE",
        "\"chat_id\"",
        "\"text\":",
    ] {
        assert!(!text.contains(secret), "{secret} leaked: {text}");
    }
    let m = v["messages"].as_array().unwrap();
    assert_eq!(m.len(), 2);
    assert_eq!(m[0]["direction"], "in");
    assert_eq!(m[0]["kind"], "photo");
    assert_eq!(m[0]["attachments"], 1);
    assert_eq!(m[1]["direction"], "out");
    assert_eq!(m[1]["reply_to"], 7);
    let a = v["task_actions"].as_array().unwrap();
    // Each task's events by the bot or a person, on the bot's label or
    // owned by the bot: the task it created elsewhere is its own (its
    // default owner), the other bot's and the agent's are not.
    let actors: Vec<_> = a
        .iter()
        .filter(|e| e["kind"] == "created")
        .map(|e| e["actor"].as_str().unwrap())
        .collect();
    assert_eq!(actors, ["bot:b", "human", "bot:b"], "{a:?}");
    assert_eq!(a[0]["task_id"], by_bot);
    assert!(a.iter().all(|e| e.get("body").is_none()));

    let limited = rig.srv.get("/api/bots/b/activity?limit=1");
    assert_eq!(limited["messages"].as_array().unwrap().len(), 1);
    assert_eq!(limited["messages"][0]["direction"], "out");
}

#[test]
fn schedule_cli_fires_through_the_server_and_reaches_the_prompt() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert!(rig.dispatcher(true, "exit0").wait().status.success());
    let added = rig.srv.ok(&[
        "bot",
        "schedule",
        "--bot",
        "b",
        "add",
        "digest",
        "--cron",
        "0 9 * * *",
        "--timezone",
        "UTC",
        "--objective",
        "SWEEP-THE-QUEUE",
        "--why",
        "owner msg #1",
    ]);
    assert!(
        added.starts_with("digest  0 9 * * * (UTC)  next "),
        "{added}"
    );
    // Rejections surface from the server through the CLI.
    let short = rig.srv.run(&[
        "bot",
        "schedule",
        "--bot",
        "b",
        "add",
        "fast",
        "--cron",
        "*/5 * * * *",
        "--objective",
        "x",
        "--why",
        "w",
    ]);
    assert!(!short.status.success(), "{short:?}");
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("# Schedules") && show.contains("SWEEP-THE-QUEUE"),
        "{show}"
    );
    assert!(
        show.contains("schedule_add") && show.contains("owner msg #1"),
        "{show}"
    );

    // Move the persisted cursor into the past; the running server's tick fires it.
    rig.db()
        .execute(
            "UPDATE bot_schedules SET next_at='2020-01-01T00:00:00Z'",
            [],
        )
        .unwrap();
    wait_for("the scheduled wake", 10, || rig.wakes().len() == 2);
    assert!(rig.dispatcher(true, "exit0").wait().status.success());
    let prompt = rig.file("prompt-2");
    assert!(prompt.contains("[wake by schedule:digest "), "{prompt}");
    assert!(prompt.contains("not an owner message"), "{prompt}");
    assert!(prompt.contains("SWEEP-THE-QUEUE"), "{prompt}");

    let listed: Vec<Value> = serde_json::from_value(rig.srv.get("/api/bots/b/schedules")).unwrap();
    assert_eq!(listed[0]["name"], "digest");
    assert!(listed[0]["last_fired_at"].is_string());
    for action in ["pause", "resume", "rm"] {
        rig.srv.ok(&[
            "bot", "schedule", "--bot", "b", action, "digest", "--why", "w",
        ]);
    }
    assert_eq!(rig.srv.ok(&["bot", "schedule", "--bot", "b", "list"]), "");
}

/// A canonical clone `ws/<name>` with an origin and `origin/HEAD`; `one` has
/// AGENTS.md, a skill and a doc.
fn canonical_clone(base: &Path, name: &str) {
    let git = |dir: &Path, args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
    };
    let canonical = base.join("ws").join(name);
    let origin = base.join(format!("{name}.git"));
    std::fs::create_dir_all(&canonical).unwrap();
    git(
        base,
        &[
            "init",
            "-q",
            "--bare",
            "-b",
            "main",
            origin.to_str().unwrap(),
        ],
    );
    git(&canonical, &["init", "-q", "-b", "main"]);
    std::fs::write(canonical.join("README.md"), format!("{name}\n")).unwrap();
    if name == "one" {
        std::fs::write(canonical.join("AGENTS.md"), "rules\n").unwrap();
        let skill = canonical.join(".agents/skills/build");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: build\ndescription: Build the thing\n---\nbody\n",
        )
        .unwrap();
        std::fs::create_dir_all(canonical.join("docs")).unwrap();
        std::fs::write(canonical.join("docs/index.md"), "# One docs\n").unwrap();
    }
    git(&canonical, &["add", "."]);
    git(&canonical, &["commit", "-qm", "base"]);
    git(
        &canonical,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    git(&canonical, &["push", "-q", "origin", "main"]);
    git(&canonical, &["fetch", "-q", "origin"]);
    git(&canonical, &["remote", "set-head", "origin", "main"]);
}

/// Every path under `dir` outside `repos/`, sorted, a link with its target
/// and a file with its content: what a run folder holds besides worktrees.
fn tree(dir: &Path) -> String {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p.strip_prefix(root).unwrap().display().to_string();
            if rel == "repos" {
                continue;
            }
            let m = std::fs::symlink_metadata(&p).unwrap();
            if m.file_type().is_symlink() {
                out.push(format!(
                    "{rel} -> {}",
                    std::fs::read_link(&p).unwrap().display()
                ));
            } else if m.is_dir() {
                out.push(format!("{rel}/"));
                walk(root, &p, out);
            } else {
                out.push(format!("{rel}:\n{}", std::fs::read_to_string(&p).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out.sort();
    out.join("\n")
}

const PINNED_BOT_FOLDER: &str = r#".agents/
.agents/skills -> ../skills
.claude/
.claude/skills -> ../skills
.tmp/
AGENTS.md:
# Bot b: run folder

Generated by axe at the start of every run; edits here are lost. Your identity and conduct are in your system prompt.

- Repos: one, two (each a worktree under `repos/`, on branch `axe/bot-b--work`)

## Repos

Not fetched before the run: run `axe repo sync <repo>` before reading or changing a repo's code.

- `repos/one`: synced just now; its rules are in `repos/one/AGENTS.md`
- `repos/two`: synced just now

## Skills

- `skills/build` (one): Build the thing
- Attached skills: written in full under `skills/`; the bot's system prompt (Attached knowledge) lists them.

## Docs

See `docs/index.md`.

docs/
docs/index.md:
# Docs

Generated by axe for this run; edits here are lost.

## one

- [One docs](../repos/one/docs/index.md)

skills/
skills/build -> ../repos/one/.agents/skills/build
skills/chase/
skills/chase/SKILL.md:
---
name: x
description: Chase issues
---
body

skills/chase/references/
skills/chase/references/how.md:
# How

skills/chase/scripts/
skills/chase/scripts/chase.py:
#!/usr/bin/env python3
print(1)

skills/plan/
skills/plan/SKILL.md:
---
description: Plan
---
"#;

fn head_branch(dir: &Path) -> String {
    let out = std::process::Command::new("git")
        .current_dir(dir)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

#[test]
fn bot_repo_list_is_set_shown_logged_and_cleared() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert!(rig.bot()["repos"].is_null());
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(show.contains("\nrepos: -\n"), "{show}");
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--repo",
        "one",
        "--repo",
        "two,one",
        "--why",
        "work in both",
    ]);
    assert_eq!(rig.bot()["repos"], json!(["one", "two"]));
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(show.contains("\nrepos: one,two\n"), "{show}");
    // An unchanged list records nothing; invalid names are refused.
    rig.srv
        .ok(&["bot", "set", "b", "--repo", "one,two", "--why", "same"]);
    let out = rig
        .srv
        .cli(&["bot", "set", "b", "--repo", "../x", "--why", "bad"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(rig.bot()["repos"], json!(["one", "two"]));
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--no-repos",
        "--why",
        "back to the project",
    ]);
    assert!(rig.bot()["repos"].is_null());
    let log = rig.srv.ok(&["bot", "log", "b"]);
    let repos: Vec<&str> = log.lines().filter(|l| l.contains(" repos: ")).collect();
    assert_eq!(repos.len(), 2, "{log}");
    assert!(repos[0].contains("why: work in both"), "{log}");
    assert!(log.contains("- -> one,two"), "{log}");
    assert!(log.contains("one,two -> -"), "{log}");
}

#[test]
fn bot_with_repos_runs_in_a_run_folder_and_keeps_it_when_the_list_is_cleared() {
    let rig = Rig::new(1);
    let base = rig._dir.path().canonicalize().unwrap();
    for name in ["one", "two"] {
        canonical_clone(&base, name);
    }
    // A multi-file skill attached to the bot, one to its project, one to
    // another bot, and one named like repo one's own skill.
    let skill = |desc: &str| format!("---\nname: x\ndescription: {desc}\n---\nbody\n");
    let mine = skill("Chase issues");
    for (path, files, scope) in [
        (
            "skills/chase",
            vec![
                ("SKILL.md", mine.as_str()),
                ("scripts/chase.py", "#!/usr/bin/env python3\nprint(1)\n"),
                ("references/how.md", "# How\n"),
            ],
            "owner:bot:b",
        ),
        (
            "p/skills/plan",
            vec![("SKILL.md", "---\ndescription: Plan\n---\n")],
            "label:a",
        ),
        (
            "o/skills/theirs",
            vec![("SKILL.md", "---\ndescription: No\n---\n")],
            "owner:bot:other",
        ),
        (
            "o/skills/build",
            vec![("SKILL.md", "---\ndescription: Shadowed\n---\n")],
            "global",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        for (f, text) in files {
            let p = dir.path().join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        rig.srv
            .ok(&["doc", "set", path, dir.path().to_str().unwrap()]);
        rig.srv.ok(&["doc", "attach", path, scope]);
    }
    rig.create(json!({}));
    rig.srv
        .ok(&["bot", "set", "b", "--repo", "one,two", "--why", "repos"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let run = base.join("ws/.runs/bot-b");
    assert_eq!(rig.file("pwd-1").trim(), run.display().to_string());
    // Byte for byte: the local builder (`axe workspace`) shares this code.
    let got = tree(&run);
    assert_eq!(got, PINNED_BOT_FOLDER, "\n--- got ---\n{got}");
    let env = rig.file("env-1");
    assert!(
        env.lines()
            .any(|l| l == format!("AXE_WORKTREE={}", run.display())),
        "{env}"
    );
    for repo in ["one", "two"] {
        let wt = run.join("repos").join(repo);
        assert_eq!(head_branch(&wt), "axe/bot-b--work", "{repo}");
    }
    let agents = std::fs::read_to_string(run.join("AGENTS.md")).unwrap();
    for want in [
        "# Bot b: run folder\n",
        "- Repos: one, two (each a worktree under `repos/`, on branch `axe/bot-b--work`)",
        "- `repos/one`: synced just now; its rules are in `repos/one/AGENTS.md`\n- `repos/two`: synced just now\n",
        "- `skills/build` (one): Build the thing\n",
        "the bot's system prompt (Attached knowledge) lists them.\n",
    ] {
        assert!(agents.contains(want), "{want:?} in {agents}");
    }
    assert!(
        !agents.contains("theirs") && !agents.contains("Shadowed"),
        "{agents}"
    );
    assert!(!agents.contains("None."), "{agents}");
    assert_eq!(
        std::fs::read_to_string(run.join(".claude/skills/build/SKILL.md")).unwrap(),
        "---\nname: build\ndescription: Build the thing\n---\nbody\n"
    );
    // The attached skill's folder is there whole, scripts included.
    for (f, want) in [
        ("SKILL.md", mine.as_str()),
        ("scripts/chase.py", "#!/usr/bin/env python3\nprint(1)\n"),
        ("references/how.md", "# How\n"),
    ] {
        let got = std::fs::read_to_string(run.join("skills/chase").join(f)).unwrap();
        assert_eq!(got, want, "{f}");
    }
    assert!(!run.join("skills/theirs").exists());
    let docs = std::fs::read_to_string(run.join("docs/index.md")).unwrap();
    assert!(
        docs.contains("- [One docs](../repos/one/docs/index.md)"),
        "{docs}"
    );

    // Its own temp folder, never the node's shared /tmp.
    let tmp = run.join(".tmp");
    for var in ["TMPDIR", "TMP", "TEMP"] {
        assert!(
            env.lines().any(|l| l == format!("{var}={}", tmp.display())),
            "{var} in {env}"
        );
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(&tmp).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);

    // The next run reuses the worktrees; a file left there survives,
    // and so does the bot's own file in its temp folder.
    std::fs::write(run.join("repos/one/scratch.txt"), "keep").unwrap();
    std::fs::write(tmp.join("n.md"), "kept").unwrap();
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "again"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(rig.file("pwd-2").trim(), run.display().to_string());
    assert!(run.join("repos/one/scratch.txt").is_file());
    assert_eq!(std::fs::read_to_string(tmp.join("n.md")).unwrap(), "kept");

    // Renamed: the same run folder, worktrees and branch; the new name in it,
    // and the skill attached to the bot moved along.
    rig.srv
        .ok(&["bot", "rename", "b", "nb", "--why", "clearer"]);
    rig.srv
        .ok(&["bot", "wake", "nb", "--now", "--note", "renamed"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(rig.file("pwd-3").trim(), run.display().to_string());
    assert!(run.join("repos/one/scratch.txt").is_file());
    assert_eq!(head_branch(&run.join("repos/one")), "axe/bot-b--work");
    let agents = std::fs::read_to_string(run.join("AGENTS.md")).unwrap();
    assert!(agents.contains("# Bot nb: run folder\n"), "{agents}");
    let system = rig.file("system-3");
    assert!(
        system.contains("- `skills/chase` (owner:bot:nb): Chase issues\n"),
        "{system}"
    );
    assert!(!base.join("ws/.runs/bot-nb").exists());

    // Cleared: the same run folder, its AGENTS.md now lists no repos; the
    // worktrees already there are left alone.
    rig.srv
        .ok(&["bot", "set", "nb", "--no-repos", "--why", "clear"]);
    rig.srv
        .ok(&["bot", "wake", "nb", "--now", "--note", "third"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(rig.file("pwd-4").trim(), run.display().to_string());
    assert!(rig
        .file("env-4")
        .lines()
        .any(|l| l == format!("AXE_WORKTREE={}", run.display())));
    assert!(run.join("repos/one/scratch.txt").is_file());
    let agents = std::fs::read_to_string(run.join("AGENTS.md")).unwrap();
    assert!(!agents.contains("- Repos: one"), "{agents}");
}

#[test]
fn bot_and_task_without_repos_run_in_run_folders_with_no_project_checkout() {
    let rig = Rig::new(2);
    let base = rig._dir.path().canonicalize().unwrap();
    assert!(!base.join("ws/a").exists());
    rig.create(json!({}));
    assert!(rig.bot()["repos"].is_null());
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let run = base.join("ws/.runs/bot-b");
    assert_eq!(rig.file("pwd-1").trim(), run.display().to_string());
    assert!(rig
        .file("env-1")
        .lines()
        .any(|l| l == format!("AXE_WORKTREE={}", run.display())));
    assert!(run.join("AGENTS.md").is_file());
    assert!(!run.join("repos").exists());
    assert_eq!(rig.runs()[0]["exit_code"], 0, "{:?}", rig.runs());

    // A task in the same project, added without --repo: its own run folder.
    rig.srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "a",
        "--title",
        "t",
        "--detail",
        "x",
    ]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let t = rig.srv.get("/api/tasks/1");
    assert_eq!(t["state"], "done", "{t}");
    let log = rig.srv.ok(&["task", "log", "1"]);
    let task_run = base.join("ws/.runs/task-1");
    assert!(
        log.contains(&format!("built in {}", task_run.display())),
        "{log}"
    );
    assert!(task_run.join("AGENTS.md").is_file());
    assert!(!log.contains("worktree base"), "{log}");
    // The task's own temp folder, apart from the bot's.
    let full = rig.srv.ok(&["task", "log", "1", "--full"]);
    let tmp = task_run.join(".tmp");
    assert!(
        full.contains(&format!("\"tmpdir\":\"{}\"", tmp.display())),
        "{full}"
    );
    assert!(tmp.is_dir());
}

#[test]
fn bot_runs_fetch_nothing_and_repo_sync_fast_forwards_unless_dirty_or_ahead() {
    let rig = Rig::new(1);
    let base = rig._dir.path().canonicalize().unwrap();
    let git = |dir: &Path, args: &[&str]| -> String {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    for name in ["one", "two", "three"] {
        canonical_clone(&base, name);
    }
    rig.create(json!({}));
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--repo",
        "one,two,three",
        "--why",
        "repos",
    ]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let run = base.join("ws/.runs/bot-b");
    let wt = |r: &str| run.join("repos").join(r);
    let before: Vec<String> = ["one", "two", "three"]
        .iter()
        .map(|r| git(&wt(r), &["rev-parse", "HEAD"]))
        .collect();

    // Origin moves on for every repo, from another clone.
    for name in ["one", "two", "three"] {
        let other = base.join(format!("other-{name}"));
        git(
            &base,
            &[
                "clone",
                "-q",
                base.join(format!("{name}.git")).to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        );
        std::fs::write(other.join("NEW.md"), "new\n").unwrap();
        git(&other, &["add", "."]);
        git(&other, &["commit", "-qm", "upstream"]);
        git(&other, &["push", "-q", "origin", "main"]);
    }
    let upstream = git(&base.join("other-one"), &["rev-parse", "HEAD"]);
    // `two` is dirty; `three` has a local commit.
    std::fs::write(wt("two").join("README.md"), "edited\n").unwrap();
    std::fs::write(wt("three").join("LOCAL.md"), "mine\n").unwrap();
    git(&wt("three"), &["add", "."]);
    git(&wt("three"), &["commit", "-qm", "local"]);
    let three_head = git(&wt("three"), &["rev-parse", "HEAD"]);
    let origin_ref = |r: &str| git(&wt(r), &["rev-parse", "refs/remotes/origin/main"]);
    let known: Vec<String> = ["one", "two", "three"]
        .iter()
        .map(|r| origin_ref(r))
        .collect();

    // A new worktree starts synced; the first AGENTS.md says so.
    let agents = std::fs::read_to_string(run.join("AGENTS.md")).unwrap();
    for r in ["one", "two", "three"] {
        assert!(
            agents.contains(&format!("- `repos/{r}`: synced ")),
            "{agents}"
        );
    }
    assert!(agents.contains("run `axe repo sync <repo>`"), "{agents}");

    // The next run starts without fetching: origin has moved on, yet no
    // origin ref and no worktree moves.
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "again"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let runs = rig.runs();
    assert_eq!(runs.len(), 2, "{runs:?}");
    assert_eq!(runs[1]["exit_code"], 0, "{runs:?}");
    for (i, r) in ["one", "two", "three"].iter().enumerate() {
        assert_eq!(origin_ref(r), known[i], "{r} was fetched");
    }
    assert_eq!(git(&wt("one"), &["rev-parse", "HEAD"]), before[0]);
    let starts: Vec<Value> = rig
        .db()
        .prepare("SELECT body FROM bot_events WHERE kind='run_start' ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|b| serde_json::from_str(&b.unwrap()).unwrap())
        .collect();
    assert_eq!(starts.len(), 2);
    assert!(starts[1].get("repos_refresh").is_none(), "{}", starts[1]);

    // `axe repo sync` fetches and fast-forwards a clean worktree, from the
    // run folder in $AXE_WORKTREE, with no server or config.
    let sync = |r: &str| {
        rig.srv
            .cli(&["repo", "sync", r])
            .env("AXE_WORKTREE", &run)
            .env_remove("AXE_SERVER")
            .output()
            .unwrap()
    };
    let out = sync("one");
    assert!(out.status.success(), "{out:?}");
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(said.contains("repos/one: fast-forwarded"), "{said}");
    assert_eq!(git(&wt("one"), &["rev-parse", "HEAD"]), upstream);
    assert_eq!(head_branch(&wt("one")), "axe/bot-b--work");
    assert!(wt("one").join("NEW.md").is_file());
    let out = sync("one");
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("repos/one: up to date"));

    // Dirty: refused, edit kept. Ahead: refused, commit kept. Origin is
    // fetched either way.
    let out = sync("two");
    assert!(!out.status.success(), "{out:?}");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("uncommitted or untracked changes"), "{err}");
    assert_eq!(git(&wt("two"), &["rev-parse", "HEAD"]), before[1]);
    assert_eq!(
        std::fs::read_to_string(wt("two").join("README.md")).unwrap(),
        "edited\n"
    );
    assert!(!wt("two").join("NEW.md").exists());
    assert_ne!(origin_ref("two"), known[1]);
    let out = sync("three");
    assert!(!out.status.success(), "{out:?}");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("1 local commits not on origin/main"), "{err}");
    assert_eq!(git(&wt("three"), &["rev-parse", "HEAD"]), three_head);
    assert!(!wt("three").join("NEW.md").exists());
    // A repo the folder lacks.
    let out = sync("four");
    assert!(!out.status.success(), "{out:?}");

    // The sync time is kept outside the checkout: `one` stays clean.
    assert_eq!(git(&wt("one"), &["status", "--porcelain"]), "");
}

#[test]
fn edit_relabels_a_bot_and_keeps_its_subscriptions() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert_eq!(rig.bot()["labels"], json!(["a"]));
    assert!(rig.bot().get("project").is_none());
    let out = rig.srv.run(&["bot", "subscribe", "b", "--why", "w"]);
    assert!(out.status.success(), "{out:?}");
    let out = rig.srv.run(&[
        "bot",
        "set",
        "b",
        "--label",
        "q",
        "--unlabel",
        "a",
        "--why",
        "move",
    ]);
    assert!(out.status.success(), "{out:?}");
    assert_eq!(rig.bot()["labels"], json!(["q"]));
    let out = rig.srv.run(&["bot", "show", "b"]);
    let shown = String::from_utf8_lossy(&out.stdout);
    assert!(
        shown.contains("labels: q") && !shown.contains("project"),
        "{shown}"
    );
    let out = rig.srv.run(&["bot", "log", "b"]);
    let log = String::from_utf8_lossy(&out.stdout);
    assert!(log.contains("labels"), "{log}");
    let out = rig.srv.run(&["bot", "subscriptions", "b"]);
    let subs = String::from_utf8_lossy(&out.stdout);
    assert!(subs.contains("a\t"), "old subscription kept: {subs}");
    // `bot set --project` is gone.
    let out = rig
        .srv
        .run(&["bot", "set", "b", "--project", "z", "--why", "w"]);
    assert!(!out.status.success(), "{out:?}");
    assert_eq!(rig.bot()["labels"], json!(["q"]));
}

#[test]
fn rename_keeps_the_bot_and_moves_what_names_it() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    assert!(rig.dispatcher(true, "exit0").wait().status.success());
    let session = rig.bot()["session_id"].as_str().unwrap().to_string();
    let srv = &rig.srv;
    let note = rig.out.join("note.md");
    std::fs::write(&note, "attached\n").unwrap();
    srv.ok(&["doc", "set", "bots/b.md", note.to_str().unwrap()]);
    srv.ok(&["doc", "attach", "bots/b.md", "owner:bot:b"]);
    srv.ok(&[
        "bot",
        "schedule",
        "--bot",
        "b",
        "add",
        "digest",
        "--cron",
        "0 9 * * *",
        "--objective",
        "SWEEP",
        "--why",
        "w",
    ]);
    srv.ok(&["bot", "wake", "b", "--in", "1h", "--note", "LATER"]);
    srv.ok(&["bot", "subscribe", "b", "--why", "w"]);
    let add = |title: &str, owner: Option<&str>| {
        let args = vec![
            "task",
            "add",
            "--owner",
            owner.unwrap_or(common::OWNER),
            "--label",
            "a",
            "--title",
            title,
            "--detail",
            "x",
        ];
        let out = srv.ok(&args);
        out.split_whitespace()
            .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
            .unwrap()
            .to_string()
    };
    let watched = add("watched", None);
    srv.ok(&["bot", "watch", &watched, "--bot", "b", "--why", "w"]);
    let owned = add("owned", Some("bot:b"));
    srv.ok(&[
        "task",
        "escalate",
        &owned,
        "--blocked",
        "x",
        "--resolver",
        "owner: y",
        "--resume",
        "z",
        "--class",
        "decision",
    ]);
    srv.ok(&["ask", "rate", &format!("t{owned}.1"), "needed"]);
    let goal = rig.out.join("goal.json");
    std::fs::write(
        &goal,
        r#"{"name":"g","labels":["a"],"intent":"i","bots":["b"]}"#,
    )
    .unwrap();
    srv.ok(&[
        "goal",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        goal.to_str().unwrap(),
    ]);
    srv.ok(&["rule", "add", "--match", "bot=b", "--use", "claude-code"]);
    let before = rig.bot();

    // Refusals: a bot actor without an owner ref, an existing name, the same name.
    let fail = |args: &[&str], actor: Option<&str>| {
        let mut c = srv.cli(args);
        if let Some(a) = actor {
            c.env("AXE_ACTOR", a)
                .env("AXE_TOKEN", common::key_for(&srv.db, a));
        }
        let out = c.output().unwrap();
        assert!(!out.status.success(), "{args:?}: {out:?}");
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    let err = fail(&["bot", "rename", "b", "b2", "--why", "w"], Some("bot:b"));
    assert!(err.contains("--owner-ref"), "{err}");
    let other = rig.out.join("other.json");
    std::fs::write(&other, r#"{"name":"c","labels":["a"],"agent":"fake"}"#).unwrap();
    srv.ok(&["bot", "add", "--file", other.to_str().unwrap()]);
    let err = fail(&["bot", "rename", "b", "c", "--why", "w"], None);
    assert!(err.contains("bot c already exists"), "{err}");
    let err = fail(&["bot", "rename", "b", "b", "--why", "w"], None);
    assert!(err.contains("already has that name"), "{err}");

    let mut c = srv.cli(&[
        "bot",
        "rename",
        "b",
        "b2",
        "--why",
        "clearer",
        "--owner-ref",
        "msg #9",
    ]);
    // The bot itself, citing a real owner message (owner_ref is checked).
    common::owner_message(&srv.db, 9);
    c.env("AXE_TOKEN", common::key_for(&srv.db, "bot:b"))
        .env("AXE_ACTOR", "bot:b");
    let out = c.output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.starts_with(
            // Its own rule (its runtime, written at `bot add`) and the test's.
            "bot b renamed to b2: 1 task owner(s), 2 rule(s), 0 routine(s), 1 attached doc(s) moved"
        ),
        "{stdout}"
    );
    // The owned task's owner moved with an `owner` event, as any owner change.
    let log = srv.ok(&["task", "log", &owned]);
    assert!(log.contains("owner bot:b -> bot:b2"), "{log}");

    // The same bot under the new name; the old name fails clearly.
    let after = srv.get("/api/bots/b2");
    for k in [
        "id",
        "session_id",
        "identity",
        "conduct",
        "notes",
        "next_wake",
        "queued",
        "created_at",
    ] {
        assert_eq!(after[k], before[k], "{k}");
    }
    assert_eq!(after["home"], "b");
    let err = fail(&["bot", "show", "b"], None);
    assert!(
        err.contains("bot b not found: it was renamed to b2"),
        "{err}"
    );
    assert_eq!(srv.ok(&["bot", "show", "b2", "--notes"]), "NOTES-TEXT\n");
    assert!(srv
        .ok(&["bot", "schedule", "--bot", "b2", "list"])
        .starts_with("digest  0 9 * * *"));
    let subs = srv.ok(&["bot", "subscriptions", "b2"]);
    assert!(subs.starts_with("a\twake=escalated"), "{subs}");
    assert!(subs.contains(&format!("#{watched}\twatch")), "{subs}");
    assert_eq!(srv.get(&format!("/api/tasks/{owned}"))["owner"], "bot:b2");
    let asks: Value =
        serde_json::from_str(&srv.ok(&["ask", "list", "--bot", "b2", "--json"])).unwrap();
    assert_eq!(asks[0]["id"], format!("t{owned}.1"));
    assert_eq!(asks[0]["rating"], "needed");
    assert_eq!(srv.get("/api/goals/g")["bots"], json!(["b2"]));
    let rules = srv.ok(&["rule", "list"]);
    assert!(
        rules.contains("bot=b2") && !rules.contains("bot=b "),
        "{rules}"
    );
    let attached = srv.ok(&["doc", "list", "--scope", "owner:bot:b2"]);
    assert!(attached.contains("bots/b.md"), "{attached}");
    let log = srv.ok(&["bot", "log", "b2", "--limit", "5"]);
    assert!(log.contains("bot:b rename"), "{log}");
    assert!(
        log.contains(r#""owner_ref":"msg #9""#) && log.contains(r#""from":"b""#),
        "{log}"
    );

    // The old name stays reserved.
    let again = rig.out.join("again.json");
    std::fs::write(&again, r#"{"name":"b","labels":["a"],"agent":"fake"}"#).unwrap();
    let err = fail(&["bot", "add", "--file", again.to_str().unwrap()], None);
    assert!(err.contains("was once called b"), "{err}");
    let err = fail(&["bot", "rename", "c", "b", "--why", "w"], None);
    assert!(err.contains("was once called b"), "{err}");

    // The schedule and the wake fire for b2, resuming its session in its folder.
    // The test's rule goes (the fake agent has no claude-code); the bot's
    // own rule stays.
    let rules: Value = serde_json::from_str(&srv.ok(&["rule", "list", "--json"])).unwrap();
    let test_rule = rules
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["use"].to_string().contains("claude-code"))
        .unwrap_or_else(|| panic!("{rules}"));
    srv.ok(&["rule", "rm", &test_rule["id"].to_string()]);
    rig.db()
        .execute_batch(
            "UPDATE bot_schedules SET next_at='2020-01-01T00:00:00Z';
             UPDATE bot_wakes SET due_at='2020-01-01T00:00:00Z' WHERE body='LATER';",
        )
        .unwrap();
    wait_for("the scheduled wake", 10, || {
        srv.get("/api/bots/b2/wakes?undelivered=1")
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["actor"] == "schedule:digest")
    });
    assert!(rig.dispatcher(true, "exit0").wait().status.success());
    let runs: Vec<Value> = serde_json::from_value(srv.get("/api/bot-runs?bot=b2")).unwrap();
    let run = runs[0]["id"].to_string();
    let prompt = rig.file(&format!("prompt-{run}"));
    assert!(prompt.contains("[wake by schedule:digest "), "{prompt}");
    assert!(prompt.contains("LATER"), "{prompt}");
    assert_eq!(
        rig.file(&format!("mode-{run}")),
        format!("resume {session}\n")
    );
    assert_eq!(rig.file(&format!("pwd-{run}")), rig.file("pwd-1"));
    let env = rig.file(&format!("env-{run}"));
    assert!(env.lines().any(|l| l == "AXE_BOT=b2"), "{env}");
}

#[test]
fn rename_is_refused_while_the_bot_runs() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("axe.db")).unwrap();
    let human = Actor::new("human");
    bot::create(&mut conn, &human, &new_bot("r"), T0).unwrap();
    let c = claim(&mut conn, "r", T0).unwrap();
    let err = bot::rename(&mut conn, &human, "r", "r2", "w", None).unwrap_err();
    assert!(format!("{err:#}").contains("is running"), "{err:#}");
    finish(&conn, c.run, 0, T0 + 1);
    let (b, moved) = bot::rename(&mut conn, &human, "r", "r2", "w", None).unwrap();
    assert_eq!((b.name.as_str(), b.home()), ("r2", "r"));
    assert_eq!(moved.tasks, 0);
    // Renamed back: the first name keys its folders still.
    let (b, _) = bot::rename(&mut conn, &human, "r2", "r", "w", None).unwrap();
    assert_eq!((b.name.as_str(), b.home()), ("r", "r"));
    assert_eq!(bot::bound_name(&conn, "r2").unwrap().as_deref(), Some("r"));
}

/// Each path under `dir` outside `repos/` with its content (`None` for a
/// folder, the target for a link).
fn files(dir: &Path) -> std::collections::BTreeMap<String, Option<String>> {
    fn walk(root: &Path, dir: &Path, out: &mut std::collections::BTreeMap<String, Option<String>>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p.strip_prefix(root).unwrap().display().to_string();
            if rel == "repos" {
                continue;
            }
            let m = std::fs::symlink_metadata(&p).unwrap();
            if m.file_type().is_symlink() {
                let to = std::fs::read_link(&p).unwrap().display().to_string();
                out.insert(rel, Some(format!("-> {to}")));
            } else if m.is_dir() {
                out.insert(rel, None);
                walk(root, &p, out);
            } else {
                out.insert(rel, Some(std::fs::read_to_string(&p).unwrap()));
            }
        }
    }
    let mut out = Default::default();
    walk(dir, dir, &mut out);
    out
}

#[test]
fn local_bot_workspace_matches_its_run_folder_and_writes_its_system_prompt() {
    let rig = Rig::new(1);
    let base = rig._dir.path().canonicalize().unwrap();
    for name in ["one", "two"] {
        canonical_clone(&base, name);
    }
    let src = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(src.path().join("scripts")).unwrap();
    std::fs::write(
        src.path().join("SKILL.md"),
        "---\nname: chase\ndescription: Chase issues\n---\nbody\n",
    )
    .unwrap();
    std::fs::write(src.path().join("scripts/chase.sh"), "#!/bin/sh\n").unwrap();
    rig.srv
        .ok(&["doc", "set", "skills/chase", src.path().to_str().unwrap()]);
    rig.srv
        .ok(&["doc", "attach", "skills/chase", "owner:bot:b"]);
    let doc = src.path().join("plan.md");
    std::fs::write(&doc, "# Plan\nbody\n").unwrap();
    rig.srv
        .ok(&["doc", "set", "notes/plan.md", doc.to_str().unwrap()]);
    rig.srv.ok(&["doc", "attach", "notes/plan.md", "label:a"]);
    rig.create(json!({}));
    rig.srv
        .ok(&["bot", "set", "b", "--repo", "one,two", "--why", "repos"]);
    let out = rig.dispatcher(true, "exit0").wait();
    assert!(out.status.success(), "{out:?}");
    let run = base.join("ws/.runs/bot-b");
    let mut ran = files(&run);
    // The run's own temp folder is the node's, not the layout's.
    assert!(ran.remove(".tmp").is_some());
    // The run's worktrees hold the bot's branch; free it for the local copy.
    for repo in ["one", "two"] {
        let out = std::process::Command::new("git")
            .current_dir(base.join("ws").join(repo))
            .args(["worktree", "remove", "--force"])
            .arg(run.join("repos").join(repo))
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    let dir = base.join("local");
    let out = rig
        .srv
        .cli(&["workspace", "b", "--dir", dir.to_str().unwrap()])
        .env("AXE_CONFIG", &rig.srv.config)
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    for repo in ["one", "two"] {
        assert_eq!(
            head_branch(&dir.join("repos").join(repo)),
            "axe/bot-b--work"
        );
    }
    // The bot's system prompt as its run got it, but whole: a local
    // workspace is for reference and renders every feature on.
    let local_system = std::fs::read_to_string(dir.join(".axe/system.md")).unwrap();
    let ran_system = rig.file("system-1");
    let tail = |s: &str| s.split_once("\n# Identity").unwrap().1.to_string();
    assert_eq!(tail(&local_system), tail(&ran_system));
    assert!(
        local_system.contains("## Talking to the owner (Telegram)\n")
            && local_system.contains("- Portal links: on\n"),
        "{local_system}"
    );
    let mut local = files(&dir);
    for p in [
        ".axe",
        ".axe/system.md",
        ".axe/manifest.json",
        "docs/store",
        "docs/store/notes",
    ] {
        assert!(local.remove(p).is_some(), "{p}");
    }
    assert_eq!(
        local.remove("docs/store/notes/plan.md").unwrap().unwrap(),
        "# Plan\nbody\n"
    );
    // The same layout; only the generated headers and the docs held in full
    // differ.
    let agents = local.remove("AGENTS.md").unwrap().unwrap();
    let docs = local.remove("docs/index.md").unwrap().unwrap();
    let ran_agents = ran.remove("AGENTS.md").unwrap().unwrap();
    let ran_docs = ran.remove("docs/index.md").unwrap().unwrap();
    assert_eq!(local, ran);
    let body = |s: &str| s.split_once("\n\n- Repos:").unwrap().1.to_string();
    assert_eq!(body(&agents), body(&ran_agents));
    assert!(agents.starts_with("# Bot b: local workspace\n"), "{agents}");
    assert!(agents.contains("`.axe/system.md`"), "{agents}");
    assert!(agents.contains("not as the bot"), "{agents}");
    let (head, attached) = docs.split_once("\n## Attached\n").unwrap();
    assert_eq!(
        head.split_once("\n\n")
            .unwrap()
            .1
            .split_once('\n')
            .unwrap()
            .1,
        ran_docs
            .split_once("\n\n")
            .unwrap()
            .1
            .split_once('\n')
            .unwrap()
            .1
    );
    assert!(
        attached.contains("- doc [`notes/plan.md`](store/notes/plan.md) (label:a): Plan\n"),
        "{attached}"
    );
}

#[test]
fn bot_retro_is_set_shown_validated_and_logged_and_a_bot_needs_an_owner_ref() {
    let rig = Rig::new(1);
    rig.create(json!({}));
    // Defaults until set: on, every 7 days from Monday 01:00Z, 5 asks.
    assert_eq!(
        rig.bot()["retro"],
        json!({"on": true, "every": "7d", "at": "mon 01:00", "size": 5})
    );
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("\nretro: on, every 7d from mon 01:00Z, 5 asks, next "),
        "{show}"
    );
    // The owner (human) sets it without an owner reference.
    rig.srv.ok(&[
        "bot",
        "set",
        "b",
        "--retro-every",
        "2w",
        "--retro-at",
        "Wed 9:30",
        "--retro-size",
        "25",
        "--why",
        "fewer asks",
    ]);
    assert_eq!(
        rig.bot()["retro"],
        json!({"on": true, "every": "14d", "at": "wed 09:30", "size": 25})
    );
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("\nretro: on, every 14d from wed 09:30Z, 25 asks, next "),
        "{show}"
    );
    // Bad values are refused and change nothing.
    for bad in [
        &["--retro-every", "29d"][..],
        &["--retro-every", "12h"],
        &["--retro-at", "someday 01:00"],
        &["--retro-size", "0"],
        &["--retro-size", "1001"],
        &["--retro", "maybe"],
    ] {
        let mut args = vec!["bot", "set", "b"];
        args.extend_from_slice(bad);
        args.extend_from_slice(&["--why", "bad"]);
        let out = rig.srv.run(&args);
        assert!(!out.status.success(), "{bad:?}");
    }
    assert_eq!(rig.bot()["retro"]["every"], "14d");
    // A bot changing a retro (its own included) needs the owner's message.
    let as_bot = |extra: &[&str]| {
        let mut args = vec!["bot", "set", "b", "--retro", "off", "--why", "owner asked"];
        args.extend_from_slice(extra);
        rig.srv
            .cli(&args)
            .env("AXE_TOKEN", common::key_for(&rig.srv.db, "bot:b"))
            .env("AXE_ACTOR", "bot:b")
            .output()
            .unwrap()
    };
    let out = as_bot(&[]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("needs --owner-ref"), "{err}");
    assert_eq!(rig.bot()["retro"]["on"], true);
    common::owner_message(&rig.srv.db, 873);
    let out = as_bot(&["--owner-ref", "msg #873"]);
    assert!(out.status.success(), "{out:?}");
    assert_eq!(rig.bot()["retro"]["on"], false);
    let show = rig.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("\nretro: off (every 14d from wed 09:30Z, 25 asks)\n"),
        "{show}"
    );
    // Other edits by a bot need no owner reference.
    let out = rig
        .srv
        .cli(&["bot", "set", "b", "--nudge-after", "20m", "--why", "slow"])
        .env("AXE_TOKEN", common::key_for(&rig.srv.db, "bot:b"))
        .env("AXE_ACTOR", "bot:b")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    // Each change is a retro diff event with the reason; a bot's names the
    // owner's message. An unchanged value records nothing.
    rig.srv
        .ok(&["bot", "set", "b", "--retro-size", "25", "--why", "same"]);
    let log = rig.srv.ok(&["bot", "log", "b"]);
    let retro: Vec<&str> = log.lines().filter(|l| l.contains(" retro: ")).collect();
    assert_eq!(retro.len(), 2, "{log}");
    assert!(
        retro[0].contains("human") && retro[0].contains("why: fewer asks"),
        "{log}"
    );
    assert!(
        log.contains("on, every 7d from mon 01:00Z, 5 asks, next "),
        "{log}"
    );
    assert!(
        retro[1].contains("bot:b") && retro[1].contains("why: owner asked"),
        "{log}"
    );
    assert!(log.contains("owner_ref: msg #873"), "{log}");
    assert!(
        log.contains("-> off (every 14d from wed 09:30Z, 25 asks)"),
        "{log}"
    );
}

#[test]
fn owner_message_wakes_list_the_open_cards() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    bot::create(&mut conn, &human, &new_bot("b"), T0).unwrap();
    let out = |id: i64, text: &str, flags: Value| NewMessage {
        direction: "out".into(),
        flags,
        ..message(id, "text", text)
    };
    // No open card: an owner-message wake lists none.
    record_msg(&mut conn, "b", &message(1, "text", "hi"), T0).unwrap();
    let c = claim(&mut conn, "b", T0 + 10).unwrap();
    assert!(c.open_cards.is_empty());
    assert!(!bot::render_prompt(&c, true).contains("open cards"));
    finish(&conn, c.run, 0, T0 + 11);
    let (card, _) = record_msg(
        &mut conn,
        "b",
        &out(
            2,
            "Deploy now?\nDetails",
            json!({"buttons":[[["Yes","yes"]]]}),
        ),
        T0 + 20,
    )
    .unwrap();
    record_msg(
        &mut conn,
        "b",
        &out(
            3,
            "Closed one",
            json!({"buttons":[[["Yes","yes"]]],"answered":"yes"}),
        ),
        T0 + 21,
    )
    .unwrap();
    record_msg(&mut conn, "b", &out(4, "plain reply", json!({})), T0 + 22).unwrap();
    // A scheduled wake alone lists none.
    bot::add_wake(&mut conn, &human, "b", T0 + 30, "check CI", None, T0 + 30).unwrap();
    let c = claim(&mut conn, "b", T0 + 30).unwrap();
    assert!(c.open_cards.is_empty());
    finish(&conn, c.run, 0, T0 + 31);
    // An owner message lists the one open card, with its id and sent time.
    record_msg(&mut conn, "b", &message(5, "text", "yes deploy"), T0 + 40).unwrap();
    let c = claim(&mut conn, "b", T0 + 50).unwrap();
    assert_eq!(
        c.open_cards,
        vec![bot::OpenCard {
            id: card,
            text: "Deploy now?".into(),
            at: bot::ts(T0 + 20),
        }]
    );
    let prompt = bot::render_prompt(&c, true);
    assert!(prompt.contains("Your open cards"), "{prompt}");
    assert!(
        prompt.contains(&format!("\n- #{card} sent {} ", &bot::ts(T0 + 20)[..10]))
            && prompt.contains(": Deploy now?"),
        "{prompt}"
    );
    // So does an owner message delivered by a hook during the run.
    record_msg(&mut conn, "b", &message(6, "text", "and the docs"), T0 + 60).unwrap();
    let inbox = bot::inbox(
        &mut conn,
        &human,
        "b",
        Some(c.run),
        true,
        Some("stop"),
        Some(false),
        T0 + 100,
    )
    .unwrap();
    assert_eq!(inbox.open_cards.len(), 1);
    let hook = bot::hook_output("stop", "Stop", &inbox).unwrap();
    assert!(
        hook.contains("Your open cards") && hook.contains(&format!("#{card} sent")),
        "{hook}"
    );
}

/// `bot::record_message` as the verified owner.
fn record_msg(
    conn: &mut rusqlite::Connection,
    name: &str,
    m: &NewMessage,
    now: i64,
) -> anyhow::Result<(i64, Option<i64>)> {
    bot::record_message(conn, &Actor::new("owner"), name, m, now)
}

fn record_msg_ms(
    conn: &mut rusqlite::Connection,
    name: &str,
    m: &NewMessage,
    now_ms: i64,
) -> anyhow::Result<(i64, Option<i64>)> {
    bot::record_message_ms(conn, &Actor::new("owner"), name, m, now_ms)
}

/// `axe bot archive` (task 3032): kills the live run, cancels queued wakes,
/// pauses the bot and its enabled schedules, refuses resume and new wakes,
/// and hides it from `bot list` (a bot with services is refused: see
/// `bot_owned_work.rs`).
/// `unarchive` turns back on only what archive turned off and drops the
/// wakes queued while archived; an owner-paused bot stays paused.
#[test]
fn archive_turns_everything_off_and_unarchive_only_what_it_turned_off() {
    let rig = Rig::new(1);
    std::fs::write(rig.out.join("hold"), "").unwrap();
    rig.create(json!({}));
    let sched = |args: &[&str]| {
        let mut a = vec!["bot", "schedule", "--bot", "b"];
        a.extend_from_slice(args);
        rig.srv.ok(&a)
    };
    for name in ["on", "off"] {
        sched(&[
            "add",
            name,
            "--cron",
            "0 9 * * *",
            "--objective",
            "x",
            "--why",
            "t",
        ]);
    }
    sched(&["pause", "off", "--why", "t"]);
    let enabled = |table: &str| -> Vec<(String, bool)> {
        rig.db()
            .prepare(&format!("SELECT name, enabled FROM {table} ORDER BY name"))
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    let on_off = |on: bool, off: bool| vec![("off".to_string(), off), ("on".to_string(), on)];

    let _d = rig.dispatcher(false, "wait");
    wait_for("live run", 20, || {
        rig.runs().first().is_some_and(|r| r["live"] == true)
    });
    rig.srv
        .ok(&["bot", "wake", "b", "--now", "--note", "queued during run"]);
    let out = rig.srv.ok(&["bot", "archive", "b"]);
    for line in [
        "bot b: archived",
        "state       active -> paused",
        "live run    1 killed",
        "wakes       1 cancelled",
        "schedules   paused: on",
    ] {
        assert!(out.contains(line), "{line}: {out}");
    }
    wait_for("run 1 killed", 20, || rig.runs()[0]["live"] == false);
    let b = rig.bot();
    assert_eq!(
        (&b["state"], &b["archived"]),
        (&json!("paused"), &json!(true))
    );
    assert!(b["archived_at"].is_string(), "{b}");
    assert_eq!(enabled("bot_schedules"), on_off(false, false));
    // A killed run's prompt wake does not come back as a run; nothing runs.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(rig.runs().len(), 1, "an archived bot does not run");

    // Refused while archived: archive again, resume, a wake.
    for args in [
        &["bot", "archive", "b"][..],
        &["bot", "resume", "b"],
        &["bot", "wake", "b", "--now", "--note", "x"],
    ] {
        let out = rig.srv.run(args);
        assert!(!out.status.success(), "{args:?}");
        assert!(
            String::from_utf8_lossy(&out.stderr).contains("archived"),
            "{out:?}"
        );
    }

    // Hidden from `bot list` unless --all; the JSON carries `archived`.
    let out = rig.srv.cli(&["bot", "list"]).output().unwrap();
    let (stdout, stderr) = (
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    assert!(!stdout.contains("\nb "), "{stdout}");
    assert!(stderr.contains("1 archived (--all shows them)"), "{stderr}");
    assert!(rig.srv.ok(&["bot", "list", "--all"]).contains("archived"));
    let all: Vec<Value> =
        serde_json::from_str(&rig.srv.ok(&["bot", "list", "--all", "--json"])).unwrap();
    assert_eq!(all[0]["archived"], true);
    let shown: Vec<Value> = serde_json::from_str(&rig.srv.ok(&["bot", "list", "--json"])).unwrap();
    assert!(shown.is_empty());

    // A wake queued while archived (here straight in the db, as a
    // subscription would) is dropped on unarchive, not run.
    bot::add_wake(
        &mut rig.db(),
        &Actor::new("dispatcher"),
        "b",
        remote::epoch(),
        "backlog",
        None,
        remote::epoch(),
    )
    .unwrap();
    let out = rig.srv.ok(&["bot", "unarchive", "b"]);
    for line in [
        "bot b: unarchived",
        "state       active",
        "wakes       ",
        "schedules   resumed: on",
    ] {
        assert!(out.contains(line), "{line}: {out}");
    }
    let b = rig.bot();
    assert_eq!(
        (&b["state"], &b["archived"]),
        (&json!("active"), &json!(false))
    );
    assert_eq!(enabled("bot_schedules"), on_off(true, false));
    assert!(
        rig.wakes().iter().all(|w| w["run_id"].is_number()),
        "{:?}",
        rig.wakes()
    );
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(rig.runs().len(), 1, "no backlog run after unarchive");
    assert!(!rig.srv.run(&["bot", "unarchive", "b"]).status.success());

    // An owner-paused bot is archived and unarchived still paused.
    rig.srv.ok(&["bot", "pause", "b"]);
    assert!(rig
        .srv
        .ok(&["bot", "archive", "b"])
        .contains("state       paused -> paused"));
    rig.srv.ok(&["bot", "unarchive", "b"]);
    assert_eq!(rig.bot()["state"], "paused");
    let kinds: Vec<Value> = serde_json::from_value(rig.srv.get("/api/bots/b/events")).unwrap();
    let kinds: Vec<&str> = kinds.iter().filter_map(|e| e["kind"].as_str()).collect();
    assert!(
        kinds.contains(&"archive") && kinds.contains(&"unarchive"),
        "{kinds:?}"
    );
}

/// The prompt's node lines (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §4.3): none for
/// a bot on one node (its prompt is as before); the execution node and the
/// secret names there for a bot allowed on several; a switch notice naming
/// the node it left.
#[test]
fn node_lines_name_the_node_its_secrets_and_a_switch() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut conn, &Actor::new("human"), &new_bot("b"), T0).unwrap();
    bot::add_wake(&mut conn, &Actor::new("human"), "b", T0, "go", None, T0).unwrap();
    let mut c = claim(&mut conn, "b", T0 + 10).unwrap();
    let secrets = ["api_key".to_string(), "token".to_string()];
    c.bot.allowed_nodes = vec!["node:mac".into()];
    assert_eq!(bot::node_lines(&c, "node:mac", &secrets), None);
    c.bot.allowed_nodes = vec!["node:mac".into(), "node:vm".into()];
    let lines = bot::node_lines(&c, "node:mac", &secrets).unwrap();
    assert_eq!(
        lines,
        "Execution node: mac ($AXE_NODE). Secrets here ($AXE_SECRETS_DIR): api_key, token."
    );
    c.prev_node = Some("node:vm".into());
    let lines = bot::node_lines(&c, "node:mac", &[]).unwrap();
    assert!(
        lines.starts_with(
            "Node switch: this context's last run was on node vm; this run is on mac."
        ),
        "{lines}"
    );
    assert!(lines.contains("secrets from vm are not here"), "{lines}");
    assert!(
        lines.ends_with("Secrets here ($AXE_SECRETS_DIR): none."),
        "{lines}"
    );
}
