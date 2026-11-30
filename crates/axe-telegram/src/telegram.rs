//! Telegram gateway inside `axe server`: one long-poll thread per configured
//! bot token, the inbound security filter, owner commands, and the outbound
//! Bot API calls behind `axe bot tg`. Tokens stay in this process; agents
//! talk to Telegram only through the server. Design:
//! `docs/design/bots.md` ("Telegram and security", "Wake delivery").
//!
//! Every method and field used here was checked against
//! <https://core.telegram.org/bots/api> (Bot API 10.3).
//!
//! Stored inbound rows use the Telegram `message_id` for messages. Rows that
//! are not a Telegram message of their own (kinds `edit`, `button`,
//! `reaction`) store the `update_id` instead, so each one is unique and a
//! redelivered update dedupes; they point at their target through `edit_of` or
//! `reply_to` (local ids).
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::ask;
use crate::board;
use crate::bot::{self, NewMessage};
use crate::config;
pub use crate::core::Axe;
use crate::db::{Actor, Forbidden};
use crate::routing::{self, Account, Routing};
use crate::runtime_views::Clock;
use crate::tg_board;
use crate::transcribe;

pub use crate::channel::{
    check_buttons, check_upload, get_message, history, pct_encode, safe_name, SendOpts,
    StoredMessage, CALLBACK_DATA_LIMIT, PHOTO_UPLOAD_LIMIT, UPLOAD_LIMIT,
};

/// Update types requested explicitly: the default excludes `message_reaction`.
pub const ALLOWED_UPDATES: [&str; 5] = [
    "message",
    "edited_message",
    "callback_query",
    "my_chat_member",
    "message_reaction",
];
/// `sendMessage` text limit, counted in UTF-16 units (never fewer than characters).
pub const TEXT_LIMIT: usize = 4096;
/// `getFile` downloads files up to 20 MB.
pub const DOWNLOAD_LIMIT: u64 = 20 * 1024 * 1024;
/// `answerCallbackQuery` text is 0-200 characters.
const TOAST_LIMIT: usize = 200;
/// `typing` lasts 5 s or less; a live run's chats get it again this often.
const TYPING_REFRESH: Duration = Duration::from_secs(4);
/// Reaction set on every accepted owner message.
pub const ACK_EMOJI: &str = "👀";
/// About one message per second per chat.
const SEND_INTERVAL: Duration = Duration::from_secs(1);
const SEND_ATTEMPTS: usize = 3;
/// Wait before the first retry of a transient send failure
/// ([`ApiError::transient`]); it doubles for each later attempt.
const SEND_RETRY: Duration = Duration::from_secs(1);
/// Most messages one `send` may split into (sends are about 1 s apart).
pub const MAX_PARTS: usize = 20;
const MAX_RETRY_AFTER: u64 = 60;
/// At most one security alert to the owner per interval.
const ALERT_INTERVAL: Duration = Duration::from_secs(60);
/// Attempts at one update before it is skipped (recorded as an event).
const UPDATE_ATTEMPTS: u32 = 3;
/// The owner commands [`command`] routes, with the description each bot's
/// `/` menu shows ([`Gateway::publish_commands`]). `BotCommand`: the command
/// is 1-32 lowercase letters, digits and underscores; the description 1-256
/// characters. `/web` is listed only with `[telegram] web_login`
/// ([`WEB_COMMAND`]).
pub const OWNER_COMMANDS: [(&str, &str); 13] = [
    (
        "status",
        "This bot: state, live run, wakes, services, schedules",
    ),
    (
        "node",
        "The machine: CPU, memory, disk, runs by kind, versions",
    ),
    (
        "cost",
        "All of axe's spend over 7 days; buttons pick a breakdown (/cost BOT: one bot)",
    ),
    ("goals", "This bot's goals and budgets"),
    ("services", "This bot's services and their state"),
    ("routines", "Routines this bot owns, next fire"),
    ("stop", "Stop the live run; queued wakes are kept"),
    ("pause", "Pause: no new wakes, stop the live run"),
    ("resume", "Resume a paused bot"),
    ("reset", "Clear the session; the next run starts fresh"),
    ("runtimes", "Accounts, their logins, and routing"),
    (
        "board",
        "This chat's board pin: /board pin on|off, /board repost off|CRON",
    ),
    (
        "web",
        "A sign-in link to the web portal (works once, 10 min)",
    ),
];
/// The bot event kind recorded for each owner command, body
/// `{"command": NAME}`: the name only, no argument.
pub const COMMAND_EVENT: &str = "command";
/// The owner command that replies with a web login link; it is in the menu
/// and answers with a link only when `[telegram] web_login` is on.
pub const WEB_COMMAND: &str = "web";
/// The `/web` reply when `[telegram] web_login` is off.
const WEB_OFF: &str = "The web portal is not enabled on this install.";
/// The `/web` reply in a group, whose other members would see the link.
const WEB_GROUP: &str = "A sign-in link goes only to my private chat: send /web there.";
/// Callback data of the `/runtimes` screens and runtime cards (store doc
/// harvis/research/20261130-runtime-tg-ux-proposal-v2.md): `runtimes` the
/// accounts list (A1), `rtacct:<runtime>` one account (A2), `rtnew` pick a
/// provider (A3), `rtadd:<harness>` add one and pick a login (A4),
/// `rtlogin:<runtime>` its login methods, `rtlogin:<runtime>:<method>` start
/// that login, `rtx:<runtime>` cancel a login (a new account that never
/// logged in is dropped), `rtrm:<runtime>` confirm a removal (A6),
/// `rtrm!:<runtime>` remove, `rtroute` the routing view (R1, read only) and
/// `rtdone` close a card. On a screen a press edits it in place; on a card it
/// replies with the screen. Routing has no buttons of its own: the owner
/// asks the bot in free text.
const RUNTIMES_BUTTON: &str = "runtimes";
const ACCOUNT_BUTTON: &str = "rtacct:";
const NEW_BUTTON: &str = "rtnew";
const ADD_BUTTON: &str = "rtadd:";
const LOGIN_BUTTON: &str = "rtlogin:";
const LOGIN_CANCEL: &str = "rtx:";
const REMOVE_BUTTON: &str = "rtrm:";
const REMOVE_CONFIRM: &str = "rtrm!:";
const ROUTING_BUTTON: &str = "rtroute";
const DONE_BUTTON: &str = "rtdone";
/// Buttons of the retired mixed `/runtimes` row (primary, backup, no
/// backup, cancel a removal): a press on an old message only gets a toast.
const RETIRED_BUTTONS: &[&str] = &["rtpri:", "rtbak:", "rtbak-", "rtrm-"];
const RETIRED_TOAST: &str =
    "This button is retired: /runtimes shows accounts; tell me to change routing.";
/// Callback data prefix of the `/cost` reply's buttons: `cost:<group>`
/// shows that breakdown ([`crate::owner_views::COST_SPLITS`]), `cost:` the daily
/// bars again.
const COST_BUTTON: &str = "cost:";

/// A press on a `/runtimes` screen's or runtime card's button, by its
/// callback data.
#[derive(Debug, PartialEq)]
enum RuntimePress<'a> {
    List,
    Account(&'a str),
    New,
    Add(&'a str),
    /// Log in: the runtime's login methods.
    Menu(&'a str),
    Login(&'a str, &'a str),
    CancelLogin(&'a str),
    Remove(&'a str),
    Confirm(&'a str),
    Routing,
    Done,
    Retired,
}

impl<'a> RuntimePress<'a> {
    fn parse(data: &'a str) -> Option<RuntimePress<'a>> {
        match data {
            RUNTIMES_BUTTON => return Some(RuntimePress::List),
            NEW_BUTTON => return Some(RuntimePress::New),
            ROUTING_BUTTON => return Some(RuntimePress::Routing),
            DONE_BUTTON => return Some(RuntimePress::Done),
            _ => {}
        }
        if RETIRED_BUTTONS.iter().any(|r| data.starts_with(r)) {
            return Some(RuntimePress::Retired);
        }
        if let Some(n) = data.strip_prefix(ACCOUNT_BUTTON) {
            return Some(RuntimePress::Account(n));
        }
        if let Some(n) = data.strip_prefix(LOGIN_CANCEL) {
            return Some(RuntimePress::CancelLogin(n));
        }
        if let Some(l) = data.strip_prefix(LOGIN_BUTTON) {
            return Some(match l.split_once(':') {
                Some((name, method)) => RuntimePress::Login(name, method),
                None => RuntimePress::Menu(l),
            });
        }
        if let Some(n) = data.strip_prefix(REMOVE_CONFIRM) {
            return Some(RuntimePress::Confirm(n));
        }
        if let Some(n) = data.strip_prefix(REMOVE_BUTTON) {
            return Some(RuntimePress::Remove(n));
        }
        let h = data.strip_prefix(ADD_BUTTON)?;
        crate::harness::known(h).then_some(RuntimePress::Add(h))
    }
}

/// A screen: its text and keyboard rows of (label, callback data).
type Screen = (String, Vec<Vec<(String, String)>>);

fn button(label: impl Into<String>, data: impl Into<String>) -> (String, String) {
    (label.into(), data.into())
}

/// Keyboard rows without buttons whose callback data Telegram would refuse.
fn fit(rows: Vec<Vec<(String, String)>>) -> Vec<Vec<(String, String)>> {
    rows.into_iter()
        .map(|r| {
            r.into_iter()
                .filter(|(_, d)| d.len() <= CALLBACK_DATA_LIMIT)
                .collect::<Vec<_>>()
        })
        .filter(|r| !r.is_empty())
        .collect()
}

/// The flat buttons and row sizes [`keyboard`] takes.
fn flat(rows: &[Vec<(String, String)>]) -> (Vec<(String, String)>, Vec<usize>) {
    (rows.concat(), rows.iter().map(Vec::len).collect())
}

/// The accounts list (A1): one button per account (`!` when it needs the
/// owner, three a row), Add account and Routing; with no account, one
/// login button per provider. A node that does not manage its runtimes
/// gets no buttons.
fn accounts_screen(r: &Routing, c: &Clock) -> Screen {
    let text = crate::runtime_views::accounts_text(r, c);
    if !r.managed {
        return (text, vec![]);
    }
    if r.accounts.is_empty() {
        let row = crate::harness::HARNESSES
            .iter()
            .map(|h| {
                button(
                    format!("Log in {}", h.display),
                    format!("{ADD_BUTTON}{}", h.name),
                )
            })
            .collect();
        return (text, fit(vec![row]));
    }
    let mut rows: Vec<Vec<(String, String)>> = r
        .accounts
        .chunks(3)
        .map(|c| {
            c.iter()
                .map(|a| {
                    let mark = if a.attention() { " !" } else { "" };
                    button(
                        format!("{}{mark}", routing::display(&a.name)),
                        format!("{ACCOUNT_BUTTON}{}", a.name),
                    )
                })
                .collect()
        })
        .collect();
    rows.push(vec![button("Add account", NEW_BUTTON)]);
    rows.push(vec![button("Routing →", ROUTING_BUTTON)]);
    (text, fit(rows))
}

/// One account (A2): Log in when it needs one, Remove…, Back.
fn account_screen(r: &Routing, a: &Account, c: &Clock) -> Screen {
    let mut rows = vec![];
    let can_login = !crate::runtime::login_methods(&a.harness).is_empty();
    if r.managed && can_login && a.state == crate::runtime::NEEDS_LOGIN {
        rows.push(vec![button("Log in", format!("{LOGIN_BUTTON}{}", a.name))]);
    }
    if r.managed {
        rows.push(vec![button(
            "Remove…",
            format!("{REMOVE_BUTTON}{}", a.name),
        )]);
    }
    rows.push(vec![button("Back", RUNTIMES_BUTTON)]);
    (crate::runtime_views::account_text(a, c), fit(rows))
}

/// Pick a provider (A3).
fn add_screen() -> Screen {
    let row = crate::harness::HARNESSES
        .iter()
        .map(|h| button(h.display, format!("{ADD_BUTTON}{}", h.name)))
        .collect();
    (
        crate::runtime_views::add_text(),
        fit(vec![row, vec![button("Cancel", RUNTIMES_BUTTON)]]),
    )
}

/// A login method's button label.
fn method_label(method: &str, label: &str) -> String {
    match method {
        "device" if label == "web sign-in" => "Sign in on web".into(),
        "device" => "Device code".into(),
        "token" => "Paste token".into(),
        "api_key" => "Paste API key".into(),
        _ => capitalize(label),
    }
}

/// Log in runtime `name` of `harness` (A4): its methods, then Cancel.
fn login_screen(name: &str, harness: &str) -> Screen {
    let methods: Vec<(String, String)> = crate::runtime::login_methods(harness)
        .iter()
        .map(|(m, _, label)| button(method_label(m, label), format!("{LOGIN_BUTTON}{name}:{m}")))
        .collect();
    // The first method alone (the web sign-in), the pasted ones together.
    let mut rows = match methods.split_first() {
        Some((first, rest)) if methods.len() > 2 => vec![vec![first.clone()], rest.to_vec()],
        _ => vec![methods],
    };
    rows.push(vec![button("Cancel", format!("{LOGIN_CANCEL}{name}"))]);
    (crate::runtime_views::login_text(name, harness), fit(rows))
}

/// Confirm removing `a` (A6): Keep, or Remove.
fn remove_screen(r: &Routing, a: &Account) -> Screen {
    let text = crate::runtime_views::remove_text(a, r.primary_of(&a.name).len());
    let rows = vec![
        vec![button("Keep", format!("{ACCOUNT_BUTTON}{}", a.name))],
        vec![button(
            format!("Remove {}", routing::display(&a.name)),
            format!("{REMOVE_CONFIRM}{}", a.name),
        )],
    ];
    (text, fit(rows))
}

/// The routing view (R1): read only, one button back.
fn routing_screen(r: &Routing, me: &str, c: &Clock) -> Screen {
    (
        crate::runtime_views::routing_text(r, Some(me), c),
        vec![vec![button("← Runtimes", RUNTIMES_BUTTON)]],
    )
}

/// A runtime card's buttons (A5, A7), and whether it is a state card that
/// closes when the account works again (`flags.runtime_alert`) rather than
/// a one-off outcome (`flags.runtime_ready`).
fn card_buttons(a: &Value, r: &Routing) -> (Vec<(String, String)>, bool) {
    use crate::runtime::{
        ADD_REMOVED, DEGRADED, LIMITED, LOGIN_FAILED, LOGIN_OK, NEARLY_OUT, NEEDS_LOGIN, REMOVED,
    };
    let name = a["runtime"].as_str().unwrap_or_default();
    let harness = a["harness"].as_str().unwrap_or_default();
    let runtimes = || button("Runtimes", RUNTIMES_BUTTON);
    let done = || button("Done", DONE_BUTTON);
    let (buttons, state_card) = match (a["class"].as_str(), a["state"].as_str()) {
        (Some(NEARLY_OUT), _) => (vec![runtimes()], true),
        (Some(LOGIN_OK), _) => (vec![button("Routing →", ROUTING_BUTTON), done()], false),
        (Some(LOGIN_FAILED), Some(REMOVED)) => (
            vec![
                button("Try again", format!("{ADD_BUTTON}{harness}")),
                done(),
            ],
            false,
        ),
        (Some(LOGIN_FAILED), Some(NEEDS_LOGIN)) => (
            vec![button("Try again", format!("{LOGIN_BUTTON}{name}")), done()],
            true,
        ),
        (Some(LOGIN_FAILED), _) => (vec![done()], false),
        (Some(ADD_REMOVED), _) => (vec![button("Add account", NEW_BUTTON), done()], false),
        (_, Some(NEEDS_LOGIN)) => (
            vec![
                button("Log in", format!("{LOGIN_BUTTON}{name}")),
                runtimes(),
            ],
            true,
        ),
        (_, Some(LIMITED | DEGRADED)) => {
            let mut b = vec![runtimes()];
            if r.effect(name, None).waits() {
                b.insert(0, button("Routing →", ROUTING_BUTTON));
            }
            (b, true)
        }
        _ => (vec![], false),
    };
    let buttons = buttons
        .into_iter()
        .filter(|(_, d)| d.len() <= CALLBACK_DATA_LIMIT)
        .collect();
    (buttons, state_card)
}

/// First wait after a failed board edit; it doubles up to [`BOARD_RETRY_MAX`].
const BOARD_RETRY: Duration = Duration::from_secs(5);
const BOARD_RETRY_MAX: Duration = Duration::from_secs(300);
/// A board pass also runs this often with no change signal, for changes that
/// did not come through the API.
const BOARD_RESYNC: Duration = Duration::from_secs(60);
/// At most one board pass this often, however busy the database is.
const BOARD_MIN_INTERVAL: Duration = Duration::from_millis(500);

/// A failed Bot API call. Never contains the token.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub method: String,
    pub code: Option<i64>,
    pub description: String,
    pub retry_after: Option<u64>,
    /// No HTTP response arrived: the connection failed, was reset or timed
    /// out ([`Api::finish`]).
    pub network: bool,
}

impl ApiError {
    /// Worth sending again: no response arrived (a network error) or the
    /// server answered 5xx. Any other answer, including one whose body could
    /// not be read, is final, so a retried send never repeats a call Telegram
    /// acknowledged.
    pub fn transient(&self) -> bool {
        self.network || self.code.is_some_and(|c| (500..600).contains(&c))
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(c) => write!(f, "telegram {}: {c} {}", self.method, self.description),
            None => write!(f, "telegram {}: {}", self.method, self.description),
        }
    }
}

impl std::error::Error for ApiError {}

/// Bot API client for one token.
pub struct Api {
    base: String,
    token: String,
    agent: ureq::Agent,
    poll_agent: ureq::Agent,
}

impl Api {
    pub fn new(base: &str, token: &str, poll_timeout: u64) -> Api {
        let agent = |secs| {
            ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(10))
                .timeout(Duration::from_secs(secs))
                .build()
        };
        Api {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            agent: agent(120),
            poll_agent: agent(poll_timeout + 15),
        }
    }

    fn clean(&self, s: &str) -> String {
        s.replace(&self.token, "<token>")
    }

    fn finish(
        &self,
        method: &str,
        r: std::result::Result<ureq::Response, ureq::Error>,
    ) -> Result<Value, ApiError> {
        let err = |code, description: String, retry_after| ApiError {
            method: method.to_string(),
            code,
            description,
            retry_after,
            network: false,
        };
        let body: Value = match r {
            Ok(resp) => resp.into_json().map_err(|e| {
                err(
                    None,
                    format!("bad response: {}", self.clean(&e.to_string())),
                    None,
                )
            })?,
            Err(ureq::Error::Status(code, resp)) => {
                let mut body = resp
                    .into_json()
                    .unwrap_or_else(|_| json!({"ok":false,"error_code":code}));
                // A 5xx is transient whatever its body says.
                if code >= 500 {
                    body["error_code"] = json!(code);
                }
                body
            }
            Err(ureq::Error::Transport(t)) => {
                use ureq::ErrorKind::{ConnectionFailed, Dns, Io};
                return Err(ApiError {
                    network: matches!(t.kind(), Dns | ConnectionFailed | Io),
                    ..err(None, self.clean(&t.to_string()), None)
                });
            }
        };
        if body["ok"] == true {
            return Ok(body["result"].clone());
        }
        Err(err(
            body["error_code"].as_i64(),
            self.clean(body["description"].as_str().unwrap_or("request failed")),
            body["parameters"]["retry_after"].as_u64(),
        ))
    }

    /// Calls a method with a JSON body.
    pub fn call(&self, method: &str, params: &Value) -> Result<Value, ApiError> {
        let url = format!("{}/bot{}/{method}", self.base, self.token);
        let agent = if method == "getUpdates" {
            &self.poll_agent
        } else {
            &self.agent
        };
        self.finish(method, agent.post(&url).send_json(params.clone()))
    }

    /// Uploads one file with multipart/form-data.
    pub fn upload(
        &self,
        method: &str,
        fields: &[(&str, String)],
        file_field: &str,
        file_name: &str,
        bytes: &[u8],
    ) -> Result<Value, ApiError> {
        let boundary = format!("axe-{}", uuid::Uuid::new_v4().simple());
        let mut body = Vec::with_capacity(bytes.len() + 1024);
        for (k, v) in fields {
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
                )
                .as_bytes(),
            );
        }
        let safe: String = file_name
            .chars()
            .map(|c| if c == '"' || c.is_control() { '_' } else { c })
            .collect();
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{safe}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let url = format!("{}/bot{}/{method}", self.base, self.token);
        self.finish(
            method,
            self.agent
                .post(&url)
                .set(
                    "Content-Type",
                    &format!("multipart/form-data; boundary={boundary}"),
                )
                .send_bytes(&body),
        )
    }

    /// Downloads `file_path` from `getFile`, refusing more than `limit` bytes.
    pub fn download(&self, file_path: &str, limit: u64) -> Result<Vec<u8>, ApiError> {
        let url = format!("{}/file/bot{}/{file_path}", self.base, self.token);
        let err = |d: String| ApiError {
            method: "download".into(),
            code: None,
            description: d,
            retry_after: None,
            network: false,
        };
        let resp = match self.agent.get(&url).call() {
            Ok(r) => r,
            Err(ureq::Error::Status(code, _)) => return Err(err(format!("HTTP {code}"))),
            Err(e) => return Err(err(self.clean(&e.to_string()))),
        };
        let mut out = Vec::new();
        std::io::Read::read_to_end(
            &mut std::io::Read::take(resp.into_reader(), limit + 1),
            &mut out,
        )
        .map_err(|e| err(self.clean(&e.to_string())))?;
        if out.len() as u64 > limit {
            return Err(err(format!("file is larger than {limit} bytes")));
        }
        Ok(out)
    }
}

impl TgBot {
    /// The axe bot this Telegram bot talks for.
    pub fn name(&self) -> String {
        self.bound.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

/// One configured Telegram bot.
pub struct TgBot {
    /// Its `[[telegram.bot]] name` in the server config.
    config: String,
    /// The axe bot it talks for: the config name, or the bot's current name
    /// after a rename ([`Gateway::bind`], [`Gateway::renamed`]).
    bound: std::sync::RwLock<String>,
    pub chats: Vec<i64>,
    api: Api,
    /// Per-chat outbound pacing: the earliest next send.
    queues: Mutex<HashMap<i64, Arc<Mutex<Instant>>>>,
    alerts: Mutex<Alerts>,
    /// `getMe` username, for `/cmd@username`.
    username: Mutex<Option<String>>,
    /// `getMe` user id, to recognise the bot's own service messages.
    id: Mutex<Option<i64>>,
    /// The web portal's base URL for every portal link this bot sends (view
    /// links, goal and task links on pins, form targets): the server's public
    /// URL only with `[telegram] web_login` on, else `None` and no portal
    /// links at all ([`Gateway::new`]). Blob links do not use it.
    web: Option<String>,
    /// `[telegram] web_login`: `/web` replies with a login link.
    web_login: bool,
}

#[derive(Default)]
struct Alerts {
    sources: HashSet<String>,
    last: Option<Instant>,
}

/// The gateway: all configured bots.
pub struct Gateway {
    owner: i64,
    poll_timeout: u64,
    bots: HashMap<String, Arc<TgBot>>,
    /// The bot that sends runtime cards (`telegram.ops_bot`).
    ops: Option<String>,
}

/// How often the retro send checks whether a bot's slot came.
const RETRO_TICK: Duration = Duration::from_secs(10);

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Splits text into parts of at most `limit` UTF-16 units, at line boundaries
/// where possible (a longer line is split inside). Blank parts are dropped.
pub fn split_text(text: &str, limit: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut len = 0;
    let mut flush = |cur: &mut String, len: &mut usize| {
        let part = cur.trim_end_matches('\n');
        if !part.trim().is_empty() {
            parts.push(part.to_string());
        }
        cur.clear();
        *len = 0;
    };
    for line in text.split_inclusive('\n') {
        let l = utf16_len(line);
        if len + l > limit && !cur.is_empty() {
            flush(&mut cur, &mut len);
        }
        if l > limit {
            for ch in line.chars() {
                if len + ch.len_utf16() > limit {
                    flush(&mut cur, &mut len);
                }
                cur.push(ch);
                len += ch.len_utf16();
            }
        } else {
            cur.push_str(line);
            len += l;
        }
    }
    flush(&mut cur, &mut len);
    parts
}

/// Attachments of an inbound message: `[{type,file_id,file_unique_id,name,mime,size}]`.
fn attachments(m: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut push = |kind: &str, f: &Value, name: Option<&str>| {
        if f["file_id"].is_string() {
            out.push(json!({
                "type": kind, "file_id": f["file_id"], "file_unique_id": f["file_unique_id"],
                "name": name.or(f["file_name"].as_str()), "mime": f["mime_type"],
                "size": f["file_size"],
            }));
        }
    };
    // `photo` is an array of sizes; keep the largest (the last).
    if let Some(p) = m["photo"].as_array().and_then(|a| a.last()) {
        push("photo", p, Some("photo.jpg"));
    }
    for kind in ["document", "audio", "voice", "video"] {
        if m[kind].is_object() {
            let default = match kind {
                "voice" => Some("voice.ogg"),
                _ => None,
            };
            push(kind, &m[kind], default);
        }
    }
    out
}

/// Whether `m` is the "pinned a message" service message Telegram creates
/// when this bot (user id `me`) pins a message itself: nothing to store or
/// alert. Unknown `me` (failed `getMe`) never matches, so it is still dropped.
fn own_pin(me: Option<i64>, m: &Value) -> bool {
    me.is_some()
        && m["pinned_message"].is_object()
        && m["from"]["id"].as_i64() == me
        && m["from"]["is_bot"] == true
}

/// The actor of an inbound update: the owner, with session `tg:<user id>`,
/// when the sender is verified as the owner in an allowlisted chat; else
/// why it is refused. Every Telegram action acts as this actor.
fn verified_owner(
    owner: i64,
    chats: &[i64],
    from: &Value,
    m: &Value,
    chat: Option<i64>,
) -> Result<Actor, &'static str> {
    if from["id"].as_i64() != Some(owner) {
        return Err("sender is not the owner");
    }
    if from["is_bot"] != false {
        return Err("sender is a bot");
    }
    if !m["sender_chat"].is_null() || !m["actor_chat"].is_null() {
        return Err("sent on behalf of a chat");
    }
    if !m["via_bot"].is_null() {
        return Err("sent via a bot");
    }
    match chat {
        Some(c) if chats.contains(&c) => Ok(Actor {
            name: "owner".into(),
            session: Some(format!("tg:{owner}")),
        }),
        _ => Err("chat is not allowlisted"),
    }
}

fn now() -> i64 {
    crate::remote::epoch()
}

/// Bounds a `getUpdates` outage: one log line, plus a `poll_recovered` bot
/// event when it outlasted two long-poll windows (`min_secs`), long enough for
/// the owner to notice. Updates sent meanwhile arrive now: the offset never
/// advanced.
fn poll_recovered(b: &TgBot, store: &dyn Axe, since: i64, polls: u32, min_secs: u64) {
    let secs = now() - since;
    eprintln!(
        "telegram: bot {}: getUpdates recovered after {polls} failed polls over {secs}s (since {})",
        b.name(),
        bot::ts(since)
    );
    if secs < min_secs as i64 {
        return;
    }
    let body = json!({"failed_polls": polls, "since": bot::ts(since), "seconds": secs});
    if let Err(e) = store.bot_event(&b.name(), &Actor::new("telegram"), "poll_recovered", &body) {
        eprintln!("telegram: bot {}: poll_recovered event: {e:#}", b.name());
    }
}

impl Gateway {
    /// Reads each bot's token file; a bot whose token cannot be read is skipped
    /// with a warning, so the server still starts. `web` is the server's
    /// public URL (`[blobs] public_url`); Telegram links to the portal only
    /// with `[telegram] web_login` on, so it is dropped here otherwise: the
    /// one place every command, view, pin and card gets its portal base.
    pub fn new(cfg: &config::Telegram, web: Option<String>) -> Gateway {
        let web = web.filter(|_| cfg.web_login);
        let mut bots = HashMap::new();
        for b in &cfg.bots {
            let token = match config::read_token(&config::expand_tilde(&b.token_file)) {
                Ok(Some(t)) => t,
                Ok(None) => {
                    eprintln!(
                        "telegram: bot {}: no token at {}; gateway disabled for it",
                        b.name, b.token_file
                    );
                    continue;
                }
                Err(e) => {
                    eprintln!("telegram: bot {}: {e:#}; gateway disabled for it", b.name);
                    continue;
                }
            };
            bots.insert(
                b.name.clone(),
                Arc::new(TgBot {
                    config: b.name.clone(),
                    bound: std::sync::RwLock::new(b.name.clone()),
                    chats: b.chats.clone(),
                    api: Api::new(&cfg.api_base, &token, cfg.poll_timeout),
                    queues: Mutex::new(HashMap::new()),
                    alerts: Mutex::new(Alerts::default()),
                    username: Mutex::new(None),
                    id: Mutex::new(None),
                    web: web.clone(),
                    web_login: cfg.web_login,
                }),
            );
        }
        for w in cfg.warnings() {
            eprintln!("telegram: {w}");
        }
        let ops = cfg
            .ops_bot
            .clone()
            .or(cfg.bots.first().map(|b| b.name.clone()))
            .filter(|n| bots.contains_key(n));
        Gateway {
            owner: cfg.owner_user_id,
            poll_timeout: cfg.poll_timeout,
            bots,
            ops,
        }
    }

    /// The Telegram bot that talks for axe bot `name`; also found by its
    /// config name, which a renamed bot's config may still hold.
    pub fn bot(&self, name: &str) -> Result<&Arc<TgBot>> {
        self.bots
            .values()
            .find(|b| b.name() == name)
            .or_else(|| self.bots.get(name))
            .with_context(|| format!("telegram is not configured for bot {name}"))
    }

    /// The axe bots the gateway talks for.
    pub fn names(&self) -> Vec<String> {
        let mut n: Vec<String> = self.bots.values().map(|b| b.name()).collect();
        n.sort();
        n
    }

    /// Binds each configured bot to the axe bot its config name stands for
    /// (`bot::bound_name`): a bot renamed since the config was written keeps
    /// its Telegram bot until the config names it anew.
    pub fn bind(&self, store: &dyn Axe) {
        for b in self.bots.values() {
            match store.bound_name(&b.config) {
                Ok(Some(name)) if name != b.config => {
                    eprintln!(
                        "telegram: bot {}: bound to axe bot {name} (renamed); the config may name it {name}",
                        b.config
                    );
                    *b.bound.write().unwrap_or_else(|e| e.into_inner()) = name;
                }
                Ok(_) => {}
                Err(e) => eprintln!("telegram: bot {}: bind: {e:#}", b.config),
            }
        }
    }

    /// Re-binds the Telegram bot of axe bot `old`, just renamed to `new`.
    /// Returns its config name, if the gateway has one for it.
    pub fn renamed(&self, old: &str, new: &str) -> Option<String> {
        let b = self.bots.values().find(|b| b.name() == old)?;
        *b.bound.write().unwrap_or_else(|e| e.into_inner()) = new.to_string();
        Some(b.config.clone())
    }

    /// Starts one poller, one typing and one board thread per bot.
    pub fn start(self: &Arc<Self>, store: Arc<dyn Axe>) {
        for b in self.bots.values() {
            let (gw, b2, store2) = (Arc::clone(self), Arc::clone(b), Arc::clone(&store));
            std::thread::spawn(move || gw.poll(&b2, store2.as_ref()));
            let (b2, store2) = (Arc::clone(b), Arc::clone(&store));
            std::thread::spawn(move || board_loop(&b2, store2.as_ref()));
            let (b, store) = (Arc::clone(b), Arc::clone(&store));
            std::thread::spawn(move || typing_loop(&b, store.as_ref()));
        }
        let (gw, store) = (Arc::clone(self), Arc::clone(&store));
        std::thread::spawn(move || gw.retro_loop(store.as_ref()));
    }

    /// Sends each bot's retro card at its own slots (`bots.retro`, read
    /// from the store on every tick), once per slot and bot: not when that
    /// bot's retro is off, not when its retro card already went out since
    /// the slot (by hand or before a restart), and not at all when it has
    /// no unrated asks from the last interval. A slot missed while the
    /// server was down is still sent up to `ask::RETRO_CATCH_UP` late.
    fn retro_loop(&self, store: &dyn Axe) {
        let mut tried: HashMap<String, i64> = HashMap::new();
        while !store.stopping() {
            for name in self.names() {
                let mut t = tried.get(&name).copied();
                if let Err(e) = self.retro_tick(store, &name, &mut t) {
                    eprintln!("telegram: bot {name}: retro: {e:#}");
                }
                if let Some(t) = t {
                    tried.insert(name, t);
                }
            }
            let until = Instant::now() + RETRO_TICK;
            while !store.stopping() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }

    fn retro_tick(&self, store: &dyn Axe, name: &str, tried: &mut Option<i64>) -> Result<()> {
        // The bot exists once it was created; until then, try again.
        let Some(cfg) = store.get_bot(name).ok().map(|b| b.retro) else {
            return Ok(());
        };
        let cfg = cfg.unwrap_or_default();
        if !cfg.on {
            return Ok(());
        }
        let (at, every) = (cfg.offset(), cfg.period());
        let now = now();
        let Some(slot) = ask::retro_due(now, at, every, None, *tried) else {
            return Ok(());
        };
        // The card before this slot, left open with ratings on it: its
        // bot gets the wake now, once per card. A failure here does not
        // hold up the new card.
        if let Err(e) = self.retro_wake_open(store, name, slot) {
            eprintln!("telegram: bot {name}: retro wake: {e:#}");
        }
        let last = store.last_retro(name)?;
        if ask::retro_due(now, at, every, last, *tried).is_none() {
            *tried = Some(slot);
            return Ok(());
        }
        // The owner's private chat when the bot may write there.
        let chat = self
            .bot(name)?
            .chats
            .contains(&self.owner)
            .then_some(self.owner);
        let v = self.send_retro(
            store,
            name,
            &SendOpts {
                chat,
                ..SendOpts::default()
            },
            None,
        )?;
        *tried = Some(slot);
        if v["sent"] == true {
            eprintln!(
                "telegram: bot {name}: retro sent #{} ({} asks)",
                v["id"], v["items"]
            );
        }
        Ok(())
    }

    fn poll(&self, b: &TgBot, store: &dyn Axe) {
        let mut offset: Option<i64> = None;
        let mut started = false;
        let mut last_attention = 0i64;
        let mut failures: HashMap<i64, u32> = HashMap::new();
        // (first failure, failed polls) since the last successful getUpdates.
        let mut outage: Option<(i64, u32)> = None;
        while !store.stopping() {
            let id = store.bot_id(&b.name()).ok();
            let Some(id) = id else {
                // Updates wait up to 24 h on Telegram until the bot exists.
                std::thread::sleep(Duration::from_secs(1));
                continue;
            };
            if !started {
                self.startup(b);
                last_attention = store.last_bot_event(id);
                started = true;
            }
            if let Err(e) = self.attention_alerts(b, store, id, &mut last_attention) {
                eprintln!("telegram: bot {}: attention alerts: {e:#}", b.name());
            }
            let mut params =
                json!({"timeout": self.poll_timeout, "allowed_updates": ALLOWED_UPDATES});
            if let Some(o) = offset {
                params["offset"] = json!(o);
            }
            let updates = match b.api.call("getUpdates", &params) {
                Ok(u) => {
                    if let Some((since, polls)) = outage.take() {
                        poll_recovered(b, store, since, polls, 2 * self.poll_timeout);
                    }
                    u
                }
                Err(e) => {
                    eprintln!("telegram: bot {}: {e}", b.name());
                    outage.get_or_insert((now(), 0)).1 += 1;
                    std::thread::sleep(Duration::from_secs(
                        e.retry_after.unwrap_or(3).min(MAX_RETRY_AFTER),
                    ));
                    continue;
                }
            };
            for u in updates.as_array().into_iter().flatten() {
                let Some(uid) = u["update_id"].as_i64() else {
                    continue;
                };
                match self.handle_update(b, store, u) {
                    Ok(()) => {
                        failures.remove(&uid);
                    }
                    Err(e) => {
                        let n = failures.entry(uid).or_default();
                        *n += 1;
                        eprintln!(
                            "telegram: bot {}: update {uid} (attempt {n}): {e:#}",
                            b.name()
                        );
                        if *n < UPDATE_ATTEMPTS {
                            // Not confirmed: Telegram redelivers it on the next poll.
                            std::thread::sleep(Duration::from_secs(1));
                            break;
                        }
                        let _ = store.bot_event(
                            &b.name(),
                            &Actor::new("telegram"),
                            "update_skipped",
                            &json!({"update": uid, "error": format!("{e:#}")}),
                        );
                        failures.remove(&uid);
                    }
                }
                // Confirmed only on the next getUpdates, after this commit.
                offset = Some(uid + 1);
            }
        }
    }

    /// `getMe` warning about group joins.
    fn startup(&self, b: &TgBot) {
        match b.api.call("getMe", &json!({})) {
            Ok(me) => {
                *b.username.lock().unwrap_or_else(|e| e.into_inner()) =
                    me["username"].as_str().map(String::from);
                *b.id.lock().unwrap_or_else(|e| e.into_inner()) = me["id"].as_i64();
                let groups = b.chats.iter().any(|c| *c < 0);
                if me["can_join_groups"] == true && !groups {
                    eprintln!(
                        "telegram: bot {} (@{}) can join groups but no group is allowlisted; \
                         disable it with BotFather /setjoingroups",
                        b.name(),
                        me["username"].as_str().unwrap_or("?")
                    );
                }
            }
            Err(e) => eprintln!("telegram: bot {}: {e}", b.name()),
        }
        self.publish_commands(b);
    }

    /// Sets the `/` menu to [`OWNER_COMMANDS`] (`/web` only in the private
    /// chat and only with `[telegram] web_login`) where the owner can use them:
    /// the owner's private chat (a `chat` scope; its id is the owner's user
    /// id) and, for each allowlisted group, the owner there (`chat_member`).
    /// Nobody else gets a menu. Runs at every start, so a changed command set
    /// ships with the binary; `setMyCommands` replaces the list, so it is
    /// idempotent.
    fn publish_commands(&self, b: &TgBot) {
        let commands = |private: bool| -> Vec<Value> {
            OWNER_COMMANDS
                .iter()
                .filter(|(c, _)| (b.web_login && private) || *c != WEB_COMMAND)
                .map(|(c, d)| json!({"command": c, "description": d}))
                .collect()
        };
        for scope in command_scopes(self.owner, &b.chats) {
            let private = scope["type"] == "chat";
            let params = json!({"commands": commands(private), "scope": scope});
            if let Err(e) = b.api.call("setMyCommands", &params) {
                eprintln!("telegram: bot {}: command menu for {scope}: {e}", b.name());
            }
        }
    }

    /// Alerts the owner about new `attention` events (bot paused by failures).
    fn attention_alerts(&self, b: &TgBot, store: &dyn Axe, id: i64, last: &mut i64) -> Result<()> {
        let events = store.attention_since(id, *last)?;
        if let Some((max, _)) = events.last() {
            *last = *max;
        }
        for (_, body) in events {
            self.notify_owner(b, store, &format!("axe bot {}: {body}", b.name()));
        }
        Ok(())
    }

    /// A server-originated message to the owner's private chat.
    fn notify_owner(&self, b: &TgBot, store: &dyn Axe, text: &str) {
        let params = json!({"chat_id": self.owner, "text": text});
        match b.paced(store, self.owner, || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    json!({"system": true}),
                ) {
                    eprintln!("telegram: bot {}: record alert: {e:#}", b.name());
                }
            }
            Err(e) => eprintln!("telegram: bot {}: alert: {e}", b.name()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn security_drop(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        update: i64,
        kind: &str,
        reason: &str,
        from: Option<i64>,
        chat: Option<i64>,
    ) -> Result<()> {
        store.bot_event(
            &b.name(),
            &Actor::new("telegram"),
            "security_drop",
            &json!({"update":update,"type":kind,"reason":reason,"from_id":from,"chat_id":chat}),
        )?;
        let source = format!("{from:?}/{chat:?}");
        let alert = {
            let mut a = b.alerts.lock().unwrap_or_else(|e| e.into_inner());
            let due = a.last.is_none_or(|t| t.elapsed() >= ALERT_INTERVAL);
            if due && !a.sources.contains(&source) {
                a.sources.insert(source);
                a.last = Some(Instant::now());
                true
            } else {
                false
            }
        };
        if alert {
            let who = from.map_or("an unknown sender".into(), |f| format!("user {f}"));
            let chat = chat.map_or("an unknown chat".into(), |c| format!("chat {c}"));
            self.notify_owner(
                b,
                store,
                &format!(
                    "axe bot {}: dropped a Telegram {kind} from {who} in {chat} ({reason}). \
                     Later drops from this source are only logged (`axe bot log`).",
                    b.name()
                ),
            );
        }
        Ok(())
    }

    /// Handles one update; returns after its effects are committed.
    pub fn handle_update(&self, b: &TgBot, store: &dyn Axe, u: &Value) -> Result<()> {
        let uid = u["update_id"].as_i64().unwrap_or_default();
        if u["message"].is_object() {
            self.inbound(b, store, uid, &u["message"], false)
        } else if u["edited_message"].is_object() {
            self.inbound(b, store, uid, &u["edited_message"], true)
        } else if u["callback_query"].is_object() {
            self.button(b, store, uid, &u["callback_query"])
        } else if u["my_chat_member"].is_object() {
            self.membership(b, store, uid, &u["my_chat_member"])
        } else if u["message_reaction"].is_object() {
            self.reaction(b, store, uid, &u["message_reaction"])
        } else {
            Ok(())
        }
    }

    fn inbound(&self, b: &TgBot, store: &dyn Axe, uid: i64, m: &Value, edit: bool) -> Result<()> {
        let chat = m["chat"]["id"].as_i64();
        let kind = if edit { "edited_message" } else { "message" };
        if own_pin(*b.id.lock().unwrap_or_else(|e| e.into_inner()), m) {
            return Ok(());
        }
        let actor = match verified_owner(self.owner, &b.chats, &m["from"], m, chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = m["from"]["id"].as_i64();
                return self.security_drop(b, store, uid, kind, reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let tg_id = m["message_id"]
            .as_i64()
            .context("message without message_id")?;
        let text = m["text"]
            .as_str()
            .or(m["caption"].as_str())
            .unwrap_or("")
            .to_string();
        // Commands only from the owner's own plain text, never forwarded
        // content or captions.
        let plain = m["text"].is_string()
            && m["forward_origin"].is_null()
            && m["is_automatic_forward"].is_null();
        // A sealed form reply (Mini App data, pasted text or a `.sealed`
        // file) goes to the node; it is not stored and wakes no bot.
        if !edit {
            if let Some(data) = m["web_app_data"]["data"].as_str() {
                return self.form_reply(b, store, chat, tg_id, Ok(data.to_string()));
            }
            if plain && crate::sealed::Sealed::looks_like(&text) {
                return self.form_reply(b, store, chat, tg_id, Ok(text));
            }
            let doc = &m["document"];
            if m["forward_origin"].is_null()
                && doc["file_name"]
                    .as_str()
                    .is_some_and(|n| n.ends_with(".sealed"))
            {
                let data = self.sealed_file(b, doc);
                return self.form_reply(b, store, chat, tg_id, data);
            }
        }
        if !edit && plain {
            let me = b.username.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some((cmd, arg)) = command(&text, me.as_deref()) {
                return self.owner_command(b, store, &actor, chat, tg_id, m, cmd, arg);
            }
        }
        let files = attachments(m);
        let mut flags = json!({});
        if !m["forward_origin"].is_null() {
            flags["forwarded"] = json!(true);
        }
        if m["is_automatic_forward"] == true {
            flags["automatic_forward"] = json!(true);
        }
        let message_id = if edit { uid } else { tg_id };
        let kind = if edit {
            "edit".to_string()
        } else {
            files
                .first()
                .and_then(|a| a["type"].as_str())
                .unwrap_or("text")
                .to_string()
        };
        let voice = kind == "voice";
        let (dup, msg) = store.record_inbound(
            &actor,
            &b.name(),
            edit.then_some(tg_id),
            m["reply_to_message"]["message_id"].as_i64(),
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                thread_id: m["message_thread_id"].as_i64(),
                message_id,
                from_id: m["from"]["id"].as_i64(),
                kind,
                text,
                attachments: json!(files),
                media_group_id: m["media_group_id"].as_str().map(String::from),
                flags,
                ..Default::default()
            },
        )?;
        if !dup {
            // Acknowledge: the owner sees the message arrived.
            if !edit {
                let r = b.api.call(
                    "setMessageReaction",
                    &json!({"chat_id":chat,"message_id":tg_id,"reaction":[{"type":"emoji","emoji":ACK_EMOJI}]}),
                );
                if let Err(e) = r {
                    eprintln!("telegram: bot {}: ack #{msg}: {e}", b.name());
                }
                if voice {
                    voice_ack(b, store, chat, m["message_thread_id"].as_i64(), tg_id, msg);
                }
            }
            b.typing(chat, m["message_thread_id"].as_i64());
        }
        Ok(())
    }

    fn button(&self, b: &TgBot, store: &dyn Axe, uid: i64, cq: &Value) -> Result<()> {
        let chat = cq["message"]["chat"]["id"].as_i64();
        let actor = match verified_owner(self.owner, &b.chats, &cq["from"], &json!({}), chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = cq["from"]["id"].as_i64();
                return self.security_drop(b, store, uid, "callback_query", reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let data = cq["data"].as_str().unwrap_or("").to_string();
        let thread = cq["message"]["message_thread_id"].as_i64();
        let tg_msg = cq["message"]["message_id"].as_i64();
        if let Some(t) = tg_msg {
            let q = cq["id"].as_str();
            if data.starts_with(tg_board::PREFIX) {
                // A button of a board pin sent before they were removed.
                self.toast(b, q, tg_board::NO_BUTTONS);
                return Ok(());
            }
            if self.retro_press(b, store, &actor, chat, t, &data, q)? {
                return Ok(());
            }
            if self.runtimes_press(b, store, &actor, chat, t, &data, q)? {
                return Ok(());
            }
            if self.cost_press(b, store, chat, t, &data, q)? {
                return Ok(());
            }
        }
        let label_of = |flags: &Value| button_label(flags, &data);
        let (target, answered) = store.record_press(
            &actor,
            &b.name(),
            tg_msg,
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                thread_id: thread,
                message_id: uid,
                from_id: cq["from"]["id"].as_i64(),
                kind: "button".into(),
                text: data.clone(),
                ..Default::default()
            },
            &data,
            &label_of,
        )?;
        let label = target
            .as_ref()
            .map_or(data.clone(), |m| button_label(&m.flags, &data));
        // The client shows the toast and stops its progress indicator.
        if let Some(qid) = cq["id"].as_str() {
            let text = if answered {
                "Already received".to_string()
            } else {
                truncate(&format!("Got it: {label}"), TOAST_LIMIT)
            };
            let r = b.api.call(
                "answerCallbackQuery",
                &json!({"callback_query_id": qid, "text": text}),
            );
            if let Err(e) = r {
                eprintln!("telegram: bot {}: {e}", b.name());
            }
        }
        if answered {
            return Ok(());
        }
        if let Some(t) = tg_msg {
            self.mark_selected(b, store, chat, t, target.as_ref(), &label);
        }
        b.typing(chat, thread);
        Ok(())
    }

    /// `/board` in a chat: this chat's view, or a change to it (`pin on|off`,
    /// `repost off|CRON`). The retired `buttons` setting says it is gone.
    fn board_command(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        thread: Option<i64>,
        arg: &str,
    ) -> Result<String> {
        let name = b.name();
        let th = thread.unwrap_or(0);
        let words: Vec<&str> = arg.split_whitespace().collect();
        let onoff = |w: Option<&&str>| match w.copied() {
            Some("on") => Some(true),
            Some("off") => Some(false),
            _ => None,
        };
        let mut e = board::ViewEdit::default();
        let changed = match (words.first().copied(), words.get(1)) {
            (None, _) => None,
            (Some("pin"), w) if onoff(w).is_some() => {
                e.pin = onoff(w);
                Some("pin")
            }
            (Some("buttons"), _) => return Ok(board_no_buttons()),
            (Some("repost"), Some(_)) => {
                e.repost = Some(words[1..].join(" "));
                Some("repost")
            }
            _ => return Ok(board_usage()),
        };
        let v = if changed.is_none() {
            store
                .board_views(&name)?
                .into_iter()
                .find(|v| v.channel == "telegram" && v.chat_id == chat && v.thread_id == th)
        } else {
            Some(store.board_view_set(actor, &name, "telegram", chat, th, &e)?)
        };
        let tz = store.bot_timezone(&name)?;
        Ok(match v {
            None => "<b>No board pin in this chat</b>\n<code>/board pin on</code> adds one.".into(),
            Some(v) => board_reply(&v, &tz, changed),
        })
    }

    /// A press on a `/cost` reply's button ([`COST_BUTTON`]): the reply is
    /// edited in place to that breakdown, or back to the daily bars, with
    /// no bot wake. False when the message is not a `/cost` reply.
    fn cost_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let Some(split) = data.strip_prefix(COST_BUTTON) else {
            return Ok(false);
        };
        let Some(m) = store.message_at(&b.name(), chat, tg_msg)? else {
            return Ok(false);
        };
        let Some(bot) = m.flags["cost"].as_str() else {
            return Ok(false);
        };
        let arg = match split {
            "" => bot.to_string(),
            s => format!("{bot} by={s}").trim().to_string(),
        };
        let r = store
            .view("cost", &b.name(), &arg, b.web.as_deref())
            .and_then(|text| {
                let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                    "text": text, "parse_mode": "HTML",
                    "link_preview_options": {"is_disabled": true},
                    "reply_markup": cost_keyboard(&arg)});
                if let Some(t) = m.thread_id {
                    p["message_thread_id"] = json!(t);
                }
                match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
                    Ok(_) => {}
                    // A second press on the same button.
                    Err(e) if e.description.contains("message is not modified") => {}
                    Err(e) => return Err(e.into()),
                }
                store.set_text_edited(m.id, &text)
            });
        match r {
            Ok(()) => self.toast_quiet(b, query),
            Err(e) => self.toast(b, query, &format!("/cost: {e:#}")),
        }
        Ok(true)
    }

    /// Answers callback query `query` (if any) with no toast.
    fn toast_quiet(&self, b: &TgBot, query: Option<&str>) {
        if let Some(qid) = query {
            if let Err(e) = b
                .api
                .call("answerCallbackQuery", &json!({"callback_query_id": qid}))
            {
                eprintln!("telegram: bot {}: {e}", b.name());
            }
        }
    }

    /// A press on a `/runtimes` screen's or runtime card's button: on a
    /// screen it edits that message to the next screen, on a card it replies
    /// with the screen; no bot wakes. False when the message is not ours.
    #[allow(clippy::too_many_arguments)]
    fn runtimes_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let Some(press) = RuntimePress::parse(data) else {
            return Ok(false);
        };
        let Some(stored) = store.message_at(&b.name(), chat, tg_msg)? else {
            return Ok(false);
        };
        let f = &stored.flags;
        // Screens (and the menus and confirmations older versions sent).
        let screen =
            f["runtimes_list"] == true || f["runtime_menu"] == true || f["runtime_remove"] == true;
        let card = f["runtime_alert"] == true || f["runtime_ready"] == true;
        let ours = match &press {
            RuntimePress::Done => card,
            RuntimePress::List
            | RuntimePress::Routing
            | RuntimePress::Menu(_)
            | RuntimePress::Add(_)
            | RuntimePress::New
            | RuntimePress::Retired => screen || card,
            _ => screen,
        };
        if !ours {
            return Ok(false);
        }
        if let Some(qid) = query {
            let mut p = json!({"callback_query_id": qid});
            if press == RuntimePress::Retired {
                p["text"] = json!(RETIRED_TOAST);
            }
            if let Err(e) = b.api.call("answerCallbackQuery", &p) {
                eprintln!("telegram: bot {}: {e}", b.name());
            }
        }
        let me = b.name();
        let clock = Clock::new(&store.bot_timezone(&me).unwrap_or_default(), now());
        let r = store.routing()?;
        let raw = |name: &str| -> Option<Value> {
            store.runtimes()["runtimes"]
                .as_array()
                .and_then(|l| l.iter().find(|r| r["name"] == name).cloned())
        };
        let account = |name: &str| -> Screen {
            match r.account(name) {
                Some(a) => account_screen(&r, a, &clock),
                None => accounts_screen(&r, &clock),
            }
        };
        let next: Screen = match press {
            RuntimePress::Retired => return Ok(true),
            RuntimePress::Done => {
                store.claim_close(stored.id, &stored.text, "done")?;
                self.clear_buttons(b, chat, tg_msg);
                return Ok(true);
            }
            RuntimePress::List => accounts_screen(&r, &clock),
            RuntimePress::Routing => routing_screen(&r, &me, &clock),
            RuntimePress::Account(name) => account(name),
            RuntimePress::New => add_screen(),
            // A bot with no runtime yet starts on its first login (the action).
            RuntimePress::Add(harness) => match store.runtime_add(actor, harness, Some(&me)) {
                Ok(name) => login_screen(&name, harness),
                Err(e) => {
                    let (text, rows) = accounts_screen(&r, &clock);
                    let p = routing::provider(harness);
                    (format!("No {p} account added: {e:#}\n\n{text}"), rows)
                }
            },
            RuntimePress::Menu(name) => {
                let harness = raw(name)
                    .and_then(|r| r["harness"].as_str().map(String::from))
                    .unwrap_or_default();
                login_screen(name, &harness)
            }
            RuntimePress::Login(name, method) => {
                let text = store.runtime_login(&me, name, method).unwrap_or_else(|e| {
                    format!(
                        "The login of {} did not start: {e:#}",
                        routing::display(name)
                    )
                });
                (text, vec![vec![button("Back", RUNTIMES_BUTTON)]])
            }
            // A new account that never logged in is dropped; an account
            // that has logged in before goes back to its screen.
            RuntimePress::CancelLogin(name) => match raw(name) {
                Some(rt) if rt["pending"] == true => {
                    if let Err(e) = store.runtime_remove(name) {
                        eprintln!("telegram: bot {me}: drop {name}: {e:#}");
                    }
                    let mut r = r.clone();
                    r.accounts.retain(|a| a.name != name);
                    accounts_screen(&r, &clock)
                }
                _ => account(name),
            },
            RuntimePress::Remove(name) => match r.account(name) {
                Some(a) => remove_screen(&r, a),
                None => accounts_screen(&r, &clock),
            },
            // The node refuses a runtime with live runs (`Registry::remove`).
            RuntimePress::Confirm(name) => {
                let primaries = r.primary_of(name).len();
                match store.runtime_remove(name) {
                    Ok(_) => {
                        let mut r = r.clone();
                        r.accounts.retain(|a| a.name != name);
                        let (text, rows) = accounts_screen(&r, &clock);
                        let head = crate::runtime_views::removed_text(name, primaries);
                        (format!("{head}\n\n{text}"), rows)
                    }
                    Err(e) => {
                        let (text, rows) = account(name);
                        (format!("Not removed: {e:#}\n\n{text}"), rows)
                    }
                }
            }
        };
        match screen {
            true => self.edit_screen(b, store, &stored, &next),
            false => self.send_screen(b, store, chat, Some(tg_msg), None, &next),
        }
        Ok(true)
    }

    /// Edits screen message `m` in place to `screen` (best effort).
    fn edit_screen(&self, b: &TgBot, store: &dyn Axe, m: &StoredMessage, screen: &Screen) {
        let (text, rows) = screen;
        let (buttons, sizes) = flat(rows);
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "link_preview_options": {"is_disabled": true},
            "reply_markup": {"inline_keyboard": []}});
        if !buttons.is_empty() {
            p["reply_markup"] = keyboard(&buttons, &sizes);
        }
        let r = match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => store.set_text_edited(m.id, text),
            // A second press on the same button.
            Err(e) if e.description.contains("message is not modified") => Ok(()),
            Err(e) => Err(e.into()),
        };
        if let Err(e) = r {
            eprintln!("telegram: bot {}: runtimes screen: {e:#}", b.name());
        }
    }

    /// Sends `screen` as a new `/runtimes` message, in reply to `reply_to`.
    fn send_screen(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        thread: Option<i64>,
        screen: &Screen,
    ) {
        let (text, rows) = screen;
        let (buttons, sizes) = flat(rows);
        let mut p = json!({"chat_id": chat, "text": text,
            "link_preview_options": {"is_disabled": true}});
        if let Some(r) = reply_to {
            p["reply_parameters"] = json!({"message_id": r, "allow_sending_without_reply": true});
        }
        if let Some(t) = thread {
            p["message_thread_id"] = json!(t);
        }
        if !buttons.is_empty() {
            p["reply_markup"] = keyboard(&buttons, &sizes);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
            Ok(sent) => {
                let r = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    json!({"system": true, "runtimes_list": true}),
                );
                if let Err(e) = r {
                    eprintln!("telegram: bot {}: record runtimes screen: {e:#}", b.name());
                }
            }
            Err(e) => eprintln!("telegram: bot {}: runtimes screen: {e}", b.name()),
        }
    }

    /// Removes the keyboard of Telegram message `tg_msg` (best effort).
    fn clear_buttons(&self, b: &TgBot, chat: i64, tg_msg: i64) {
        let p = json!({"chat_id": chat, "message_id": tg_msg,
                       "reply_markup": {"inline_keyboard": []}});
        if let Err(e) = b.api.call("editMessageReplyMarkup", &p) {
            eprintln!("telegram: bot {}: clear buttons: {e}", b.name());
        }
    }

    /// `/runtimes`: the accounts list (A1), in reply to `reply_to`.
    fn runtimes_reply(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        thread: Option<i64>,
    ) {
        let clock = Clock::new(&store.bot_timezone(&b.name()).unwrap_or_default(), now());
        let screen = match store.routing() {
            Ok(r) => accounts_screen(&r, &clock),
            Err(e) => (format!("Runtimes\nNot available: {e:#}"), vec![]),
        };
        self.send_screen(b, store, chat, reply_to, thread, &screen);
    }

    /// Downloads a `.sealed` document's text.
    fn sealed_file(&self, b: &TgBot, doc: &Value) -> Result<String> {
        let limit = crate::sealed::MAX_SEALED as u64;
        if doc["file_size"].as_u64().is_some_and(|s| s > limit) {
            bail!("the .sealed file is over {limit} bytes");
        }
        let id = doc["file_id"]
            .as_str()
            .context("document without file_id")?;
        let f = b.api.call("getFile", &json!({"file_id": id}))?;
        let path = f["file_path"]
            .as_str()
            .context("getFile returned no file_path")?;
        let bytes = b.api.download(path, limit)?;
        String::from_utf8(bytes).context("the .sealed file is not text")
    }

    /// Hands a sealed reply to the node and tells the owner the
    /// outcome; once the form is done, the outcome replaces the form
    /// keyboard with the buttons of the forms still open in the chat, or
    /// removes it. A form that finishes later has its prompt closed by the
    /// server (`Forms::take_closing`).
    fn form_reply(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_id: i64,
        data: Result<String>,
    ) -> Result<()> {
        let outcome = data.and_then(|d| store.form_submit(&d));
        let (text, open) = match &outcome {
            Ok(f) => (
                crate::form::outcome_text(f),
                store.form_close(&f.spec.form, &b.name(), chat),
            ),
            Err(e) => (format!("Sealed form reply refused: {e:#}."), None),
        };
        self.form_say(b, store, chat, Some(tg_id), &text, open.as_deref());
        Ok(())
    }

    /// Sends a system message about a form; `open` (the open forms'
    /// purpose and link) replaces the chat's form keyboard, and an empty
    /// `open` removes it.
    fn form_say(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        text: &str,
        open: Option<&[(String, String)]>,
    ) {
        let mut p = json!({"chat_id": chat, "text": text});
        if let Some(r) = reply_to {
            p["reply_parameters"] = json!({"message_id": r, "allow_sending_without_reply": true});
        }
        if let Some(open) = open {
            p["reply_markup"] = form_keyboard(open);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
            Ok(sent) => {
                let r = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    json!({"system": true}),
                );
                if let Err(e) = r {
                    eprintln!("telegram: bot {}: record form reply: {e:#}", b.name());
                }
            }
            Err(e) => eprintln!("telegram: bot {}: form reply: {e}", b.name()),
        }
    }

    /// Checks that `name` can send a form prompt: a configured bot that may
    /// write to the owner's private chat (a Mini App button needs one).
    pub fn form_sender(&self, name: &str) -> Result<&Arc<TgBot>> {
        let b = self.bot(name)?;
        if !b.chats.contains(&self.owner) {
            bail!(
                "bot {name} cannot write to the owner's private chat, which a Mini App button needs"
            );
        }
        Ok(b)
    }

    /// Sends the owner a form's prompt with a reply keyboard of Mini App
    /// buttons (`web_app`, private chats only) from bot `name`. A chat shows
    /// only its latest reply keyboard, so it holds a button for each form
    /// `open` returns: the open forms prompted in that chat (this one
    /// included), as purpose and link.
    pub fn form_prompt(
        &self,
        store: &dyn Axe,
        name: &str,
        f: &crate::form::Form,
        link: &str,
        open: impl FnOnce(&crate::form::Prompt) -> Vec<(String, String)>,
    ) -> Result<Value> {
        let b = self.form_sender(name)?;
        store.bot_id(name)?;
        let name = name.to_string();
        let chat = self.owner;
        let buttons = open(&crate::form::Prompt {
            bot: name.clone(),
            chat,
        });
        let html = crate::form::prompt_html(f, b.web.as_deref(), link, now());
        let p = json!({
            "chat_id": chat,
            "text": html,
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": true},
            "reply_markup": form_keyboard(&buttons),
        });
        let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
        let id = record_out(
            store,
            &name,
            &sent,
            "text",
            &html,
            None,
            json!([]),
            json!({"system": true, "html": true, "form": f.spec.form}),
        )?;
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// Sends the owner a sealed message (`sealed.rs`, sealed messages) from
    /// bot `name`: `text` (the sender and purpose, never a secret) and an
    /// inline Mini App button to `link`, the form page with the ciphertext in
    /// its fragment. Only that text is recorded.
    pub fn send_sealed(
        &self,
        store: &dyn Axe,
        name: &str,
        text: &str,
        link: &str,
    ) -> Result<Value> {
        let b = self.form_sender(name)?;
        store.bot_id(name)?;
        let chat = self.owner;
        let p = json!({
            "chat_id": chat,
            "text": text,
            "link_preview_options": {"is_disabled": true},
            "reply_markup": {
                "inline_keyboard": [[{"text": "Open sealed message", "web_app": {"url": link}}]],
            },
        });
        let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
        let id = record_out(
            store,
            name,
            &sent,
            "text",
            text,
            None,
            json!([]),
            json!({"system": true, "sealed": true}),
        )?;
        Ok(json!({"sent": true, "bot": name, "chat": chat, "id": id,
                  "message_id": sent["message_id"]}))
    }

    /// Tells the owner a form's outcome in its prompt's chat (delivered after
    /// a wait or outside Telegram, rejected for good, or expired); `open`
    /// replaces the prompt's keyboard (as `form_say`).
    pub fn form_outcome(
        &self,
        store: &dyn Axe,
        bot: &str,
        chat: i64,
        f: &crate::form::Form,
        open: Option<&[(String, String)]>,
    ) {
        if let Ok(b) = self.bot(bot) {
            self.form_say(b, store, chat, None, &crate::form::outcome_text(f), open);
        }
    }

    /// Sends the owner one card for a runtime alert (`runtime::Alert`) from
    /// the ops bot, in the owner's private chat when the bot may write there
    /// (store doc section A7; a login check's outcome is A5). An alert of an
    /// ok runtime (a login that works) closes that runtime's open cards
    /// first ([`close_runtime_card`]). A nearly-out alert goes out once per
    /// quota window: not while that window's card is open.
    pub fn runtime_alert(&self, store: &dyn Axe, a: &Value) -> Result<Value> {
        let Some(name) = self
            .ops
            .as_deref()
            .and_then(|o| self.bot(o).ok())
            .map(|b| b.name())
        else {
            return Ok(json!({"sent": false, "reason": "no telegram bot to send runtime cards"}));
        };
        // The bot exists once it was created; until then the node retries.
        store.bot_id(&name)?;
        let chat = self
            .bot(&name)?
            .chats
            .contains(&self.owner)
            .then_some(self.owner);
        let runtime = a["runtime"].as_str().unwrap_or_default();
        let nearly = a["class"] == crate::runtime::NEARLY_OUT;
        let window = a["quota"]["resets_at"].as_i64().or(a["until"].as_i64());
        if nearly {
            let open = store.open_runtime_cards(&name)?;
            if open.iter().any(|m| {
                card_runtime(m).as_deref() == Some(runtime)
                    && m.flags["nearly_out"].as_i64() == window
            }) {
                return Ok(
                    json!({"sent": false, "reason": "this window's nearly-out card is open"}),
                );
            }
        }
        if a["state"] == crate::runtime::OK && !nearly {
            let b = self.bot(&name)?;
            for m in store.open_runtime_cards(&name)? {
                if card_runtime(&m).as_deref() == Some(runtime) {
                    close_runtime_card(b, store, &m, runtime, Closed::Ok)?;
                }
            }
        }
        let r = store.routing()?;
        let clock = Clock::new(&store.bot_timezone(&name).unwrap_or_default(), now());
        let text = crate::runtime_views::alert_text(a, &r, Some(&name), &clock);
        let (buttons, state_card) = card_buttons(a, &r);
        let opts = SendOpts {
            chat,
            buttons,
            ..SendOpts::default()
        };
        let out = self.send(store, &name, &text, &opts)?;
        let id = out
            .last()
            .and_then(|m| m["id"].as_i64())
            .context("runtime card was not recorded")?;
        match state_card {
            true => store.mark_runtime_alert(id, runtime)?,
            false => {
                store.set_flag(id, "$.runtime_ready", json!(true))?;
                store.set_flag(id, "$.runtime", json!(runtime))?;
            }
        }
        if let (true, Some(w)) = (nearly, window) {
            store.set_flag(id, "$.nearly_out", json!(w))?;
        }
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// A message to the owner from bot `bot` (a service crash loop the bot
    /// could not fix): sent by that bot when the gateway talks for it, else
    /// by the ops bot.
    pub fn owner_alert(&self, store: &dyn Axe, bot: &str, text: &str) -> Result<Value> {
        let name = match self.bot(bot) {
            Ok(b) => b.name(),
            Err(_) => match self.ops.as_deref().and_then(|o| self.bot(o).ok()) {
                Some(b) => b.name(),
                None => {
                    return Ok(
                        json!({"sent": false, "reason": format!("no telegram bot to alert the owner for {bot}")}),
                    )
                }
            },
        };
        let chat = self
            .bot(&name)?
            .chats
            .contains(&self.owner)
            .then_some(self.owner);
        let opts = SendOpts {
            chat,
            ..SendOpts::default()
        };
        let out = self.send(store, &name, text, &opts)?;
        let id = out.last().and_then(|m| m["id"].as_i64());
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// A press on a retro card (`flags.retro`): rates an item, accepts the
    /// recommendations of a page's unrated items, turns a page or dismisses
    /// the card, then re-renders it in place. A single rating wakes no bot;
    /// the card closing (Dismiss, or its last item rated) with ratings on it
    /// wakes its bot once ([`retro_closed`]). Returns false when the message
    /// is not a retro card.
    #[allow(clippy::too_many_arguments)]
    fn retro_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let Some(stored) = store.message_at(&b.name(), chat, tg_msg)? else {
            return Ok(false);
        };
        if !stored.flags["retro"].is_object() {
            return Ok(false);
        }
        let items: Vec<ask::RetroItem> =
            serde_json::from_value(stored.flags["retro"]["items"].clone()).unwrap_or_default();
        let more = stored.flags["retro"]["more"].as_u64().unwrap_or(0) as usize;
        let every = ask::card_every(&stored.flags["retro"]);
        let ids: Vec<String> = items.iter().map(|i| i.ask.clone()).collect();
        let press = ask::Press::parse(data);
        if stored.flags["dismissed"] == true {
            self.toast(b, query, "This retro was dismissed");
            return Ok(true);
        }
        if press == Some(ask::Press::Dismiss) {
            // Closes the card: no keyboard, so it is not open, and the inbox
            // pass unpins it if it was pinned. Its asks stay as they are.
            let rated = store.ratings(&ids)?;
            let text = ask::dismissed_retro(&items, &rated, Some(&b.name()), every);
            if let Err(e) = self.edit(store, &b.name(), stored.id, Some(&text), false, None, &[]) {
                eprintln!("telegram: bot {}: retro card: {e:#}", b.name());
            }
            store.set_flag(stored.id, "$.dismissed", json!(true))?;
            retro_closed(store, &b.name(), &stored, every, rated.len(), false)?;
            self.toast(b, query, "Dismissed; unrated asks stay unrated");
            return Ok(true);
        }
        let (toast, page) = match press {
            Some(ask::Press::Item(a, rating)) if ids.contains(&a) => {
                match store.rate(actor, &a, rating) {
                    Ok(_) => (format!("Rated: {rating}"), Some(ask::page_of(&items, &a))),
                    // An ask gone since the card was sent (a card its bot
                    // settled): nothing to rate.
                    Err(e) => (format!("Not rated: {e:#}"), None),
                }
            }
            Some(ask::Press::Page(p)) => (format!("Page {}", p + 1), Some(p)),
            // Accept the shown recommendations of the page's unrated asks.
            Some(ask::Press::Accept(p)) => {
                let n = store.accept_recs(actor, ask::page_items(&items, p))?;
                let toast = match n {
                    0 => "Nothing left to accept on this page".to_string(),
                    1 => "Accepted 1 rec".to_string(),
                    n => format!("Accepted {n} recs"),
                };
                (toast, Some(p))
            }
            // A card sent when asks were rated by kind: shown per ask now.
            Some(ask::Press::Retired) => ("Rate each ask on its own".to_string(), Some(0)),
            _ => ("Not an item on this card".to_string(), None),
        };
        if let Some(page) = page {
            let rated = store.ratings(&ids)?;
            // The last item rated closes the card: its bot reads the ratings.
            if !items.is_empty() && items.iter().all(|i| rated.contains_key(&i.ask)) {
                retro_closed(store, &b.name(), &stored, every, rated.len(), false)?;
            }
            let r = ask::render_retro(&items, more, &rated, page, Some(&b.name()), every);
            if let Err(e) = self.edit(
                store,
                &b.name(),
                stored.id,
                Some(&r.text),
                false,
                Some(&r.buttons),
                &r.rows,
            ) {
                eprintln!("telegram: bot {}: retro card: {e:#}", b.name());
            }
        }
        self.toast(b, query, &toast);
        Ok(true)
    }

    /// Answers callback query `query` (if any) with a short toast. Best
    /// effort: the press is already handled.
    fn toast(&self, b: &TgBot, query: Option<&str>, text: &str) {
        if let Some(qid) = query {
            let r = b.api.call(
                "answerCallbackQuery",
                &json!({"callback_query_id": qid, "text": truncate(text, TOAST_LIMIT)}),
            );
            if let Err(e) = r {
                eprintln!("telegram: bot {}: {e}", b.name());
            }
        }
    }

    /// At bot `name`'s retro slot `slot`: its card from before the slot,
    /// if the owner rated some of it but never closed it, wakes the bot
    /// (once per card, the same wake a close queues).
    fn retro_wake_open(&self, store: &dyn Axe, name: &str, slot: i64) -> Result<()> {
        let Some((id, _, items, dismissed)) = store.previous_retro(name, slot)? else {
            return Ok(());
        };
        if dismissed {
            return Ok(());
        }
        let ids: Vec<String> = items.iter().map(|i| i.ask.clone()).collect();
        let rated = store.ratings(&ids)?.len();
        let stored = store.message(name, id)?;
        let every = ask::card_every(&stored.flags["retro"]);
        retro_closed(store, name, &stored, every, rated, rated < items.len())
    }

    /// Bot `name`'s retro card (`ask::bot_retro`): the asks it raised in its
    /// interval, at most `limit` of them (`None`: its retro size).
    pub fn retro_of(
        &self,
        store: &dyn Axe,
        name: &str,
        limit: Option<usize>,
    ) -> Result<ask::Retro> {
        store.bot_retro(name, limit)
    }

    /// Sends bot `name`'s retro card (`retro_of`): one message, paged in
    /// place, one row of rating buttons per ask of its interval it raised
    /// that nobody rated. With nothing to rate it sends nothing.
    pub fn send_retro(
        &self,
        store: &dyn Axe,
        name: &str,
        o: &SendOpts,
        limit: Option<usize>,
    ) -> Result<Value> {
        self.bot(name)?;
        let every = store
            .get_bot(name)
            .ok()
            .and_then(|b| b.retro)
            .unwrap_or_default()
            .period();
        let r = self.retro_of(store, name, limit)?;
        if r.items.is_empty() {
            return Ok(json!({"sent": false, "text": r.text}));
        }
        let opts = SendOpts {
            buttons: r.buttons.clone(),
            rows: r.rows.clone(),
            html: false,
            task: None,
            retro: Some(json!({"items": r.items, "more": r.more, "every": every})),
            ..o.clone()
        };
        let out = self.send(store, name, &r.text, &opts)?;
        let id = out
            .first()
            .and_then(|m| m["id"].as_i64())
            .context("retro card was not recorded")?;
        Ok(json!({"sent": true, "id": id, "items": r.items.len(), "more": r.more}))
    }

    /// Replaces the pressed message's keyboard with the chosen label:
    /// `editMessageText` with a `> label (selected)` line, else (text unknown
    /// or too long, or the edit failed) `editMessageReplyMarkup` alone.
    /// Best effort: the press is already recorded.
    fn mark_selected(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_msg: i64,
        stored: Option<&StoredMessage>,
        label: &str,
    ) {
        let none = json!({"inline_keyboard": []});
        if let Some(m) = stored.filter(|m| m.kind == "text" && !m.text.is_empty()) {
            let html = m.flags["html"] == true;
            let line = if html {
                format!("&gt; {} (selected)", html_escape(label))
            } else {
                format!("> {label} (selected)")
            };
            let text = format!("{}\n\n{line}", m.text);
            if utf16_len(&text) <= TEXT_LIMIT {
                let mut p = json!({"chat_id": chat, "message_id": tg_msg, "text": text, "reply_markup": none});
                if html {
                    p["parse_mode"] = json!("HTML");
                }
                match b.paced(store, chat, || b.api.call("editMessageText", &p)) {
                    Ok(_) => return,
                    Err(e) => eprintln!("telegram: bot {}: {e}", b.name()),
                }
            }
        }
        let p = json!({"chat_id": chat, "message_id": tg_msg, "reply_markup": none});
        if let Err(e) = b.paced(store, chat, || b.api.call("editMessageReplyMarkup", &p)) {
            eprintln!("telegram: bot {}: {e}", b.name());
        }
    }

    fn membership(&self, b: &TgBot, store: &dyn Axe, uid: i64, cm: &Value) -> Result<()> {
        let chat = cm["chat"]["id"].as_i64();
        let status = cm["new_chat_member"]["status"].as_str().unwrap_or("");
        let joined = matches!(
            status,
            "member" | "administrator" | "restricted" | "creator"
        );
        let allowed = chat.is_some_and(|c| b.chats.contains(&c));
        if joined && !allowed {
            let left = match chat {
                Some(c) => match b.api.call("leaveChat", &json!({"chat_id": c})) {
                    Ok(_) => "added to a chat that is not allowlisted; left it",
                    Err(e) => {
                        eprintln!("telegram: bot {}: {e}", b.name());
                        "added to a chat that is not allowlisted; leaveChat failed"
                    }
                },
                None => "added to an unknown chat",
            };
            return self.security_drop(
                b,
                store,
                uid,
                "my_chat_member",
                left,
                cm["from"]["id"].as_i64(),
                chat,
            );
        }
        Ok(())
    }

    fn reaction(&self, b: &TgBot, store: &dyn Axe, uid: i64, r: &Value) -> Result<()> {
        let chat = r["chat"]["id"].as_i64();
        let actor = match verified_owner(self.owner, &b.chats, &r["user"], r, chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = r["user"]["id"].as_i64();
                return self.security_drop(b, store, uid, "message_reaction", reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let emoji: Vec<&str> = r["new_reaction"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|x| x["emoji"].as_str().unwrap_or("(custom)"))
            .collect();
        if emoji.is_empty() {
            return Ok(()); // A reaction was removed.
        }
        store.record_reaction(
            &actor,
            &b.name(),
            r["message_id"].as_i64(),
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                message_id: uid,
                from_id: r["user"]["id"].as_i64(),
                kind: "reaction".into(),
                text: emoji.join(" "),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// `/status`, `/node`, `/cost`, `/goals`, `/services`, `/routines`,
    /// `/stop`, `/pause`, `/resume`, `/reset`, `/runtimes`, `/board`, `/web`:
    /// handled here, never waking the bot, so they
    /// work with no agent runtime logged in. The reply is recorded.
    #[allow(clippy::too_many_arguments)]
    fn owner_command(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_id: i64,
        m: &Value,
        cmd: &str,
        arg: &str,
    ) -> Result<()> {
        // A `command` bot event per owner command, for usage counts: the
        // name only, never its argument (an argument can be message content).
        if let Err(e) = store.bot_event(&b.name(), actor, COMMAND_EVENT, &json!({"command": cmd})) {
            eprintln!("telegram: bot {}: record /{cmd}: {e:#}", b.name());
        }
        if cmd == "runtimes" {
            self.runtimes_reply(b, store, chat, Some(tg_id), m["message_thread_id"].as_i64());
            return Ok(());
        }
        if cmd == WEB_COMMAND {
            self.web_reply(b, store, chat, tg_id, m["message_thread_id"].as_i64());
            return Ok(());
        }
        // The read-only views (`owner_views`) and `/board` reply in HTML, for
        // their links, bold headlines and `<code>` commands.
        let view = crate::core::VIEWS.contains(&cmd);
        let html = view || cmd == "board";
        let reply = {
            let web = b.web.as_deref();
            let r = match cmd {
                v if view => store.view(v, &b.name(), arg, web),
                "runtimes" => Ok(crate::runtime_views::render(&store.runtimes())),
                "stop" => store
                    .bot_change(actor, &b.name(), "stop")
                    .map(|_| "stopping the live run; queued wakes are kept".to_string()),
                "pause" => store
                    .bot_change(actor, &b.name(), "pause")
                    .map(|_| "paused: no new wakes; a live run is stopped".to_string()),
                "resume" => store
                    .bot_change(actor, &b.name(), "resume")
                    .map(|_| "resumed".to_string()),
                "reset" => store
                    .bot_change(actor, &b.name(), "reset")
                    .map(|_| "session cleared; the next run starts fresh".to_string()),
                "board" => {
                    self.board_command(b, store, actor, chat, m["message_thread_id"].as_i64(), arg)
                }
                c => Err(anyhow::anyhow!("unknown command /{c}")),
            };
            r.unwrap_or_else(|e| {
                let e = format!("/{cmd}: {e:#}");
                if html {
                    html_escape(&e)
                } else {
                    e
                }
            })
        };
        let thread = m["message_thread_id"].as_i64();
        let mut params =
            json!({"chat_id":chat,"text":reply,"reply_parameters":{"message_id":tg_id}});
        if let Some(t) = thread {
            params["message_thread_id"] = json!(t);
        }
        if html {
            params["parse_mode"] = json!("HTML");
            params["link_preview_options"] = json!({"is_disabled": true});
        }
        let mut flags = if html {
            json!({"system": true, "html": true})
        } else {
            json!({"system": true})
        };
        // A `/cost` reply gets its breakdown buttons; its
        // flags keep the bot it is for, so a press re-renders the same view.
        if cmd == "cost" {
            if let Ok((bot, _)) = crate::owner_views::cost_arg(arg) {
                if !reply.starts_with("/cost:") {
                    params["reply_markup"] = cost_keyboard(arg);
                    flags["cost"] = json!(bot.unwrap_or(""));
                }
            }
        }
        // The command already committed: a failed reply must not make the
        // update redeliver and repeat it.
        match b.paced(store, chat, || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    &reply,
                    None,
                    json!([]),
                    flags,
                ) {
                    eprintln!("telegram: bot {}: record /{cmd} reply: {e:#}", b.name());
                }
            }
            Err(e) => eprintln!("telegram: bot {}: /{cmd} reply: {e}", b.name()),
        }
        Ok(())
    }

    /// `/web`: a one-time login link to the web portal as plain text, or
    /// [`WEB_OFF`] when `[telegram] web_login` is off, or [`WEB_GROUP`] in a
    /// group (only the owner's private chat gets a link). The link preview is
    /// off, since Telegram fetching the link would use up the code, and the
    /// recorded reply leaves the link out, so it never reaches the history.
    fn web_reply(&self, b: &TgBot, store: &dyn Axe, chat: i64, tg_id: i64, thread: Option<i64>) {
        let (text, record) = if !b.web_login {
            (WEB_OFF.to_string(), WEB_OFF.to_string())
        } else if chat != self.owner {
            (WEB_GROUP.to_string(), WEB_GROUP.to_string())
        } else {
            match store.login_link() {
                Ok((url, exp)) => {
                    let until = crate::sealed::format_time(exp);
                    (
                        format!(
                            "Sign in to the axe web portal (works once, until {until}):\n{url}"
                        ),
                        format!(
                            "Sign in to the axe web portal (works once, until {until}): [link]"
                        ),
                    )
                }
                Err(e) => {
                    let e = format!("/{WEB_COMMAND}: {e:#}");
                    (e.clone(), e)
                }
            }
        };
        let mut params = json!({
            "chat_id": chat,
            "text": text,
            "reply_parameters": {"message_id": tg_id},
            "link_preview_options": {"is_disabled": true},
        });
        if let Some(t) = thread {
            params["message_thread_id"] = json!(t);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    &record,
                    None,
                    json!([]),
                    json!({"system": true}),
                ) {
                    eprintln!(
                        "telegram: bot {}: record /{WEB_COMMAND} reply: {e:#}",
                        b.name()
                    );
                }
            }
            Err(e) => eprintln!("telegram: bot {}: /{WEB_COMMAND} reply: {e}", b.name()),
        }
    }

    // Outbound, for `axe bot tg`.

    fn target(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: Option<i64>,
        reply_to: Option<i64>,
    ) -> Result<(i64, Option<StoredMessage>)> {
        let reply = reply_to.map(|r| store.message(&b.name(), r)).transpose()?;
        if let Some(r) = &reply {
            if r.kind == "edit" || r.kind == "button" || r.kind == "reaction" {
                bail!(
                    "message {} is a {}, not a Telegram message; reply to #{}",
                    r.id,
                    r.kind,
                    r.edit_of
                        .or(r.reply_to)
                        .map_or("?".into(), |i| i.to_string())
                );
            }
        }
        let chat = match (chat, &reply) {
            (Some(c), Some(r)) if c != r.chat_id => {
                bail!("--chat {c} differs from the chat of message {}", r.id)
            }
            (Some(c), _) => c,
            (None, Some(r)) => r.chat_id,
            (None, None) => store
                .last_inbound_chat(&b.name())?
                .filter(|c| b.chats.contains(c))
                .unwrap_or(b.chats[0]),
        };
        b.allowed(chat)?;
        Ok((chat, reply))
    }

    /// Sends text, split at line boundaries; returns the stored messages.
    pub fn send(
        &self,
        store: &dyn Axe,
        name: &str,
        text: &str,
        o: &SendOpts,
    ) -> Result<Vec<Value>> {
        let b = self.bot(name)?;
        if text.trim().is_empty() {
            bail!("text must not be empty");
        }
        if o.html && utf16_len(text) > TEXT_LIMIT {
            bail!("--html text is over {TEXT_LIMIT} characters; split it yourself so markup stays balanced");
        }
        check_buttons(&o.buttons, &o.rows)?;
        if let Some(t) = o.task {
            if o.buttons.is_empty() {
                bail!("--task needs --buttons: a card is a message with buttons");
            }
            store.task_exists(t)?;
        }
        let (chat, reply) = self.target(b, store, o.chat, o.reply_to)?;
        let parts = split_text(text, TEXT_LIMIT);
        if parts.len() > MAX_PARTS {
            bail!(
                "text needs {} messages (max {MAX_PARTS}); send it as a file",
                parts.len()
            );
        }
        let mut out = Vec::new();
        for (i, part) in parts.iter().enumerate() {
            let mut p = json!({"chat_id": chat, "text": part});
            if let Some(t) = o.thread {
                p["message_thread_id"] = json!(t);
            }
            if o.html {
                p["parse_mode"] = json!("HTML");
            }
            if o.silent {
                p["disable_notification"] = json!(true);
            }
            if let (0, Some(r)) = (i, &reply) {
                p["reply_parameters"] = json!({"message_id": r.message_id});
            }
            if i + 1 == parts.len() && !o.buttons.is_empty() {
                p["reply_markup"] = keyboard(&o.buttons, &o.rows);
            }
            let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
            let reply_local = if i == 0 {
                reply.as_ref().map(|r| r.id)
            } else {
                None
            };
            // The keyboard's buttons and parse mode, for marking a press.
            let flags = if p["reply_markup"].is_null() {
                json!({})
            } else if let Some(t) = o.task {
                json!({"buttons": o.buttons, "html": o.html, "task": t})
            } else if let Some(r) = &o.retro {
                json!({"buttons": o.buttons, "html": o.html, "retro": r})
            } else {
                // `ask` marks an owner ask for good (`ask.rs`): it stays when
                // the card closes and its buttons go.
                json!({"buttons": o.buttons, "html": o.html, "ask": true})
            };
            let id = record_out(
                store,
                name,
                &sent,
                "text",
                part,
                reply_local,
                json!([]),
                flags,
            )?;
            store.board_view_default(name, "telegram", chat, o.thread.unwrap_or(0))?;
            out.push(json!({"id": id, "message_id": sent["message_id"]}));
        }
        Ok(out)
    }

    /// Uploads a file as `photo`, `document` or `voice`.
    #[allow(clippy::too_many_arguments)]
    pub fn send_file(
        &self,
        store: &dyn Axe,
        name: &str,
        kind: &str,
        file_name: &str,
        bytes: &[u8],
        caption: Option<&str>,
        o: &SendOpts,
    ) -> Result<Value> {
        let b = self.bot(name)?;
        check_upload(kind, bytes.len() as u64)?;
        let method = match kind {
            "photo" => "sendPhoto",
            "voice" => "sendVoice",
            _ => "sendDocument",
        };
        let (chat, reply) = self.target(b, store, o.chat, o.reply_to)?;
        let mut fields = vec![("chat_id", chat.to_string())];
        if let Some(c) = caption.filter(|c| !c.is_empty()) {
            fields.push(("caption", c.to_string()));
        }
        if let Some(t) = o.thread {
            fields.push(("message_thread_id", t.to_string()));
        }
        if let Some(r) = &reply {
            fields.push((
                "reply_parameters",
                json!({"message_id": r.message_id}).to_string(),
            ));
        }
        let sent = b.paced(store, chat, || {
            b.api.upload(method, &fields, kind, file_name, bytes)
        })?;
        let files = attachments(&sent);
        let id = record_out(
            store,
            name,
            &sent,
            kind,
            caption.unwrap_or(""),
            reply.map(|r| r.id),
            json!(files),
            json!({}),
        )?;
        Ok(json!({"id": id, "message_id": sent["message_id"]}))
    }

    fn own_message(&self, b: &TgBot, store: &dyn Axe, msg: i64) -> Result<StoredMessage> {
        let m = store.message(&b.name(), msg)?;
        if m.kind == "edit" || m.kind == "button" || m.kind == "reaction" {
            bail!("message {msg} is a {}, not a Telegram message", m.kind);
        }
        b.allowed(m.chat_id)?;
        Ok(m)
    }

    /// Edits one of the bot's text messages. `text` replaces the text
    /// (`editMessageText`); `buttons` replaces the inline keyboard, and
    /// `Some(&[])` removes it. With only `buttons`, the text is kept
    /// (`editMessageReplyMarkup`). A text edit without `buttons` sends no
    /// `reply_markup`, as before; Telegram then drops an existing keyboard.
    /// `rows` lays the buttons out as in [`SendOpts::rows`].
    #[allow(clippy::too_many_arguments)]
    pub fn edit(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        text: Option<&str>,
        html: bool,
        buttons: Option<&[(String, String)]>,
        rows: &[usize],
    ) -> Result<Value> {
        let b = self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        if m.direction != "out" || m.kind != "text" {
            bail!("only the bot's own text messages can be edited");
        }
        if let Some(t) = text {
            if t.trim().is_empty() || utf16_len(t) > TEXT_LIMIT {
                bail!("edited text must be 1-{TEXT_LIMIT} characters");
            }
        }
        match buttons {
            Some(bs) => check_buttons(bs, rows)?,
            None if !rows.is_empty() => bail!("button rows need buttons"),
            None => {}
        }
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        if let Some(bs) = buttons {
            p["reply_markup"] = keyboard(bs, rows);
        }
        let method = match text {
            Some(t) => {
                p["text"] = json!(t);
                if html {
                    p["parse_mode"] = json!("HTML");
                }
                "editMessageText"
            }
            None if buttons.is_some() => "editMessageReplyMarkup",
            None => bail!("nothing to edit: give text, buttons or clear-buttons"),
        };
        let res = match b.paced(store, m.chat_id, || b.api.call(method, &p)) {
            Ok(r) => r,
            // Telegram already shows this (for example clearing a keyboard an
            // older text edit dropped): record the state all the same.
            Err(e) if e.description.contains("message is not modified") => Value::Null,
            Err(e) => return Err(e.into()),
        };
        // Without `buttons`, Telegram drops the keyboard: the card closes. A
        // new keyboard keeps the message's parse mode unless the text changed.
        let html = if text.is_some() {
            html
        } else {
            m.flags["html"] == true
        };
        store.record_edit(msg, text, buttons, html)?;
        // The edited Message Telegram returned says which buttons remain.
        let left = res["reply_markup"]["inline_keyboard"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| r.as_array())
                    .map(Vec::len)
                    .sum::<usize>()
            })
            .or_else(|| res.is_object().then_some(0));
        Ok(json!({"id": msg, "buttons": left}))
    }

    /// Pins or unpins one of the bot's own messages. The board pin is the
    /// server's: a list goes on the board, not in a hand-kept pin.
    pub fn pin(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        pin: bool,
        silent: bool,
    ) -> Result<Value> {
        let b = self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        if m.direction != "out" {
            bail!("only the bot's own messages can be pinned or unpinned");
        }
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        let method = if pin {
            if silent {
                p["disable_notification"] = json!(true);
            }
            "pinChatMessage"
        } else {
            "unpinChatMessage"
        };
        b.paced(store, m.chat_id, || b.api.call(method, &p))?;
        store.record_pin(msg, pin)?;
        Ok(json!({"id": msg, "pinned": pin}))
    }

    pub fn react(&self, store: &dyn Axe, name: &str, msg: i64, emoji: &str) -> Result<Value> {
        let b = self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        b.api.call(
            "setMessageReaction",
            &json!({"chat_id": m.chat_id, "message_id": m.message_id, "reaction": [{"type":"emoji","emoji":emoji}]}),
        )?;
        Ok(json!({"id": msg}))
    }

    pub fn delete(&self, store: &dyn Axe, name: &str, msg: i64) -> Result<Value> {
        let b = self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        b.api.call(
            "deleteMessage",
            &json!({"chat_id": m.chat_id, "message_id": m.message_id}),
        )?;
        // The stored row stays (history is never deleted); it is marked.
        store.mark_deleted(msg)?;
        Ok(json!({"id": msg}))
    }

    pub fn typing(&self, store: &dyn Axe, name: &str, chat: Option<i64>) -> Result<Value> {
        let b = self.bot(name)?;
        let (chat, _) = self.target(b, store, chat, None)?;
        b.api.call(
            "sendChatAction",
            &json!({"chat_id": chat, "action": "typing"}),
        )?;
        Ok(json!({"chat": chat}))
    }

    /// Downloads attachment `n` (1-based) of a stored message:
    /// (file name, MIME type, bytes).
    pub fn file(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        n: Option<usize>,
    ) -> Result<(String, String, Vec<u8>)> {
        let b = self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        let list = m.attachments.as_array().cloned().unwrap_or_default();
        let a = match (n, list.len()) {
            (_, 0) => bail!("message {msg} has no attachments"),
            (None, 1) => &list[0],
            (None, k) => bail!("message {msg} has {k} attachments; use {msg}/1..{msg}/{k}"),
            (Some(i), k) if i >= 1 && i <= k => &list[i - 1],
            (Some(i), k) => bail!("message {msg} has {k} attachments, not {i}"),
        };
        let too_big = |size: u64| {
            anyhow::anyhow!(
                "the attachment is {:.1} MB; Telegram bots can download at most 20 MB",
                size as f64 / 1_048_576.0
            )
        };
        if let Some(size) = a["size"].as_u64().filter(|s| *s > DOWNLOAD_LIMIT) {
            return Err(too_big(size));
        }
        let file_id = a["file_id"]
            .as_str()
            .context("attachment without file_id")?;
        let f = b.api.call("getFile", &json!({"file_id": file_id}))?;
        if let Some(size) = f["file_size"].as_u64().filter(|s| *s > DOWNLOAD_LIMIT) {
            return Err(too_big(size));
        }
        let path = f["file_path"]
            .as_str()
            .context("getFile returned no file_path")?;
        let bytes = b.api.download(path, DOWNLOAD_LIMIT)?;
        let fallback = format!("{msg}-{}", path.rsplit('/').next().unwrap_or("file"));
        let name = safe_name(a["name"].as_str().unwrap_or(&fallback));
        let mime = a["mime"]
            .as_str()
            .unwrap_or("application/octet-stream")
            .to_string();
        Ok((name, mime, bytes))
    }
}

/// Keeps `typing` showing while the bot has a live run: about every
/// [`TYPING_REFRESH`] in each chat whose message or button woke that run
/// (wakes claimed at start or delivered through the hook). It stops when the
/// run ends; runs without a chat wake (schedules, self-wakes) show nothing.
fn typing_loop(b: &TgBot, store: &dyn Axe) {
    let mut last: HashMap<(i64, Option<i64>), Instant> = HashMap::new();
    while !store.stopping() {
        // The bot may not exist yet.
        let chats = store.live_chats(&b.name()).unwrap_or_default();
        last.retain(|k, _| chats.contains(k));
        for (chat, thread) in chats {
            if !b.chats.contains(&chat) {
                continue;
            }
            let due = last
                .get(&(chat, thread))
                .is_none_or(|t| t.elapsed() >= TYPING_REFRESH);
            if due {
                b.typing(chat, thread);
                last.insert((chat, thread), Instant::now());
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Keeps the bot's board pins in step with stored state ([`board_pass`]): a pass
/// after every committed change (at most one per [`BOARD_MIN_INTERVAL`]) and
/// at least every [`BOARD_RESYNC`]. A failed pass is logged (stderr and a
/// `board_error` bot event) and retried with backoff.
fn board_loop(b: &TgBot, store: &dyn Axe) {
    let mut backoff: Option<Duration> = None;
    while !store.stopping() {
        let seen = store.seq();
        match board_pass(b, store) {
            Ok(_) => backoff = None,
            Err(e) => {
                let mut d = backoff.map_or(BOARD_RETRY, |d| (d * 2).min(BOARD_RETRY_MAX));
                if let Some(s) = e.downcast_ref::<ApiError>().and_then(|a| a.retry_after) {
                    d = d.max(Duration::from_secs(s.min(MAX_RETRY_AFTER)));
                }
                backoff = Some(d);
                eprintln!(
                    "telegram: bot {}: board: {e:#}; retrying in {}s",
                    b.name(),
                    d.as_secs()
                );
                let body = json!({"error": format!("{e:#}"), "retry_seconds": d.as_secs()});
                let _ = store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body);
            }
        }
        match backoff {
            Some(d) => {
                let end = Instant::now() + d;
                while !store.stopping() && Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(200).min(end - Instant::now()));
                }
            }
            None => {
                store.wait_changed(seen, BOARD_RESYNC);
                std::thread::sleep(BOARD_MIN_INTERVAL);
            }
        }
    }
}

/// One board pass: retires the old pins once ([`legacy_pins`]), asks the
/// bot for the cards of escalated tasks when it has a home chat, closes the
/// keyboards of parked cards, then keeps one board pin per view
/// ([`board_pins`]). Each step is recorded in
/// message flags, so a retry or a restart repeats only what is left.
fn board_pass(b: &TgBot, store: &dyn Axe) -> Result<()> {
    if store.bot_id(&b.name()).is_err() {
        return Ok(());
    }
    voice_acks(b, store)?;
    runtime_cards(b, store)?;
    legacy_pins(b, store)?;
    if store.board_home(&b.name())?.is_some() {
        task_cards(b, store)?;
    }
    parked_cards(b, store)?;
    board_pins(b, store)?;
    Ok(())
}

/// Replies [`transcribe::ACK`] to voice message `msg` (Telegram message
/// `tg_msg`), at once, so the owner sees it is being transcribed;
/// [`voice_acks`] edits it into the transcript. Best effort.
fn voice_ack(b: &TgBot, store: &dyn Axe, chat: i64, thread: Option<i64>, tg_msg: i64, msg: i64) {
    let mut p = json!({"chat_id": chat, "text": transcribe::ACK,
        "reply_parameters": {"message_id": tg_msg, "allow_sending_without_reply": true},
        "disable_notification": true});
    if let Some(t) = thread {
        p["message_thread_id"] = json!(t);
    }
    let sent = match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
        Ok(s) => s,
        Err(e) => return eprintln!("telegram: bot {}: voice ack #{msg}: {e}", b.name()),
    };
    let flags = json!({"system": true, "voice_ack": msg});
    let r = record_out(
        store,
        &b.name(),
        &sent,
        "text",
        transcribe::ACK,
        Some(msg),
        json!([]),
        flags,
    );
    if let Err(e) = r {
        eprintln!("telegram: bot {}: record voice ack #{msg}: {e:#}", b.name());
    }
}

/// Edits each voice ack whose voice message got its transcript (stored by
/// the node before the bot's run) into the transcript or a failure line;
/// a run that started without one makes it [`transcribe::NOT_TRANSCRIBED`].
/// A refused edit (400, e.g. the ack was deleted) is logged and dropped.
fn voice_acks(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for (ack, voice) in store.due_voice_acks(&b.name())? {
        let text = transcribe::ack_text(&voice.flags)
            .unwrap_or_else(|| transcribe::NOT_TRANSCRIBED.into());
        let p = json!({"chat_id": ack.chat_id, "message_id": ack.message_id, "text": text});
        match b.paced(store, ack.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => store.settle_voice_ack(ack.id, Some(&text))?,
            Err(e) if e.description.contains("message is not modified") => {
                store.settle_voice_ack(ack.id, Some(&text))?
            }
            Err(e) => {
                skip_refused(b, store, "voice_ack", ack.id, e)?;
                store.settle_voice_ack(ack.id, None)?;
            }
        }
    }
    Ok(())
}

/// Logs a Telegram refusal (400) of `step` on message `msg` as a skipped
/// `board_error`, so one bad message never holds up the inbox; other errors
/// are returned and retried.
fn skip_refused(b: &TgBot, store: &dyn Axe, step: &str, msg: i64, e: ApiError) -> Result<()> {
    if e.code != Some(400) {
        return Err(e.into());
    }
    let body = json!({"error": e.to_string(), "step": step, "message": msg, "skipped": true});
    store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body)
}

/// Queues the one wake a retro card gives its bot (`ask::retro_wake_key`)
/// when the owner rated `rated` of its items: on close (`open` false) or at
/// the bot's next slot with the card still open. No ratings, no wake; a
/// repeat (another press, a restart, the next slot) adds none.
fn retro_closed(
    store: &dyn Axe,
    name: &str,
    card: &StoredMessage,
    every: i64,
    rated: usize,
    open: bool,
) -> Result<()> {
    if rated == 0 {
        return Ok(());
    }
    let t = now();
    let sent = bot::epoch_of(&card.at).unwrap_or(t);
    store.add_wake(
        &Actor::new("telegram"),
        name,
        t,
        &ask::retro_wake(card.id, name, sent, every, rated, open),
        Some(&ask::retro_wake_key(card.id)),
    )?;
    Ok(())
}

/// Escalated tasks without a card since their escalation: the bot gets one
/// wake (keyed by task and escalation, so a restart never repeats it) to post
/// the card and add its Decide line ([`board::card_wake_note`]).
fn task_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    let t = now();
    for n in store.card_needs(&b.name())? {
        let key = format!("card-task-{}-{}", n.task, n.since);
        store.add_wake(
            &Actor::new("telegram"),
            &b.name(),
            t,
            &board::card_wake_note(&n),
            Some(&key),
        )?;
    }
    Ok(())
}

/// Open runtime cards ([`Gateway::runtime_alert`]) of runtimes the node
/// reports ok again close ([`close_runtime_card`]); a runtime can recover
/// without a card of its own (its periodic probe passes). A nearly-out card
/// closes when its quota window resets instead (its runtime is ok all
/// along). Cards of runtimes the node no longer lists close too: the
/// runtime was removed. Nothing closes on a stale report, nor as removed on
/// a node that does not manage its runtimes (its list is not the registry).
fn runtime_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    let open = store.open_runtime_cards(&b.name())?;
    if open.is_empty() {
        return Ok(());
    }
    let view = store.runtimes();
    if view["stale"] != false {
        return Ok(());
    }
    let list = view["runtimes"].as_array().cloned().unwrap_or_default();
    for m in open {
        let Some(name) = card_runtime(&m) else {
            continue;
        };
        let listed = list.iter().find(|r| r["name"] == name.as_str());
        if let (Some(w), Some(r)) = (m.flags["nearly_out"].as_i64(), listed) {
            let reported = r["quota"]["resets_at"].as_i64().unwrap_or(w);
            if now() >= w || reported > w {
                close_runtime_card(b, store, &m, &name, Closed::Reset)?;
            }
            continue;
        }
        match listed {
            Some(r) if r["state"] == crate::runtime::OK => {
                close_runtime_card(b, store, &m, &name, Closed::Ok)?
            }
            None if view["managed"] == true => {
                close_runtime_card(b, store, &m, &name, Closed::Removed)?
            }
            _ => {}
        }
    }
    Ok(())
}

/// Why a runtime card closes.
#[derive(Clone, Copy)]
enum Closed {
    /// The runtime is ok again.
    Ok,
    /// The runtime was removed from the node.
    Removed,
    /// A nearly-out card's quota window reset.
    Reset,
}

/// The runtime a card is about: `flags.runtime`, or (cards sent before it
/// was recorded) the name after the text's leading `Runtime `.
fn card_runtime(m: &StoredMessage) -> Option<String> {
    if let Some(r) = m.flags["runtime"].as_str() {
        return Some(r.to_string());
    }
    let rest = m.text.strip_prefix("Runtime ")?;
    let end = rest.find([' ', ':'])?;
    Some(rest[..end].to_string()).filter(|r| !r.is_empty())
}

/// Closes runtime card `m` as task cards close: its keyboard goes, its text
/// becomes the outcome ("Claude 1 works again.") and `flags.closed` says
/// why. The stored card is claimed first, so a card closes once however
/// many passes see it; the Telegram edit is best effort (a refusal is logged).
fn close_runtime_card(
    b: &TgBot,
    store: &dyn Axe,
    m: &StoredMessage,
    runtime: &str,
    why: Closed,
) -> Result<()> {
    // The card is edited to its outcome, in place of its old text (A7).
    let (reason, text) = match why {
        Closed::Ok => (
            format!("runtime {runtime} is ok"),
            crate::runtime_views::closed_text(runtime, "ok"),
        ),
        Closed::Removed => (
            format!("runtime {runtime} was removed"),
            crate::runtime_views::closed_text(runtime, "removed"),
        ),
        Closed::Reset => (
            format!("runtime {runtime}'s quota window reset"),
            crate::runtime_views::closed_text(runtime, "reset"),
        ),
    };
    let fits = utf16_len(&text) <= TEXT_LIMIT && m.flags["html"] != true;
    if !store.claim_close(m.id, if fits { &text } else { &m.text }, &reason)? {
        return Ok(());
    }
    if b.allowed(m.chat_id).is_err() {
        return Ok(());
    }
    let none = json!({"inline_keyboard": []});
    let (method, p) = match fits {
        true => (
            "editMessageText",
            json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text, "reply_markup": none}),
        ),
        false => (
            "editMessageReplyMarkup",
            json!({"chat_id": m.chat_id, "message_id": m.message_id, "reply_markup": none}),
        ),
    };
    match b.paced(store, m.chat_id, || b.api.call(method, &p)) {
        Ok(_) => {}
        Err(e) if e.description.contains("message is not modified") => {}
        Err(e) => {
            eprintln!(
                "telegram: bot {}: close runtime card {}: {e}",
                b.name(),
                m.id
            );
            let body = json!({"error": e.to_string(), "step": "close runtime card",
                              "message": m.id, "skipped": true});
            store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body)?;
        }
    }
    Ok(())
}

/// The old pins are retired (the board replaced card pins, goal pins and
/// the overview): each message that still carries their flags is unpinned
/// if it was pinned, a goal pin is edited to [`tg_board::LEGACY_TEXT`], and
/// the flags are cleared. A refusal (400) is logged and skipped.
fn legacy_pins(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for m in store.legacy_pins(&b.name())? {
        let live = m.flags["deleted"] != true && b.allowed(m.chat_id).is_ok();
        let mut unpinned = false;
        if live && m.flags["pinned"] == true {
            let p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
            if let Err(e) = b.paced(store, m.chat_id, || b.api.call("unpinChatMessage", &p)) {
                skip_refused(b, store, "unpin old pin", m.id, e)?;
            }
            unpinned = true;
        }
        if live && m.flags["goal_pin"].is_i64() {
            let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                "text": tg_board::LEGACY_TEXT});
            match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
                Ok(_) => store.set_text_edited(m.id, tg_board::LEGACY_TEXT)?,
                Err(e) if e.description.contains("message is not modified") => {}
                Err(e) => skip_refused(b, store, "edit old goal pin", m.id, e)?,
            }
        }
        store.clear_legacy_pin(m.id, unpinned)?;
    }
    Ok(())
}

/// Parked cards lose their Telegram keyboard (`flags.parked_cleared`).
fn parked_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for m in store.parked_cards(&b.name())? {
        if m.flags["deleted"] != true && b.allowed(m.chat_id).is_ok() {
            let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                "reply_markup": {"inline_keyboard": []}});
            match b.paced(store, m.chat_id, || {
                b.api.call("editMessageReplyMarkup", &p)
            }) {
                Ok(_) => {}
                Err(e) if e.description.contains("message is not modified") => {}
                Err(e) => skip_refused(b, store, "close parked card", m.id, e)?,
            }
        }
        store.set_flag(m.id, "$.parked_cleared", json!(true))?;
    }
    Ok(())
}

/// The body of a rendered board: its text without the header line, which
/// holds the date. A repost happens only when the body changed.
fn board_body(text: &str) -> &str {
    text.split_once("\n\n").map_or("", |(_, b)| b)
}

/// One board pin per Telegram view with the pin on; a view with the pin
/// off (or a chat no longer allowed) has none. See [`view_pin`].
fn board_pins(b: &TgBot, store: &dyn Axe) -> Result<()> {
    let name = b.name();
    let views: Vec<board::View> = store
        .board_views(&name)?
        .into_iter()
        .filter(|v| v.channel == "telegram")
        .collect();
    let tz = store.bot_timezone(&name)?;
    let t = now();
    let pins = store.board_pins(&name)?;
    for m in &pins {
        let view = m.flags["board_view"].as_i64();
        if m.flags["deleted"] == true {
            store.drop_board_pin(m.id, None)?;
        } else if !views.iter().any(|v| Some(v.id) == view) {
            retire_pin(b, store, m, tg_board::OFF_TEXT)?;
        }
    }
    for v in &views {
        let mut mine: Vec<&StoredMessage> = pins
            .iter()
            .filter(|m| m.flags["board_view"].as_i64() == Some(v.id) && m.flags["deleted"] != true)
            .collect();
        let cur = mine.pop();
        for old in mine {
            retire_pin(b, store, old, tg_board::MOVED_TEXT)?;
        }
        if !v.pin || b.allowed(v.chat_id).is_err() {
            if let Some(c) = cur {
                retire_pin(b, store, c, tg_board::OFF_TEXT)?;
            }
            continue;
        }
        view_pin(b, store, v, cur, &tz, t)?;
    }
    Ok(())
}

/// Keeps view `v`'s pin `cur` in step: posts and pins one (silently) when
/// there is none; edits it in place when its text or keyboard changed; at
/// the view's repost time, when the board changed since it was posted,
/// posts a new one and retires the old ([`tg_board::MOVED_TEXT`]). A
/// refused edit (the message is gone) drops it, so the next pass posts a
/// new one; a refused pin is logged and not retried (`flags.pin_skipped`).
fn view_pin(
    b: &TgBot,
    store: &dyn Axe,
    v: &board::View,
    cur: Option<&StoredMessage>,
    tz: &str,
    t: i64,
) -> Result<()> {
    let name = b.name();
    let web = b.web.as_deref();
    let day = board::day_start(tz, t);
    let posted = cur.and_then(|m| bot::epoch_of(&m.at));
    // Done items stay until the next repost, or the day's end without one.
    let since = match (&v.repost, posted) {
        (Some(_), Some(p)) => p.min(day),
        _ => day,
    };
    let model = store.board(&name, Some(since), web)?;
    let text = tg_board::render(&model, t, tz);
    // No buttons: an edit with an empty keyboard clears those of a pin
    // sent before they were removed (its key changes).
    let kb = json!({"inline_keyboard": []});
    let key = format!("{text}\n{kb}");
    let due = match (cur, posted) {
        (Some(m), Some(p)) => {
            board::repost_due(v, tz, p, t)
                && m.flags["board_posted"].as_str() != Some(board_body(&text))
        }
        _ => false,
    };
    let m = match cur {
        Some(m) if !due => m.clone(),
        _ => {
            let id = post_pin(b, store, v, &text, &kb, &key)?;
            if let Some(old) = cur {
                retire_pin(b, store, old, tg_board::MOVED_TEXT)?;
            }
            store.message(&name, id)?
        }
    };
    if m.flags["board_key"].as_str() != Some(key.as_str()) {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "parse_mode": "HTML", "link_preview_options": {"is_disabled": true},
            "reply_markup": kb});
        match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => {}
            Err(e) if e.description.contains("message is not modified") => {}
            Err(e) if e.code == Some(400) => {
                skip_refused(b, store, "edit board", m.id, e)?;
                return store.drop_board_pin(m.id, None);
            }
            Err(e) => return Err(e.into()),
        }
        store.set_board_text(m.id, &text, &key)?;
    }
    if m.flags["pinned"] != true && m.flags["pin_skipped"] != true {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
            "disable_notification": true});
        match b.paced(store, m.chat_id, || b.api.call("pinChatMessage", &p)) {
            Ok(_) => store.record_pin(m.id, true)?,
            Err(e) => {
                skip_refused(b, store, "pin board", m.id, e)?;
                store.set_flag(m.id, "$.pin_skipped", json!(true))?;
            }
        }
    }
    Ok(())
}

/// Posts view `v`'s board silently; returns its local id.
fn post_pin(
    b: &TgBot,
    store: &dyn Axe,
    v: &board::View,
    text: &str,
    kb: &Value,
    key: &str,
) -> Result<i64> {
    b.allowed(v.chat_id)?;
    let mut p = json!({"chat_id": v.chat_id, "text": text, "parse_mode": "HTML",
        "disable_notification": true, "link_preview_options": {"is_disabled": true}});
    if kb["inline_keyboard"]
        .as_array()
        .is_some_and(|r| !r.is_empty())
    {
        p["reply_markup"] = kb.clone();
    }
    if v.thread_id != 0 {
        p["message_thread_id"] = json!(v.thread_id);
    }
    let sent = b.paced(store, v.chat_id, || b.api.call("sendMessage", &p))?;
    let id = record_out(
        store,
        &b.name(),
        &sent,
        "text",
        text,
        None,
        json!([]),
        json!({"html": true, "system": true, "board_view": v.id, "board_key": key,
               "board_posted": board_body(text)}),
    )?;
    store.bot_event(
        &b.name(),
        &Actor::new("telegram"),
        "board_pin",
        &json!({"message": id, "view": v.id, "action": "posted"}),
    )?;
    Ok(id)
}

/// Board pin `m` is no longer the board: unpinned, edited to `text` with no
/// keyboard, and its flags dropped. Refusals (400) are logged and skipped.
fn retire_pin(b: &TgBot, store: &dyn Axe, m: &StoredMessage, text: &str) -> Result<()> {
    let live = m.flags["deleted"] != true && b.allowed(m.chat_id).is_ok();
    if live && m.flags["pinned"] == true {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        if let Err(e) = b.paced(store, m.chat_id, || b.api.call("unpinChatMessage", &p)) {
            skip_refused(b, store, "unpin board", m.id, e)?;
        }
    }
    let mut edited = None;
    if live {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "reply_markup": {"inline_keyboard": []}});
        match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => edited = Some(text),
            Err(e) if e.description.contains("message is not modified") => edited = Some(text),
            Err(e) => skip_refused(b, store, "edit old board", m.id, e)?,
        }
    }
    store.drop_board_pin(m.id, edited)?;
    store.bot_event(
        &b.name(),
        &Actor::new("telegram"),
        "board_pin",
        &json!({"message": m.id, "view": m.flags["board_view"], "action": "retired"}),
    )
}

/// The longest form purpose a form keyboard button shows.
const FORM_LABEL_MAX: usize = 40;

/// The reply keyboard of the open forms in a chat (purpose, link), one
/// Mini App button per row: "Open sealed form" for a single form, else each
/// form's purpose. No forms removes the keyboard.
fn form_keyboard(open: &[(String, String)]) -> Value {
    if open.is_empty() {
        return json!({"remove_keyboard": true});
    }
    let rows: Vec<Value> = open
        .iter()
        .map(|(purpose, link)| {
            let text = if open.len() == 1 {
                "Open sealed form".to_string()
            } else if purpose.chars().count() > FORM_LABEL_MAX {
                let cut: String = purpose.chars().take(FORM_LABEL_MAX - 1).collect();
                format!("Open: {}…", cut.trim_end())
            } else {
                format!("Open: {purpose}")
            };
            json!([{"text": text, "web_app": {"url": link}}])
        })
        .collect();
    json!({
        "keyboard": rows,
        "resize_keyboard": true,
        "one_time_keyboard": true,
        "input_field_placeholder": "Sealed form",
    })
}

/// The inline keyboard: `rows` buttons per row (checked by
/// [`check_buttons`]), or one row when `rows` is empty. No buttons is an
/// empty keyboard, which removes an existing one.
fn keyboard(buttons: &[(String, String)], rows: &[usize]) -> Value {
    let all = [buttons.len()];
    let sizes = if rows.is_empty() { &all[..] } else { rows };
    let mut rest = buttons;
    let mut keyboard = Vec::new();
    for &n in sizes {
        let (row, tail) = rest.split_at(n.min(rest.len()));
        rest = tail;
        if !row.is_empty() {
            let row: Vec<Value> = row
                .iter()
                .map(|(l, d)| json!({"text":l,"callback_data":d}))
                .collect();
            keyboard.push(row);
        }
    }
    json!({ "inline_keyboard": keyboard })
}

/// The keyboard under a `/cost` reply for `arg` (`owner_views::cost_arg`):
/// one row with ‹ Total (when a breakdown is shown) and a button per other
/// breakdown ([`owner_views::cost_buttons`]). No web button (owner msg
/// #5756).
fn cost_keyboard(arg: &str) -> Value {
    let split = crate::owner_views::cost_arg(arg).ok().and_then(|(_, s)| s);
    let mut row = Vec::new();
    if split.is_some() {
        row.push(json!({"text": "‹ Total", "callback_data": COST_BUTTON}));
    }
    for (key, label) in crate::owner_views::cost_buttons(arg) {
        row.push(json!({"text": label, "callback_data": format!("{COST_BUTTON}{key}")}));
    }
    json!({ "inline_keyboard": [row] })
}

fn button_label(flags: &Value, data: &str) -> String {
    flags["buttons"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|b| b[1] == data)
        .and_then(|b| b[0].as_str())
        .unwrap_or(data)
        .to_string()
}

/// At most `limit` characters.
fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

fn truncate(s: &str, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s.to_string();
    }
    let mut t: String = s.chars().take(limit - 1).collect();
    t.push('…');
    t
}

/// The `/board` commands, one per line, for its replies.
const BOARD_CHANGE: &str =
    "<b>Change</b>\n<code>/board pin on|off</code>\n<code>/board repost off|CRON</code>";

/// `/board` with words it does not read (HTML).
fn board_usage() -> String {
    format!("<b>/board: unknown setting</b>\n\n{BOARD_CHANGE}")
}

/// `/board buttons ...`: the setting is removed, the pin has no buttons.
fn board_no_buttons() -> String {
    format!(
        "<b>/board buttons is removed</b>\nThe board pin has no buttons: to tick or park a line, tell the bot.\n\n{BOARD_CHANGE}"
    )
}

/// A chat's board settings (HTML): a headline, one setting per line (the
/// repost cron in words when it can be, in the bot's time zone), then the
/// commands. `changed` (`pin` or `repost`) marks its line.
fn board_reply(v: &board::View, tz: &str, changed: Option<&str>) -> String {
    let onoff = |b: bool| if b { "on" } else { "off" }.to_string();
    let repost = v.repost.as_deref().map_or("off".to_string(), |r| {
        let when = axe_core::owner_views::cron_words(r)
            .unwrap_or_else(|| format!("<code>{}</code>", html_escape(r)));
        format!("{when} {}", tz_words(tz))
    });
    let mut out = String::from("<b>Board in this chat</b>\n");
    for (key, label, value) in [("pin", "Pin", onoff(v.pin)), ("repost", "Repost", repost)] {
        if changed == Some(key) {
            out.push_str(&format!("<b>{label}: {value}</b> (changed)\n"));
        } else {
            out.push_str(&format!("{label}: {value}\n"));
        }
    }
    out.push('\n');
    out.push_str(BOARD_CHANGE);
    out
}

/// A time zone for a reader: `Asia/Taipei` is `Taipei time`,
/// `America/New_York` is `New York time`; `UTC` and the like stay as they are.
fn tz_words(tz: &str) -> String {
    match tz.rsplit_once('/') {
        Some((_, city)) => format!("{} time", html_escape(&city.replace('_', " "))),
        None => html_escape(tz),
    }
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// `/cmd[@bot] [arg]` when it is an owner command for this bot (`me` is its
/// username from `getMe`; a command addressed to another bot is not ours).
fn command<'a>(text: &'a str, me: Option<&str>) -> Option<(&'static str, &'a str)> {
    let rest = text.strip_prefix('/')?;
    let (head, arg) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let (cmd, to) = match head.split_once('@') {
        Some((c, to)) => (c, Some(to)),
        None => (head, None),
    };
    if to.is_some_and(|to| me.is_none_or(|me| !me.eq_ignore_ascii_case(to))) {
        return None;
    }
    OWNER_COMMANDS
        .iter()
        .find(|(c, _)| *c == cmd)
        .map(|(c, _)| (*c, arg.trim()))
}

/// The `BotCommandScope`s of the owner's command menu: the owner's private
/// chat when it is allowlisted, and the owner in each allowlisted group.
fn command_scopes(owner: i64, chats: &[i64]) -> Vec<Value> {
    chats
        .iter()
        .filter_map(|&c| match c {
            c if c == owner => Some(json!({"type": "chat", "chat_id": c})),
            c if c < 0 => Some(json!({"type": "chat_member", "chat_id": c, "user_id": owner})),
            _ => None,
        })
        .collect()
}

/// Records a sent message (the `Message` the Bot API returned).
#[allow(clippy::too_many_arguments)]
fn record_out(
    store: &dyn Axe,
    name: &str,
    sent: &Value,
    kind: &str,
    text: &str,
    reply_to: Option<i64>,
    attachments: Value,
    flags: Value,
) -> Result<i64> {
    store.record_message(
        name,
        &NewMessage {
            direction: "out".into(),
            chat_id: sent["chat"]["id"]
                .as_i64()
                .context("sent message without chat")?,
            thread_id: sent["message_thread_id"].as_i64(),
            message_id: sent["message_id"]
                .as_i64()
                .context("sent message without message_id")?,
            reply_to,
            from_id: sent["from"]["id"].as_i64(),
            kind: kind.into(),
            text: text.into(),
            attachments,
            flags,
            ..Default::default()
        },
    )
}

impl TgBot {
    /// The outbound allowlist.
    fn allowed(&self, chat: i64) -> Result<()> {
        if !self.chats.contains(&chat) {
            return Err(Forbidden(format!(
                "chat {chat} is not in bot {}'s Telegram allowlist",
                self.name()
            ))
            .into());
        }
        Ok(())
    }

    /// `sendChatAction typing`, best effort.
    fn typing(&self, chat: i64, thread: Option<i64>) {
        let mut p = json!({"chat_id": chat, "action": "typing"});
        if let Some(t) = thread {
            p["message_thread_id"] = json!(t);
        }
        if let Err(e) = self.api.call("sendChatAction", &p) {
            eprintln!("telegram: bot {}: {e}", self.name());
        }
    }

    /// Runs one outbound call through the chat's queue: calls are serialized
    /// per chat, spaced by [`SEND_INTERVAL`], and retried, up to
    /// [`SEND_ATTEMPTS`] calls in all, after a 429's `retry_after` or, for a
    /// transient failure ([`ApiError::transient`]), after [`SEND_RETRY`]
    /// doubling. Each retry is a `send_retry` bot event.
    fn paced<T>(
        &self,
        store: &dyn Axe,
        chat: i64,
        mut f: impl FnMut() -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let slot = Arc::clone(
            self.queues
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(chat)
                .or_insert_with(|| Arc::new(Mutex::new(Instant::now()))),
        );
        let mut next = slot.lock().unwrap_or_else(|e| e.into_inner());
        let mut attempt = 0;
        loop {
            let wait = next.saturating_duration_since(Instant::now());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
            attempt += 1;
            match f() {
                Ok(v) => {
                    *next = Instant::now() + SEND_INTERVAL;
                    return Ok(v);
                }
                Err(e) if e.code == Some(429) && attempt < SEND_ATTEMPTS => {
                    let secs = e.retry_after.unwrap_or(1).clamp(1, MAX_RETRY_AFTER);
                    let wait = Duration::from_secs(secs);
                    self.send_retry(store, &e, attempt, wait);
                    *next = Instant::now() + wait;
                }
                Err(e) if e.transient() && attempt < SEND_ATTEMPTS => {
                    let wait = SEND_RETRY * (1 << (attempt - 1));
                    self.send_retry(store, &e, attempt, wait);
                    *next = Instant::now() + wait;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Records a `send_retry` bot event: call `attempt` failed with `e` and
    /// is retried after `wait`. Best effort: the send goes on regardless.
    fn send_retry(&self, store: &dyn Axe, e: &ApiError, attempt: usize, wait: Duration) {
        eprintln!(
            "telegram: bot {}: {e} (attempt {attempt}/{SEND_ATTEMPTS}, retrying in {}s)",
            self.name(),
            wait.as_secs_f64()
        );
        let body = json!({
            "method": e.method,
            "attempt": attempt,
            "error": e.to_string(),
            "retry_in_ms": wait.as_millis() as u64,
        });
        if let Err(e) = store.bot_event(&self.name(), &Actor::new("telegram"), "send_retry", &body)
        {
            eprintln!("telegram: bot {}: send_retry event: {e:#}", self.name());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The `/runtimes` screens and runtime cards (store doc
    /// harvis/research/20261130-runtime-tg-ux-proposal-v2.md, sections 3, 4
    /// and A7), rendered from fixed data.
    mod runtime_screens {
        use super::*;
        use axe_core::rule::Rule;

        /// Sun 2026-11-29 12:00 UTC.
        const NOW: i64 = 1_796_040_000;
        /// Sat 2026-12-05 05:00 UTC: the week's reset.
        const RESET: i64 = 1_796_533_200;

        fn clock() -> Clock {
            Clock {
                tz: chrono_tz::UTC,
                now: NOW,
            }
        }

        fn bot(name: &str, primary: &str, backup: Option<&str>, state: &str) -> bot::Bot {
            let mut b: bot::Bot = serde_json::from_value(json!({
                "id": 1, "name": name, "project": "p", "agent": primary, "identity": "",
                "conduct": "", "notes": "", "heartbeat_seconds": 0, "nudge_after_seconds": 0,
                "state": state, "session_agent": null, "session_id": null, "resume_count": 0,
                "failures": 0, "created_at": "", "updated_at": ""}))
            .unwrap();
            b.backup = backup.map(String::from);
            b
        }

        fn rule(id: i64, m: &[&str], uses: &str) -> Rule {
            let mut matcher = axe_core::rule::Match::default();
            for p in m {
                matcher.set(p).unwrap();
            }
            Rule {
                id,
                matcher,
                uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
                priority: 0,
                created_at: String::new(),
            }
        }

        /// A runtime as the node reports it.
        fn rt(name: &str, state: &str, week: Option<f64>, running: u64) -> Value {
            let (harness, agent) = match name.starts_with("codex") {
                true => ("codex", "codex"),
                false => ("claude-code", "claude"),
            };
            json!({"name": name, "harness": harness, "agent": agent, "state": state,
                   "healthy": state == "ok", "in_use": running,
                   "never_logged_in": false,
                   "until": (state == "limited").then_some(RESET),
                   "last_failure": (state == "needs_login").then(|| json!({"class": "auth_invalid", "at": NOW - 6480})),
                   "quota": week.map(|u| json!({"window": "seven_day", "utilization": u, "resets_at": RESET}))})
        }

        fn routing(list: Vec<Value>, bots: &[bot::Bot], rules: &[Rule]) -> Routing {
            let v = json!({"managed": true, "runtimes": list, "report_age_seconds": 3,
                           "stale": false});
            Routing::build(&v, bots, rules)
        }

        /// The live install of 20261130: six bots on Claude 1, Codex 1 idle.
        fn live(claude: &str, week: f64) -> Routing {
            let bots = [
                bot("tn-cos", "claude", None, "active"),
                bot("axe-os", "claude", None, "active"),
                bot("rake-quant", "claude", None, "active"),
                bot("tt-ceo", "claude", None, "active"),
                bot("hlab-admin", "claude", None, "active"),
                bot("svc-test", "claude", None, "paused"),
            ];
            routing(
                vec![
                    rt("claude-1", claude, Some(week), 2),
                    rt("codex-1", "ok", None, 0),
                ],
                &bots,
                &[rule(1, &[], "claude-code")],
            )
        }

        fn labels(rows: &[Vec<(String, String)>]) -> Vec<Vec<&str>> {
            rows.iter()
                .map(|r| r.iter().map(|(l, _)| l.as_str()).collect())
                .collect()
        }

        fn data(rows: &[Vec<(String, String)>]) -> Vec<&str> {
            rows.iter().flatten().map(|(_, d)| d.as_str()).collect()
        }

        /// Copy never shows file paths, rule ids or harness ids.
        fn clean(text: &str) {
            for bad in [
                "claude-code",
                "claude-1",
                "codex-1",
                "claude-2",
                "rule:",
                "rule #",
                "/home",
                "~/",
                ".json",
                ".toml",
            ] {
                assert!(!text.contains(bad), "{bad:?} in:\n{text}");
            }
        }

        /// Every screen's copy is clean, and every keyboard keeps to the
        /// conventions: at most 3 buttons a row, at most 16 characters.
        fn check(screen: &Screen) -> String {
            clean(&screen.0);
            for row in &screen.1 {
                assert!(row.len() <= 3, "{row:?}");
                for (label, data) in row {
                    assert!(label.chars().count() <= 16, "{label:?}");
                    assert!(data.len() <= CALLBACK_DATA_LIMIT, "{data:?}");
                }
            }
            screen.0.clone()
        }

        #[test]
        fn a1_accounts_list() {
            let c = clock();
            let s = accounts_screen(&live("ok", 0.2), &c);
            assert_eq!(
                check(&s),
                "Runtimes\n\
                 Claude 1   working · 20% of week · 2 running\n\
                 Codex 1    working · idle"
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Claude 1", "Codex 1"],
                    vec!["Add account"],
                    vec!["Routing →"]
                ]
            );
            assert_eq!(
                data(&s.1),
                ["rtacct:claude-1", "rtacct:codex-1", "rtnew", "rtroute"]
            );
            // Needs login, nearly out, out: the `!` line and the marked button.
            let s = accounts_screen(&live("needs_login", 0.2), &c);
            assert_eq!(
                check(&s),
                "Runtimes\n! Claude 1 needs a login.\n\
                 Claude 1   needs login since 10:12\n\
                 Codex 1    working · idle"
            );
            assert_eq!(labels(&s.1)[0], ["Claude 1 !", "Codex 1"]);
            assert_eq!(
                check(&accounts_screen(&live("ok", 0.86), &c)),
                "Runtimes\n! Claude 1 is nearly out: 86% of week, resets Sun 05:00.\n\
                 Claude 1   nearly out · 86% of week · 2 running\n\
                 Codex 1    working · idle"
            );
            assert_eq!(
                check(&accounts_screen(&live("limited", 1.0), &c)),
                "Runtimes\n! Claude 1 is out until Sun 05:00.\n\
                 Claude 1   out until Sun 05:00\n\
                 Codex 1    working · idle"
            );
            // None set up: one login per provider, no Routing.
            let none = routing(vec![], &[bot("tn-cos", "claude", None, "active")], &[]);
            let s = accounts_screen(&none, &c);
            assert_eq!(
                check(&s),
                "Runtimes\nNo account yet. Log in Claude or Codex to start your bots."
            );
            assert_eq!(labels(&s.1), [vec!["Log in Claude", "Log in Codex"]]);
            assert_eq!(data(&s.1), ["rtadd:claude-code", "rtadd:codex"]);
            // A pilot with one account.
            let one = routing(
                vec![rt("claude-1", "ok", Some(0.2), 1)],
                &[bot("tn-cos", "claude", None, "active")],
                &[],
            );
            assert_eq!(
                check(&accounts_screen(&one, &c)),
                "Runtimes\nClaude 1   working · 20% of week · 1 running\n\
                 Only one account: if it runs out, work waits."
            );
            // The node is not reporting.
            let mut stale = live("ok", 0.2);
            (stale.stale, stale.report_age) = (true, Some(360));
            assert!(check(&accounts_screen(&stale, &c))
                .ends_with("\nData from 6m ago: the node is not reporting."));
            // A node that does not manage its runtimes: no buttons.
            let mut unmanaged = live("ok", 0.2);
            unmanaged.managed = false;
            assert!(accounts_screen(&unmanaged, &c).1.is_empty());
        }

        #[test]
        fn a2_account_detail_and_a6_remove() {
            let c = clock();
            let r = live("ok", 0.2);
            let s = account_screen(&r, &r.accounts[0], &c);
            assert_eq!(
                check(&s),
                "Claude 1 · Claude\nWorking. 20% of week used, resets Sun 05:00.\nRunning now: 2"
            );
            assert_eq!(labels(&s.1), [vec!["Remove…"], vec!["Back"]]);
            assert_eq!(data(&s.1), ["rtrm:claude-1", "runtimes"]);
            let r = live("needs_login", 0.2);
            let s = account_screen(&r, &r.accounts[0], &c);
            assert_eq!(
                check(&s),
                "Claude 1 · Claude\nNeeds login since 10:12.\nRunning now: 2"
            );
            assert_eq!(
                labels(&s.1),
                [vec!["Log in"], vec!["Remove…"], vec!["Back"]]
            );
            assert_eq!(data(&s.1)[0], "rtlogin:claude-1");
            let s = remove_screen(&r, &r.accounts[0]);
            assert_eq!(
                check(&s),
                "Remove Claude 1?\n\
                 · 2 runs are going: it can go once they finish.\n\
                 · Its login is deleted from your node.\n\
                 · 6 bots use it. They will need a new primary."
            );
            assert_eq!(labels(&s.1), [vec!["Keep"], vec!["Remove Claude 1"]]);
            assert_eq!(data(&s.1), ["rtacct:claude-1", "rtrm!:claude-1"]);
            let codex = r.account("codex-1").unwrap();
            assert_eq!(
                check(&remove_screen(&r, codex)),
                "Remove Codex 1?\n· Its login is deleted from your node."
            );
            assert_eq!(
                crate::runtime_views::removed_text("claude-1", 6),
                "Removed Claude 1. 6 bots have no primary: tell me which account they should use."
            );
        }

        #[test]
        fn a3_add_and_a4_login() {
            let s = add_screen();
            assert_eq!(check(&s), "Add an account\nWhich provider?");
            assert_eq!(labels(&s.1), [vec!["Claude", "Codex"], vec!["Cancel"]]);
            assert_eq!(data(&s.1), ["rtadd:claude-code", "rtadd:codex", "runtimes"]);
            let s = login_screen("claude-2", "claude-code");
            assert_eq!(
                check(&s),
                "Log in Claude 2\nPick how. A token or key goes through a sealed form that \
                 only your node can read."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Sign in on web"],
                    vec!["Paste token", "Paste API key"],
                    vec!["Cancel"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtlogin:claude-2:device",
                    "rtlogin:claude-2:token",
                    "rtlogin:claude-2:api_key",
                    "rtx:claude-2"
                ]
            );
            let s = login_screen("codex-2", "codex");
            assert_eq!(
                labels(&s.1),
                [vec!["Device code", "Paste API key"], vec!["Cancel"]]
            );
        }

        #[test]
        fn r1_routing_view_is_read_only() {
            let c = clock();
            let s = routing_screen(&live("ok", 0.2), "tn-cos", &c);
            assert_eq!(
                check(&s),
                "Routing\nBots\n\
                 tn-cos       Claude 1 · no backup  (this chat)\n\
                 axe-os       Claude 1 · no backup\n\
                 rake-quant   Claude 1 · no backup\n\
                 tt-ceo       Claude 1 · no backup\n\
                 hlab-admin   Claude 1 · no backup\n\
                 svc-test     Claude 1 · no backup (paused)\n\
                 \n\
                 Tasks\n\
                 All projects   Claude · then waits\n\
                 \n\
                 ! If Claude 1 runs out, everything waits.\n\
                 \x20 Codex 1 is idle.\n\
                 \n\
                 To change any of this, just tell me, e.g.\n\
                 \"give tn-cos Codex 1 as backup\"."
            );
            // The only button goes back; nothing on it changes routing.
            assert_eq!(s.1, vec![vec![button("← Runtimes", "runtimes")]]);
            // Backups, a bot's model, a project route and other rules.
            let bots = [
                bot("tn-cos", "claude", Some("codex-1"), "active"),
                bot("rake-quant", "codex-1", Some("claude-1"), "active"),
                bot("tt-ceo", "claude", None, "active"),
            ];
            let rules = [
                rule(1, &[], "claude-code codex"),
                rule(2, &["label=tiktape"], "claude-code:opus:high"),
                rule(3, &["bot=rake-quant"], "codex:gpt-5:high"),
                rule(4, &["repo=axe"], "codex"),
                rule(5, &["workload=feature"], "codex"),
            ];
            let set = |state: &str| {
                routing(
                    vec![
                        rt("claude-1", state, Some(0.86), 1),
                        rt("codex-1", "ok", None, 0),
                    ],
                    &bots,
                    &rules,
                )
            };
            assert_eq!(
                check(&routing_screen(&set("ok"), "tn-cos", &c)),
                "Routing\n\
                 ! Claude 1 is nearly out (86% of week).\n\
                 \x20 If it runs out: tn-cos moves to Codex 1; tt-ceo and some tasks wait.\n\
                 Bots\n\
                 tn-cos       Claude 1 → Codex 1  (this chat)\n\
                 rake-quant   Codex 1 → Claude 1 · gpt-5 high\n\
                 tt-ceo       Claude 1 · no backup\n\
                 \n\
                 Tasks\n\
                 All projects   Claude → Codex\n\
                 tiktape        Claude · opus high · then waits\n\
                 + 2 more rules (by repo or workload): axe rule list\n\
                 \n\
                 To change any of this, just tell me, e.g.\n\
                 \"give tn-cos Codex 1 as backup\"."
            );
            // Failover active: who is on a backup and who waits.
            let text = check(&routing_screen(&set("limited"), "tn-cos", &c));
            for line in [
                "! Claude 1 is out until Sun 05:00.",
                "tn-cos       on Codex 1 (backup) · Claude 1 out  (this chat)",
                "tt-ceo       waiting · Claude 1 out, no backup",
                "All projects   on Codex (2nd) · Claude out",
                "tiktape        waiting · Claude only",
                "! If Codex 1 runs out: tn-cos, rake-quant and all tasks wait.",
            ] {
                assert!(text.contains(line), "{line:?} in:\n{text}");
            }
            // A pilot with one account.
            let one = routing(
                vec![rt("claude-1", "ok", Some(0.2), 1)],
                &[bot("tn-cos", "claude", None, "active")],
                &[],
            );
            assert_eq!(
                check(&routing_screen(&one, "tn-cos", &c)),
                "Routing\nEverything runs on Claude 1.\nBots: tn-cos\nTasks: all projects\n\
                 No backup possible: add a second account."
            );
            // The node is not reporting: no live column.
            let mut stale = set("limited");
            (stale.stale, stale.report_age) = (true, Some(360));
            let text = check(&routing_screen(&stale, "tn-cos", &c));
            assert!(!text.contains("waiting") && !text.contains("! "), "{text}");
            assert!(
                text.ends_with("\nData from 6m ago: live state unknown."),
                "{text}"
            );
        }

        fn card(r: &Routing, runtime: &str, class: &str, state: &str, message: &str) -> Screen {
            let a = json!({"runtime": runtime, "harness": if runtime.starts_with("codex") {"codex"} else {"claude-code"},
                "state": state, "class": class, "message": message, "until": RESET,
                "quota": {"window": "seven_day", "utilization": 0.9, "resets_at": RESET}});
            let text = crate::runtime_views::alert_text(&a, r, Some("tn-cos"), &clock());
            (text, vec![card_buttons(&a, r).0])
        }

        #[test]
        fn a7_account_cards() {
            let bots = [
                bot("tn-cos", "claude", Some("codex-1"), "active"),
                bot("axe-os", "claude", None, "active"),
                bot("tt-ceo", "claude", None, "active"),
            ];
            let r = |state: &str| {
                routing(
                    vec![
                        rt("claude-1", state, Some(0.9), 0),
                        rt("codex-1", "ok", None, 0),
                    ],
                    &bots,
                    &[rule(1, &[], "claude-code")],
                )
            };
            let s = card(
                &r("needs_login"),
                "claude-1",
                "auth_invalid",
                "needs_login",
                "401",
            );
            assert_eq!(
                check(&s),
                "Claude 1 needs a new login.\n\
                 Meanwhile: tn-cos moved to Codex 1; axe-os and tt-ceo wait (no backup); tasks wait."
            );
            assert_eq!(labels(&s.1), [vec!["Log in", "Runtimes"]]);
            assert_eq!(data(&s.1), ["rtlogin:claude-1", "runtimes"]);
            // Nearly out (owner msg #6148): the card, nothing moves.
            let s = card(&r("ok"), "claude-1", "nearly_out", "ok", "");
            assert_eq!(
                check(&s),
                "Claude 1 is nearly out: 90% of week, resets Sun 05:00.\nNothing moves yet."
            );
            assert_eq!(labels(&s.1), [vec!["Runtimes"]]);
            // Out: Routing, since something waits.
            let s = card(&r("limited"), "claude-1", "quota_exhausted", "limited", "");
            assert_eq!(
                check(&s),
                "Claude 1 is out until Sun 05:00.\n\
                 Meanwhile: tn-cos moved to Codex 1; axe-os and tt-ceo wait (no backup); tasks wait."
            );
            assert_eq!(labels(&s.1), [vec!["Routing →", "Runtimes"]]);
            // Out with nothing waiting (tn-cos only backs up to it): no Routing.
            let s = card(&r("ok"), "codex-1", "quota_exhausted", "limited", "");
            assert_eq!(
                s.0,
                "Codex 1 is out until Sun 05:00.\nMeanwhile: nothing waits."
            );
            assert_eq!(labels(&s.1), [vec!["Runtimes"]]);
            let none = routing(
                vec![
                    rt("claude-1", "ok", None, 0),
                    rt("codex-1", "limited", None, 0),
                ],
                &bots[1..],
                &[],
            );
            let s = card(&none, "codex-1", "quota_exhausted", "limited", "");
            assert_eq!(
                s.0,
                "Codex 1 is out until Sun 05:00.\nMeanwhile: nothing waits."
            );
            assert_eq!(labels(&s.1), [vec!["Runtimes"]]);
            // Closed: edited to the outcome.
            assert_eq!(
                crate::runtime_views::closed_text("claude-1", "ok"),
                "Claude 1 works again."
            );
        }

        #[test]
        fn a5_login_result_cards() {
            let r = routing(
                vec![
                    rt("claude-1", "ok", Some(0.2), 1),
                    rt("claude-2", "ok", None, 0),
                ],
                &[bot("tn-cos", "claude-1", None, "active")],
                &[rule(1, &[], "codex")],
            );
            let s = card(&r, "claude-2", "login_ok", "ok", "");
            assert_eq!(
                check(&s),
                "Claude 2 is ready.\nNot used yet. To use it, tell me (e.g. \"give tn-cos \
                 Claude 2 as backup\"); Routing shows the result."
            );
            assert_eq!(labels(&s.1), [vec!["Routing →", "Done"]]);
            // Picked up at once: tasks run on Claude.
            let used = routing(
                vec![
                    rt("claude-1", "ok", Some(0.2), 1),
                    rt("claude-2", "ok", None, 0),
                ],
                &[bot("tn-cos", "claude-1", None, "active")],
                &[],
            );
            assert_eq!(
                card(&used, "claude-2", "login_ok", "ok", "").0,
                "Claude 2 is ready. It shares the Claude work."
            );
            let s = card(&r, "claude-2", "login_failed", "removed", "invalid token");
            assert_eq!(
                check(&s),
                "Claude 2: the login didn't work.\nThe check said: invalid token\nNothing was added."
            );
            assert_eq!(labels(&s.1), [vec!["Try again", "Done"]]);
            assert_eq!(data(&s.1), ["rtadd:claude-code", "rtdone"]);
            let s = card(
                &r,
                "claude-2",
                "login_failed",
                "needs_login",
                "invalid token",
            );
            assert!(
                s.0.ends_with("It still needs a login (rechecked every 5 minutes)."),
                "{}",
                s.0
            );
            assert_eq!(data(&s.1), ["rtlogin:claude-2", "rtdone"]);
            let s = card(&r, "claude-2", "add_removed", "removed", "");
            assert_eq!(
                check(&s),
                "Claude 2 was not added: no login came within 70 minutes.\nNothing was added; \
                 add it again from Runtimes."
            );
        }

        #[test]
        fn presses_parse_and_routing_has_no_edit_buttons() {
            use RuntimePress as P;
            assert_eq!(P::parse("runtimes"), Some(P::List));
            assert_eq!(P::parse("rtacct:claude-1"), Some(P::Account("claude-1")));
            assert_eq!(P::parse("rtnew"), Some(P::New));
            assert_eq!(P::parse("rtadd:codex"), Some(P::Add("codex")));
            assert_eq!(P::parse("rtadd:nope"), None);
            assert_eq!(P::parse("rtlogin:claude-1"), Some(P::Menu("claude-1")));
            assert_eq!(
                P::parse("rtlogin:claude-1:token"),
                Some(P::Login("claude-1", "token"))
            );
            assert_eq!(P::parse("rtx:claude-2"), Some(P::CancelLogin("claude-2")));
            assert_eq!(P::parse("rtrm:claude-1"), Some(P::Remove("claude-1")));
            assert_eq!(P::parse("rtrm!:claude-1"), Some(P::Confirm("claude-1")));
            assert_eq!(P::parse("rtroute"), Some(P::Routing));
            assert_eq!(P::parse("rtdone"), Some(P::Done));
            // The retired routing buttons do nothing.
            for old in ["rtpri:codex-1", "rtbak:codex-1", "rtbak-", "rtrm-"] {
                assert_eq!(P::parse(old), Some(P::Retired), "{old}");
            }
        }
    }

    fn view(pin: bool, repost: Option<&str>) -> board::View {
        board::View {
            id: 1,
            channel: "telegram".into(),
            chat_id: 1,
            thread_id: 0,
            pin,
            repost: repost.map(String::from),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn board_reply_puts_one_setting_per_line_in_words() {
        assert_eq!(
            board_reply(&view(true, Some("0 10 * * 1-5")), "Asia/Taipei", None),
            "<b>Board in this chat</b>\n\
             Pin: on\n\
             Repost: weekdays 10:00 Taipei time\n\
             \n\
             <b>Change</b>\n\
             <code>/board pin on|off</code>\n\
             <code>/board repost off|CRON</code>"
        );
        let off = board_reply(&view(false, None), "Asia/Taipei", Some("pin"));
        assert!(off.contains("<b>Pin: off</b> (changed)\nRepost: off\n"));
        // A cron with no words stays raw, escaped.
        let raw = board_reply(
            &view(true, Some("5 4 1-7 * 1")),
            "America/New_York",
            Some("repost"),
        );
        assert!(
            raw.contains("<b>Repost: <code>5 4 1-7 * 1</code> New York time</b> (changed)"),
            "{raw}"
        );
        assert_eq!(tz_words("UTC"), "UTC");
    }
}
