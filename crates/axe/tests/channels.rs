//! API-managed Telegram channels against a stub Bot API (store doc
//! harvis/docs/decisions/axe-channels-and-cloud-login.md, section 3.4):
//! connect, owner pairing, disable/enable, token rotation and removal with
//! no restart; wrong, expired and foreign pairings; `getUpdates` 409 and
//! webhooks; a lost server key; the
//! server's own node alerts (silent, below `min_protocol`, failed
//! self-upgrade, back) and `axe_node_state`. No
//! token may show in an API response, the CLI, the audit events or the server log.
mod common;

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axe::version::{MIN_NODE_PROTOCOL, PROTOCOL};
use common::{Server, TOKEN};
use serde_json::{json, Value};

const COS: &str = "123456:SECRET-cos-token";
const COS2: &str = "123456:SECRET-cos-rotated";
const AUX: &str = "654321:SECRET-aux-token";
const OTHER: &str = "777777:SECRET-other-token";
const TOKENS: [&str; 4] = [COS, COS2, AUX, OTHER];
const OWNER: i64 = 111;
const STRANGER: i64 = 222;
const GROUP: i64 = -500;

#[derive(Default)]
struct StubState {
    /// token -> (bot user id, username): `getMe`; any other token is a 401.
    bots: HashMap<String, (i64, String)>,
    /// token -> webhook URL.
    webhooks: HashMap<String, String>,
    /// tokens whose `getUpdates` answers 409.
    conflict: HashSet<String>,
    /// (token, update) queued.
    updates: Vec<(String, Value)>,
    /// (token, method, params).
    calls: Vec<(String, String, Value)>,
    next_message: i64,
}

struct Stub {
    url: String,
    state: Arc<Mutex<StubState>>,
}

impl Stub {
    fn start() -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let mut st = StubState {
            next_message: 1000,
            ..Default::default()
        };
        st.bots.insert(COS.into(), (999, "cos_bot".into()));
        st.bots.insert(COS2.into(), (999, "cos_bot".into()));
        st.bots.insert(AUX.into(), (998, "aux_bot".into()));
        st.bots.insert(OTHER.into(), (997, "other_bot".into()));
        let state = Arc::new(Mutex::new(st));
        let st = Arc::clone(&state);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let st = Arc::clone(&st);
                std::thread::spawn(move || {
                    let _ = serve(&st, stream);
                });
            }
        });
        Stub { url, state }
    }

    fn push(&self, token: &str, u: Value) {
        self.state.lock().unwrap().updates.push((token.into(), u));
    }

    fn calls(&self, token: &str, method: &str) -> Vec<Value> {
        self.state
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|(t, m, _)| t == token && m == method)
            .map(|(_, _, p)| p.clone())
            .collect()
    }

    /// Texts sent by `token`'s bot to `chat`.
    fn sent(&self, token: &str, chat: i64) -> Vec<String> {
        self.calls(token, "sendMessage")
            .iter()
            .filter(|p| p["chat_id"] == chat)
            .map(|p| p["text"].as_str().unwrap_or("").to_string())
            .collect()
    }

    fn polls(&self, token: &str) -> usize {
        self.calls(token, "getUpdates").len()
    }

    /// Waits until `token`'s poller confirmed `update` (asked past it).
    fn wait_confirmed(&self, token: &str, update: i64) {
        wait_for(&format!("{token:.6} confirms {update}"), 20, || {
            self.calls(token, "getUpdates")
                .iter()
                .any(|p| p["offset"].as_i64().is_some_and(|o| o > update))
        });
    }
}

fn serve(st: &Mutex<StubState>, stream: TcpStream) -> std::io::Result<()> {
    let mut r = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    r.read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or("").to_string();
    let mut len = 0usize;
    loop {
        let mut h = String::new();
        r.read_line(&mut h)?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body)?;
    let (token, method) = path
        .strip_prefix("/bot")
        .and_then(|p| p.rsplit_once('/'))
        .map(|(t, m)| (t.to_string(), m.to_string()))
        .unwrap_or_default();
    let params: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let (status, out) = api(st, &token, &method, params);
    let out = out.to_string();
    let mut w = stream;
    write!(
        w,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
        out.len()
    )?;
    w.flush()
}

fn api(st: &Mutex<StubState>, token: &str, method: &str, params: Value) -> (u16, Value) {
    let fail = |code: u16, d: &str| {
        (
            code,
            json!({"ok": false, "error_code": code, "description": d}),
        )
    };
    {
        let mut s = st.lock().unwrap();
        s.calls.push((token.into(), method.into(), params.clone()));
        if !s.bots.contains_key(token) {
            return fail(401, "Unauthorized");
        }
    }
    let ok = |v: Value| (200, json!({"ok": true, "result": v}));
    match method {
        "getMe" => {
            let s = st.lock().unwrap();
            let (id, user) = s.bots[token].clone();
            ok(
                json!({"id": id, "is_bot": true, "first_name": "B", "username": user, "can_join_groups": false}),
            )
        }
        "getWebhookInfo" => {
            let s = st.lock().unwrap();
            let url = s.webhooks.get(token).cloned().unwrap_or_default();
            ok(json!({"url": url, "pending_update_count": 0}))
        }
        "deleteWebhook" => {
            st.lock().unwrap().webhooks.remove(token);
            ok(json!(true))
        }
        "getUpdates" => {
            if st.lock().unwrap().conflict.contains(token) {
                return fail(
                    409,
                    "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
                );
            }
            let end = Instant::now() + Duration::from_millis(300);
            loop {
                let mut s = st.lock().unwrap();
                let offset = params["offset"].as_i64();
                if let Some(o) = offset {
                    s.updates
                        .retain(|(t, u)| t != token || u["update_id"].as_i64().unwrap() >= o);
                }
                let ready: Vec<Value> = s
                    .updates
                    .iter()
                    .filter(|(t, _)| t == token)
                    .map(|(_, u)| u.clone())
                    .collect();
                if !ready.is_empty() || Instant::now() >= end {
                    return ok(json!(ready));
                }
                drop(s);
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        "sendMessage" => {
            let mut s = st.lock().unwrap();
            s.next_message += 1;
            let id = s.next_message;
            let me = s.bots[token].0;
            ok(json!({"message_id": id, "date": 0,
                "chat": {"id": params["chat_id"], "type": "private"},
                "from": {"id": me, "is_bot": true, "first_name": "B"},
                "text": params["text"]}))
        }
        _ => ok(json!(true)),
    }
}

fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn user(id: i64) -> Value {
    json!({"id": id, "is_bot": false, "first_name": "U", "username": format!("u{id}")})
}

fn text_msg(update: i64, from: i64, chat: i64, text: &str) -> Value {
    json!({"update_id": update, "message": {
        "message_id": update + 10, "date": 0, "from": user(from),
        "chat": {"id": chat, "type": if chat > 0 { "private" } else { "group" }},
        "text": text}})
}

/// A server with the stub's URL in `AXE_TELEGRAM_API_BASE`, every output
/// checked for tokens.
struct Rig {
    dir: tempfile::TempDir,
    stub: Stub,
    srv: Option<Server>,
    cfg: PathBuf,
    /// Everything the CLI printed and the API returned, for the token check.
    seen: Mutex<String>,
    /// More server environment.
    env: Vec<(String, String)>,
}

impl Rig {
    fn new() -> Rig {
        Rig::with("", &[])
    }

    /// A rig whose config ends with `extra` and whose server gets `env`.
    fn with(extra: &str, env: &[(&str, &str)]) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("config.toml");
        std::fs::write(&cfg, base_config(dir.path()) + extra).unwrap();
        let mut rig = Rig {
            dir,
            stub: Stub::start(),
            srv: None,
            cfg,
            seen: Mutex::new(String::new()),
            env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        };
        rig.start();
        rig
    }

    fn start(&mut self) {
        let mut env = vec![("AXE_TELEGRAM_API_BASE", self.stub.url.as_str())];
        env.extend(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        self.srv = Some(Server::start_with(
            self.dir.path(),
            &self.cfg,
            Some(TOKEN),
            &[],
            &env,
        ));
    }

    /// Stops the server and returns its log (stderr), checked for tokens.
    fn stop(&mut self) -> String {
        let mut srv = self.srv.take().unwrap();
        let _ = srv.child.kill();
        let _ = srv.child.wait();
        let mut log = String::new();
        srv.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut log)
            .unwrap();
        no_token(&log, "server log");
        log
    }

    fn srv(&self) -> &Server {
        self.srv.as_ref().unwrap()
    }

    fn db(&self) -> rusqlite::Connection {
        axe::db::open(&self.srv().db).unwrap()
    }

    fn add_bot(&self, name: &str) {
        let f = self.dir.path().join(format!("bot-{name}.json"));
        std::fs::write(&f, json!({"name": name, "labels": ["p"]}).to_string()).unwrap();
        self.srv()
            .ok(&["bot", "add", "--file", f.to_str().unwrap()]);
        self.srv()
            .ok(&["bot", "set", name, "--retro", "off", "--why", "test"]);
        self.srv().ok(&["bot", "pause", name]);
    }

    fn token_file(&self, token: &str) -> PathBuf {
        let f = self
            .dir
            .path()
            .join(format!("tok-{}", &token[token.len() - 6..]));
        std::fs::write(&f, format!("{token}\n")).unwrap();
        f
    }

    /// `axe bot channel telegram ARGS`: (success, stdout + stderr).
    fn ch(&self, args: &[&str]) -> (bool, String) {
        let mut a = vec!["bot", "channel", "telegram"];
        a.extend_from_slice(args);
        let out = self.srv().run(&a);
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        no_token(&text, &format!("{args:?}"));
        self.seen.lock().unwrap().push_str(&text);
        (out.status.success(), text)
    }

    fn ch_ok(&self, args: &[&str]) -> String {
        let (ok, out) = self.ch(args);
        assert!(ok, "{args:?}: {out}");
        out
    }

    fn get(&self, path: &str) -> Value {
        let v = self.srv().get(path);
        no_token(&v.to_string(), path);
        v
    }

    /// Bot `bot`'s channel as the API shows it.
    fn channel(&self, bot: &str) -> Option<Value> {
        self.get(&format!("/api/bots/{bot}/channels"))["channels"]
            .as_array()
            .and_then(|a| a.first().cloned())
    }

    fn wait_state(&self, bot: &str, state: &str) -> Value {
        let mut last = Value::Null;
        wait_for(&format!("{bot} {state}"), 20, || {
            last = self.channel(bot).unwrap_or(Value::Null);
            last["state"] == state
        });
        last
    }

    fn inbound(&self, bot: &str) -> Vec<String> {
        self.db()
            .prepare(
                "SELECT m.text FROM bot_messages m JOIN bots b ON b.id=m.bot_id
                 WHERE b.name=?1 AND m.direction='in' ORDER BY m.id",
            )
            .unwrap()
            .query_map([bot], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn events(&self) -> Vec<(String, String)> {
        self.db()
            .prepare("SELECT kind, detail FROM channel_events ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }
}

/// Step `id` of `GET /api/setup` (progressive setup, task 2996).
fn setup_step(rig: &Rig, id: &str) -> Value {
    rig.srv().get("/api/setup")["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id)
        .cloned()
        .unwrap()
}

fn base_config(dir: &Path) -> String {
    format!(
        "workspace_root = \"{}\"\nlog_dir = \"{}\"\n",
        dir.join("ws").display(),
        dir.join("logs").display()
    )
}

fn no_token(text: &str, what: &str) {
    for t in TOKENS {
        let secret = t.split_once(':').unwrap().1;
        assert!(!text.contains(secret), "{what} shows a token: {text}");
    }
}

/// The code in a `pair: open https://t.me/<user>?start=<code>` line.
fn pair_code(out: &str, user: &str) -> String {
    let marker = format!("https://t.me/{user}?start=");
    let start = out
        .find(&marker)
        .unwrap_or_else(|| panic!("no pair url: {out}"))
        + marker.len();
    let code: String = out[start..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    assert_eq!(code.len(), 22, "{out}");
    code
}

/// Waits a little and asserts nothing new went to `chat` from `token`.
fn quiet(stub: &Stub, token: &str, chat: i64, before: usize) {
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(
        stub.sent(token, chat).len(),
        before,
        "{:?}",
        stub.sent(token, chat)
    );
}

#[test]
fn connect_pair_disable_enable_rotate_delete_without_restart() {
    let mut rig = Rig::new();
    rig.add_bot("cos");
    assert!(rig.channel("cos").is_none());

    // Connect: pairing, with a one-use link; the poller runs.
    let out = rig.ch_ok(&[
        "connect",
        "cos",
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    assert!(out.contains("pairing"), "{out}");
    let code = pair_code(&out, "cos_bot");
    let c = rig.wait_state("cos", "pairing");
    // Progressive setup (task 2996): pairing is still to do.
    let ch = setup_step(&rig, "channel");
    assert_eq!(ch["state"], "todo", "{ch}");
    assert!(ch["detail"].as_str().unwrap().contains("/start"), "{ch}");
    assert_eq!(c["username"], "cos_bot");
    assert_eq!(c["external_id"], "999");
    assert_eq!(c["owner_paired"], false);
    wait_for("cos polls", 10, || rig.stub.polls(COS) > 0);

    // In pairing: a wrong code, a plain message and a group /start get
    // no reply and store nothing.
    rig.stub.push(
        COS,
        text_msg(1, OWNER, OWNER, "/start AAAAAAAAAAAAAAAAAAAAAA"),
    );
    rig.stub
        .push(COS, text_msg(2, OWNER, OWNER, "hello before pairing"));
    rig.stub
        .push(COS, text_msg(3, OWNER, GROUP, &format!("/start {code}")));
    rig.stub.wait_confirmed(COS, 3);
    quiet(&rig.stub, COS, OWNER, 0);
    assert!(rig.stub.sent(COS, GROUP).is_empty());
    assert!(rig.inbound("cos").is_empty());
    assert_eq!(rig.channel("cos").unwrap()["state"], "pairing");

    // The owner opens the link: active, owner set, private chat allowlisted.
    rig.stub
        .push(COS, text_msg(4, OWNER, OWNER, &format!("/start {code}")));
    wait_for("connected reply", 10, || {
        !rig.stub.sent(COS, OWNER).is_empty()
    });
    assert_eq!(rig.stub.sent(COS, OWNER), vec!["Connected to axe bot cos."]);
    let c = rig.wait_state("cos", "active");
    assert_eq!(c["chats"], json!([OWNER]));
    assert_eq!(c["owner_paired"], true);
    let owners = rig.get("/api/owner/identities");
    assert_eq!(
        owners["identities"][0]["external_user_id"],
        OWNER.to_string()
    );
    let status = rig.ch_ok(&["status"]);
    assert!(
        status.contains(&format!("owner: telegram user {OWNER}")),
        "{status}"
    );
    assert!(status.contains("cos: telegram @cos_bot active"), "{status}");

    // The code is single use.
    rig.stub
        .push(COS, text_msg(5, OWNER, OWNER, &format!("/start {code}")));
    rig.stub.push(COS, text_msg(6, OWNER, OWNER, "hello"));
    wait_for("hello stored", 10, || {
        rig.inbound("cos").contains(&"hello".to_string())
    });
    assert_eq!(rig.stub.sent(COS, OWNER).len(), 1);
    rig.srv().ok(&[
        "tg",
        "--bot",
        "cos",
        "send",
        "--chat",
        &OWNER.to_string(),
        "hi back",
    ]);
    assert!(rig.stub.sent(COS, OWNER).contains(&"hi back".to_string()));

    // Disable: the poller stops, sends are refused; enable resumes and the
    // update sent meanwhile arrives.
    rig.ch_ok(&["set", "cos", "--disable"]);
    rig.wait_state("cos", "disabled");
    std::thread::sleep(Duration::from_millis(800));
    let polls = rig.stub.polls(COS);
    rig.stub
        .push(COS, text_msg(7, OWNER, OWNER, "while disabled"));
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(
        rig.stub.polls(COS),
        polls,
        "a disabled channel does not poll"
    );
    assert!(!rig.inbound("cos").contains(&"while disabled".to_string()));
    let out = rig.srv().run(&[
        "tg",
        "--bot",
        "cos",
        "send",
        "--chat",
        &OWNER.to_string(),
        "x",
    ]);
    assert!(!out.status.success());
    rig.ch_ok(&["set", "cos", "--enable"]);
    rig.wait_state("cos", "active");
    wait_for("update after enable", 10, || {
        rig.inbound("cos").contains(&"while disabled".to_string())
    });

    // Options and the ops flag restart only this poller.
    let out = rig.ch_ok(&["set", "cos", "--ops", "--thinking-activity", "on"]);
    assert!(
        out.contains("ops bot") && out.contains("thinking_activity on"),
        "{out}"
    );

    // Rotate to a token of a different Telegram bot: refused without --new-bot.
    let (ok, out) = rig.ch(&[
        "rotate",
        "cos",
        "--token-file",
        rig.token_file(OTHER).to_str().unwrap(),
    ]);
    assert!(!ok && out.contains("different Telegram bot"), "{out}");
    // Same bot, new token: the old token stops polling, the new one starts.
    rig.ch_ok(&[
        "rotate",
        "cos",
        "--token-file",
        rig.token_file(COS2).to_str().unwrap(),
    ]);
    wait_for("rotated token polls", 10, || rig.stub.polls(COS2) > 0);
    std::thread::sleep(Duration::from_millis(800));
    let old = rig.stub.polls(COS);
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(rig.stub.polls(COS), old, "the old token no longer polls");
    let c = rig.wait_state("cos", "active");
    assert_eq!(c["chats"], json!([OWNER]));
    rig.stub
        .push(COS2, text_msg(8, OWNER, OWNER, "after rotate"));
    wait_for("after rotate stored", 10, || {
        rig.inbound("cos").contains(&"after rotate".to_string())
    });

    // Delete: the poller stops; history stays.
    rig.ch_ok(&["rm", "cos"]);
    assert!(rig.channel("cos").is_none());
    std::thread::sleep(Duration::from_millis(800));
    let polls = rig.stub.polls(COS2);
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(rig.stub.polls(COS2), polls);
    assert!(rig.inbound("cos").contains(&"hello".to_string()));
    let (ok, _) = rig.ch(&["status", "cos"]);
    assert!(ok);

    // Each step was audited, and no token is in the audit log.
    let kinds: Vec<String> = rig.events().into_iter().map(|e| e.0).collect();
    for k in [
        "connect", "pair", "disable", "enable", "set", "rotate", "delete",
    ] {
        assert!(kinds.contains(&k.to_string()), "{k} in {kinds:?}");
    }
    no_token(&format!("{:?}", rig.events()), "channel_events");
    // The token is sealed at rest. (Deleted now; the rotate re-sealed it.)
    let log = rig.stop();
    assert!(log.contains("paired with the owner"), "{log}");
}

#[test]
fn pairing_rejects_a_second_owner_expired_and_guessed_codes() {
    let rig = Rig::new();
    rig.add_bot("cos");
    rig.add_bot("aux");
    let f = rig.token_file(COS);
    rig.ch_ok(&[
        "connect",
        "cos",
        "--owner",
        &OWNER.to_string(),
        "--token-file",
        f.to_str().unwrap(),
    ]);
    let c = rig.wait_state("cos", "active");
    assert_eq!(c["chats"], json!([OWNER]));
    // The token is stored sealed, never in plain text.
    let sealed: Vec<u8> = rig
        .db()
        .query_row("SELECT sealed FROM channel_secrets", [], |r| r.get(0))
        .unwrap();
    assert!(!String::from_utf8_lossy(&sealed).contains("SECRET"));

    let out = rig.ch_ok(&[
        "connect",
        "aux",
        "--token-file",
        rig.token_file(AUX).to_str().unwrap(),
    ]);
    let code = pair_code(&out, "aux_bot");
    rig.wait_state("aux", "pairing");

    // Someone else with the right code: refused, the code is spent.
    rig.stub.push(
        AUX,
        text_msg(1, STRANGER, STRANGER, &format!("/start {code}")),
    );
    wait_for("refusal", 10, || !rig.stub.sent(AUX, STRANGER).is_empty());
    assert_eq!(
        rig.stub.sent(AUX, STRANGER),
        vec!["This axe already has an owner."]
    );
    assert_eq!(rig.channel("aux").unwrap()["state"], "pairing");
    rig.stub
        .push(AUX, text_msg(2, OWNER, OWNER, &format!("/start {code}")));
    rig.stub.wait_confirmed(AUX, 2);
    quiet(&rig.stub, AUX, OWNER, 0);
    assert!(rig
        .events()
        .iter()
        .any(|(k, d)| k == "error" && d.contains("other than the owner")));

    // An expired code gets no reply.
    let out = rig.ch_ok(&["pair", "aux"]);
    let code = pair_code(&out, "aux_bot");
    rig.db()
        .execute(
            "UPDATE channel_pairings SET expires_at='2000-01-01T00:00:00Z' WHERE used_at IS NULL",
            [],
        )
        .unwrap();
    rig.stub
        .push(AUX, text_msg(3, OWNER, OWNER, &format!("/start {code}")));
    rig.stub.wait_confirmed(AUX, 3);
    quiet(&rig.stub, AUX, OWNER, 0);

    // Ten wrong codes void the open one.
    let out = rig.ch_ok(&["pair", "aux"]);
    let code = pair_code(&out, "aux_bot");
    for i in 0..10 {
        rig.stub.push(
            AUX,
            text_msg(10 + i, STRANGER, STRANGER, &format!("/start wrong{i}")),
        );
    }
    rig.stub.wait_confirmed(AUX, 19);
    rig.stub
        .push(AUX, text_msg(20, OWNER, OWNER, &format!("/start {code}")));
    rig.stub.wait_confirmed(AUX, 20);
    quiet(&rig.stub, AUX, OWNER, 0);
    assert_eq!(rig.channel("aux").unwrap()["state"], "pairing");

    // A fresh code from the owner pairs.
    let out = rig.ch_ok(&["pair", "aux"]);
    let code = pair_code(&out, "aux_bot");
    rig.stub
        .push(AUX, text_msg(21, OWNER, OWNER, &format!("/start {code}")));
    rig.wait_state("aux", "active");
    // The reply follows the state change.
    wait_for("connected reply", 10, || {
        !rig.stub.sent(AUX, OWNER).is_empty()
    });
    assert_eq!(rig.stub.sent(AUX, OWNER), vec!["Connected to axe bot aux."]);

    // The escape hatch cannot name another owner; resetting the owner can.
    let (ok, out) = rig.ch(&["rm", "aux"]);
    assert!(ok, "{out}");
    let (ok, out) = rig.ch(&[
        "connect",
        "aux",
        "--owner",
        &STRANGER.to_string(),
        "--token-file",
        rig.token_file(AUX).to_str().unwrap(),
    ]);
    assert!(
        !ok && out.contains("differs from this axe's owner"),
        "{out}"
    );
    // Connecting a Telegram bot already bound to another axe bot is refused.
    let (ok, out) = rig.ch(&[
        "connect",
        "aux",
        "--token-file",
        rig.token_file(COS2).to_str().unwrap(),
    ]);
    assert!(
        !ok && out.contains("already connected to axe bot cos"),
        "{out}"
    );
    // A second channel of the same kind on one bot is refused.
    let (ok, out) = rig.ch(&[
        "connect",
        "cos",
        "--token-file",
        rig.token_file(AUX).to_str().unwrap(),
    ]);
    assert!(
        !ok && out.contains("already has a telegram channel"),
        "{out}"
    );
    // An invalid token is a 400 that does not echo it.
    let bad = rig.dir.path().join("bad");
    std::fs::write(&bad, "999:SECRET-unknown").unwrap();
    let (ok, out) = rig.ch(&["connect", "aux", "--token-file", bad.to_str().unwrap()]);
    assert!(
        !ok && out.contains("invalid token") && !out.contains("SECRET-unknown"),
        "{out}"
    );
}

#[test]
fn get_updates_conflict_and_webhook() {
    let rig = Rig::new();
    rig.add_bot("cos");
    rig.add_bot("aux");
    rig.ch_ok(&[
        "connect",
        "cos",
        "--owner",
        &OWNER.to_string(),
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    rig.wait_state("cos", "active");

    // A webhook on the token: 409 unless --take-over, which deletes it.
    rig.stub
        .state
        .lock()
        .unwrap()
        .webhooks
        .insert(AUX.into(), "https://example.com/hook".into());
    let f = rig.token_file(AUX);
    let (ok, out) = rig.ch(&[
        "connect",
        "aux",
        "--owner",
        &OWNER.to_string(),
        "--token-file",
        f.to_str().unwrap(),
    ]);
    assert!(!ok && out.contains("webhook set"), "{out}");
    assert!(rig.channel("aux").is_none());
    assert!(rig.stub.calls(AUX, "deleteWebhook").is_empty());
    rig.ch_ok(&[
        "connect",
        "aux",
        "--owner",
        &OWNER.to_string(),
        "--take-over",
        "--token-file",
        f.to_str().unwrap(),
    ]);
    assert_eq!(rig.stub.calls(AUX, "deleteWebhook").len(), 1);
    rig.wait_state("aux", "active");

    // Another poller on the token: getUpdates 409, the channel turns error
    // and stops polling; the owner hears it from another channel.
    rig.stub.state.lock().unwrap().conflict.insert(AUX.into());
    let c = rig.wait_state("aux", "error");
    assert!(
        c["last_error"]
            .as_str()
            .unwrap()
            .contains("another getUpdates poller"),
        "{c}"
    );
    assert_eq!(c["running"], false);
    std::thread::sleep(Duration::from_millis(500));
    let polls = rig.stub.polls(AUX);
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(
        rig.stub.polls(AUX),
        polls,
        "an errored channel does not fight"
    );
    wait_for("ops card", 10, || {
        rig.stub
            .sent(COS, OWNER)
            .iter()
            .any(|t| t.contains("aux") && t.contains("another getUpdates poller"))
    });
    // Once the other poller is gone, enable retries.
    rig.stub.state.lock().unwrap().conflict.remove(AUX);
    rig.ch_ok(&["set", "aux", "--enable"]);
    rig.wait_state("aux", "active");
    rig.stub.push(AUX, text_msg(1, OWNER, OWNER, "back"));
    wait_for("back", 10, || {
        rig.inbound("aux").contains(&"back".to_string())
    });
}

#[test]
fn lost_key_file_turns_channels_error_and_server_still_starts() {
    let mut rig = Rig::new();
    rig.add_bot("cos");
    rig.ch_ok(&[
        "connect",
        "cos",
        "--owner",
        &OWNER.to_string(),
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    rig.wait_state("cos", "active");
    let key = rig.dir.path().join("channel.key");
    let mode =
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&key).unwrap().permissions());
    assert_eq!(mode & 0o777, 0o600);
    rig.stop();
    std::fs::remove_file(&key).unwrap();
    rig.start();
    let c = rig.wait_state("cos", "error");
    assert!(
        c["last_error"].as_str().unwrap().contains("replace token"),
        "{c}"
    );
    // Progressive setup (task 2996): a channel in error needs attention.
    let ch = setup_step(&rig, "channel");
    assert_eq!(ch["state"], "attention", "{ch}");
    assert!(
        ch["detail"]
            .as_str()
            .unwrap()
            .starts_with("cos (@cos_bot): "),
        "{ch}"
    );
    assert_eq!(c["running"], false);
    // The server serves; replacing the token recovers the channel.
    rig.ch_ok(&[
        "rotate",
        "cos",
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    rig.wait_state("cos", "active");
    assert_eq!(setup_step(&rig, "channel")["state"], "done");
    rig.stub
        .push(COS, text_msg(1, OWNER, OWNER, "after key loss"));
    wait_for("message", 10, || {
        rig.inbound("cos").contains(&"after key loss".to_string())
    });
    rig.stop();
}

#[test]
fn channels_start_from_the_database() {
    let mut rig = Rig::new();
    rig.add_bot("cos");
    rig.ch_ok(&[
        "connect",
        "cos",
        "--owner",
        &OWNER.to_string(),
        "--chat",
        &OWNER.to_string(),
        "--chat",
        &GROUP.to_string(),
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    rig.wait_state("cos", "active");
    rig.stop();

    // The channel starts from the database: same chats, and the bot answers.
    rig.start();
    let cos = rig.wait_state("cos", "active");
    assert_eq!(cos["chats"], json!([OWNER, GROUP]));
    rig.stub
        .push(COS, text_msg(1, OWNER, GROUP, "from the database"));
    wait_for("message", 10, || {
        rig.inbound("cos")
            .contains(&"from the database".to_string())
    });
    rig.stop();

    // A row an older server wrote with the removed option `web_links`
    // still loads.
    rusqlite::Connection::open(rig.dir.path().join("t.db"))
        .unwrap()
        .execute(
            "UPDATE channels SET options = '{\"web_links\":true,\"thinking_activity\":true}'",
            [],
        )
        .unwrap();
    rig.start();
    let cos = rig.wait_state("cos", "active");
    assert_eq!(cos["options"], json!({"thinking_activity": true}));
    rig.stop();
}

/// The portal (task 2995): a read session's cookie, never the token, and an
/// `Origin` unless `None`. Returns (status, body).
fn portal(
    rig: &Rig,
    cookie: &str,
    method: &str,
    path: &str,
    origin: Option<&str>,
    body: Value,
) -> (u16, Value) {
    let mut r = ureq::request(method, &format!("{}{path}", rig.srv().url))
        .set("Cookie", cookie)
        .timeout(Duration::from_secs(30));
    if let Some(o) = origin {
        r = r.set("Origin", o);
    }
    let (status, v): (u16, Value) = match r.send_json(body) {
        Ok(r) => (r.status(), r.into_json().unwrap_or_default()),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap_or_default()),
        Err(e) => panic!("{method} {path}: {e}"),
    };
    no_token(&v.to_string(), path);
    (status, v)
}

#[test]
fn portal_session_creates_a_bot_and_manages_its_channel_same_origin_only() {
    let rig = Rig::new();
    let cookie = ureq::post(&format!("{}/api/session", rig.srv().url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let own = rig.srv().url.clone();
    let tg = "/api/bots/web/channels/telegram";
    let writes: [(&str, &str, Value); 7] = [
        (
            "POST",
            "/api/bots",
            json!({"bot": {"name": "web", "labels": ["p"]}}),
        ),
        (
            "PATCH",
            "/api/bots/web",
            json!({"add_labels": ["q"], "why": "x"}),
        ),
        ("PUT", tg, json!({"token": COS})),
        ("PATCH", tg, json!({"enabled": false})),
        ("POST", &format!("{tg}/pair"), json!({})),
        ("DELETE", tg, json!({})),
        ("DELETE", "/api/owner/identities/telegram", json!({})),
    ];
    // Another site, or no Origin, cannot write with the session.
    for origin in [Some("http://evil.test"), None] {
        for (method, path, body) in &writes {
            let (status, v) = portal(&rig, &cookie, method, path, origin, body.clone());
            assert_eq!(status, 401, "{method} {path} from {origin:?}: {v}");
        }
    }
    assert_eq!(rig.get("/api/bots"), json!([]));
    assert!(rig.stub.calls(COS, "getMe").is_empty());
    let me = Some(own.as_str());

    // New bot, recorded as the owner whatever actor the body names.
    let (status, v) = portal(
        &rig,
        &cookie,
        "POST",
        "/api/bots",
        me,
        json!({"bot": {"name": "web", "labels": ["p"], "identity": "A web bot."}, "actor": "bot:x"}),
    );
    assert_eq!(status, 201, "{v}");
    rig.srv().ok(&["bot", "pause", "web"]);
    // A bot edit from the portal changes only the runtime (task 3046).
    let (status, _) = portal(
        &rig,
        &cookie,
        "PATCH",
        "/api/bots/web",
        me,
        json!({"add_labels": ["q"], "why": "edited in the portal"}),
    );
    assert_eq!(status, 401);
    let (status, v) = portal(
        &rig,
        &cookie,
        "PATCH",
        "/api/bots/web",
        me,
        json!({"agent": "codex", "why": "edited in the portal"}),
    );
    assert_eq!(
        (status, &v["agent"], &v["labels"]),
        (200, &json!("codex"), &json!(["p"])),
        "{v}"
    );
    // Or only its node (Bot settings' Placement, task 3644): the portal
    // may send it (the bot's own checks answer, not the allowlist's 401);
    // this rig has no node to move to, so the move is refused as from the
    // CLI. A node edit with anything else is not a portal write.
    let (status, v) = portal(
        &rig,
        &cookie,
        "PATCH",
        "/api/bots/web",
        me,
        json!({"node": "default", "stop": false, "why": "edited in the portal"}),
    );
    assert_eq!(status, 400, "{v}");
    assert!(
        v["error"]
            .as_str()
            .unwrap_or_default()
            .contains("lives on one node"),
        "{v}"
    );
    let (status, _) = portal(
        &rig,
        &cookie,
        "PATCH",
        "/api/bots/web",
        me,
        json!({"node": "default", "add_labels": ["q"], "why": "w"}),
    );
    assert_eq!(status, 401);
    let events = rig.get("/api/bots/web/events?limit=50");
    let actors: Vec<&str> = events
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "created" || e["kind"] == "agent")
        .map(|e| e["actor"].as_str().unwrap())
        .collect();
    assert!(
        !actors.is_empty() && actors.iter().all(|a| *a == "owner"),
        "{events}"
    );
    // The voice glossary is gone with voice correction: a glossary edit
    // is not a portal write.
    let (status, _) = portal(
        &rig,
        &cookie,
        "PATCH",
        "/api/bots/web",
        me,
        json!({"glossary": "DeepSeek", "why": "edited in the portal"}),
    );
    assert_eq!(status, 401);
    // Not on the allowlist: still refused from the portal's own pages.
    let (status, _) = portal(&rig, &cookie, "POST", "/api/bots/web/resume", me, json!({}));
    assert_eq!(status, 401);

    // Connect: pairing with a link; no badge state but pairing yet.
    let (status, v) = portal(&rig, &cookie, "PUT", tg, me, json!({"token": COS}));
    assert_eq!((status, &v["state"]), (201, &json!("pairing")), "{v}");
    let url = v["pair_url"].as_str().unwrap().to_string();
    let code = pair_code(&url, "cos_bot");
    assert_eq!(
        rig.get("/api/bots")[0]["telegram"],
        json!({"state": "pairing", "username": "cos_bot", "ops": false})
    );
    rig.stub
        .push(COS, text_msg(1, OWNER, OWNER, &format!("/start {code}")));
    rig.wait_state("web", "active");
    assert_eq!(rig.get("/api/bots")[0]["telegram"]["state"], "active");

    // Toggles, disable/enable, re-pair, replace token.
    for (body, want) in [
        // An older client's `web_links` (removed) is ignored.
        (
            json!({"ops": true, "options": {"web_links": true, "thinking_activity": true}}),
            "active",
        ),
        (json!({"enabled": false}), "disabled"),
        (json!({"enabled": true}), "active"),
        (json!({"token": COS2}), "active"),
    ] {
        let (status, v) = portal(&rig, &cookie, "PATCH", tg, me, body.clone());
        assert_eq!((status, &v["state"]), (200, &json!(want)), "{body}: {v}");
    }
    let c = rig.channel("web").unwrap();
    assert_eq!(
        (&c["ops"], &c["options"]),
        (&json!(true), &json!({"thinking_activity": true})),
        "{c}"
    );
    let (status, v) = portal(&rig, &cookie, "POST", &format!("{tg}/pair"), me, json!({}));
    assert!(status == 200 && v["pair_url"].is_string(), "{v}");

    // Owner reset, then disconnect.
    let (status, v) = portal(
        &rig,
        &cookie,
        "DELETE",
        "/api/owner/identities/telegram",
        me,
        json!({}),
    );
    assert_eq!((status, &v["removed"]), (200, &json!(true)), "{v}");
    assert_eq!(rig.get("/api/owner/identities")["identities"], json!([]));
    let (status, v) = portal(&rig, &cookie, "DELETE", tg, me, json!({}));
    assert_eq!((status, &v["deleted"]), (200, &json!(true)), "{v}");
    assert!(rig.channel("web").is_none());
    assert_eq!(rig.get("/api/bots")[0]["telegram"], Value::Null);
    // Every channel event from the portal is the owner's.
    let kinds: Vec<(String, String)> = rig
        .db()
        .prepare("SELECT kind, actor FROM channel_events WHERE actor != 'telegram' ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for k in [
        "connect",
        "set",
        "disable",
        "enable",
        "rotate",
        "pair_code",
        "owner_reset",
        "delete",
    ] {
        assert!(
            kinds
                .iter()
                .any(|(kind, actor)| kind == k && actor == "owner"),
            "{k}: {kinds:?}"
        );
    }
}

/// Archiving a bot (task 3032) disables its live channel and stops its
/// poller with the token and chats kept; the channel cannot be turned back
/// on while archived; unarchive restores it and the update sent meanwhile
/// arrives. A channel the owner had disabled stays disabled.
#[test]
fn archive_stops_telegram_and_unarchive_restores_it() {
    let rig = Rig::new();
    rig.add_bot("cos");
    rig.add_bot("aux");
    for (bot, token) in [("cos", COS), ("aux", AUX)] {
        rig.ch_ok(&[
            "connect",
            bot,
            "--owner",
            &OWNER.to_string(),
            "--token-file",
            rig.token_file(token).to_str().unwrap(),
        ]);
        rig.wait_state(bot, "active");
    }
    rig.ch_ok(&["set", "aux", "--disable"]);
    rig.wait_state("aux", "disabled");

    let out = rig.srv().ok(&["bot", "archive", "cos"]);
    assert!(out.contains("telegram    active -> disabled"), "{out}");
    let c = rig.wait_state("cos", "disabled");
    assert_eq!(c["chats"], json!([OWNER]), "chats stay");
    assert_eq!(c["has_token"], true, "the token stays");
    std::thread::sleep(Duration::from_millis(800));
    let polls = rig.stub.polls(COS);
    rig.stub
        .push(COS, text_msg(9, OWNER, OWNER, "while archived"));
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(
        rig.stub.polls(COS),
        polls,
        "an archived bot's channel does not poll"
    );
    assert!(!rig.inbound("cos").contains(&"while archived".to_string()));
    let (ok, out) = rig.ch(&["set", "cos", "--enable"]);
    assert!(!ok && out.contains("archived"), "{out}");

    let out = rig.srv().ok(&["bot", "archive", "aux"]);
    assert!(out.contains("telegram    -"), "{out}");

    let out = rig.srv().ok(&["bot", "unarchive", "cos"]);
    assert!(out.contains("telegram    back active"), "{out}");
    rig.wait_state("cos", "active");
    wait_for("update after unarchive", 10, || {
        rig.inbound("cos").contains(&"while archived".to_string())
    });
    rig.srv().ok(&["bot", "unarchive", "aux"]);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(rig.channel("aux").unwrap()["state"], "disabled");
    no_token(&format!("{:?}", rig.events()), "channel_events");
}

/// A node as the server sees it: `register`, then admission reports.
struct FakeNode<'a> {
    srv: &'a Server,
    id: String,
    generation: String,
}

impl<'a> FakeNode<'a> {
    fn register(srv: &'a Server, protocol: u32, artifact: &str) -> FakeNode<'a> {
        FakeNode::register_as(srv, "node-a", protocol, artifact)
    }

    fn register_as(srv: &'a Server, id: &str, protocol: u32, artifact: &str) -> FakeNode<'a> {
        let v = FakeNode::post(
            srv,
            "/api/dispatcher/register",
            json!({"id": id, "generation": "", "protocol": protocol,
                   "build": {"version": "0.0.0", "commit": null, "artifact": artifact}}),
        );
        FakeNode {
            srv,
            id: id.into(),
            generation: v["generation"].as_str().unwrap().into(),
        }
    }

    fn post(srv: &Server, path: &str, body: Value) -> Value {
        ureq::post(&format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap_or_else(|e| panic!("{path}: {e}"))
            .into_json()
            .unwrap()
    }

    fn report(&self) {
        FakeNode::post(
            self.srv,
            "/api/dispatcher/admission",
            json!({"id": self.id, "generation": self.generation,
                   "admission": {"enabled": false}}),
        );
    }

    fn upgrade(&self, body: Value) -> Value {
        FakeNode::post(self.srv, "/api/dispatcher/upgrade", body)
    }
}

fn node_state(srv: &Server) -> String {
    node_state_of(srv, "node-a")
}

/// Node `node`'s `axe_node_state{node=...}`; `none` without a series.
fn node_state_of(srv: &Server, node: &str) -> String {
    let body = ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap();
    let label = format!(",node=\"{node}\"}}");
    let on: Vec<&str> = body
        .lines()
        .filter(|l| l.starts_with("axe_node_state{") && l.ends_with(" 1") && l.contains(&label))
        .collect();
    assert!(on.len() <= 1, "{on:?}");
    on.first()
        .map_or("none".into(), |l| l.split('"').nth(1).unwrap().to_string())
}

/// Owner texts from the ops bot that are node alerts.
fn node_alerts(rig: &Rig) -> Vec<String> {
    rig.stub
        .sent(COS, OWNER)
        .into_iter()
        .filter(|t| t.starts_with("axe node"))
        .collect()
}

fn connect_ops(rig: &Rig) {
    rig.add_bot("cos");
    rig.ch_ok(&[
        "connect",
        "cos",
        "--owner",
        &OWNER.to_string(),
        "--token-file",
        rig.token_file(COS).to_str().unwrap(),
    ]);
    rig.wait_state("cos", "active");
}

/// The server's node watch (store doc axe-node-server-skew.md 1.7): a node
/// that stops reporting gets one owner message after
/// `[server] node_silent_seconds`, and one "node back" once it has reported
/// for as long again, sent by the server's gateway with no bot run; `axe_node_state`
/// follows.
#[test]
fn silent_node_alerts_the_owner_once_and_once_back() {
    let rig = Rig::with("[server]\nnode_silent_seconds = 2\n", &[]);
    connect_ops(&rig);
    assert_eq!(node_state(rig.srv()), "none");
    let node = FakeNode::register(rig.srv(), PROTOCOL, "sha-a");
    for _ in 0..6 {
        node.report();
        std::thread::sleep(Duration::from_millis(300));
    }
    assert_eq!(node_state(rig.srv()), "ok");
    assert!(node_alerts(&rig).is_empty());
    // It stops: one alert after the threshold, nothing more.
    wait_for("silence alert", 15, || !node_alerts(&rig).is_empty());
    assert_eq!(node_state(rig.srv()), "silent");
    std::thread::sleep(Duration::from_secs(3));
    let alerts = node_alerts(&rig);
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert!(
        alerts[0].starts_with("axe node node-a silent: no report for"),
        "{alerts:?}"
    );
    // Back: one message, once it has reported for the threshold.
    node.report();
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(node_alerts(&rig).len(), 1, "{:?}", node_alerts(&rig));
    wait_for("back", 10, || {
        node.report();
        node_alerts(&rig).len() == 2
    });
    assert!(node_alerts(&rig)[1].starts_with("axe node node-a back: reporting again after"));
    assert_eq!(node_state(rig.srv()), "ok");
    for _ in 0..4 {
        node.report();
        std::thread::sleep(Duration::from_millis(300));
    }
    assert_eq!(node_alerts(&rig).len(), 2, "{:?}", node_alerts(&rig));
}

/// Below the nodes' minimum (level 0, a node from before levels) with no
/// self-upgrade: one alert however often it
/// registers; a failed self-upgrade (reported on the liveness route
/// `/api/dispatcher/upgrade`, served below it too) is one more;
/// registering on the target build is "node back".
#[test]
fn below_min_and_failed_upgrade_alert_once_each() {
    let rig = Rig::new();
    connect_ops(&rig);
    let node = FakeNode::register(rig.srv(), 0, "sha-a");
    node.report();
    wait_for("below-min alert", 15, || !node_alerts(&rig).is_empty());
    assert_eq!(node_state(rig.srv()), "upgrade_required");
    let again = FakeNode::register(rig.srv(), 0, "sha-a");
    again.report();
    let up = json!({"state": "upgrading", "from": "sha-a", "to": "sha-b"});
    assert_eq!(again.upgrade(up)["ok"], true);
    assert_eq!(node_state(rig.srv()), "upgrading");
    let failed = json!({"state": "failed", "from": "sha-a", "to": "sha-b",
                        "error": "sha256 mismatch"});
    again.upgrade(failed.clone());
    wait_for("failed alert", 15, || node_alerts(&rig).len() == 2);
    again.upgrade(failed);
    std::thread::sleep(Duration::from_secs(2));
    let alerts = node_alerts(&rig);
    assert_eq!(alerts.len(), 2, "{alerts:?}");
    assert!(
        alerts[0].contains("protocol 0")
            && alerts[0].contains(&format!("needs {MIN_NODE_PROTOCOL}")),
        "{alerts:?}"
    );
    assert!(
        alerts[1].contains("(sha-a -> sha-b): sha256 mismatch"),
        "{alerts:?}"
    );
    assert_eq!(node_state(rig.srv()), "upgrade_required");
    // A bad state is refused.
    let r = ureq::post(&format!("{}/api/dispatcher/upgrade", rig.srv().url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"state": "maybe"}));
    assert!(matches!(r, Err(ureq::Error::Status(400, _))));
    // Upgraded by hand to the target build at the new level: back.
    let fixed = FakeNode::register(rig.srv(), PROTOCOL, "sha-b");
    fixed.report();
    wait_for("back", 15, || node_alerts(&rig).len() == 3);
    assert!(node_alerts(&rig)[2].starts_with("axe node node-a back"));
    assert_eq!(node_state(rig.srv()), "ok");
}

/// `[server] node_alerts = false`: no message, the gauge stays.
#[test]
fn node_alerts_off_sends_nothing() {
    let rig = Rig::with(
        "[server]\nnode_alerts = false\nnode_silent_seconds = 1\n",
        &[],
    );
    connect_ops(&rig);
    let node = FakeNode::register(rig.srv(), 0, "sha-a");
    node.report();
    wait_for("silent", 15, || node_state(rig.srv()) == "silent");
    std::thread::sleep(Duration::from_secs(2));
    assert!(node_alerts(&rig).is_empty(), "{:?}", node_alerts(&rig));
}

/// Every active node is watched on its own (store doc
/// harvis/docs/decisions/axe-multi-node-ux.md): a second node going silent
/// or failing its self-upgrade alerts the owner by its name while the
/// first, still reporting, stays `ok` and says nothing; each has its own
/// `axe_node_state{node=...}`. A drained node is no longer watched.
#[test]
fn a_second_node_alerts_by_name_while_the_first_stays_ok() {
    let rig = Rig::with("[server]\nnode_silent_seconds = 2\n", &[]);
    connect_ops(&rig);
    let a = FakeNode::register_as(rig.srv(), "node-a", PROTOCOL, "sha-a");
    let b = FakeNode::register_as(rig.srv(), "node-b", PROTOCOL, "sha-a");
    // Something needs node-b: a tunnel is open on it.
    tunnel_on(&rig, "node-b");
    for _ in 0..6 {
        a.report();
        b.report();
        std::thread::sleep(Duration::from_millis(300));
    }
    assert_eq!(node_state_of(rig.srv(), "node-a"), "ok");
    assert_eq!(node_state_of(rig.srv(), "node-b"), "ok");
    assert!(node_alerts(&rig).is_empty());
    // b goes quiet; a keeps reporting.
    wait_for("node-b silence alert", 15, || {
        a.report();
        node_alerts(&rig)
            .iter()
            .any(|t| t.starts_with("axe node node-b silent: no report for"))
    });
    assert_eq!(node_state_of(rig.srv(), "node-b"), "silent");
    assert_eq!(node_state_of(rig.srv(), "node-a"), "ok");
    // b's self-upgrade fails: told by name.
    wait_for("node-b back", 15, || {
        a.report();
        b.report();
        node_alerts(&rig)
            .iter()
            .any(|t| t.starts_with("axe node node-b back"))
    });
    let failed = json!({"id": "node-b", "state": "failed", "from": "sha-a", "to": "sha-b",
                        "error": "sha256 mismatch"});
    assert_eq!(b.upgrade(failed)["ok"], true);
    wait_for("node-b upgrade alert", 15, || {
        a.report();
        b.report();
        node_alerts(&rig).iter().any(|t| {
            t.starts_with("axe node node-b self-upgrade failed (sha-a -> sha-b): sha256 mismatch")
        })
    });
    assert_eq!(node_state_of(rig.srv(), "node-b"), "upgrade_required");
    assert_eq!(node_state_of(rig.srv(), "node-a"), "ok");
    let alerts = node_alerts(&rig);
    assert!(
        alerts.iter().all(|t| t.starts_with("axe node node-b ")),
        "{alerts:?}"
    );
    // Drained, it may go away on purpose: no series, no watch.
    let r = ureq::post(&format!("{}/api/nodes/node-b/drain", rig.srv().url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({}));
    assert!(r.is_ok(), "{r:?}");
    wait_for("node-b unwatched", 15, || {
        node_state_of(rig.srv(), "node-b") == "none"
    });
    assert_eq!(node_state_of(rig.srv(), "node-a"), "ok");
}

/// An open tunnel on node `node`.
fn tunnel_on(rig: &Rig, node: &str) {
    rig.db()
        .execute(
            "INSERT INTO tunnels(id,owner,node,target,host_header,expires_at,created_by,created_at,state)
             VALUES ('t1','bot:cos',?1,'127.0.0.1:1','target','2099-01-01T00:00:00Z','x','x','open')",
            [node],
        )
        .unwrap();
}

/// A second node nothing depends on goes silent (a laptop asleep): no
/// message, however often it wakes; the server logs it. Something that
/// needs it later sends the alert, also from a server restarted meanwhile.
#[test]
fn an_idle_second_node_is_silent_without_a_message_until_something_needs_it() {
    let mut rig = Rig::with("[server]\nnode_silent_seconds = 2\n", &[]);
    connect_ops(&rig);
    let a = FakeNode::register_as(rig.srv(), "node-a", PROTOCOL, "sha-a");
    let b = FakeNode::register_as(rig.srv(), "node-b", PROTOCOL, "sha-a");
    let (a, b) = (a.generation, b.generation);
    fn node(srv: &Server, id: &str, generation: &str) {
        let (id, generation) = (id.into(), generation.into());
        FakeNode {
            srv,
            id,
            generation,
        }
        .report()
    }
    for _ in 0..3 {
        node(rig.srv(), "node-b", &b);
        for _ in 0..12 {
            node(rig.srv(), "node-a", &a);
            std::thread::sleep(Duration::from_millis(300));
        }
        assert_eq!(node_state_of(rig.srv(), "node-b"), "silent");
    }
    assert!(node_alerts(&rig).is_empty(), "{:?}", node_alerts(&rig));
    let log = rig.stop();
    let logged = log.matches("not sent): axe node node-b silent").count();
    assert_eq!(logged, 1, "{log}");
    rig.start();
    for _ in 0..10 {
        node(rig.srv(), "node-a", &a);
        std::thread::sleep(Duration::from_millis(300));
    }
    assert!(node_alerts(&rig).is_empty(), "{:?}", node_alerts(&rig));
    tunnel_on(&rig, "node-b");
    wait_for("node-b silence alert", 15, || {
        node(rig.srv(), "node-a", &a);
        !node_alerts(&rig).is_empty()
    });
    let alerts = node_alerts(&rig);
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert!(
        alerts[0].starts_with("axe node node-b silent: no report for"),
        "{alerts:?}"
    );
}

/// A second node below `min_protocol` that does not upgrade itself alerts
/// by its name; the first, on the current level, says nothing.
#[test]
fn a_second_node_below_min_protocol_alerts_by_name() {
    let rig = Rig::new();
    connect_ops(&rig);
    let a = FakeNode::register_as(rig.srv(), "node-a", PROTOCOL, "sha-b");
    a.report();
    let b = FakeNode::register_as(rig.srv(), "node-b", 0, "sha-a");
    b.report();
    wait_for("node-b below-min alert", 15, || {
        a.report();
        b.report();
        !node_alerts(&rig).is_empty()
    });
    std::thread::sleep(Duration::from_secs(2));
    let alerts = node_alerts(&rig);
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert!(
        alerts[0].starts_with("axe node node-b needs an upgrade: it speaks protocol 0"),
        "{alerts:?}"
    );
    assert_eq!(node_state_of(rig.srv(), "node-b"), "upgrade_required");
    assert_eq!(node_state_of(rig.srv(), "node-a"), "ok");
}

/// A request signed by node identity `id` (a fresh token).
fn signed(
    srv: &Server,
    method: &str,
    path: &str,
    id: &axe::node_identity::Identity,
    body: Option<Value>,
) -> (u16, Value) {
    let token = id.token(axe::remote::epoch()).unwrap();
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {token}"));
    let r = match body {
        Some(b) => r.send_json(b),
        None => r.call(),
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// Node `id`'s control link (`GET /api/dispatcher/connect`) as process
/// `instance`: the WebSocket, or the refusal's status.
fn link(
    srv: &Server,
    id: &axe::node_identity::Identity,
    generation: &str,
    instance: &str,
) -> Result<tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>, u16> {
    use tungstenite::client::IntoClientRequest;
    let url = format!(
        "{}/api/dispatcher/connect?id={}&generation={generation}&instance={instance}",
        srv.url.replacen("http", "ws", 1),
        id.name.as_deref().unwrap()
    );
    let mut req = url.into_client_request().unwrap();
    let token = id.token(axe::remote::epoch()).unwrap();
    req.headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    match tungstenite::client::connect(req) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
        Err(e) => panic!("link: {e}"),
    }
}

/// A node that joined with its own Ed25519 key (decision C of store doc
/// harvis/docs/decisions/axe-multi-node-ux.md): a 10-minute code pins its
/// public key and machine; a signed register raises its reconnect epoch.
/// A copy of it with an older epoch (a clone or a restored backup) is
/// refused on every request and told to the owner once; so is a register
/// from another machine; and a second link while its live one answers is
/// refused and told (the live link is never kicked).
#[test]
fn a_joined_node_fences_stale_copies_other_machines_and_second_links() {
    let rig = Rig::new();
    connect_ops(&rig);
    let srv = rig.srv();
    let owner = |method: &str, path: &str, body: Value| -> Value {
        ureq::request(method, &format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap_or_else(|e| panic!("{path}: {e}"))
            .into_json()
            .unwrap()
    };
    let code = owner("POST", "/api/nodes/join-codes", json!({"name": "mac"}));
    let expires = code["expires_at"].as_i64().unwrap();
    let left = expires - axe::remote::epoch();
    assert!((590..=600).contains(&left), "{code}");
    let mut id = axe::node_identity::Identity::generate().unwrap();
    // (status, body) of a join.
    let join = |code: &str, pubkey: &str| -> (u16, Value) {
        let r = ureq::post(&format!("{}/api/nodes/join", srv.url)).send_json(json!({
            "code": code, "pubkey": pubkey, "machine_id": "machine-1", "name": "laptop"
        }));
        match r {
            Ok(r) => (r.status(), r.into_json().unwrap()),
            Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
            Err(e) => panic!("join: {e}"),
        }
    };
    let (s, j) = join(code["code"].as_str().unwrap(), &id.pubkey());
    assert_eq!(s, 201, "{j}");
    // The code's name wins; no secret comes back.
    assert_eq!(j["name"], "mac", "{j}");
    assert!(j.get("secret").is_none(), "{j}");
    // A code works once.
    let (s, again) = join(code["code"].as_str().unwrap(), &id.pubkey());
    assert_eq!(s, 403, "{again}");
    id.name = Some("mac".into());
    id.epoch = 2;
    let (s, v) = signed(srv, "GET", "/api/node/identity", &id, None);
    assert_eq!((s, &v["node"]), (200, &json!("node:mac")), "{v}");
    let (s, reg) = signed(
        srv,
        "POST",
        "/api/dispatcher/register",
        &id,
        Some(
            json!({"id": "mac", "generation": "", "protocol": 1, "machine_id": "machine-1",
                    "os": "linux", "arch": "x86_64", "instance": "i-1"}),
        ),
    );
    assert_eq!(s, 200, "{reg}");
    assert_eq!(
        reg["drain"],
        json!({"draining": false, "stop_services": false})
    );
    let generation = reg["generation"].as_str().unwrap().to_string();
    let n = owner("GET", "/api/nodes/mac", Value::Null);
    assert_eq!(n["reconnect_epoch"], 2, "{n}");
    assert_eq!(n["pubkey"], id.pubkey(), "{n}");
    assert_eq!((&n["os"], &n["arch"]), (&json!("linux"), &json!("x86_64")));
    assert_eq!(n["machine_id"], "machine-1");

    // A stale copy: every request refused, the owner told once.
    let mut stale = id.clone();
    stale.epoch = 1;
    let (s, _) = signed(srv, "GET", "/api/node/identity", &stale, None);
    assert_eq!(s, 401);
    wait_for("clone alert", 15, || {
        node_alerts(&rig).iter().any(|t| {
            t.starts_with(
                "axe node mac conflict: a copy of it connected with reconnect epoch 1, but the server holds 2",
            )
        })
    });
    let (s, _) = signed(
        srv,
        "POST",
        "/api/dispatcher/register",
        &stale,
        Some(
            json!({"protocol":axe::version::PROTOCOL,"id": "mac", "generation": generation, "machine_id": "machine-1"}),
        ),
    );
    assert_eq!(s, 401);
    // Another machine with the key: refused, told once.
    let (s, v) = signed(
        srv,
        "POST",
        "/api/dispatcher/register",
        &id,
        Some(
            json!({"protocol":axe::version::PROTOCOL,"id": "mac", "generation": generation, "machine_id": "machine-2"}),
        ),
    );
    assert_eq!(s, 409, "{v}");
    wait_for("machine alert", 15, || {
        node_alerts(&rig)
            .iter()
            .any(|t| t.contains("axe node mac conflict: it connected from another machine"))
    });

    // The live link answers every query.
    let mut ws = link(srv, &id, &generation, "i-1").expect("first link");
    let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let answering = Arc::clone(&live);
    let server = std::thread::spawn(move || {
        while answering.load(std::sync::atomic::Ordering::SeqCst) {
            let Ok(m) = ws.read() else { return };
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            let mut reply = json!({"ok": true});
            if let Some(rid) = q.get("rid") {
                reply["rid"] = rid.clone();
            }
            if ws
                .send(tungstenite::Message::text(reply.to_string()))
                .is_err()
            {
                return;
            }
        }
    });
    wait_for("connected", 10, || {
        owner("GET", "/api/nodes/mac", Value::Null)["connected"] == true
    });
    // A second process: refused, the live one stays, the owner told once.
    assert_eq!(link(srv, &id, &generation, "i-2").err(), Some(409));
    wait_for("second link alert", 15, || {
        node_alerts(&rig).iter().any(|t| {
            t.starts_with("axe node mac conflict: a second process (instance i-2) tried to connect while its live link (instance i-1) answers")
        })
    });
    assert_eq!(link(srv, &id, &generation, "i-2").err(), Some(409));
    assert_eq!(
        owner("GET", "/api/nodes/mac", Value::Null)["connected"],
        true
    );
    std::thread::sleep(Duration::from_secs(1));
    let conflicts: Vec<String> = node_alerts(&rig)
        .into_iter()
        .filter(|t| t.contains(" conflict: "))
        .collect();
    assert_eq!(conflicts.len(), 3, "one alert each: {conflicts:?}");
    live.store(false, std::sync::atomic::Ordering::SeqCst);
    drop(server);
}

/// A Mac that joined when macOS nodes sent their host name as machine id
/// (macOS changes it with the network: `mac` here, `macbook-pro` there)
/// moves to its hardware id (`macos:<UUID>`) at its next register, which
/// is pinned from then on: a later host name or another Mac is refused
/// (task 4237).
#[test]
fn a_mac_pinned_by_its_host_name_moves_to_its_hardware_id() {
    let rig = Rig::new();
    let srv = rig.srv();
    let owner = |method: &str, path: &str, body: Value| -> Value {
        ureq::request(method, &format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap_or_else(|e| panic!("{path}: {e}"))
            .into_json()
            .unwrap()
    };
    let code = owner("POST", "/api/nodes/join-codes", json!({"name": "mac"}));
    let mut id = axe::node_identity::Identity::generate().unwrap();
    let r = ureq::post(&format!("{}/api/nodes/join", srv.url)).send_json(json!({
        "code": code["code"], "pubkey": id.pubkey(), "machine_id": "mac", "name": "mac"
    }));
    assert_eq!(r.map(|r| r.status()).ok(), Some(201));
    id.name = Some("mac".into());
    id.epoch = 1;
    let register = |id: &axe::node_identity::Identity, machine: &str| {
        signed(
            srv,
            "POST",
            "/api/dispatcher/register",
            id,
            Some(
                json!({"id": "mac", "generation": "", "protocol": 1, "machine_id": machine,
                        "os": "macos", "arch": "aarch64", "instance": "i-1"}),
            ),
        )
    };
    let hw = "macos:0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0";
    let (s, v) = register(&id, hw);
    assert_eq!(s, 200, "{v}");
    assert_eq!(
        owner("GET", "/api/nodes/mac", Value::Null)["machine_id"],
        hw
    );
    // Pinned to the hardware id now: a host name again, or another Mac, is
    // another machine.
    id.epoch = 2;
    let (s, v) = register(&id, "macbook-pro");
    assert_eq!(s, 409, "{v}");
    let (s, v) = register(&id, "macos:11111111-2222-3333-4444-555555555555");
    assert_eq!(s, 409, "{v}");
    assert_eq!(
        owner("GET", "/api/nodes/mac", Value::Null)["machine_id"],
        hw
    );
}

/// A pairing link is in the first reply only: a retry of the connect, bot
/// switch or pair under the same request id gets no link and makes no code,
/// and no stored reply holds one. A change without a link is answered again.
#[test]
fn a_pairing_link_is_not_kept_for_a_retry() {
    let rig = Rig::new();
    rig.add_bot("web");
    let send = |id: &str, method: &str, path: &str, body: &Value| {
        let r = ureq::request(method, &format!("{}{path}", rig.srv().url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .set("X-Axe-Request-Id", id)
            .send_json(body);
        let (status, r) = match r {
            Ok(r) => (r.status(), r),
            Err(ureq::Error::Status(c, r)) => (c, r),
            Err(e) => panic!("{method} {path}: {e}"),
        };
        (status, r.into_json::<Value>().unwrap())
    };
    let codes = || -> i64 {
        rig.db()
            .query_row("SELECT count(*) FROM channel_pairings", [], |r| r.get(0))
            .unwrap()
    };
    let tg = "/api/bots/web/channels/telegram";
    let pair = format!("{tg}/pair");
    for (id, method, path, body, user) in [
        ("connect", "PUT", tg, json!({"token": COS}), "cos_bot"),
        (
            "switch",
            "PATCH",
            tg,
            json!({"token": AUX, "new_bot": true}),
            "aux_bot",
        ),
        ("pair", "POST", pair.as_str(), json!({}), "aux_bot"),
    ] {
        let (status, v) = send(id, method, path, &body);
        assert!(status < 300, "{id}: {v}");
        let code = pair_code(v["pair_url"].as_str().unwrap(), user);
        common::assert_not_stored(&rig.srv().db, &code);
        let before = (codes(), rig.events());
        let (status, retry) = send(id, method, path, &body);
        assert_eq!(status, 409, "{id}: {retry}");
        let why = retry["error"].as_str().unwrap();
        for part in [
            "already done",
            "cannot be shown again",
            "axe bot channel telegram pair web",
        ] {
            assert!(why.contains(part), "{id}: no {part:?} in {why}");
        }
        assert_eq!((codes(), rig.events()), before, "{id}: the retry wrote");
    }
    let ops = json!({"ops": true});
    let first = send("ops", "PATCH", tg, &ops);
    assert_eq!(first.0, 200, "{first:?}");
    assert_eq!(first, send("ops", "PATCH", tg, &ops));
}
