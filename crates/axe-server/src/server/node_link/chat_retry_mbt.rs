//! The real server beside the Chat and Retry models (`axe_model::talk`):
//! random sequences of what the owner's two devices, two bots, their runs
//! and the clock do, in any order.
//!
//! Every request goes through the server's own request handling, with real
//! keys, and every client follows the real chat WebSocket. A run starts
//! when the scheduler offers it to a node and the node claims it. Only
//! these are the test's own:
//!
//! - the clock ([`clock::follow`]): time stands still until a step moves it;
//! - the wires: pipes in memory, in place of a network. A client's side of
//!   the server runs only while the test lets it, so what waits for it, and
//!   what happens between its greeting and the rest, is the test's choice;
//! - the node, which takes every run it is offered ([`super::holder_link_mbt`]
//!   is about the ones that do not).
//!
//! Every answer and every frame must be the model's, and after each step
//! one reader's list of chats and one chat's messages. A failing sequence
//! is cut down and printed with its seed.
//!
//! `AXE_MBT_CASES`, `AXE_MBT_SEED` (or `PROPTEST_RNG_SEED`) and
//! `AXE_MBT_REPORT`: as in [`super::holder_link_mbt`].
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::io::Write;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use axe_core::db::{self, Actor};
use axe_core::{bot, iam, node_bind, remote};
use axe_model::chat::{
    Given, Held, Id, Member, Message, Ms, Replies, Shown, Status, Who, BOTS, NAMES,
};
use axe_model::coverage::Coverage;
use axe_model::explore::{explore, Config, Failure, Subject};
use axe_model::talk::{
    self, Answer, Ask, Body, Frame, Key, Of, Step, Talk, CLIENTS, QUEUE, RELOAD,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::{self, protocol::Role};
use tokio_tungstenite::WebSocketStream;

use super::server_beside::{call, parsed, request, state, text, BEGIN};
use super::test_clock as clock;
use super::{handshake, renew, Link, Slot, MUX_QUEUE};
use crate::blob;
use crate::messaging::CoreEvent;
use crate::server::chat_hub::{self, ChatHub, CHATS};
use crate::server::{serve, Out, State, Tail};
use crate::topic::{Topic, Topics};

/// The pinned seed: what it reaches is checked, at a tenth of the sequences
/// too (pull requests). When it misses something after a change, look first
/// why that no longer happens; then raise its weight ([`Talk::steps`]) or
/// pick a seed that reaches it.
const SEED: u64 = 3027;
const STEPS: u64 = 200;
const THREADS: u64 = 4;
const NODE: &str = "na";

// --- The clock.

/// Nanoseconds since 1970, for the threads of one sequence.
type Clock = &'static AtomicI64;

/// Moves it to `ms` after the beginning.
fn set(clock: Clock, ms: Ms) {
    clock.store((BEGIN * 1000 + ms) * 1_000_000, SeqCst);
}

// --- What every sequence starts from.

struct Template {
    dir: tempfile::TempDir,
    generation: String,
    /// Of the desktop, the phone and each bot.
    keys: Vec<String>,
    phone: i64,
}

fn template() -> &'static Template {
    static T: OnceLock<Template> = OnceLock::new();
    T.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("axe.db")).unwrap();
        for name in NAMES {
            let b: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
            bot::create(&mut conn, &Actor::new("human"), &b, BEGIN).unwrap();
        }
        let r = remote::register(&conn, &json!({"id": NODE, "generation": ""})).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        for name in NAMES {
            node_bind::set_allowed(&tx, name, &[node_bind::of_dispatcher(NODE)]).unwrap();
        }
        tx.commit().unwrap();
        // That a bot is new, and what happens to tasks, wakes it too; that
        // is no part of the models.
        conn.execute_batch("DELETE FROM subscriptions; DELETE FROM bot_wakes")
            .unwrap();
        let key = |who: &str| {
            let t = iam::NewToken {
                principal: who.into(),
                kind: iam::API_KEY.into(),
                ..Default::default()
            };
            iam::mint(&conn, &t, &iam::By::system(), BEGIN).unwrap()
        };
        let (phone, phone_key) = key(iam::OWNER);
        let mut keys = vec![key(iam::OWNER).1, phone_key];
        keys.extend(NAMES.map(|n| key(&format!("bot:{n}")).1));
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .unwrap();
        drop(conn);
        let t = Template {
            generation: r["generation"].as_str().unwrap().into(),
            phone: phone.id,
            dir,
            keys,
        };
        begin(&t);
        t
    })
}

/// The chats [`Talk::new`] begins with, made as their members would.
fn begin(t: &Template) {
    let st = server(&t.dir.path().join("axe.db"));
    let ask = |key: usize, method: &str, path: &str, body: Value| {
        let (status, body) = http(&st, &t.keys[key], None, method, path, &body);
        assert!(status < 300, "{status} {body}");
    };
    for (bot, name) in NAMES.iter().enumerate() {
        let path = format!("/api/bots/{name}/access");
        ask(0, "DELETE", &path, json!({"principal": "local_bots"}));
        ask(0, "POST", &path, json!({"principal": NAMES[1 - bot]}));
    }
    ask(0, "POST", "/api/chats", json!({"with": ["ada"]}));
    ask(0, "PATCH", "/api/chats/1", json!({"archived": true}));
    ask(0, "POST", "/api/chats", json!({"with": ["ada"]}));
    ask(0, "POST", "/api/chats", json!({"with": ["bo"]}));
    ask(2, "POST", "/api/chats", json!({"with": ["bo"]}));
    let conn = st.conn();
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
}

/// The server as it starts, with a short queue for each client.
fn server(path: &Path) -> Arc<State> {
    let mut st = state(path);
    st.no_auth = false;
    st.changes.hub = Arc::new(ChatHub::new(QUEUE));
    Arc::new(st)
}

// --- Requests.

/// A whole response, kept.
struct Kept(Vec<u8>);

impl Write for Kept {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Out for Kept {
    fn tail(&mut self, _: Tail) {
        unreachable!("no file is asked for");
    }
    fn upload(&mut self, _: blob::Upload) {
        unreachable!("no file is sent");
    }
}

/// One request, as the server reads it off a connection.
fn http(
    st: &State,
    key: &str,
    id: Option<&str>,
    method: &str,
    path: &str,
    body: &Value,
) -> (u16, Value) {
    let mut req = request(method, path, body);
    if method == "GET" {
        req.body.clear();
    }
    let headers = &mut req.headers;
    headers.insert("authorization".into(), format!("Bearer {key}"));
    headers.insert(
        "x-axe-protocol".into(),
        crate::version::PROTOCOL.to_string(),
    );
    if let Some(id) = id {
        headers.insert("x-axe-request-id".into(), id.into());
    }
    let mut out = Kept(vec![]);
    serve(st, &req, &mut out, Instant::now()).unwrap();
    let end = out.0.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = std::str::from_utf8(&out.0[..end]).unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    let body = serde_json::from_slice(&out.0[end + 4..]).unwrap_or_default();
    (status, body)
}

// --- What the server says, as the model says it.

fn who(s: &str) -> Who {
    match s.strip_prefix("bot:") {
        Some(b) => Who::Bot(NAMES.iter().position(|n| *n == b).unwrap()),
        None => {
            assert_eq!(s, "owner");
            Who::Owner
        }
    }
}

fn principal(w: Who) -> String {
    match w {
        Who::Owner => "owner".into(),
        Who::Bot(b) => format!("bot:{}", NAMES[b]),
    }
}

/// Milliseconds after the beginning.
fn at(v: &Value) -> Ms {
    let s = v.as_str().unwrap();
    let t = time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339);
    (t.unwrap().unix_timestamp_nanos() / 1_000_000) as Ms - BEGIN * 1000
}

fn second(v: &Value) -> Option<i64> {
    v.as_str().map(|_| at(v) / 1000)
}

fn all_who(v: &Value) -> Vec<Who> {
    let list = v.as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().map(|w| who(w.as_str().unwrap())).collect()
}

fn pair(a: &Value, b: &Value) -> Option<(Id, Id)> {
    Some((a.as_i64()?, b.as_i64()?))
}

fn message(v: &Value) -> Message {
    let f = &v["flags"];
    let press = f["press"].as_object().map(|p| {
        let data = p["data"].as_str().unwrap().to_string();
        assert_eq!(p["label"], data.to_uppercase());
        (p["message"].as_i64().unwrap(), data)
    });
    assert_eq!(v["kind"], if press.is_some() { "button" } else { "text" });
    let held = f["throttled"].as_str().map(|why| {
        let why = match why {
            "repetition" => Held::Repetition,
            "no_reach" => Held::NoReach,
            "pair_cooldown" => Held::PairMinute,
            "pair_budget" => Held::PairHour,
            other => panic!("held back for {other}"),
        };
        (why, all_who(&f["suppressed"]))
    });
    Message {
        id: v["id"].as_i64().unwrap(),
        chat: v["chat_id"].as_i64().unwrap(),
        sender: who(v["sender"].as_str().unwrap()),
        press,
        text: v["text"].as_str().unwrap().into(),
        reply: v["reply_to"].as_i64(),
        cause: v["cause"].as_i64(),
        hops: v["hops"].as_i64().unwrap(),
        at: at(&v["at"]),
        woke: all_who(&f["woke"]),
        held,
        capped: f["hop_capped"] == true,
        run: f["run"].as_i64(),
        key: f["idempotency_key"].as_str().map(Into::into),
        edited: second(&f["edited_at"]),
        deleted: second(&f["deleted_at"]).inspect(|_| assert_eq!(f["deleted"], true)),
        buttons: f["buttons"].is_array(),
        thread: v["thread"].as_object().map(|t| Replies {
            chat: t["chat_id"].as_i64().unwrap(),
            count: t["reply_count"].as_u64().unwrap() as usize,
            last: t["last_at"].as_str().map(|_| at(&t["last_at"])),
            unread: t["unread"].as_u64().unwrap() as usize,
        }),
    }
}

fn chat(v: &Value) -> Shown {
    let of = pair(&v["parent_chat_id"], &v["root_message_id"]);
    assert_eq!(v["kind"], if of.is_some() { "thread" } else { "direct" });
    let members = v["members"].as_array().unwrap().iter().map(|m| Member {
        who: who(m["principal"].as_str().unwrap()),
        manages: m["role"] == "owner",
        read: m["read_seq"].as_i64().unwrap(),
    });
    let mut members: Vec<Member> = members.collect();
    members.sort_by_key(|m| m.who);
    let status = match v["status"].as_str().unwrap() {
        "idle" => Status::Idle,
        "queued" => Status::Queued,
        "working" => Status::Working,
        "archived" => Status::Archived,
        other => panic!("a chat is {other}"),
    };
    assert_eq!(v["archived_at"].is_string(), status == Status::Archived);
    let count = |v: &Value| v.as_u64().unwrap() as usize;
    Shown {
        id: v["id"].as_i64().unwrap(),
        of,
        by: who(v["created_by"].as_str().unwrap()),
        all: v["policy"]["bot_wake"] == "all",
        members,
        last: v["last_message"].as_i64(),
        unread: count(&v["unread"]),
        status,
        threads: v["thread_summary"].as_object().map(|t| {
            (
                count(&t["total"]),
                count(&t["unread"]),
                count(&t["working"]),
            )
        }),
    }
}

fn given(wakes: &Value) -> Vec<Given> {
    let one = |w: &Value| {
        assert_eq!(w["kind"], "message");
        Given {
            message: w["message"]["id"].as_i64().unwrap(),
            text: w["message"]["text"].as_str().unwrap().into(),
            again: w["redelivered"] == true,
        }
    };
    let mut all: Vec<Given> = wakes.as_array().unwrap().iter().map(one).collect();
    all.sort_by_key(|g| g.message);
    all
}

/// A frame; `None`: of something the models leave out.
fn frame(v: &Value) -> Option<Frame> {
    let id = |k: &str| v[k].as_i64().unwrap();
    let of = || -> Of {
        let of = pair(&v["parent_chat_id"], &v["root_message_id"]);
        (id("chat_id"), of)
    };
    Some(match v["type"].as_str().unwrap() {
        "hello" => Frame::Hello(id("last")),
        "ready" => Frame::Ready(id("last")),
        "message" => Frame::Message(of(), message(&v["message"])),
        "message_updated" => Frame::Updated(of(), message(&v["message"])),
        "message_deleted" => Frame::Deleted(of(), message(&v["message"])),
        "chat_changed" => Frame::Changed(of(), chat(&v["chat"])),
        "chat_removed" => Frame::Removed(id("chat_id")),
        "thread_created" => Frame::Threaded {
            chat: id("chat_id"),
            root: id("root_message_id"),
            thread: chat(&v["thread"]),
        },
        "read_cursor_updated" => {
            Frame::Read(of(), who(v["principal"].as_str().unwrap()), id("seq"))
        }
        "context_state_changed" => {
            let bot = NAMES.iter().position(|n| v["bot"] == *n).unwrap();
            assert_eq!(v["context"], format!("axe_chat:{}", id("chat_id")));
            Frame::Context(of(), bot)
        }
        "notification" | "notification_read" => return None,
        other => panic!("an unexpected frame {other}"),
    })
}

// --- Clients.

/// The server's end of a client's wire. Shut, it takes the server's answer
/// to the connection and nothing after it: the greeting is not out yet.
struct Valve {
    io: DuplexStream,
    gate: Arc<Gate>,
    /// The answer went out.
    answered: bool,
}

#[derive(Default)]
struct Gate {
    shut: AtomicBool,
    waits: Mutex<Option<Waker>>,
}

impl Gate {
    fn open(&self) {
        self.shut.store(false, SeqCst);
        if let Some(w) = self.waits.lock().unwrap().take() {
            w.wake();
        }
    }
}

impl AsyncRead for Valve {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for Valve {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        b: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.answered {
            let mut waits = self.gate.waits.lock().unwrap();
            if self.gate.shut.load(SeqCst) {
                *waits = Some(cx.waker().clone());
                return Poll::Pending;
            }
        }
        self.answered |= b.ends_with(b"\r\n\r\n");
        Pin::new(&mut self.io).poll_write(cx, b)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// The client's end. What it writes (its answers to pings) after the server
/// closed is lost; it still reads what the server wrote before.
struct Reader(DuplexStream);

impl AsyncRead for Reader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for Reader {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        b: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match Pin::new(&mut self.0).poll_write(cx, b) {
            Poll::Ready(Err(e)) if e.kind() == ErrorKind::BrokenPipe => Poll::Ready(Ok(b.len())),
            other => other,
        }
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

/// One connection. The server's side of it runs on `rt` alone, so it
/// stands still while the test does not wait for something here.
struct Wire {
    ws: WebSocketStream<Reader>,
    gate: Arc<Gate>,
    _stop: watch::Sender<bool>,
    // Last: what runs on it goes first.
    rt: tokio::runtime::Runtime,
}

/// Turns once in a real second, for waits that must end.
fn alarm() -> watch::Receiver<u32> {
    static A: OnceLock<watch::Receiver<u32>> = OnceLock::new();
    let start = || {
        let (tx, rx) = watch::channel(0);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            tx.send_modify(|n| *n += 1);
        });
        rx
    };
    A.get_or_init(start).clone()
}

/// `f`, or a panic after 30 real seconds.
async fn soon<T>(f: impl std::future::Future<Output = T>) -> T {
    let mut alarm = alarm();
    let late = async {
        for _ in 0..30 {
            alarm.changed().await.unwrap();
        }
    };
    tokio::select! {
        v = f => v,
        () = late => panic!("the server says nothing"),
    }
}

impl Wire {
    /// Connects as a client does; the status of a refusal.
    fn dial(
        st: &Arc<State>,
        clock: Clock,
        key: &str,
        after: Option<Id>,
        held: bool,
    ) -> Result<Wire, u16> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .on_thread_start(move || clock::follow(Some(clock)))
            .build()
            .unwrap();
        let gate = Arc::new(Gate {
            shut: held.into(),
            ..Gate::default()
        });
        let (server, mut client) = tokio::io::duplex(4 << 20);
        let io = Valve {
            io: server,
            gate: Arc::clone(&gate),
            answered: false,
        };
        let (stop_tx, stop) = watch::channel(false);
        let st = Arc::clone(st);
        rt.spawn(async move {
            let one = hyper::service::service_fn(move |req| {
                let (st, stop) = (Arc::clone(&st), stop.clone());
                async move { Ok::<_, std::convert::Infallible>(chat_hub::serve(st, req, stop).await) }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(io), one)
                .with_upgrades()
                .await;
        });
        let after = after.map(|a| format!("?after={a}")).unwrap_or_default();
        let ask = format!(
            "GET /api/chat/ws{after} HTTP/1.1\r\nhost: axe\r\nconnection: Upgrade\r\n\
             upgrade: websocket\r\nsec-websocket-version: 13\r\n\
             sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             authorization: Bearer {key}\r\nx-axe-protocol: {}\r\n\r\n",
            crate::version::PROTOCOL
        );
        let head = rt.block_on(soon(async {
            client.write_all(ask.as_bytes()).await.unwrap();
            let mut head = vec![];
            while !head.ends_with(b"\r\n\r\n") {
                head.push(client.read_u8().await.unwrap());
            }
            String::from_utf8(head).unwrap()
        }));
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        if status != 101 {
            return Err(status);
        }
        let ws = rt.block_on(WebSocketStream::from_raw_socket(
            Reader(client),
            Role::Client,
            None,
        ));
        Ok(Wire {
            ws,
            gate,
            _stop: stop_tx,
            rt,
        })
    }

    /// Lets the server's side run until it wrote all it had, or closed.
    fn serve(&mut self, st: &State, number: i64) -> (Vec<Frame>, Option<u16>) {
        // A sign of the test's own in the quiet chat, after all the rest.
        let mark = CoreEvent::ReadCursorUpdated {
            chat: talk::QUIET_CHAT,
            principal: "mark".into(),
            seq: number,
        };
        let mark = serde_json::to_string(&mark).unwrap();
        st.changes.hub.publish(CHATS, mark.into());
        self.gate.open();
        let ws = &mut self.ws;
        self.rt.block_on(soon(async move {
            let mut frames = vec![];
            loop {
                match ws.next().await {
                    Some(Ok(tungstenite::Message::Text(t))) => {
                        let v: Value = serde_json::from_str(&t).unwrap();
                        if v["principal"] == "mark" {
                            if v["seq"] == number {
                                return (frames, None);
                            }
                            // Another client's: it goes to all of them.
                            continue;
                        }
                        frames.extend(frame(&v));
                    }
                    Some(Ok(tungstenite::Message::Close(c))) => {
                        let code = c.expect("a reason").code.into();
                        return (frames, Some(code));
                    }
                    Some(Ok(_)) => {}
                    other => panic!("the connection broke: {other:?}"),
                }
            }
        }))
    }
}

// --- The server and the model.

struct Rig {
    model: Talk,
    /// `None` only while it restarts.
    st: Option<Arc<State>>,
    dir: tempfile::TempDir,
    clock: Clock,
    wires: Vec<Option<Wire>>,
    node: Option<(Link, mpsc::Receiver<super::Job>)>,
    /// What a node answers an offer with.
    offers: BTreeMap<(usize, Id), (i64, super::Job)>,
    /// The key of each run.
    runs: Vec<String>,
    numbers: u64,
    /// The server's words when it last refused something.
    refused: RefCell<String>,
    /// The first answer to each request that has a number.
    answers: RefCell<BTreeMap<Asked, (u16, Value)>>,
}

/// A request's sender, number, path and body.
type Asked = (String, String, String, String);

impl Drop for Rig {
    fn drop(&mut self) {
        self.wires.clear();
    }
}

/// The first lines in which the two differ, each with what it is part of.
fn same<T: PartialEq + std::fmt::Debug>(what: &str, got: &T, want: &T) -> Result<(), String> {
    if got == want {
        return Ok(());
    }
    let (got, want) = (format!("{got:#?}"), format!("{want:#?}"));
    let (got, want): (Vec<&str>, Vec<&str>) = (got.lines().collect(), want.lines().collect());
    let depth = |l: &str| l.len() - l.trim_start().len();
    let mut out = format!("{what} is not what it should be:");
    let differ = (0..got.len().max(want.len())).filter(|i| got.get(*i) != want.get(*i));
    for i in differ.take(6) {
        let mut path = vec![];
        let mut inner = want.get(i).map_or(0, |l| depth(l));
        for l in want[..i.min(want.len())].iter().rev() {
            if depth(l) < inner {
                inner = depth(l);
                path.push(l.trim());
            } else if depth(l) == inner && l.trim().starts_with("id: ") {
                path.push(l.trim());
            }
        }
        path.reverse();
        let line = |v: &[&str]| v.get(i).map_or("nothing", |l| l.trim()).to_string();
        let (a, b) = (line(&got), line(&want));
        out += &format!("\n  {} {a}   not: {b}", path.join(" "));
    }
    Err(out)
}

fn answered(got: &Answer, want: &Answer) -> Result<(), String> {
    match want.is(got) {
        true => Ok(()),
        false => same("the answer", got, want),
    }
}

impl Rig {
    fn new(clock: Clock) -> Rig {
        set(clock, 0);
        let t = template();
        let dir = tempfile::tempdir().unwrap();
        std::fs::copy(t.dir.path().join("axe.db"), dir.path().join("axe.db")).unwrap();
        let mut rig = Rig {
            model: Talk::new(),
            st: Some(server(&dir.path().join("axe.db"))),
            dir,
            clock,
            wires: CLIENTS.map(|_| None).into(),
            node: None,
            offers: BTreeMap::new(),
            runs: vec![],
            numbers: 0,
            refused: RefCell::default(),
            answers: RefCell::default(),
        };
        rig.connect_node();
        rig
    }

    fn st(&self) -> &Arc<State> {
        self.st.as_ref().expect("the server runs")
    }

    fn key(&self, k: Key) -> &str {
        let keys = &template().keys;
        match k {
            Key::Desk => &keys[0],
            Key::Phone => &keys[1],
            Key::Bot(b) => &keys[2 + b],
            Key::Run(r) => &self.runs[r as usize - 1],
        }
    }

    // --- The node.

    fn connect_node(&mut self) {
        let st = Arc::clone(self.st());
        let generation = &template().generation;
        let me = json!({"id": NODE, "generation": generation, "relay_ids": true,
            "protocol": crate::version::PROTOCOL});
        let r = call(&st, "POST", "/api/dispatcher/register", &me);
        assert_eq!(r.status, 200, "{}", text(&r));
        let path = format!("/api/dispatcher/connect?id={NODE}&generation={generation}&instance=i");
        let mut req = request("GET", &path, &json!({}));
        for (k, v) in [
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("sec-websocket-version", "13"),
            ("upgrade", "websocket"),
        ] {
            req.headers.insert(k.into(), v.into());
        }
        let link = handshake(&st, &req).unwrap();
        let (sender, jobs) = mpsc::channel(MUX_QUEUE);
        let slot = Slot {
            connection: link.connection.clone(),
            instance: link.instance.clone(),
            sender,
        };
        st.relay.lock().unwrap().insert(link.id.clone(), slot);
        let scope = link.scope.clone();
        st.push
            .connected(&link.id, &link.connection, &link.generation, scope);
        st.changes.bump(&Topics::of([Topic::Node]));
        let room = json!({"kind": "node_telemetry", "telemetry":
            {"tasks_free": 50, "bots_free": null, "tasks": true, "bots": true}});
        super::unasked(&st, &link, &room).unwrap();
        self.node = Some((link, jobs));
    }

    fn operation(&mut self, op: &str, body: Value) -> Value {
        self.numbers += 1;
        let v = json!({"dispatcher": NODE, "generation": template().generation,
            "operation_id": format!("op-{}", self.numbers), "op": op, "body": body});
        let r = call(self.st(), "POST", "/api/dispatcher/operation", &v);
        assert_eq!(r.status, 200, "{op}: {}", text(&r));
        parsed(&r)
    }

    fn pass(&mut self) -> Result<(), String> {
        crate::server::scheduler::pass(self.st()).map_err(|e| format!("the pass: {e:#}"))?;
        let mut seen = vec![];
        while let Ok(job) = self.node.as_mut().unwrap().1.try_recv() {
            let q = &job.query;
            assert_eq!(q["kind"], "dispatch_bot", "{q}");
            let bot = NAMES.iter().position(|n| q["work"]["bot"] == *n).unwrap();
            let context = q["work"]["context"].as_str().unwrap();
            let chat = context.strip_prefix("axe_chat:").unwrap().parse().unwrap();
            seen.push((bot, chat));
            let fence = q["fence_token"].as_i64().unwrap();
            self.offers.insert((bot, chat), (fence, job));
        }
        self.model.passed(&seen)
    }

    fn claim(&mut self, bot: usize, chat: Id) -> Result<(), String> {
        let (fence, job) = self.offers.remove(&(bot, chat)).unwrap();
        self.numbers += 1;
        let claim = format!("dispatch:{}", self.numbers);
        let body = json!({"bot": NAMES[bot], "context": format!("axe_chat:{chat}"),
            "agent": "x", "claim": claim, "fence": fence});
        let got = self.operation("bot_claim", body);
        let run = got["run"].as_i64().map(|r| (r, given(&got["wakes"])));
        (job.reply)(json!({"status": if run.is_some() { "accepted" } else { "stale_fence" }}));
        let want = self.model.claim(bot, chat);
        same("what the run was given", &run, &want)?;
        if let Some((run, _)) = run {
            let key = self.operation("run_token", json!({"run": run, "fence": fence}));
            self.runs.push(key["token"].as_str().unwrap().into());
        }
        Ok(())
    }

    fn end_run(&mut self, run: Id, clean: bool) {
        let (code, reason) = match clean {
            true => (json!(0), "exit"),
            false => (json!(null), "dispatcher_stopped"),
        };
        let v = json!({"run": run, "code": code, "reason": reason});
        self.operation("bot_finish", v);
    }

    // --- Requests.

    fn send(&self, key: Key, ask: &Ask, own: Option<&String>, id: Option<u64>) -> Answer {
        let one = |c: &Id| format!("/api/chats/{c}");
        let of = |c: &Id, m: &Id| format!("/api/chats/{c}/messages/{m}");
        let reach = |to: usize| format!("/api/bots/{}/access", NAMES[to]);
        let (method, path, mut body) = match ask {
            Ask::Post {
                chat,
                text,
                reply,
                buttons,
            } => {
                let mut b = json!({ "text": text });
                if let Some(r) = reply {
                    b["reply_to"] = json!(r);
                }
                if *buttons {
                    b["buttons"] = json!([["YES", "yes"], ["NO", "no"]]);
                }
                ("POST", one(chat) + "/messages", b)
            }
            Ask::Press { chat, id, data } => {
                ("POST", of(chat, id) + "/press", json!({ "data": data }))
            }
            Ask::Start { chat, text } => ("POST", one(chat) + "/threads", json!({ "text": text })),
            Ask::Open { chat, id } => ("POST", of(chat, id) + "/thread", json!({})),
            Ask::Edit { chat, id, text } => ("PATCH", of(chat, id), json!({ "text": text })),
            Ask::Delete { chat, id } => ("PATCH", of(chat, id), json!({"delete": true})),
            Ask::Archive { chat, on } => ("PATCH", one(chat), json!({ "archived": on })),
            Ask::Wake { chat, all } => {
                let wake = if *all { "all" } else { "mention" };
                ("PATCH", one(chat), json!({ "bot_wake": wake }))
            }
            Ask::Add { chat, who } => (
                "POST",
                one(chat) + "/members",
                json!({"member": principal(*who)}),
            ),
            Ask::Remove { chat, who } => {
                let path = format!("{}/members/{}", one(chat), principal(*who));
                ("DELETE", path, json!({}))
            }
            Ask::Read { chat, seq } => ("POST", one(chat) + "/read", json!({ "seq": seq })),
            Ask::New(with) => {
                let with: Vec<String> = with.iter().map(|w| principal(*w)).collect();
                ("POST", "/api/chats".into(), json!({ "with": with }))
            }
            Ask::Pair(b) => ("POST", "/api/chats/pair".into(), json!({"with": NAMES[*b]})),
            Ask::Reach { from, to, on } => (
                if *on { "POST" } else { "DELETE" },
                reach(*to),
                json!({"principal": NAMES[*from]}),
            ),
            Ask::Take { run, urgent } => {
                let bot = self.model.chats.runs[*run as usize - 1].bot;
                let hook = if *urgent { "pre-tool" } else { "post-tool" };
                let path = format!("/api/bots/{}/inbox", NAMES[bot]);
                (
                    "POST",
                    path,
                    json!({"run": run, "take": true, "hook": hook}),
                )
            }
        };
        if ask.keyed() {
            body["client"] = json!("test");
        }
        if let Some(own) = own {
            body["idempotency_key"] = json!(own);
        }
        let id = id.map(|n| format!("r{n}"));
        let (status, v) = http(
            self.st(),
            self.key(key),
            id.as_deref(),
            method,
            &path,
            &body,
        );
        // Sent again, it has its first answer to the letter, unless the key
        // does not work any more.
        if let Some(id) = id.as_ref().filter(|_| status != 401) {
            let sent = (format!("{key:?}"), id.clone(), path, body.to_string());
            let first = (status, v.clone());
            let mut answers = self.answers.borrow_mut();
            let kept = answers.entry(sent).or_insert_with(|| first.clone());
            assert_eq!(*kept, first, "the answer to a request sent again");
        }
        let body = match (status, ask) {
            (429, _) => {
                let s = v["retry_after"].as_i64().unwrap();
                Body::Wait(s, s)
            }
            (300.., _) => {
                self.refused.replace(v["error"].to_string());
                Body::No
            }
            (_, Ask::Post { .. } | Ask::Press { .. } | Ask::Edit { .. } | Ask::Delete { .. }) => {
                Body::Message(message(&v))
            }
            (_, Ask::Start { .. }) => Body::Started(message(&v["message"]), chat(&v["thread"])),
            (_, Ask::Read { .. }) => Body::Read(v["read_seq"].as_i64().unwrap()),
            (_, Ask::Reach { .. }) => Body::Reach(v["changed"] == true),
            (_, Ask::Take { .. }) => Body::Given(given(&v["wakes"])),
            _ => Body::Chat(chat(&v)),
        };
        Answer { status, body }
    }

    fn ask(&mut self, key: Key, a: &Ask) -> Result<(), String> {
        let got = self.send(key, a, None, None);
        answered(&got, &self.model.ask(key, a, None, None))
    }

    fn arrive(&mut self, i: usize, heard: bool) -> Result<(), String> {
        let s = &self.model.requests[i];
        let got = self.send(s.key, &s.ask, s.own.as_ref(), Some(self.model.arrives(i)));
        answered(&got, &self.model.arrive(i, heard)?)
    }

    /// Something else, under the number request `i` had.
    fn reuse(&mut self, i: usize) -> Result<(), String> {
        let s = &self.model.requests[i];
        let (key, id) = (s.key, s.number());
        let other = Ask::Read {
            chat: 2,
            seq: 1_000_000,
        };
        let got = self.send(key, &other, None, Some(id));
        answered(&got, &self.model.ask(key, &other, None, Some(id)))
    }

    /// Request `i` once more, from another key.
    fn borrow(&mut self, i: usize, key: Key) -> Result<(), String> {
        let s = &self.model.requests[i];
        let got = self.send(key, &s.ask, s.own.as_ref(), Some(s.number()));
        answered(&got, &self.model.borrow(i, key))
    }

    // --- Clients.

    fn dial(&mut self, i: usize, held: bool) -> Result<(), String> {
        let c = &self.model.clients[i];
        let wire = Wire::dial(self.st(), self.clock, self.key(c.key), c.had, held);
        let let_in = self.model.dial(i);
        same("whether it may connect", &wire.is_ok(), &let_in)?;
        match wire {
            Ok(w) => self.wires[i] = Some(w),
            Err(status) => return same("why it may not connect", &status, &401),
        }
        match held {
            true => Ok(()),
            false => self.serve(i),
        }
    }

    fn serve(&mut self, i: usize) -> Result<(), String> {
        let st = Arc::clone(self.st());
        self.numbers += 1;
        let wire = self.wires[i].as_mut().unwrap();
        let (frames, closed) = wire.serve(&st, self.numbers as i64);
        if closed.is_some() {
            self.wires[i] = None;
        }
        self.model.serve(i, closed, &frames)?;
        // Closed for that alone: it says so and no more.
        assert!(closed != Some(RELOAD) || !self.model.connected(i));
        Ok(())
    }

    // --- Steps.

    fn time_passes(&mut self) {
        set(self.clock, self.model.chats.now);
        renew(self.st(), NODE).unwrap();
        remote::heartbeat(&self.st().conn(), NODE, &template().generation).unwrap();
    }

    fn restart(&mut self) {
        self.wires.iter_mut().for_each(|w| *w = None);
        self.node = None;
        let old = self.st.take().unwrap();
        assert_eq!(Arc::strong_count(&old), 1, "the old server is gone");
        drop(old);
        self.st = Some(server(&self.dir.path().join("axe.db")));
        self.connect_node();
    }

    fn take(&mut self, step: &Step) -> Result<(), String> {
        match step {
            Step::Do(key, a) => self.ask(*key, a)?,
            Step::Burst(key, chat, again, n, gap) => {
                for _ in 0..*n {
                    let a = Ask::Post {
                        chat: *chat,
                        text: self.model.text(*again),
                        reply: None,
                        buttons: false,
                    };
                    self.ask(*key, &a)?;
                    if *gap > 0 {
                        self.take(&Step::Later(*gap))?;
                    }
                }
            }
            Step::Each(bot) => {
                for chat in self.model.with(*bot) {
                    let a = Ask::Post {
                        chat,
                        text: self.model.text(false),
                        reply: None,
                        buttons: false,
                    };
                    self.ask(Key::Desk, &a)?;
                }
                self.take(&Step::Later(axe_model::chat::QUIET))?;
            }
            Step::Arrive(i, heard) => self.arrive(*i, *heard)?,
            Step::Reuse(i) => self.reuse(*i)?,
            Step::Borrow(i, key) => self.borrow(*i, *key)?,
            Step::Pass => self.pass()?,
            Step::Claim(b, c) => self.claim(*b, *c)?,
            Step::End(run, clean) => self.end_run(*run, *clean),
            Step::Later(ms) => {
                for i in self.model.sleepers(*ms) {
                    self.wires[i] = None;
                }
            }
            Step::Dial(i, held) => self.dial(*i, *held)?,
            Step::Serve(i) => self.serve(*i)?,
            Step::Cut(i) => self.wires[*i] = None,
            Step::Revoke => {
                let path = format!("/api/tokens/{}", template().phone);
                let key = self.key(Key::Desk);
                let (status, v) = http(self.st(), key, None, "DELETE", &path, &json!({}));
                assert_eq!(status, 200, "{v}");
            }
            Step::Relink => self.connect_node(),
            Step::Restart => self.restart(),
            Step::Send(..) | Step::Lose(_) | Step::GiveUp(_) | Step::Again(..) => {}
            Step::Hear(..) => {}
        }
        self.model.take(step)?;
        self.time_passes();
        Ok(())
    }

    fn get(&self, key: Key, path: &str) -> (u16, Value) {
        http(self.st(), self.key(key), None, "GET", path, &json!(null))
    }

    /// Every chat a reader sees, in the order it is shown them.
    fn compare_list(&self, key: Key) -> Result<(), String> {
        let reader = self.model.who(key);
        let (_, v) = self.get(key, "/api/chats?archived=1");
        let list: Vec<Shown> = v["chats"].as_array().unwrap().iter().map(chat).collect();
        let want = self.model.chats.list(reader);
        same(&format!("the list for {reader}"), &list, &want)
    }

    /// One chat and its messages.
    fn compare(&self, key: Key, id: Id) -> Result<(), String> {
        let c = &self.model.chats;
        let reader = self.model.who(key);
        let sees = if c.sees(reader, id) { 200 } else { 404 };
        let (status, v) = self.get(key, &format!("/api/chats/{id}"));
        same("whether it may see the chat", &status, &sees)?;
        let (status, log) = self.get(key, &format!("/api/chats/{id}/messages?limit=500"));
        same("whether it may read the chat", &status, &sees)?;
        if sees == 404 {
            return Ok(());
        }
        same(
            &format!("the chat for {reader}"),
            &chat(&v),
            &c.show(reader, id),
        )?;
        let got = log["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(message)
            .collect();
        let what = format!("chat {id} for {reader}");
        same(&what, &got, &c.read_log(reader, id))
    }

    fn checked(&mut self, step: &Step) -> Result<(), String> {
        let (before, views) = (self.model.shape(), self.model.views());
        if let Err(e) = self.take(step) {
            return Err(format!("{e}\n(it last refused: {})", self.refused.borrow()));
        }
        let changed = before != self.model.shape();
        self.model.chats.cov.step(&step.kind(), changed);
        self.model.settle();
        // These change nothing that a reader could see.
        let unseen = matches!(
            step,
            Step::Send(..)
                | Step::Lose(_)
                | Step::GiveUp(_)
                | Step::Again(..)
                | Step::Hear(..)
                | Step::Cut(_)
                | Step::Dial(..)
                | Step::Serve(_)
                | Step::Pass
                | Step::Relink
        );
        if !unseen {
            let (key, chat, all) = self.model.look(step);
            self.compare(key, chat)?;
            if all {
                self.compare_list(key)?;
            }
        }
        self.model.announced(&views)
    }

    fn calm(&mut self) -> Result<(), String> {
        let said = |s: &Step, e: String| format!("then, to come to rest, {s}: {e}");
        for _ in 0..2000 {
            let Some(s) = self.model.calm() else {
                return Ok(());
            };
            self.checked(&s).map_err(|e| said(&s, e))?;
        }
        Err("it does not come to rest".into())
    }
}

impl Subject for Rig {
    type Step = Step;

    fn steps(&self) -> Vec<(u64, Step)> {
        self.model.steps()
    }

    fn can(&self, step: &Step) -> bool {
        self.model.can(step)
    }

    fn step(&mut self, step: &Step) -> Result<(), String> {
        self.checked(step)
    }

    /// Every run answers what it was given and ends, and its answer wakes
    /// the other bot. That stops by itself.
    fn end(&mut self) -> Result<(), String> {
        let rounds = 4 * (axe_model::chat::MAX_HOPS as usize + 1);
        for _ in 0..rounds {
            self.calm()?;
            if self.model.rests() {
                break;
            }
            let mut todo = vec![];
            for (i, r) in self.model.chats.runs.iter().enumerate() {
                if r.open {
                    let run = i as Id + 1;
                    let answer = Ask::Post {
                        chat: r.chat,
                        // New words each time: only the chain's length stops it.
                        text: self.model.text(false),
                        reply: None,
                        buttons: false,
                    };
                    todo.push(Step::Do(Key::Run(run), answer));
                    todo.push(Step::End(run, true));
                }
            }
            todo.extend([Step::Later(1000), Step::Pass]);
            for s in todo {
                self.checked(&s)
                    .map_err(|e| format!("then, as every bot answers, {s}: {e}"))?;
            }
        }
        self.calm()?;
        if !self.model.rests() {
            return Err("the bots never stop answering each other".into());
        }
        for key in [Key::Desk, Key::Bot(0), Key::Bot(1)] {
            self.compare_list(key)?;
            for chat in self.model.chats.ids().collect::<Vec<_>>() {
                self.compare(key, chat)?;
            }
        }
        self.model.calmed()
    }
}

fn number(var: &str) -> Option<u64> {
    std::env::var(var).ok().and_then(|v| v.parse().ok())
}

/// The sequences of one seed, shared by [`THREADS`]; what they reached, or
/// the first that failed.
fn run(seed: u64, cases: u64) -> Coverage {
    let parts: Vec<_> = (0..THREADS)
        .map(|n| std::thread::spawn(move || part(seed, cases, n)))
        .collect();
    let mut all = Coverage::default();
    let mut failed = vec![];
    for p in parts {
        match p.join().expect("a failed step is caught") {
            Ok(reached) => all.merge(&reached),
            Err(f) => failed.push(f),
        }
    }
    if let Some(f) = failed.iter().min_by_key(|f| f.case) {
        panic!("the server and the model disagree\n{f}");
    }
    all
}

/// The sequences of thread `n`, on a clock of their own.
fn part(seed: u64, cases: u64, n: u64) -> Result<Coverage, Failure<Step>> {
    let mut all = Coverage::default();
    let config = Config {
        seed,
        cases,
        part: (n, THREADS),
        steps: STEPS,
        tries: number("AXE_MBT_TRIES").unwrap_or(3000),
    };
    let clock: Clock = Box::leak(Box::default());
    set(clock, 0);
    clock::follow(Some(clock));
    let r = explore(
        config,
        || Rig::new(clock),
        |rig: Rig| {
            all.merge(&rig.model.chats.cov);
            all.sequences += 1;
        },
    );
    clock::follow(None);
    r.map(|()| all)
}

/// Half as many as the suites beside this one: a sequence takes longer.
fn cases() -> u64 {
    let all = std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(600);
    (all / 2).max(1)
}

/// The report on what `seed` reached, printed and (`AXE_MBT_REPORT`) kept.
fn report(seed: u64, reached: &Coverage) {
    let title = format!("Chat and Retry, on the server (seed {seed})");
    let report = reached.report(&title, &talk::declared());
    if let Ok(dir) = std::env::var("AXE_MBT_REPORT") {
        std::fs::create_dir_all(&dir).unwrap();
        let file = format!("chat-retry-{seed}.md");
        std::fs::write(Path::new(&dir).join(file), &report).unwrap();
    }
    println!("{report}");
}

/// The pinned seed: every declared state, transition, guard, fault and join
/// must really have happened.
#[test]
fn a_message_wakes_once_and_every_client_hears_of_it() {
    let reached = run(SEED, cases());
    report(SEED, &reached);
    let missing = reached.missing(&talk::declared());
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn another_chat_seed_agrees_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        report(seed, &run(seed, cases()));
    }
}

/// The limits the model counts by are the server's.
#[test]
fn the_model_knows_the_limits() {
    use axe_core::messaging as m;
    use axe_model::chat as c;
    assert_eq!(m::MAX_HOPS, c::MAX_HOPS);
    assert_eq!(m::PAIR_WINDOW_MAX as usize, c::PAIR_MINUTE);
    assert_eq!(m::PAIR_HOUR_MAX as usize, c::PAIR_HOUR);
    assert_eq!(m::REPEAT_MAX, c::REPEATS);
    assert_eq!(m::BOT_RATE_PER_MINUTE as usize, c::RATE);
    assert_eq!(
        (bot::QUIET_MS, bot::BURST_CAP_SECONDS),
        (c::QUIET, c::BURST)
    );
    assert_eq!(BOTS, NAMES.len());
}
