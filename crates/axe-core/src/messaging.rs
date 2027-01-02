//! `axe_chat`, axe's own chat channel (store doc
//! harvis/docs/decisions/axe-chat-channel.md §2, §4.3, §5, §7.2): chats, their
//! members and messages, and the actions every adapter calls (the REST API
//! now, the WebSocket hub in P5). A chat is a first-class entity, not a
//! Telegram chat id: one row per message whatever the number of members,
//! with a read cursor per member. A message to a chat wakes each bot member
//! its chat's policy wakes (`bot_wake`: `all` in direct chats, `mention` in
//! groups), in that bot's `axe_chat:<chat>` context (`bot_context`).
//!
//! Members are principals as IAM names them (`owner`, `bot:<name>`); a bot
//! renamed keeps its chats (`rename`).
//!
//! The core stays synchronous and transport free. It talks outward through
//! two seams: [`EventSink`], told about each change after its transaction
//! commits (a no-op until the WebSocket hub, a [`Collector`] in tests), and
//! [`ChannelSink`], the outbound seam a channel adapter (`axe-telegram`)
//! implements. `axe_chat` needs no channel sink: the stored row is the
//! delivery.
use std::sync::Mutex;

use anyhow::{bail, Context as _, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::bot::{self, epoch_of, ts, ts_ms, BURST_CAP_SECONDS, QUIET_MS};
use crate::bot_context;
use crate::db::{has_column, Actor, Forbidden};
use crate::iam;

/// The tables (`chats` as of v52) and their indexes ([`INDEXES`]).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (
 id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK (kind IN ('direct','group','thread')),
 created_by TEXT NOT NULL, policy TEXT NOT NULL DEFAULT '{}',
 archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 parent_chat_id INTEGER REFERENCES chats(id),
 root_message_id INTEGER REFERENCES chat_messages(id)
);
CREATE TABLE IF NOT EXISTS chat_members (
 chat_id INTEGER NOT NULL REFERENCES chats(id), principal TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('owner','member','observer')),
 joined_at TEXT NOT NULL, left_at TEXT, read_seq INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (chat_id, principal)
);
CREATE TABLE IF NOT EXISTS chat_messages (
 id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id),
 sender TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('text','button','system','edit')),
 text TEXT NOT NULL DEFAULT '', refs TEXT NOT NULL DEFAULT '[]',
 attachments TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, edit_of INTEGER,
 cause INTEGER, hops INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '{}',
 at TEXT NOT NULL, client TEXT NOT NULL DEFAULT ''
);
";

/// The indexes of [`SCHEMA`]: after its v52 columns exist.
const INDEXES: &str = "
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(chat_id, id);
CREATE INDEX IF NOT EXISTS chat_members_principal ON chat_members(principal);
CREATE UNIQUE INDEX IF NOT EXISTS chats_root_message ON chats(root_message_id)
 WHERE root_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS chats_parent ON chats(parent_chat_id) WHERE parent_chat_id IS NOT NULL;
";

/// The channel name: context keys `axe_chat:<id>`.
pub const CHANNEL: &str = "axe_chat";
/// A chat of two members: the owner and a bot (the bot's primary chat), or
/// two bots (the owner reads it, and cannot write: it is not a member).
pub const DIRECT: &str = "direct";
/// A chat of three or more members: only rows from before v52 (group chats
/// are disabled: [`GROUPS_DISABLED`]).
pub const GROUP: &str = "group";
/// A thread off one message of a [`DIRECT`] chat (`parent_chat_id`,
/// `root_message_id`): its parent's members, its own bot context. One layer
/// only: a thread has no threads.
pub const THREAD: &str = "thread";
/// The error of a chat that would have more than two members.
pub const GROUPS_DISABLED: &str = "group chats are currently disabled: a chat has two members";
/// Wake every bot member on every message.
pub const WAKE_ALL: &str = "all";
/// Wake a bot member only when a message names it (`@name`) or replies to it.
pub const WAKE_MENTION: &str = "mention";
/// Bot-to-bot replies this deep in a chain are stored but wake nobody; an
/// owner message starts a new chain (§4.3, guard layer 2).
pub const MAX_HOPS: i64 = 4;
/// Bot-to-bot wakes one pair of bots may exchange in one chat in
/// [`PAIR_WINDOW_SECONDS`] before a pair cooldown (§4.3, layer 3).
pub const PAIR_WINDOW_MAX: i64 = 10;
/// The pair cooldown's sliding window.
pub const PAIR_WINDOW_SECONDS: i64 = 60;
/// Bot-to-bot wakes one pair may exchange in one chat in an hour.
pub const PAIR_HOUR_MAX: i64 = 30;
/// A bot's consecutive normalized-identical messages in one chat from which
/// on its messages wake no bot (§4.3, layer 4).
pub const REPEAT_MAX: usize = 3;
/// Messages a bot may post per minute, across chats (§4.3, layer 5); the
/// owner has no limit.
pub const BOT_RATE_PER_MINUTE: i64 = 60;
/// Longest idempotency key.
pub const IDEMPOTENCY_KEY_CAP: usize = 128;
/// Message lines a prompt or hook shows of one batch; the rest is one
/// summary line pointing at `axe chat log` (§4.3).
pub const RENDER_CAP: usize = 20;
/// Longest message text.
pub const TEXT_CAP: usize = 32 * 1024;
/// Messages a read returns at most.
pub const READ_CAP: i64 = 500;
/// The longest text [`find`] looks for, in characters.
pub const FIND_QUERY_CAP: usize = 1000;
/// Messages one [`find`] reads at most.
pub const FIND_SCAN_CAP: usize = 20_000;
/// Bytes of message text one [`find`] reads, give or take a message.
pub const FIND_BYTES_CAP: usize = 8 * 1024 * 1024;
/// Messages with a match one [`find`] returns at most.
pub const FIND_MATCH_CAP: usize = 2000;
/// How long one [`find`] reads, give or take a message.
pub const FIND_TIME_CAP: std::time::Duration = std::time::Duration::from_secs(5);

/// A change, told to the [`EventSink`] after its transaction commits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CoreEvent {
    MessagePosted {
        chat: i64,
        id: i64,
    },
    MessageUpdated {
        chat: i64,
        id: i64,
    },
    MessageDeleted {
        chat: i64,
        id: i64,
    },
    ReadCursorUpdated {
        chat: i64,
        principal: String,
        seq: i64,
    },
    ChatChanged {
        chat: i64,
    },
    /// Thread `thread` was opened on message `root` of chat `chat`.
    ThreadCreated {
        chat: i64,
        thread: i64,
        root: i64,
    },
    ContextStateChanged {
        bot: String,
        context: String,
    },
}

impl CoreEvent {
    /// The chat the event is about: a context event only for an
    /// `axe_chat:<id>` context.
    pub fn chat(&self) -> Option<i64> {
        match self {
            CoreEvent::MessagePosted { chat, .. }
            | CoreEvent::MessageUpdated { chat, .. }
            | CoreEvent::MessageDeleted { chat, .. }
            | CoreEvent::ReadCursorUpdated { chat, .. }
            | CoreEvent::ChatChanged { chat }
            | CoreEvent::ThreadCreated { chat, .. } => Some(*chat),
            CoreEvent::ContextStateChanged { context, .. } => chat_of_key(context),
        }
    }
}

/// A bot member that may not reach another (`bot.reach`, §3.2): in a chat
/// every bot member must reach every other (they wake each other), and a
/// bot adding one must reach it. A structured 403.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoReach {
    /// Who lacks the permission.
    pub principal: String,
    /// The bot it may not reach.
    pub resource: String,
}

impl std::fmt::Display for NoReach {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = bot_name(&self.resource).unwrap_or(&self.resource);
        write!(
            f,
            "{} may not reach {}: it is owner-only to other bots, and every bot in a chat \
             must reach the others (the owner can run `axe bot access allow {name} {}`)",
            self.principal, self.resource, self.principal
        )
    }
}

impl std::error::Error for NoReach {}

/// A bot over its write rate ([`BOT_RATE_PER_MINUTE`]): a 429 with
/// `Retry-After`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimited {
    pub principal: String,
    /// Seconds until the oldest message of the window leaves it.
    pub retry_after: i64,
}

impl std::fmt::Display for RateLimited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} posted {BOT_RATE_PER_MINUTE} messages in the last minute: retry in {} s",
            self.principal, self.retry_after
        )
    }
}

impl std::error::Error for RateLimited {}

/// Who hears committed changes: the WebSocket hub (P5), or a test.
pub trait EventSink: Send + Sync {
    fn emit(&self, ev: CoreEvent);
}

/// Hears each stored message (chat, message id) inside its transaction
/// (`crate::MESSAGE_SINK`), so what it records commits with the message.
pub type MessageSink = fn(&Connection, i64, i64) -> Result<()>;
/// Hears a member's read cursor move (chat, principal, read seq) inside its
/// transaction (`crate::READ_SINK`).
pub type ReadSink = fn(&Connection, i64, &str, i64) -> Result<()>;

/// Hears nothing: the server until the WebSocket hub lands.
pub struct NoopSink;

impl EventSink for NoopSink {
    fn emit(&self, _ev: CoreEvent) {}
}

/// Keeps every event, for tests.
#[derive(Default)]
pub struct Collector(Mutex<Vec<CoreEvent>>);

impl Collector {
    /// The events so far, emptied.
    pub fn take(&self) -> Vec<CoreEvent> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl EventSink for Collector {
    fn emit(&self, ev: CoreEvent) {
        self.0.lock().unwrap().push(ev);
    }
}

/// The outbound seam of a channel that delivers elsewhere (Telegram's paced
/// Bot API queue, in `axe-telegram`). Each call delivers and records the
/// message; the adapter holds no SQL of its own for it.
pub trait ChannelSink {
    /// Sends `text` as bot `bot`; returns the stored messages.
    fn tg_send(&self, bot: &str, text: &str, opts: &crate::channel::SendOpts)
        -> Result<Vec<Value>>;
    /// Edits bot `bot`'s message `msg` (text, buttons or both).
    fn tg_edit(&self, bot: &str, msg: i64, edit: &TgEdit) -> Result<Value>;
    /// Reacts to message `msg`.
    fn tg_react(&self, bot: &str, msg: i64, emoji: &str) -> Result<Value>;
    /// Deletes bot `bot`'s message `msg` (the record is kept).
    fn tg_rm(&self, bot: &str, msg: i64) -> Result<Value>;
}

/// An edit through [`ChannelSink::tg_edit`].
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TgEdit {
    pub text: Option<String>,
    #[serde(default)]
    pub html: bool,
    /// Replaces the keyboard; `[]` removes it; absent keeps the old behavior.
    pub buttons: Option<Vec<(String, String)>>,
    #[serde(default)]
    pub rows: Vec<usize>,
}

/// `axe tg send`: through the channel's sink (§7.2). The route already
/// checked `bot.self` on `bot`.
pub fn send_tg_message(
    sink: &dyn ChannelSink,
    bot: &str,
    text: &str,
    opts: &crate::channel::SendOpts,
) -> Result<Vec<Value>> {
    sink.tg_send(bot, text, opts)
}

/// A chat's policy (`chats.policy`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Policy {
    /// `all` or `mention`.
    pub bot_wake: String,
    /// A thread still carries its default title (cut from its root
    /// message): a bot woken there is asked to name it. Any explicit title
    /// (on create or with `set`) clears it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub title_auto: bool,
}

impl Policy {
    fn of(kind: &str, stored: &str) -> Policy {
        let v: Value = serde_json::from_str(stored).unwrap_or_default();
        let bot_wake = v["bot_wake"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| default_wake(kind).to_string());
        let title_auto = v["title_auto"].as_bool() == Some(true);
        Policy {
            bot_wake,
            title_auto,
        }
    }
}

fn default_wake(kind: &str) -> &'static str {
    if kind == GROUP {
        WAKE_MENTION
    } else {
        WAKE_ALL
    }
}

fn check_wake(w: &str) -> Result<()> {
    if w != WAKE_ALL && w != WAKE_MENTION {
        bail!("bot_wake {w:?}: use all or mention");
    }
    Ok(())
}

/// A chat member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Member {
    pub principal: String,
    /// `owner`, `member` or `observer`.
    pub role: String,
    pub joined_at: String,
    #[serde(default)]
    pub left_at: Option<String>,
    /// The newest message id this member has read.
    pub read_seq: i64,
}

/// Rollup of non-archived, non-empty child threads for a direct chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ChatThreadSummary {
    pub total: i64,
    pub unread: i64,
    pub working: i64,
}

/// A chat as the API shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Chat {
    pub id: i64,
    pub title: String,
    /// `direct`, `thread` (or `group`, before v52).
    pub kind: String,
    pub created_by: String,
    pub policy: Policy,
    #[serde(default)]
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Current members (left ones are not listed).
    pub members: Vec<Member>,
    /// Derived: the newest message id.
    #[serde(default)]
    pub last_message: Option<i64>,
    /// Derived: messages newer than the caller's read cursor.
    #[serde(default)]
    pub unread: i64,
    /// Derived (§10): `working` (a bot member's run in this chat is live),
    /// `queued` (a bot member has an undelivered wake here), `archived` or
    /// `idle`.
    pub status: String,
    /// A thread's chat.
    #[serde(default)]
    pub parent_chat_id: Option<i64>,
    /// A thread's root: the message of its parent it is about.
    #[serde(default)]
    pub root_message_id: Option<i64>,
    /// Derived for `direct` chats: counts of non-archived, non-empty child threads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_summary: Option<ChatThreadSummary>,
}

/// A message as the API shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ChatMessage {
    /// Global and monotonic: the sync cursor (`after=`).
    pub id: i64,
    pub chat_id: i64,
    pub sender: String,
    pub kind: String,
    pub text: String,
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub refs: Value,
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub attachments: Value,
    #[serde(default)]
    pub reply_to: Option<i64>,
    #[serde(default)]
    pub edit_of: Option<i64>,
    #[serde(default)]
    pub cause: Option<i64>,
    pub hops: i64,
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub flags: Value,
    pub at: String,
    /// The client interface that sent it (`headless_cli`, `telegram`,
    /// `axe_desktop_app`, ...; [`Post::client`]); empty on rows from before
    /// v48.
    #[serde(default)]
    pub client: String,
    /// The build version of that client ([`Post::client_version`]); empty
    /// when it sent none (Telegram, older clients, rows from before v57).
    /// Optional on the wire: servers before v57 send none.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(as = "Option<String>", optional))]
    pub client_version: String,
    /// The thread off this message, if any (reads of its chat only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub thread: Option<ThreadSummary>,
}

/// A message's thread, as its chat's reads show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ThreadSummary {
    pub chat_id: i64,
    pub reply_count: i64,
    #[serde(default)]
    pub last_at: Option<String>,
    /// Replies newer than the caller's read cursor in the thread.
    pub unread: i64,
}

/// The root message and thread created atomically by [`post_and_thread_from`]
/// (`POST /api/chats/{id}/threads`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ThreadStartResult {
    pub message: ChatMessage,
    pub thread: Chat,
}

/// A new chat (`POST /api/chats`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewChat {
    #[serde(default)]
    pub title: Option<String>,
    /// The other members: `bot:<name>` (or a bare bot name).
    #[serde(default)]
    pub with: Vec<String>,
    /// `all` or `mention`; default by kind.
    #[serde(default)]
    pub bot_wake: Option<String>,
}

/// A chat change (`PATCH /api/chats/{id}`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatEdit {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub bot_wake: Option<String>,
    /// Archive (`true`) or unarchive (`false`).
    #[serde(default)]
    pub archived: Option<bool>,
}

/// An attachment: a blob already uploaded through the blob API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attachment {
    pub sha256: String,
    pub name: String,
    #[serde(default)]
    pub mime: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
}

/// A new message (`POST /api/chats/{id}/messages`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Post {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// Typed references (`task:3089`, `doc:PATH`, ...; `refs::parse`),
    /// stored before the ones the text cites (`refs::collect`).
    #[serde(default)]
    pub refs: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// Buttons: `(label, data)`.
    #[serde(default)]
    pub buttons: Vec<(String, String)>,
    /// A client key: a retry with the same key from the same sender in the
    /// same chat returns the first message instead of posting again.
    #[serde(default)]
    pub idempotency_key: Option<String>,
    /// Required: the client interface sending it, an open lowercase
    /// identifier (`headless_cli` from `axe chat send`, `telegram`,
    /// `axe_desktop_app`, ...). Wake lines and `axe chat log` show it as
    /// `via <client>` so a bot can tell which channel reaches the sender.
    #[serde(default)]
    pub client: String,
    /// Optional: the sending client's build version (`0.13.0`,
    /// `0.13.0-edge.166.d06044f`, ...; [`client_version_of`]), shown after
    /// the client (`via axe_desktop_app 0.13.0`). Empty: none shown.
    #[serde(default)]
    pub client_version: String,
}

/// The error of a post without a [`Post::client`].
pub const MISSING_CLIENT: &str = "missing required field \"client\": identify the sending \
     client interface (e.g. \"headless_cli\", \"telegram\", \"axe_desktop_app\")";

/// Longest client identifier.
pub const CLIENT_CAP: usize = 64;

/// Longest client version.
pub const CLIENT_VERSION_CAP: usize = 64;

/// `version` trimmed: empty (none given) or printable ASCII of at most
/// [`CLIENT_VERSION_CAP`] bytes, as `axe --version` prints it
/// (`0.13.0 (4fadc8bc1234)`) or a Desktop build (`0.13.0-edge.166.d06044f`).
pub fn client_version_of(version: &str) -> Result<String> {
    let v = version.trim();
    if v.len() > CLIENT_VERSION_CAP || !v.bytes().all(|b| (b' '..=b'~').contains(&b)) {
        bail!(
            "client_version {version:?}: use printable ASCII of at most \
             {CLIENT_VERSION_CAP} bytes, e.g. \"0.13.0\""
        );
    }
    Ok(v.to_string())
}

/// `client` trimmed and lowercased: a non-empty identifier of ASCII letters,
/// digits, `_` and `-`. Open by design: any new client works without a
/// server change.
pub fn client_of(client: &str) -> Result<String> {
    let c = client.trim().to_ascii_lowercase();
    if c.is_empty() {
        bail!("{MISSING_CLIENT}");
    }
    if c.len() > CLIENT_CAP
        || !c
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        bail!(
            "client {client:?}: use a lowercase identifier of letters, digits, _ or - \
             (at most {CLIENT_CAP} bytes), e.g. \"headless_cli\""
        );
    }
    Ok(c)
}

/// A change to a message (`PATCH /api/chats/{id}/messages/{msg}`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageEdit {
    #[serde(default)]
    pub text: Option<String>,
    /// Replaces the buttons; `[]` removes them.
    #[serde(default)]
    pub buttons: Option<Vec<(String, String)>>,
    /// One emoji from the caller; empty removes the caller's reaction.
    #[serde(default)]
    pub react: Option<String>,
    /// Delete the message (its record is kept, its text and files dropped).
    #[serde(default)]
    pub delete: bool,
}

/// The chat principal of `actor` (a body actor or an IAM principal):
/// `bot:<name>` stays, everything else that is the owner is `owner`.
pub fn principal_of(actor: &str) -> String {
    if actor.starts_with("bot:") {
        actor.to_string()
    } else {
        iam::OWNER.to_string()
    }
}

fn is_owner(who: &str) -> bool {
    who == iam::OWNER
}

/// `bot:<name>` for `bot:<name>` or a bare `<name>`; `owner` as is.
fn member_principal(m: &str) -> String {
    let m = m.trim();
    if m == iam::OWNER || m == "human" || m.starts_with("bot:") {
        principal_of(m)
    } else {
        format!("bot:{m}")
    }
}

fn bot_name(principal: &str) -> Option<&str> {
    principal.strip_prefix("bot:")
}

/// The context key of chat `chat` (`axe_chat:<id>`).
pub fn context_key(chat: i64) -> String {
    format!("{CHANNEL}:{chat}")
}

/// The [`CoreEvent::ContextStateChanged`] of bot run `run`'s context, when
/// that context is a chat's: its run starting or ending moves the chat's
/// `status` ([`load`]).
pub fn run_context_event(conn: &Connection, run: i64) -> Result<Option<CoreEvent>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT b.name, c.context_key FROM bot_runs r JOIN bots b ON b.id=r.bot_id
               JOIN bot_contexts c ON c.id=r.context_id WHERE r.id=?1",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row
        .filter(|(_, key)| chat_of_key(key).is_some())
        .map(|(bot, context)| CoreEvent::ContextStateChanged { bot, context }))
}

/// Whether bot run `run` is in a chat its bot is no longer a member of.
pub(crate) fn run_left_chat(conn: &Connection, run: i64) -> Result<bool> {
    match run_context_event(conn, run)? {
        Some(CoreEvent::ContextStateChanged { bot, context }) => match chat_of_key(&context) {
            Some(chat) => Ok(!is_member(conn, chat, &format!("bot:{bot}"))?),
            None => Ok(false),
        },
        _ => Ok(false),
    }
}

/// How far the bot of run `run` has read by now in each chat whose messages
/// woke it (`wakes`: only by those), for clients to follow: a run moves its
/// bot's cursors as it takes messages ([`advance_reads`]).
pub fn run_reads(conn: &Connection, run: i64, wakes: Option<&[i64]>) -> Result<Vec<CoreEvent>> {
    Ok(conn
        .prepare(
            "SELECT DISTINCT cm.chat_id, cm.principal, cm.read_seq
               FROM bot_wakes w JOIN chat_messages m ON m.id=w.chat_message_ref
               JOIN bots b ON b.id=w.bot_id
               JOIN chat_members cm ON cm.chat_id=m.chat_id AND cm.principal='bot:'||b.name
              WHERE w.run_id=?1 AND cm.left_at IS NULL
                AND (?2 IS NULL OR w.id IN (SELECT value FROM json_each(?2)))
              ORDER BY cm.chat_id",
        )?
        .query_map(params![run, wakes.map(|w| json!(w).to_string())], |r| {
            Ok(CoreEvent::ReadCursorUpdated {
                chat: r.get(0)?,
                principal: r.get(1)?,
                seq: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

/// The chat of a context key `axe_chat:<id>`.
pub fn chat_of_key(key: &str) -> Option<i64> {
    key.strip_prefix(CHANNEL)?.strip_prefix(':')?.parse().ok()
}

/// v57: the client's build version beside its client, on chat messages
/// ([`Post::client_version`]) and operator wakes
/// (`bot::WakeRequest::client_version`). Additive and idempotent.
pub(crate) fn migrate_client_version(tx: &Transaction) -> Result<()> {
    for table in ["chat_messages", "bot_wakes"] {
        if !has_column(tx, table, "client_version")? {
            tx.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN client_version TEXT NOT NULL DEFAULT ''"
            ))?;
        }
    }
    Ok(())
}

/// The chat tables. v52: threads (`chats.parent_chat_id`,
/// `chats.root_message_id`, kind `thread`: `chats` is rebuilt for its CHECK)
/// and two-member chats: a bot-to-bot chat that had the owner added to read it
/// becomes a `direct` chat of the two bots (the owner leaves it, and reads it
/// as before). Idempotent.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    tx.execute_batch(SCHEMA)?;
    if !has_column(tx, "chats", "root_message_id")? {
        tx.execute_batch(
            "ALTER TABLE chats ADD COLUMN parent_chat_id INTEGER REFERENCES chats(id);
             ALTER TABLE chats ADD COLUMN root_message_id INTEGER REFERENCES chat_messages(id);",
        )?;
        crate::db::rebuild_table(tx, SCHEMA, "chats")?;
        tx.execute_batch(
            "CREATE TEMP TABLE b2b AS SELECT c.id FROM chats c
               WHERE c.kind='group' AND c.created_by LIKE 'bot:%'
                 AND (SELECT COUNT(*) FROM chat_members m WHERE m.chat_id=c.id
                        AND m.left_at IS NULL AND m.principal LIKE 'bot:%')=2
                 AND (SELECT COUNT(*) FROM chat_members m WHERE m.chat_id=c.id
                        AND m.left_at IS NULL)=3
                 AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                        AND m.left_at IS NULL AND m.principal='owner');
             UPDATE chat_members SET left_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
               WHERE principal='owner' AND left_at IS NULL AND chat_id IN (SELECT id FROM b2b);
             UPDATE chats SET kind='direct' WHERE id IN (SELECT id FROM b2b);
             DROP TABLE b2b;",
        )?;
    }
    tx.execute_batch(INDEXES)?;
    Ok(())
}

const CHAT_COLS: &str = "c.id, c.title, c.kind, c.created_by, c.policy, c.archived_at, \
     c.created_at, c.updated_at, c.parent_chat_id, c.root_message_id";

fn chat_row(r: &rusqlite::Row) -> rusqlite::Result<Chat> {
    let kind: String = r.get(2)?;
    let policy: String = r.get(4)?;
    Ok(Chat {
        id: r.get(0)?,
        title: r.get(1)?,
        policy: Policy::of(&kind, &policy),
        kind,
        created_by: r.get(3)?,
        archived_at: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
        members: Vec::new(),
        last_message: None,
        unread: 0,
        status: String::new(),
        parent_chat_id: r.get(8)?,
        root_message_id: r.get(9)?,
        thread_summary: None,
    })
}

fn members(conn: &Connection, chat: i64) -> Result<Vec<Member>> {
    Ok(conn
        .prepare(
            "SELECT principal, role, joined_at, left_at, read_seq FROM chat_members
             WHERE chat_id=?1 AND left_at IS NULL ORDER BY role<>'owner', joined_at, principal",
        )?
        .query_map([chat], |r| {
            Ok(Member {
                principal: r.get(0)?,
                role: r.get(1)?,
                joined_at: r.get(2)?,
                left_at: r.get(3)?,
                read_seq: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

/// Chat `id` with its derived fields (except batchable `thread_summary`), as `who` sees it.
fn load_raw(conn: &Connection, who: &str, id: i64) -> Result<Chat> {
    let mut c = conn
        .query_row(
            &format!("SELECT {CHAT_COLS} FROM chats c WHERE c.id=?1"),
            [id],
            chat_row,
        )
        .optional()?
        .with_context(|| format!("chat {id} not found"))?;
    c.members = members(conn, id)?;
    c.last_message = conn.query_row(
        "SELECT MAX(id) FROM chat_messages WHERE chat_id=?1",
        [id],
        |r| r.get(0),
    )?;
    let read = c
        .members
        .iter()
        .find(|m| m.principal == who)
        .map_or(0, |m| m.read_seq);
    c.unread = conn.query_row(
        "SELECT COUNT(*) FROM chat_messages WHERE chat_id=?1 AND id>?2 AND sender<>?3",
        params![id, read, who],
        |r| r.get(0),
    )?;
    let key = context_key(id);
    let (live, queued): (bool, bool) = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_contexts WHERE context_key=?1 AND live_run_id IS NOT NULL),
           EXISTS(SELECT 1 FROM bot_wakes w JOIN bot_contexts x ON x.id=w.context_id
                  WHERE x.context_key=?1 AND w.run_id IS NULL)",
        [&key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    c.status = if c.archived_at.is_some() {
        "archived"
    } else if live {
        "working"
    } else if queued {
        "queued"
    } else {
        "idle"
    }
    .into();
    Ok(c)
}

/// Populates `thread_summary` on all `direct` chats in `chats` using one
/// indexed `GROUP BY parent_chat_id` query (reusing `chats_parent`).
fn attach_thread_summaries(conn: &Connection, who: &str, chats: &mut [Chat]) -> Result<()> {
    let direct_ids: Vec<i64> = chats
        .iter()
        .filter(|c| c.kind == DIRECT)
        .map(|c| c.id)
        .collect();
    if direct_ids.is_empty() {
        return Ok(());
    }
    let mut map: std::collections::HashMap<i64, ChatThreadSummary> =
        std::collections::HashMap::with_capacity(direct_ids.len());
    // Chunk IN-clause to stay well below SQLite's parameter limit.
    for chunk in direct_ids.chunks(500) {
        let placeholders = (0..chunk.len())
            .map(|i| format!("?{}", i + 2))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT
               t.parent_chat_id,
               COUNT(*) AS total,
               COALESCE(SUM(
                 CASE WHEN m.principal IS NOT NULL THEN (
                   SELECT COUNT(*) FROM chat_messages cm
                   WHERE cm.chat_id = t.id AND cm.id > m.read_seq AND cm.sender <> ?1
                 ) ELSE 0 END
               ), 0) AS unread,
               COALESCE(SUM(
                 CASE WHEN EXISTS(
                   SELECT 1 FROM bot_contexts bc
                   WHERE bc.context_key = '{CHANNEL}:' || t.id AND bc.live_run_id IS NOT NULL
                 ) THEN 1 ELSE 0 END
               ), 0) AS working
             FROM chats t
             LEFT JOIN chat_members m
               ON m.chat_id = t.id AND m.principal = ?1 AND m.left_at IS NULL
             WHERE t.parent_chat_id IN ({placeholders})
               AND t.kind = 'thread'
               AND t.archived_at IS NULL
               AND EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.chat_id = t.id)
               AND (?1 = 'owner' OR m.principal IS NOT NULL)
             GROUP BY t.parent_chat_id"
        );
        let mut params_vec: Vec<rusqlite::types::Value> = Vec::with_capacity(chunk.len() + 1);
        params_vec.push(rusqlite::types::Value::Text(who.to_string()));
        for &id in chunk {
            params_vec.push(rusqlite::types::Value::Integer(id));
        }
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                ChatThreadSummary {
                    total: r.get(1)?,
                    unread: r.get(2)?,
                    working: r.get(3)?,
                },
            ))
        })?;
        for row in rows {
            let (pid, summary) = row?;
            map.insert(pid, summary);
        }
    }
    for c in chats.iter_mut() {
        if c.kind == DIRECT {
            c.thread_summary = Some(map.remove(&c.id).unwrap_or(ChatThreadSummary {
                total: 0,
                unread: 0,
                working: 0,
            }));
        }
    }
    Ok(())
}

/// Chat `id` with its derived fields, as `who` sees it.
fn load(conn: &Connection, who: &str, id: i64) -> Result<Chat> {
    let mut c = load_raw(conn, who, id)?;
    attach_thread_summaries(conn, who, std::slice::from_mut(&mut c))?;
    Ok(c)
}

/// Whether `who` is a member of chat (or thread) `chat` now.
pub fn is_member(conn: &Connection, chat: i64, who: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_members WHERE chat_id=?1 AND principal=?2
           AND left_at IS NULL)",
        params![chat, who],
        |r| r.get(0),
    )?)
}

/// [`is_member`] of bot `bot` (its id).
pub(crate) fn bot_is_member(conn: &Connection, chat: i64, bot: i64) -> Result<bool> {
    let name: String = conn.query_row("SELECT name FROM bots WHERE id=?1", [bot], |r| r.get(0))?;
    is_member(conn, chat, &format!("bot:{name}"))
}

/// Chat `id`, when `who` may see it: the owner sees every chat, anyone
/// else only the chats they are a member of (a non-member gets "not found",
/// so ids reveal nothing).
fn visible(conn: &Connection, who: &str, id: i64) -> Result<Chat> {
    if !is_owner(who) && !is_member(conn, id, who)? {
        bail!("chat {id} not found");
    }
    load(conn, who, id)
}

/// Whether `who` may manage chat `c` (policy, members, and any edit): the
/// owner, or a member with role `owner`.
fn check_manage(c: &Chat, who: &str) -> Result<()> {
    if is_owner(who)
        || c.members
            .iter()
            .any(|m| m.principal == who && m.role == "owner")
    {
        return Ok(());
    }
    Err(Forbidden(format!("{who} may not manage chat {}", c.id)).into())
}

/// Whether `members` (active members, `left_at IS NULL`) is the exact
/// two-party conversation between `owner` and non-observer bot `who`.
fn is_owner_bot_pair(members: &[Member], who: &str) -> bool {
    if bot_name(who).is_none() || members.len() != 2 {
        return false;
    }
    let has_owner = members.iter().any(|m| is_owner(&m.principal));
    let has_bot = members
        .iter()
        .any(|m| m.principal == who && m.role != "observer");
    has_owner && has_bot
}

/// Whether `c` is bot `who`'s own direct conversation with `owner`, or a
/// `thread` rooted in that direct conversation (with `who` an active
/// non-observer member of both).
fn is_own_owner_chat(conn: &Connection, c: &Chat, who: &str) -> Result<bool> {
    if !is_owner_bot_pair(&c.members, who) {
        return Ok(false);
    }
    match c.kind.as_str() {
        DIRECT => Ok(true),
        THREAD => {
            let Some(parent_id) = c.parent_chat_id else {
                return Ok(false);
            };
            let parent_kind: Option<String> = conn
                .query_row("SELECT kind FROM chats WHERE id=?1", [parent_id], |r| {
                    r.get(0)
                })
                .optional()?;
            if parent_kind.as_deref() != Some(DIRECT) {
                return Ok(false);
            }
            let parent_members = members(conn, parent_id)?;
            Ok(is_owner_bot_pair(&parent_members, who))
        }
        _ => Ok(false),
    }
}

/// Whether `who` may apply `e` to chat `c`: full managers ([`check_manage`])
/// may edit any field; an authenticated bot in its own owner direct chat (or a
/// thread rooted there) may rename (`title`) and archive/unarchive (`archived`),
/// without changing `bot_wake`.
fn check_set(conn: &Connection, c: &Chat, who: &str, e: &ChatEdit) -> Result<()> {
    if check_manage(c, who).is_ok() {
        return Ok(());
    }
    if e.bot_wake.is_none()
        && (e.title.is_some() || e.archived.is_some())
        && is_own_owner_chat(conn, c, who)?
    {
        return Ok(());
    }
    Err(Forbidden(format!("{who} may not manage chat {}", c.id)).into())
}

/// Bot member `principal` exists, and `who` may reach it (`bot.reach`, §3.2):
/// the owner reaches every bot, a bot itself and the bots it is bound to.
fn check_bot_member(conn: &Connection, who: &str, principal: &str) -> Result<()> {
    let Some(name) = bot_name(principal) else {
        if is_owner(principal) {
            return Ok(());
        }
        bail!("member {principal:?}: use owner or bot:<name>");
    };
    if bot::id_of(conn, name)?.is_none() {
        bail!("bot {name} not found");
    }
    if is_owner(who) || who == principal {
        return Ok(());
    }
    if !reaches(conn, who, principal)? {
        return Err(NoReach {
            principal: who.to_string(),
            resource: principal.to_string(),
        }
        .into());
    }
    Ok(())
}

/// Whether `from` holds `bot.reach` on bot `to`.
fn reaches(conn: &Connection, from: &str, to: &str) -> Result<bool> {
    let ctx = iam::Ctx {
        principal: from.to_string(),
        ..iam::Ctx::default()
    };
    iam::check(conn, &ctx, "bot.reach", to)
}

/// Every bot of `members` reaches every other (P5): bots in one chat wake
/// each other, so a group needs the reach both ways.
fn check_mutual(conn: &Connection, members: &[String]) -> Result<()> {
    let bots: Vec<&String> = members.iter().filter(|m| bot_name(m).is_some()).collect();
    for a in &bots {
        for b in &bots {
            if a != b && !reaches(conn, a, b)? {
                return Err(NoReach {
                    principal: a.to_string(),
                    resource: b.to_string(),
                }
                .into());
            }
        }
    }
    Ok(())
}

fn insert_member(
    conn: &Connection,
    chat: i64,
    principal: &str,
    role: &str,
    at: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO chat_members (chat_id, principal, role, joined_at) VALUES (?1,?2,?3,?4)
         ON CONFLICT(chat_id, principal) DO UPDATE SET left_at=NULL, role=excluded.role,
           joined_at=excluded.joined_at",
        params![chat, principal, role, at],
    )?;
    Ok(())
}

/// Creates a `direct` chat of `who` and the one other member of `n.with`
/// (more is a group: [`GROUPS_DISABLED`]; none, from a bot, is the owner). A bot creating one needs
/// `bot.reach` on the other bot. A chat of two bots has no owner member:
/// the owner reads it ([`visible`]) and cannot post to it.
pub fn create(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    n: &NewChat,
    now: i64,
) -> Result<Chat> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut others: Vec<String> = Vec::new();
    for m in &n.with {
        let p = member_principal(m);
        if p != who && !others.contains(&p) {
            others.push(p);
        }
    }
    // A bot's chat with no one named is its chat with the owner.
    if others.is_empty() && !is_owner(who) {
        others.push(iam::OWNER.to_string());
    }
    if others.is_empty() {
        bail!("a chat needs another member: give --with bot:<name>");
    }
    if others.len() > 1 {
        bail!("{GROUPS_DISABLED}");
    }
    for p in &others {
        check_bot_member(&tx, who, p)?;
    }
    let mut all = others.clone();
    all.push(who.to_string());
    check_mutual(&tx, &all)?;
    let kind = DIRECT;
    let wake = n
        .bot_wake
        .clone()
        .unwrap_or_else(|| default_wake(kind).into());
    check_wake(&wake)?;
    let title = n.title.clone().unwrap_or_else(|| {
        others
            .iter()
            .filter_map(|p| bot_name(p))
            .collect::<Vec<_>>()
            .join(", ")
    });
    check_title(&title)?;
    let at = ts(now);
    tx.execute(
        "INSERT INTO chats (title, kind, created_by, policy, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?5)",
        params![title, kind, who, json!({"bot_wake": wake}).to_string(), at],
    )?;
    let id = tx.last_insert_rowid();
    insert_member(&tx, id, who, "owner", &at)?;
    for p in &others {
        let role = if is_owner(p) { "owner" } else { "member" };
        insert_member(&tx, id, p, role, &at)?;
    }
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    Ok(c)
}

/// The `direct` chat of `who` and bot `with` (the owner reads along a
/// chat of two bots): the oldest unarchived one, created on first use
/// ([`create`]; it wakes the other bot on every message). How a bot asks another:
/// `axe chat send <bot>` (store doc harvis/docs/decisions/axe-chat-model.md
/// §3, change 3). Creating it needs `bot.reach` on `with`.
pub fn pair(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    with: &str,
    now: i64,
) -> Result<Chat> {
    let peer = member_principal(with);
    if bot_name(&peer).is_none() {
        bail!("{with:?} is not a bot: give a bot name (or bot:<name>)");
    }
    if peer == who {
        bail!("that is you: a chat needs another bot");
    }
    crate::bot::get(conn, bot_name(&peer).unwrap_or_default())?;
    let existing: Option<i64> = conn
        .query_row(
            "SELECT c.id FROM chats c
             JOIN chat_members a ON a.chat_id=c.id AND a.principal=?1 AND a.left_at IS NULL
             JOIN chat_members b ON b.chat_id=c.id AND b.principal=?2 AND b.left_at IS NULL
             WHERE c.archived_at IS NULL AND c.kind<>'thread' AND NOT EXISTS (
               SELECT 1 FROM chat_members m WHERE m.chat_id=c.id AND m.left_at IS NULL
                 AND m.principal NOT IN (?1, ?2, 'owner'))
             ORDER BY c.id LIMIT 1",
            params![who, peer],
            |r| r.get(0),
        )
        .optional()?;
    match existing {
        Some(id) => get(conn, who, id),
        None => create(
            conn,
            sink,
            who,
            &NewChat {
                title: None,
                with: vec![peer],
                bot_wake: None,
            },
            now,
        ),
    }
}

fn check_title(t: &str) -> Result<()> {
    if t.chars().count() > 200 || t.contains('\n') || t.contains('\r') {
        bail!("title: one line, at most 200 characters");
    }
    Ok(())
}

/// The chats `who` sees (the owner: all), newest activity first; `bot`
/// narrows to chats bot `bot` is in; archived ones only with `archived`.
pub fn list(conn: &Connection, who: &str, bot: Option<&str>, archived: bool) -> Result<Vec<Chat>> {
    let bot = bot.map(member_principal);
    let ids: Vec<i64> = conn
        .prepare(
            "SELECT c.id FROM chats c
             WHERE (?1 OR c.archived_at IS NULL)
               AND (?2='owner' OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                    AND m.principal=?2 AND m.left_at IS NULL))
               AND (?3 IS NULL OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                    AND m.principal=?3 AND m.left_at IS NULL))
             ORDER BY COALESCE((SELECT MAX(id) FROM chat_messages x WHERE x.chat_id=c.id), 0) DESC,
               c.id DESC",
        )?
        .query_map(params![archived, who, bot], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut chats: Vec<Chat> = ids
        .into_iter()
        .map(|id| load_raw(conn, who, id))
        .collect::<Result<_>>()?;
    attach_thread_summaries(conn, who, &mut chats)?;
    Ok(chats)
}

/// Where a [`page`] continues: after the chat with this rank, `updated_at`
/// and id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cursor {
    /// The chat is read-only to the reader (not a member): ranked last.
    pub read_only: bool,
    pub updated_at: String,
    pub id: i64,
}

impl Cursor {
    /// The opaque `cursor=` form: `<id>@<updated_at>`, with `@ro` after it
    /// in the read-only rank.
    pub fn encode(&self) -> String {
        let ro = if self.read_only { "@ro" } else { "" };
        format!("{}@{}{ro}", self.id, self.updated_at)
    }

    pub fn decode(s: &str) -> Option<Cursor> {
        let (id, at) = s.split_once('@')?;
        let (at, read_only) = match at.strip_suffix("@ro") {
            Some(at) => (at, true),
            None => (at, false),
        };
        Some(Cursor {
            read_only,
            id: id.parse().ok()?,
            updated_at: at.to_string(),
        })
    }
}

/// One page of the chats `who` sees and `q` matches.
#[derive(Debug, Clone, Serialize)]
pub struct ChatPage {
    pub chats: Vec<Chat>,
    /// The cursor of the next page; `None` on the last one.
    pub next: Option<String>,
}

/// The largest page [`page`] serves.
pub const PAGE_MAX: i64 = 200;

/// A page of [`list`] for a switcher, ranked: the chats `who` is a member
/// of (it can write there) first, then the read-only ones (the owner reading
/// a bot-to-bot chat); within a rank by last activity (`updated_at`: a
/// message, a member, wake or archive change, not a rename; newest first,
/// ties by id).
/// At most `limit` chats after `after`, optionally filtered to `kind`
/// (`direct` or `thread`), and with `q` only the chats whose
/// title, bot member's name or (a thread's) parent chat's title contains it,
/// ignoring ASCII case (SQLite `lower`).
#[allow(clippy::too_many_arguments)]
pub fn page(
    conn: &Connection,
    who: &str,
    bot: Option<&str>,
    archived: bool,
    kind: Option<&str>,
    parent_chat_id: Option<i64>,
    q: &str,
    after: Option<&Cursor>,
    limit: i64,
) -> Result<ChatPage> {
    let bot = bot.map(member_principal);
    let q = q.trim().to_lowercase();
    let limit = limit.clamp(1, PAGE_MAX);
    let rows: Vec<(i64, String, bool)> = conn
        .prepare(
            "SELECT id, updated_at, ro FROM (
               SELECT c.id, c.updated_at,
                 NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                   AND m.principal=?2 AND m.left_at IS NULL) AS ro
               FROM chats c
               WHERE (?1 OR c.archived_at IS NULL)
                 AND (?2='owner' OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                      AND m.principal=?2 AND m.left_at IS NULL))
                 AND (?3 IS NULL OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                      AND m.principal=?3 AND m.left_at IS NULL))
                 AND (?9 IS NULL OR c.kind=?9)
                 AND (?10 IS NULL OR c.parent_chat_id=?10)
                 AND (?4='' OR instr(lower(c.title), ?4) > 0
                      OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                        AND m.left_at IS NULL AND m.principal LIKE 'bot:%'
                        AND instr(lower(substr(m.principal, 5)), ?4) > 0)
                      OR EXISTS (SELECT 1 FROM chats p WHERE p.id=c.parent_chat_id
                        AND instr(lower(p.title), ?4) > 0)))
             WHERE ?5 IS NULL OR ro > ?7
               OR (ro = ?7 AND (updated_at < ?5 OR (updated_at = ?5 AND id < ?6)))
             ORDER BY ro, updated_at DESC, id DESC LIMIT ?8",
        )?
        .query_map(
            params![
                archived,
                who,
                bot,
                q,
                after.map(|a| &a.updated_at),
                after.map(|a| a.id),
                after.is_some_and(|a| a.read_only),
                limit + 1,
                kind,
                parent_chat_id
            ],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?
        .collect::<rusqlite::Result<_>>()?;
    let more = rows.len() as i64 > limit;
    let rows = &rows[..rows.len().min(limit as usize)];
    let next = more.then(|| rows.last()).flatten().map(|(id, at, ro)| {
        Cursor {
            read_only: *ro,
            updated_at: at.clone(),
            id: *id,
        }
        .encode()
    });
    let mut chats: Vec<Chat> = rows
        .iter()
        .map(|(id, _, _)| load_raw(conn, who, *id))
        .collect::<Result<_>>()?;
    attach_thread_summaries(conn, who, &mut chats)?;
    Ok(ChatPage { chats, next })
}

/// Chat `id` as `who` sees it.
pub fn get(conn: &Connection, who: &str, id: i64) -> Result<Chat> {
    visible(conn, who, id)
}

/// Changes chat `id`'s title, wake policy or archive state.
pub fn set(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    id: i64,
    e: &ChatEdit,
    now: i64,
) -> Result<Chat> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, id)?;
    check_set(&tx, &c, who, e)?;
    let was_archived = c.archived_at.is_some();
    if let Some(t) = &e.title {
        let trimmed = t.trim();
        if c.kind == THREAD && trimmed.is_empty() {
            bail!("title must not be empty");
        }
        check_title(trimmed)?;
        tx.execute(
            "UPDATE chats SET title=?2, policy=json_remove(policy,'$.title_auto') WHERE id=?1",
            params![id, trimmed],
        )?;
    }
    if let Some(w) = &e.bot_wake {
        check_wake(w)?;
        tx.execute(
            "UPDATE chats SET policy=json_set(policy,'$.bot_wake',?2) WHERE id=?1",
            params![id, w],
        )?;
    }
    match e.archived {
        Some(true) => {
            tx.execute(
                "UPDATE chats SET archived_at=COALESCE(archived_at, ?2) WHERE id=?1",
                params![id, ts(now)],
            )?;
        }
        Some(false) => {
            tx.execute("UPDATE chats SET archived_at=NULL WHERE id=?1", [id])?;
        }
        None => {}
    }
    // A rename (the owner's, or a bot naming its thread) is not activity:
    // the chat keeps its place in [`page`]. Other edits still bump it.
    if e.bot_wake.is_some() || e.archived.is_some() {
        tx.execute(
            "UPDATE chats SET updated_at=?2 WHERE id=?1",
            params![id, ts(now)],
        )?;
    }
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    if was_archived != c.archived_at.is_some() {
        if let Some(parent_id) = c.parent_chat_id {
            sink.emit(CoreEvent::ChatChanged { chat: parent_id });
            if let Some(root_id) = c.root_message_id {
                sink.emit(CoreEvent::MessageUpdated {
                    chat: parent_id,
                    id: root_id,
                });
            }
        }
    }
    Ok(c)
}

/// Adds member `member` (`bot:<name>`, a bare bot name or `owner`) to chat
/// `id`: `who` must manage the chat and reach the bot. A chat keeps at
/// most two members ([`GROUPS_DISABLED`]): this re-adds one that left.
pub fn add_member(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    id: i64,
    member: &str,
    now: i64,
) -> Result<Chat> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, id)?;
    check_manage(&c, who)?;
    let p = member_principal(member);
    check_bot_member(&tx, who, &p)?;
    let mut all: Vec<String> = c.members.iter().map(|m| m.principal.clone()).collect();
    if !all.contains(&p) {
        all.push(p.clone());
    }
    if all.len() > 2 {
        bail!("{GROUPS_DISABLED}");
    }
    check_mutual(&tx, &all)?;
    let role = if is_owner(&p) { "owner" } else { "member" };
    insert_member(&tx, id, &p, role, &ts(now))?;
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![id, ts(now)],
    )?;
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    Ok(c)
}

/// Empties context `ctx` (a chat its bot is not in any more) of queued
/// wakes: the chat's messages wake it no more, and what else was to wake it
/// there does so in `background`.
pub(crate) fn clear_context(conn: &Connection, ctx: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
           AND chat_message_ref IS NOT NULL",
        [ctx],
    )?;
    let others: Option<i64> = conn
        .query_row(
            "SELECT bot_id FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL LIMIT 1",
            [ctx],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(bot) = others {
        let background = bot_context::ensure(conn, bot, bot_context::BACKGROUND)?;
        conn.execute(
            "UPDATE bot_wakes SET context_id=?2 WHERE context_id=?1 AND run_id IS NULL",
            params![ctx, background],
        )?;
    }
    Ok(())
}

/// Before a member that left a chat left its threads too, it stayed in them,
/// and wakes bound to a chat still came there: the server ends what is left
/// of both once it has started. Who was added to a thread after leaving its chat
/// stays. Returns how many memberships ended.
pub fn end_left_threads(conn: &mut Connection, now: i64) -> Result<usize> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let ended = tx.execute(
        "UPDATE chat_members AS m SET left_at=?1 WHERE m.left_at IS NULL AND m.principal<>'owner'
           AND EXISTS (SELECT 1 FROM chats t JOIN chat_members p ON p.chat_id=t.parent_chat_id
             WHERE t.id=m.chat_id AND p.principal=m.principal AND p.left_at>m.joined_at)",
        [ts(now)],
    )?;
    let left: Vec<i64> = tx
        .prepare(
            "SELECT DISTINCT x.id FROM bot_wakes w JOIN bot_contexts x ON x.id=w.context_id
               JOIN bots b ON b.id=x.bot_id
              WHERE w.run_id IS NULL AND x.channel='axe_chat'
                AND NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=x.chat_id
                  AND m.principal='bot:'||b.name AND m.left_at IS NULL)",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for ctx in left {
        clear_context(&tx, ctx)?;
    }
    tx.commit()?;
    Ok(ended)
}

/// Removes member `member` from chat `id` and from its threads (their
/// history stays). A member may leave on its own; removing another needs
/// [`check_manage`]. The owner cannot leave.
pub fn remove_member(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    id: i64,
    member: &str,
    now: i64,
) -> Result<Chat> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, id)?;
    let p = member_principal(member);
    if p != who {
        check_manage(&c, who)?;
    }
    if is_owner(&p) {
        bail!("the owner cannot leave a chat: archive the chat instead");
    }
    let n = tx.execute(
        "UPDATE chat_members SET left_at=?3 WHERE chat_id=?1 AND principal=?2 AND left_at IS NULL",
        params![id, p, ts(now)],
    )?;
    if n == 0 {
        bail!("{p} is not a member of chat {id}");
    }
    let mut left = vec![id];
    let mut threads: Vec<i64> = tx
        .prepare(
            "UPDATE chat_members SET left_at=?3 WHERE principal=?2 AND left_at IS NULL
               AND chat_id IN (SELECT id FROM chats WHERE parent_chat_id=?1) RETURNING chat_id",
        )?
        .query_map(params![id, p, ts(now)], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    threads.sort_unstable();
    left.extend(threads);
    // Its queued wakes there go with it ([`clear_context`]).
    let bot = match bot_name(&p) {
        Some(name) => bot::id_of(&tx, name)?,
        None => None,
    };
    for chat in &left {
        if let Some(bot) = bot {
            let contexts: Vec<i64> = tx
                .prepare("SELECT id FROM bot_contexts WHERE bot_id=?1 AND chat_id=?2")?
                .query_map([bot, *chat], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            for ctx in contexts {
                clear_context(&tx, ctx)?;
            }
        }
    }
    let c = load(&tx, who, id)?;
    tx.commit()?;
    for chat in left {
        sink.emit(CoreEvent::ChatChanged { chat });
    }
    Ok(c)
}

const MSG_COLS: &str = "m.id, m.chat_id, m.sender, m.kind, m.text, m.refs, m.attachments,
  m.reply_to, m.edit_of, m.cause, m.hops, m.flags, m.at, m.client, m.client_version";

fn message_row(r: &rusqlite::Row) -> rusqlite::Result<ChatMessage> {
    let parse = |s: String, empty: Value| serde_json::from_str(&s).unwrap_or(empty);
    Ok(ChatMessage {
        id: r.get(0)?,
        chat_id: r.get(1)?,
        sender: r.get(2)?,
        kind: r.get(3)?,
        text: r.get(4)?,
        refs: parse(r.get(5)?, json!([])),
        attachments: parse(r.get(6)?, json!([])),
        reply_to: r.get(7)?,
        edit_of: r.get(8)?,
        cause: r.get(9)?,
        hops: r.get(10)?,
        flags: parse(r.get(11)?, json!({})),
        at: r.get(12)?,
        client: r.get(13)?,
        client_version: r.get(14)?,
        thread: None,
    })
}

fn message_in(conn: &Connection, chat: i64, id: i64) -> Result<ChatMessage> {
    conn.query_row(
        &format!("SELECT {MSG_COLS} FROM chat_messages m WHERE m.id=?1 AND m.chat_id=?2"),
        params![id, chat],
        message_row,
    )
    .optional()?
    .with_context(|| format!("message {id} of chat {chat} not found"))
}

/// Message `id` of chat `chat`, when `who` may see the chat.
pub fn message(conn: &Connection, who: &str, chat: i64, id: i64) -> Result<ChatMessage> {
    visible(conn, who, chat)?;
    let mut m = vec![message_in(conn, chat, id)?];
    attach_threads(conn, who, chat, &mut m)?;
    Ok(m.remove(0))
}

/// Sets [`ChatMessage::thread`] on the messages of chat `chat` that have
/// a thread `who` sees.
fn attach_threads(conn: &Connection, who: &str, chat: i64, msgs: &mut [ChatMessage]) -> Result<()> {
    let (Some(lo), Some(hi)) = (msgs.first().map(|m| m.id), msgs.last().map(|m| m.id)) else {
        return Ok(());
    };
    let rows: Vec<(i64, ThreadSummary)> = conn
        .prepare(
            "SELECT c.root_message_id, c.id,
               (SELECT COUNT(*) FROM chat_messages x WHERE x.chat_id=c.id),
               (SELECT x.at FROM chat_messages x WHERE x.chat_id=c.id ORDER BY x.id DESC LIMIT 1),
               (SELECT COUNT(*) FROM chat_messages x WHERE x.chat_id=c.id AND x.sender<>?4
                  AND x.id>COALESCE((SELECT read_seq FROM chat_members m WHERE m.chat_id=c.id
                    AND m.principal=?4 AND m.left_at IS NULL), 0))
             FROM chats c
             WHERE c.parent_chat_id=?1
               AND c.root_message_id BETWEEN ?2 AND ?3
               AND c.archived_at IS NULL
               AND (?4='owner' OR EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id=c.id
                 AND m.principal=?4 AND m.left_at IS NULL))",
        )?
        .query_map(params![chat, lo.min(hi), lo.max(hi), who], |r| {
            Ok((
                r.get(0)?,
                ThreadSummary {
                    chat_id: r.get(1)?,
                    reply_count: r.get(2)?,
                    last_at: r.get(3)?,
                    unread: r.get(4)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (root, t) in rows {
        if let Some(m) = msgs.iter_mut().find(|m| m.id == root) {
            m.thread = Some(t);
        }
    }
    Ok(())
}

/// The thread on message `root` of chat `chat` (store doc
/// harvis/docs/decisions/axe-desktop-app.md §3.2.2): the existing one, or a
/// new `thread` chat of the parent's members that wakes its bots on every
/// message, in its own `axe_chat:<thread>` context. One layer: the parent
/// must be a `direct` chat. Who is in an existing thread gets it (and the
/// owner); opening one is a write (members only). The second value is
/// whether it is new.
pub fn thread(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    root: i64,
    now: i64,
) -> Result<(Chat, bool)> {
    thread_with_title(conn, sink, who, chat, root, None, now)
}

fn validate_explicit_title(title: Option<&str>) -> Result<Option<String>> {
    match title {
        Some(t) => {
            let trimmed = t.trim();
            if trimmed.is_empty() {
                bail!("title must not be empty");
            }
            check_title(trimmed)?;
            Ok(Some(trimmed.to_string()))
        }
        None => Ok(None),
    }
}

fn default_thread_title(text: &str, root: i64) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = flat.chars().take(80).collect();
    if cut.is_empty() {
        format!("thread on #{root}")
    } else {
        cut
    }
}

/// A new thread's title and stored policy: the explicit title, or the
/// default one marked `title_auto` (a bot woken there names it).
fn thread_title_policy(
    explicit: Option<String>,
    root_text: &str,
    root: i64,
    parent: &Policy,
) -> (String, String) {
    match explicit {
        Some(t) => (t, json!({"bot_wake": parent.bot_wake}).to_string()),
        None => (
            default_thread_title(root_text, root),
            json!({"bot_wake": parent.bot_wake, "title_auto": true}).to_string(),
        ),
    }
}

/// Whether bot `who` should be asked to name chat `chat`: a live thread
/// still on its default title ([`Policy::title_auto`]) that `who` may
/// rename.
pub fn untitled_for(conn: &Connection, chat: i64, who: &str) -> Result<bool> {
    if !is_member(conn, chat, who)? {
        return Ok(false);
    }
    let c = load(conn, who, chat)?;
    if c.kind != THREAD || !c.policy.title_auto || c.archived_at.is_some() {
        return Ok(false);
    }
    let rename = ChatEdit {
        title: Some(String::new()),
        ..ChatEdit::default()
    };
    Ok(check_set(conn, &c, who, &rename).is_ok())
}

/// Like [`thread`], with an optional explicit `title` used only when creating
/// a new thread (ignored if an active thread already exists, so retries never
/// overwrite a manually edited title). Rejects if the existing thread on
/// `root` is archived (no implicit unarchive).
pub fn thread_with_title(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    root: i64,
    title: Option<&str>,
    now: i64,
) -> Result<(Chat, bool)> {
    let explicit_title = validate_explicit_title(title)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let parent = visible(&tx, who, chat)?;
    let m = message_in(&tx, chat, root)?;
    if parent.kind != DIRECT {
        bail!(
            "chat {chat} is a {} chat: threads open on messages of direct chats only \
             (one layer)",
            parent.kind
        );
    }
    let existing: Option<i64> = tx
        .query_row(
            "SELECT id FROM chats WHERE root_message_id=?1",
            [root],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        let c = visible(&tx, who, id)?;
        if c.archived_at.is_some() {
            bail!("thread {id} is archived: unarchive it to post");
        }
        return Ok((c, false));
    }
    if !parent.members.iter().any(|x| x.principal == who) {
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    }
    if parent.archived_at.is_some() {
        bail!("chat {chat} is archived: unarchive it to open a thread");
    }
    if m.flags["deleted"] == true {
        bail!("message {root} is deleted");
    }
    let at = ts(now);
    let (title, policy) = thread_title_policy(explicit_title, &m.text, root, &parent.policy);
    tx.execute(
        "INSERT INTO chats (title, kind, created_by, policy, created_at, updated_at,
           parent_chat_id, root_message_id)
         VALUES (?1,'thread',?2,?3,?4,?4,?5,?6)",
        params![title, who, policy, at, chat, root],
    )?;
    let id = tx.last_insert_rowid();
    for x in &parent.members {
        insert_member(&tx, id, &x.principal, &x.role, &at)?;
    }
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    sink.emit(CoreEvent::ThreadCreated {
        chat,
        thread: id,
        root,
    });
    Ok((c, true))
}

/// The threads nobody wrote in: opened, never posted to (before task 3826,
/// Desktop opened a thread when Reply in thread was pressed, not on the
/// first message), oldest first. A thread with a bot context is kept (a
/// bot ran there), as is any thread with a message, even a deleted one.
/// `apply` deletes them (their chat and member rows; the root message
/// keeps no marker), else they are only listed. Who may: the caller's
/// gate (`chat.empty` / `chat.prune`, owner only); the caller then tells
/// each thread's readers (a chat change: `chat_removed`).
pub fn prune_empty_threads(conn: &mut Connection, apply: bool) -> Result<Vec<Chat>> {
    let behavior = if apply {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = conn.transaction_with_behavior(behavior)?;
    let ids: Vec<i64> = tx
        .prepare(
            "SELECT c.id FROM chats c WHERE c.kind='thread'
               AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id=c.id)
               AND NOT EXISTS (SELECT 1 FROM bot_contexts b WHERE b.channel='axe_chat'
                 AND b.chat_id=c.id)
             ORDER BY c.id",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let found = ids
        .iter()
        .map(|&id| load(&tx, iam::OWNER, id))
        .collect::<Result<Vec<_>>>()?;
    if apply {
        for id in &ids {
            tx.execute("DELETE FROM chat_members WHERE chat_id=?1", [id])?;
            tx.execute("DELETE FROM chats WHERE id=?1", [id])?;
        }
        tx.commit()?;
    }
    Ok(found)
}

/// A press of button `data` on message `msg` of chat `chat` (the button
/// row a bot posted, `flags.buttons`): stored as a `button` message
/// replying to it, whose text is the button's data and `flags.press` says
/// what was pressed, and waking the chat's bots as any message does (a
/// bot gets the same press line a Telegram button gives it). Members only;
/// a retry with the same `idempotency_key` returns the first press.
#[allow(clippy::too_many_arguments)]
pub fn press(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    msg: i64,
    data: &str,
    client: &str,
    client_version: &str,
    idempotency_key: Option<String>,
    now_ms: i64,
    chain: Chain,
) -> Result<ChatMessage> {
    let target = {
        let c = visible(conn, who, chat)?;
        if !c.members.iter().any(|m| m.principal == who) {
            return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
        }
        if c.archived_at.is_some() {
            bail!("chat {chat} is archived: unarchive it to post");
        }
        // A retry returns the first press, whatever the buttons are now.
        if let Some(id) = idempotency_key
            .as_deref()
            .filter(|k| !k.is_empty() && k.len() <= IDEMPOTENCY_KEY_CAP)
            .map(|k| posted_with_key(conn, chat, who, k))
            .transpose()?
            .flatten()
        {
            return message_in(conn, chat, id);
        }
        message_in(conn, chat, msg)?
    };
    if target.flags["deleted"] == true {
        bail!("message {msg} is deleted");
    }
    let buttons: Vec<(String, String)> =
        serde_json::from_value(target.flags["buttons"].clone()).unwrap_or_default();
    let Some((label, _)) = buttons.iter().find(|(_, d)| d == data) else {
        bail!("message {msg} has no button {data:?}");
    };
    let p = Post {
        text: data.to_string(),
        reply_to: Some(msg),
        idempotency_key,
        client: client.to_string(),
        client_version: client_version.to_string(),
        ..Post::default()
    };
    let extra = json!({"press": {"message": msg, "data": data, "label": label}});
    post_kind(conn, sink, who, chat, &p, now_ms, chain, "button", extra)
}

/// Whether `text` names bot `name` (`@name`, a whole word).
pub(crate) fn mentions(text: &str, name: &str) -> bool {
    let needle = format!("@{name}");
    text.match_indices(&needle).any(|(i, _)| {
        let after = text[i + needle.len()..].chars().next();
        !after.is_some_and(|c| c.is_alphanumeric() || c == '-' || c == '_')
    })
}

fn check_buttons(b: &[(String, String)]) -> Result<()> {
    for (label, data) in b {
        if label.trim().is_empty() || data.is_empty() || data.len() > 64 {
            bail!("button {label:?}: a label and 1-64 bytes of data");
        }
    }
    Ok(())
}

/// Posts message `p` from `who` to chat `chat`, then queues a wake for each
/// bot member the chat's policy wakes, debounced in that bot's
/// `axe_chat:<chat>` context like a Telegram burst ([`QUIET_MS`], capped at
/// [`BURST_CAP_SECONDS`]).
///
/// A bot's message passes the bot-to-bot loop and flood guard (§4.3):
/// 1. it never wakes its sender;
/// 2. it is one hop deeper than the message that caused it (its `cause`,
///    found by its [`Chain`]); at [`MAX_HOPS`] it wakes nobody
///    (`flags.hop_capped`). An owner message is hop 0, and a bot message
///    nothing in the chat caused starts a new chain at 1;
/// 3. it wakes another bot only while their pair has exchanged fewer than
///    [`PAIR_WINDOW_MAX`] wakes in this chat in the last
///    [`PAIR_WINDOW_SECONDS`] and [`PAIR_HOUR_MAX`] in the last hour;
/// 4. from its [`REPEAT_MAX`]th consecutive normalized-identical message in
///    the chat on, it wakes no bot;
/// 5. a bot posts at most [`BOT_RATE_PER_MINUTE`] messages a minute
///    ([`RateLimited`]).
///
/// A message a guard kept from waking a bot is stored with
/// `flags.throttled` (why) and `flags.suppressed` (whom); `flags.woke` lists
/// the bots a message woke, `flags.run` is the bot run that posted it. The owner is never limited or throttled.
/// A retry with the same `idempotency_key` returns the first message.
/// The hop chain is [`Chain::Latest`]; the server passes the caller's
/// ([`post_from`]).
pub fn post(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    now_ms: i64,
) -> Result<ChatMessage> {
    post_from(conn, sink, who, chat, p, now_ms, Chain::Latest)
}

/// What a bot's message continues, for the hop cap ([`post`], guard 2).
/// Bots in a chat of their own never see an owner message, so a chain
/// that only an owner message ended would cap their chat for good after
/// [`MAX_HOPS`] messages (store doc harvis/docs/decisions/axe-chat-model.md
/// §4.6: a dropped ask). A bot's run continues the chain of the message
/// in this chat that woke it, and anything else starts a new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chain {
    /// Posted by this bot run (`bot_runs.id`): one hop deeper than the
    /// deepest message of this chat whose wake the run took, else a new
    /// chain.
    Run(i64),
    /// Nothing in the chat woke the sender (a task run, a service key): a
    /// new chain.
    Fresh,
    /// Unknown sender run (an open server, tests): one hop deeper than the
    /// newest message of anyone else.
    Latest,
}

/// [`post`] with the sender's hop [`Chain`].
pub fn post_from(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    now_ms: i64,
    chain: Chain,
) -> Result<ChatMessage> {
    post_kind(conn, sink, who, chat, p, now_ms, chain, "text", json!({}))
}

/// [`post_from`] of a sealed form's card: a message whose `flags.form`
/// (`form::Form::card`) clients render as the form. The sender must be a
/// member of the chat, as for any post; the card wakes no bot.
#[allow(clippy::too_many_arguments)]
pub fn post_form(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    now_ms: i64,
    chain: Chain,
    card: Value,
) -> Result<ChatMessage> {
    post_kind(
        conn,
        sink,
        who,
        chat,
        p,
        now_ms,
        chain,
        "text",
        json!({"form": card}),
    )
}

/// Keep the rendered page as plain text for older clients. Only the server
/// can attach a retro, and its controls are never normal chat buttons.
pub fn post_retro(
    conn: &mut Connection,
    sink: &dyn EventSink,
    bot: &str,
    text: &str,
    card: Value,
    now_ms: i64,
) -> Result<ChatMessage> {
    let chat = pair(conn, sink, iam::OWNER, bot, now_ms / 1000)?;
    let p = Post {
        text: text.into(),
        client: "axe_retro".into(),
        ..Default::default()
    };
    post_kind(
        conn,
        sink,
        &format!("bot:{bot}"),
        chat.id,
        &p,
        now_ms,
        Chain::Fresh,
        "text",
        json!({"retro":card}),
    )
}

pub fn update_retro(
    conn: &Connection,
    sink: &dyn EventSink,
    chat: i64,
    id: i64,
    text: &str,
    card: &Value,
) -> Result<()> {
    let n = conn.execute(
        "UPDATE chat_messages SET text=?3, flags=json_set(flags,'$.retro',json(?4))
         WHERE chat_id=?1 AND id=?2 AND json_type(flags,'$.retro')='object'
           AND json_extract(flags,'$.deleted') IS NOT 1",
        params![chat, id, text, card.to_string()],
    )?;
    if n > 0 {
        sink.emit(CoreEvent::MessageUpdated { chat, id });
    }
    Ok(())
}

/// Sets the state of the form card message `id` of chat `chat` carries
/// (`flags.form.state`) and tells the sink. The server's own update: no
/// member check, no `edited_at`. A message with no card is left alone.
pub fn set_form_state(
    conn: &Connection,
    sink: &dyn EventSink,
    chat: i64,
    id: i64,
    state: &str,
) -> Result<()> {
    let n = conn.execute(
        "UPDATE chat_messages SET flags=json_set(flags,'$.form.state',?3)
         WHERE id=?1 AND chat_id=?2 AND json_type(flags,'$.form')='object'",
        params![id, chat, state],
    )?;
    if n > 0 {
        sink.emit(CoreEvent::MessageUpdated { chat, id });
    }
    Ok(())
}

/// [`post_from`] of a message of kind `kind` with `extra` merged into its
/// flags.
#[allow(clippy::too_many_arguments)]
fn post_kind(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    now_ms: i64,
    chain: Chain,
    kind: &str,
    extra: Value,
) -> Result<ChatMessage> {
    let now = now_ms.div_euclid(1000);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, chat)?;
    if !c.members.iter().any(|m| m.principal == who) {
        // The owner sees every chat but posts only where it is a member.
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    }
    if c.archived_at.is_some() {
        bail!("chat {chat} is archived: unarchive it to post");
    }
    let client = client_of(&p.client)?;
    let client_version = client_version_of(&p.client_version)?;
    if let Some(k) = &p.idempotency_key {
        if k.is_empty() || k.len() > IDEMPOTENCY_KEY_CAP {
            bail!("idempotency_key: 1 to {IDEMPOTENCY_KEY_CAP} bytes");
        }
        if let Some(id) = posted_with_key(&tx, chat, who, k)? {
            return message_in(&tx, chat, id);
        }
    }
    if p.text.trim().is_empty() && p.attachments.is_empty() {
        bail!("text must not be empty");
    }
    if p.text.len() > TEXT_CAP {
        bail!("text is over {TEXT_CAP} bytes");
    }
    check_buttons(&p.buttons)?;
    let refs = crate::refs::collect(&p.text, &p.refs)?;
    let from_bot = bot_name(who).is_some();
    if from_bot {
        check_rate(&tx, who, now_ms)?;
    }
    let reply_sender = match p.reply_to {
        Some(r) => Some(message_in(&tx, chat, r)?.sender),
        None => None,
    };
    let (hops, cause): (i64, Option<i64>) = if from_bot {
        let prior: Option<(i64, i64)> = match chain {
            Chain::Latest => tx
                .query_row(
                    "SELECT id, hops FROM chat_messages WHERE chat_id=?1 AND sender<>?2
                     ORDER BY id DESC LIMIT 1",
                    params![chat, who],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
            Chain::Run(run) => tx
                .query_row(
                    "SELECT m.id, m.hops FROM bot_wakes w
                     JOIN chat_messages m ON m.id=w.chat_message_ref
                     WHERE w.run_id=?3
                       AND (m.chat_id=?1
                            OR EXISTS (SELECT 1 FROM chats tc WHERE tc.id=?1 AND tc.root_message_id=m.id))
                       AND m.sender<>?2
                     ORDER BY m.hops DESC, m.id DESC LIMIT 1",
                    params![chat, who, run],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
            Chain::Fresh => None,
        };
        match prior {
            Some((id, h)) => (h + 1, Some(id)),
            None => (1, None),
        }
    } else {
        (0, None)
    };
    let repeats = from_bot && repeats(&tx, chat, who, &p.text)?;
    // Who this message wakes, and whom a guard keeps it from waking.
    let mut wake: Vec<(i64, String)> = Vec::new();
    let mut suppressed: Vec<String> = Vec::new();
    let mut throttled: Option<&str> = None;
    // Forms and retro cards are for the owner and wake no bot.
    let card = extra.get("form").is_some() || extra.get("retro").is_some();
    if hops < MAX_HOPS && !card {
        for m in &c.members {
            let Some(name) = bot_name(&m.principal) else {
                continue;
            };
            if m.principal == who || m.role == "observer" {
                continue;
            }
            let wakes = c.policy.bot_wake == WAKE_ALL
                || mentions(&p.text, name)
                || reply_sender.as_deref() == Some(m.principal.as_str());
            if !wakes {
                continue;
            }
            let Some(bot) = bot::id_of(&tx, name)? else {
                continue;
            };
            if from_bot {
                let why = if repeats {
                    Some("repetition")
                } else if !reaches(&tx, who, &m.principal)? {
                    Some("no_reach")
                } else {
                    pair_limit(&tx, chat, who, &m.principal, now_ms)?
                };
                if let Some(why) = why {
                    throttled.get_or_insert(why);
                    suppressed.push(m.principal.clone());
                    continue;
                }
            }
            wake.push((bot, m.principal.clone()));
        }
    }
    let mut flags = if extra.is_object() { extra } else { json!({}) };
    if !p.buttons.is_empty() {
        flags["buttons"] = json!(p.buttons);
    }
    if hops >= MAX_HOPS {
        flags["hop_capped"] = json!(true);
    }
    if let Some(k) = &p.idempotency_key {
        flags["idempotency_key"] = json!(k);
    }
    if let Chain::Run(run) = chain {
        flags["run"] = json!(run);
    }
    if !wake.is_empty() {
        flags["woke"] = json!(wake.iter().map(|(_, p)| p).collect::<Vec<_>>());
    }
    if let Some(why) = throttled {
        flags["throttled"] = json!(why);
        flags["suppressed"] = json!(suppressed);
    }
    tx.execute(
        "INSERT INTO chat_messages (chat_id, sender, kind, text, refs, attachments, reply_to,
           cause, hops, flags, at, client, client_version)
         VALUES (?1,?2,?12,?3,?4,?5,?6,?7,?8,?9,?10,?11,?13)",
        params![
            chat,
            who,
            p.text,
            json!(refs).to_string(),
            json!(p.attachments).to_string(),
            p.reply_to,
            cause,
            hops,
            flags.to_string(),
            ts_ms(now_ms),
            client,
            kind,
            client_version
        ],
    )?;
    let id = tx.last_insert_rowid();
    let msg_at = ts_ms(now_ms);
    for a in &p.attachments {
        crate::search::upsert_blob(
            &tx,
            &a.sha256,
            Some(&a.name),
            a.mime.as_deref().unwrap_or(""),
            a.size.unwrap_or(0).max(0) as u64,
            Some(chat),
            &msg_at,
        )?;
    }
    // The sender has read its own message.
    tx.execute(
        "UPDATE chat_members SET read_seq=MAX(read_seq, ?3) WHERE chat_id=?1 AND principal=?2",
        params![chat, who, id],
    )?;
    let mut woken = Vec::new();
    for (bot, principal) in &wake {
        let ctx = bot_context::ensure(&tx, *bot, &context_key(chat))?;
        queue_wake(&tx, *bot, ctx, id, who, now_ms)?;
        woken.push((
            bot_name(principal).unwrap_or_default().to_string(),
            context_key(chat),
        ));
    }
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![chat, ts(now)],
    )?;
    crate::MESSAGE_SINK(&tx, chat, id)?;
    let m = message_in(&tx, chat, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::MessagePosted { chat, id });
    for (bot, context) in woken {
        sink.emit(CoreEvent::ContextStateChanged { bot, context });
    }
    Ok(m)
}

/// Atomically posts a root message in direct chat `chat`, opens its thread
/// (using optional `title` or deriving from the root message text), and queues
/// durable bot wakes ONLY in the new thread context (never in the parent chat).
///
/// Idempotent on `p.idempotency_key`: a retry with the same key returns the
/// existing root message and thread with `new == false`, creating no duplicate
/// root message, thread, or wake. Rejects if `chat` is not a direct chat (one
/// thread layer), if `who` is not a member, if `chat` is archived, or if an
/// idempotency-matched thread has since been archived.
pub fn post_and_thread(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    title: Option<&str>,
    now_ms: i64,
) -> Result<(ThreadStartResult, bool)> {
    post_and_thread_from(conn, sink, who, chat, p, title, now_ms, Chain::Latest)
}

/// Like [`post_and_thread`], with `chain` controlling bot-to-bot hop attribution.
#[allow(clippy::too_many_arguments)]
pub fn post_and_thread_from(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    title: Option<&str>,
    now_ms: i64,
    chain: Chain,
) -> Result<(ThreadStartResult, bool)> {
    let explicit_title = validate_explicit_title(title)?;
    let now = now_ms.div_euclid(1000);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, chat)?;
    if c.kind != DIRECT {
        bail!(
            "chat {chat} is a {} chat: threads open on messages of direct chats only \
             (one layer)",
            c.kind
        );
    }
    if !c.members.iter().any(|m| m.principal == who) {
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    }
    if c.archived_at.is_some() {
        bail!("chat {chat} is archived: unarchive it to post");
    }
    let client = client_of(&p.client)?;
    let client_version = client_version_of(&p.client_version)?;
    if let Some(k) = &p.idempotency_key {
        if k.is_empty() || k.len() > IDEMPOTENCY_KEY_CAP {
            bail!("idempotency_key: 1 to {IDEMPOTENCY_KEY_CAP} bytes");
        }
        if let Some(msg_id) = posted_with_key(&tx, chat, who, k)? {
            let thread_id: Option<i64> = tx
                .query_row(
                    "SELECT id FROM chats WHERE root_message_id=?1",
                    [msg_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(tid) = thread_id {
                let thread = visible(&tx, who, tid)?;
                if thread.archived_at.is_some() {
                    bail!("thread {tid} is archived: unarchive it to post");
                }
                let mut message = message_in(&tx, chat, msg_id)?;
                attach_threads(&tx, who, chat, std::slice::from_mut(&mut message))?;
                return Ok((ThreadStartResult { message, thread }, false));
            }
            bail!("idempotency_key {k:?} was already used by message #{msg_id} without a thread");
        }
    }
    if p.text.trim().is_empty() && p.attachments.is_empty() {
        bail!("text must not be empty");
    }
    if p.text.len() > TEXT_CAP {
        bail!("text is over {TEXT_CAP} bytes");
    }
    check_buttons(&p.buttons)?;
    let refs = crate::refs::collect(&p.text, &p.refs)?;
    let from_bot = bot_name(who).is_some();
    if from_bot {
        check_rate(&tx, who, now_ms)?;
    }
    let reply_sender = match p.reply_to {
        Some(r) => Some(message_in(&tx, chat, r)?.sender),
        None => None,
    };
    let (hops, cause): (i64, Option<i64>) = if from_bot {
        let prior: Option<(i64, i64)> = match chain {
            Chain::Latest => tx
                .query_row(
                    "SELECT id, hops FROM chat_messages WHERE chat_id=?1 AND sender<>?2
                     ORDER BY id DESC LIMIT 1",
                    params![chat, who],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
            Chain::Run(run) => tx
                .query_row(
                    "SELECT m.id, m.hops FROM bot_wakes w
                     JOIN chat_messages m ON m.id=w.chat_message_ref
                     WHERE w.run_id=?3 AND m.chat_id=?1 AND m.sender<>?2
                     ORDER BY m.hops DESC, m.id DESC LIMIT 1",
                    params![chat, who, run],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
            Chain::Fresh => None,
        };
        match prior {
            Some((id, h)) => (h + 1, Some(id)),
            None => (1, None),
        }
    } else {
        (0, None)
    };
    let repeats = from_bot && repeats(&tx, chat, who, &p.text)?;
    let mut wake: Vec<(i64, String)> = Vec::new();
    let mut suppressed: Vec<String> = Vec::new();
    let mut throttled: Option<&str> = None;
    if hops < MAX_HOPS {
        for m in &c.members {
            let Some(name) = bot_name(&m.principal) else {
                continue;
            };
            if m.principal == who || m.role == "observer" {
                continue;
            }
            let wakes = c.policy.bot_wake == WAKE_ALL
                || mentions(&p.text, name)
                || reply_sender.as_deref() == Some(m.principal.as_str());
            if !wakes {
                continue;
            }
            let Some(bot) = bot::id_of(&tx, name)? else {
                continue;
            };
            if from_bot {
                let why = if repeats {
                    Some("repetition")
                } else if !reaches(&tx, who, &m.principal)? {
                    Some("no_reach")
                } else {
                    pair_limit(&tx, chat, who, &m.principal, now_ms)?
                };
                if let Some(why) = why {
                    throttled.get_or_insert(why);
                    suppressed.push(m.principal.clone());
                    continue;
                }
            }
            wake.push((bot, m.principal.clone()));
        }
    }
    let mut flags = json!({});
    if !p.buttons.is_empty() {
        flags["buttons"] = json!(p.buttons);
    }
    if hops >= MAX_HOPS {
        flags["hop_capped"] = json!(true);
    }
    if let Some(k) = &p.idempotency_key {
        flags["idempotency_key"] = json!(k);
    }
    if let Chain::Run(run) = chain {
        flags["run"] = json!(run);
    }
    if !wake.is_empty() {
        flags["woke"] = json!(wake.iter().map(|(_, p)| p).collect::<Vec<_>>());
    }
    if let Some(why) = throttled {
        flags["throttled"] = json!(why);
        flags["suppressed"] = json!(suppressed);
    }
    let msg_at = ts_ms(now_ms);
    tx.execute(
        "INSERT INTO chat_messages (chat_id, sender, kind, text, refs, attachments, reply_to,
           cause, hops, flags, at, client, client_version)
         VALUES (?1,?2,'text',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![
            chat,
            who,
            p.text,
            json!(refs).to_string(),
            json!(p.attachments).to_string(),
            p.reply_to,
            cause,
            hops,
            flags.to_string(),
            msg_at,
            client,
            client_version
        ],
    )?;
    let root_id = tx.last_insert_rowid();
    for a in &p.attachments {
        crate::search::upsert_blob(
            &tx,
            &a.sha256,
            Some(&a.name),
            a.mime.as_deref().unwrap_or(""),
            a.size.unwrap_or(0).max(0) as u64,
            Some(chat),
            &msg_at,
        )?;
    }
    tx.execute(
        "UPDATE chat_members SET read_seq=MAX(read_seq, ?3) WHERE chat_id=?1 AND principal=?2",
        params![chat, who, root_id],
    )?;
    let at = ts(now);
    let (thread_title, policy) = thread_title_policy(explicit_title, &p.text, root_id, &c.policy);
    tx.execute(
        "INSERT INTO chats (title, kind, created_by, policy, created_at, updated_at,
           parent_chat_id, root_message_id)
         VALUES (?1,'thread',?2,?3,?4,?4,?5,?6)",
        params![thread_title, who, policy, at, chat, root_id],
    )?;
    let thread_id = tx.last_insert_rowid();
    for x in &c.members {
        insert_member(&tx, thread_id, &x.principal, &x.role, &at)?;
    }
    let mut woken = Vec::new();
    let thread_ctx_key = context_key(thread_id);
    for (bot, principal) in &wake {
        let ctx = bot_context::ensure(&tx, *bot, &thread_ctx_key)?;
        queue_wake(&tx, *bot, ctx, root_id, who, now_ms)?;
        woken.push((
            bot_name(principal).unwrap_or_default().to_string(),
            thread_ctx_key.clone(),
        ));
    }
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![chat, at],
    )?;
    crate::MESSAGE_SINK(&tx, chat, root_id)?;
    let mut message = message_in(&tx, chat, root_id)?;
    attach_threads(&tx, who, chat, std::slice::from_mut(&mut message))?;
    let thread = load(&tx, who, thread_id)?;
    tx.commit()?;
    sink.emit(CoreEvent::MessagePosted { chat, id: root_id });
    sink.emit(CoreEvent::ChatChanged { chat: thread_id });
    sink.emit(CoreEvent::ThreadCreated {
        chat,
        thread: thread_id,
        root: root_id,
    });
    for (bot, context) in woken {
        sink.emit(CoreEvent::ContextStateChanged { bot, context });
    }
    Ok((ThreadStartResult { message, thread }, true))
}

/// Recent messages a guard window looks at: the newest this many (of one
/// chat, or of all chats for the write rate), so a check reads a bounded
/// slice through the rowid or the chat index.
const GUARD_SCAN: i64 = 2000;

/// The message `who` already posted to `chat` with idempotency key `key`
/// (among its newest [`GUARD_SCAN`] there).
fn posted_with_key(tx: &Connection, chat: i64, who: &str, key: &str) -> Result<Option<i64>> {
    Ok(tx
        .query_row(
            "SELECT id FROM (SELECT id, flags FROM chat_messages WHERE chat_id=?1 AND sender=?2
               ORDER BY id DESC LIMIT ?4)
             WHERE json_extract(flags,'$.idempotency_key')=?3 ORDER BY id LIMIT 1",
            params![chat, who, key, GUARD_SCAN],
            |r| r.get(0),
        )
        .optional()?)
}

/// Layer 5: bot `who` has room for one more message this minute.
fn check_rate(tx: &Connection, who: &str, now_ms: i64) -> Result<()> {
    let since = ts_ms(now_ms - 60_000);
    let (n, oldest): (i64, Option<f64>) = tx.query_row(
        "SELECT COUNT(*), MIN(julianday(at)) FROM (SELECT sender, at FROM chat_messages
           ORDER BY id DESC LIMIT ?3)
         WHERE sender=?1 AND julianday(at)>julianday(?2)",
        params![who, since, GUARD_SCAN],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if n < BOT_RATE_PER_MINUTE {
        return Ok(());
    }
    let oldest_ms = oldest.map_or(now_ms, |jd| ((jd - 2_440_587.5) * 86_400_000.0) as i64);
    let retry_after = (oldest_ms + 60_000 - now_ms).div_euclid(1000) + 1;
    Err(RateLimited {
        principal: who.to_string(),
        retry_after: retry_after.clamp(1, 60),
    }
    .into())
}

/// The form messages are compared in by the repetition guard: lower case,
/// digits dropped (a counter does not make a loop new), whitespace folded.
pub fn normalize(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !c.is_ascii_digit())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Layer 4: `text` would be bot `who`'s [`REPEAT_MAX`]th (or later)
/// consecutive normalized-identical message in `chat`.
fn repeats(tx: &Connection, chat: i64, who: &str, text: &str) -> Result<bool> {
    let prior: Vec<String> = tx
        .prepare(
            "SELECT text FROM chat_messages WHERE chat_id=?1 AND sender=?2
             ORDER BY id DESC LIMIT ?3",
        )?
        .query_map(params![chat, who, (REPEAT_MAX - 1) as i64], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let n = normalize(text);
    Ok(prior.len() == REPEAT_MAX - 1 && prior.iter().all(|t| normalize(t) == n))
}

/// Layer 3: whether the pair (`a`, `b`) is cooling down in `chat`: the
/// bot-to-bot wakes between them (either way, `flags.woke`) in the sliding
/// minute or the hour have reached their caps.
fn pair_limit(
    tx: &Connection,
    chat: i64,
    a: &str,
    b: &str,
    now_ms: i64,
) -> Result<Option<&'static str>> {
    let (minute, hour): (i64, i64) = tx.query_row(
        "SELECT COALESCE(SUM(julianday(m.at)>julianday(?4)),0), COUNT(*) FROM
           (SELECT sender, at, flags FROM chat_messages WHERE chat_id=?1
              AND sender IN (?2,?3) ORDER BY id DESC LIMIT ?6) m,
           json_each(m.flags,'$.woke') j
         WHERE julianday(m.at)>julianday(?5)
           AND ((m.sender=?2 AND j.value=?3) OR (m.sender=?3 AND j.value=?2))",
        params![
            chat,
            a,
            b,
            ts_ms(now_ms - PAIR_WINDOW_SECONDS * 1000),
            ts_ms(now_ms - 3_600_000),
            GUARD_SCAN
        ],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(if minute >= PAIR_WINDOW_MAX {
        Some("pair_cooldown")
    } else if hour >= PAIR_HOUR_MAX {
        Some("pair_budget")
    } else {
        None
    })
}

/// A message wake for chat message `msg` in context `ctx` of bot `bot`,
/// debounced with the context's undelivered burst.
fn queue_wake(
    tx: &Transaction,
    bot: i64,
    ctx: i64,
    msg: i64,
    who: &str,
    now_ms: i64,
) -> Result<()> {
    let now = now_ms.div_euclid(1000);
    let first: Option<String> = tx.query_row(
        "SELECT MIN(created_at) FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL
           AND chat_message_ref IS NOT NULL AND julianday(due_at)>=julianday(?2)",
        params![ctx, ts_ms(now_ms)],
        |r| r.get(0),
    )?;
    let first = first.as_deref().and_then(epoch_of).unwrap_or(now);
    let due = ts_ms((now_ms + QUIET_MS).min((first + BURST_CAP_SECONDS) * 1000));
    tx.execute(
        "UPDATE bot_wakes SET due_at=?1 WHERE context_id=?2 AND run_id IS NULL
           AND chat_message_ref IS NOT NULL AND julianday(due_at)>=julianday(?3)",
        params![due, ctx, ts_ms(now_ms)],
    )?;
    let wake = bot::insert_wake_in(
        tx,
        bot,
        ctx,
        "message",
        &format!("chat:{msg}"),
        None,
        "",
        &due,
        &ts(now),
        &Actor::new(who),
    )?;
    tx.execute(
        "UPDATE bot_wakes SET chat_message_ref=?2 WHERE id=?1",
        params![wake, msg],
    )?;
    Ok(())
}

/// Messages of chat `chat`, oldest first: after id `after` (the sync
/// cursor), else the newest `limit` (before id `before` when given).
pub fn read(
    conn: &Connection,
    who: &str,
    chat: i64,
    after: Option<i64>,
    before: Option<i64>,
    limit: i64,
) -> Result<Vec<ChatMessage>> {
    visible(conn, who, chat)?;
    let limit = limit.clamp(1, READ_CAP);
    let rows: Vec<ChatMessage> = match after {
        Some(a) => conn
            .prepare(&format!(
                "SELECT {MSG_COLS} FROM chat_messages m WHERE m.chat_id=?1 AND m.id>?2
                 AND (?3 IS NULL OR m.id<?3) ORDER BY m.id LIMIT ?4"
            ))?
            .query_map(params![chat, a, before, limit], message_row)?
            .collect::<rusqlite::Result<_>>()?,
        None => {
            let mut v: Vec<ChatMessage> = conn
                .prepare(&format!(
                    "SELECT {MSG_COLS} FROM chat_messages m WHERE m.chat_id=?1
                     AND (?2 IS NULL OR m.id<?2) ORDER BY m.id DESC LIMIT ?3"
                ))?
                .query_map(params![chat, before, limit], message_row)?
                .collect::<rusqlite::Result<_>>()?;
            v.reverse();
            v
        }
    };
    let mut rows = rows;
    attach_threads(conn, who, chat, &mut rows)?;
    Ok(rows)
}

/// A message with matches ([`find`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ChatMatch {
    pub id: i64,
    /// How often the text is in it.
    pub count: i64,
}

/// One page of [`find`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ChatFound {
    /// Newest first.
    pub matches: Vec<ChatMatch>,
    /// Older messages were not read yet: `before` for the next page.
    pub next: Option<i64>,
}

/// Which messages of chat `chat` show the text `query`, and how often: any
/// case, every character as it is, in what a reader sees
/// ([`crate::shown_text`]). Reads from the newest message back (before id
/// `before` when given), as far as the caps allow in one call. A main chat's
/// threads are chats of their own and are not read.
pub fn find(
    conn: &Connection,
    who: &str,
    chat: i64,
    query: &str,
    before: Option<i64>,
) -> Result<ChatFound> {
    visible(conn, who, chat)?;
    if query.trim().is_empty() || query.chars().count() > FIND_QUERY_CAP {
        bail!("q: 1 to {FIND_QUERY_CAP} characters, not all spaces");
    }
    let query = crate::shown_text::fold(query);
    let parse = |s: &str| serde_json::from_str(s).unwrap_or(Value::Null);
    let mut found = ChatFound {
        matches: Vec::new(),
        next: None,
    };
    let since = std::time::Instant::now();
    let (mut read, mut bytes, mut last) = (0, 0, 0);
    let mut stmt = conn.prepare(
        "SELECT id, kind, text, refs, attachments, flags FROM chat_messages
         WHERE chat_id=?1 AND (?2 IS NULL OR id<?2) ORDER BY id DESC",
    )?;
    let mut rows = stmt.query(params![chat, before])?;
    while let Some(r) = rows.next()? {
        if read == FIND_SCAN_CAP
            || bytes >= FIND_BYTES_CAP
            || found.matches.len() == FIND_MATCH_CAP
            || (read > 0 && since.elapsed() >= FIND_TIME_CAP)
        {
            found.next = Some(last);
            break;
        }
        last = r.get(0)?;
        let text = r.get_ref(2)?.as_str()?;
        read += 1;
        bytes += text.len();
        let shown = crate::shown_text::of_message(
            r.get_ref(1)?.as_str()?,
            text,
            &parse(r.get_ref(3)?.as_str()?),
            &parse(r.get_ref(4)?.as_str()?),
            &parse(r.get_ref(5)?.as_str()?),
        );
        let count = crate::shown_text::count(&shown, &query);
        if count > 0 {
            found.matches.push(ChatMatch { id: last, count });
        }
    }
    Ok(found)
}

/// The live reader of everything a principal sees: the cursor behind the
/// one user-scoped `GET /api/chat/ws?after=<msg_id>` (store doc
/// harvis/docs/decisions/axe-desktop-app.md §3.2.1). The reader subscribes
/// to the chat events first, then [`Feed::start`]s and [`Feed::pull`]s the
/// messages after its cursor, then turns each event into frames
/// ([`Feed::on`]). Message ids are global and assigned in commit order (one
/// writer), and messages always come from the database after the cursor,
/// so a reader sees each message of every chat it may see once, in strict
/// id order and with no gaps, whatever order or duplicates the events
/// arrive in. Every frame names its `chat_id` (and a thread's
/// `parent_chat_id` and `root_message_id`); a chat the reader stops seeing
/// gives `chat_removed`.
#[derive(Debug, Clone)]
pub struct Feed {
    who: String,
    last: i64,
    /// Set when `max_missed` was supplied and more than that many visible
    /// messages waited after `after`: the feed jumped to `newest` instead of
    /// replaying them, so the client reloads visible views.
    missed_overflow: bool,
    /// Chats the reader was shown as visible (not tracked for the owner,
    /// who sees every chat).
    seen: std::collections::HashSet<i64>,
    /// Thread chats' `(parent, root)`, by chat (fixed once created).
    threads: std::collections::HashMap<i64, Option<(i64, i64)>>,
}

impl Feed {
    /// A reader as `who` (the owner, or a bot), from message `after` on;
    /// with none, from the newest message on (live only).
    pub fn start(conn: &Connection, who: &str, after: Option<i64>) -> Result<Feed> {
        Self::start_bounded(conn, who, after, None)
    }

    /// Like [`Feed::start`], but when `max_missed` is `Some(cap)` and strictly
    /// more than `cap` visible messages exist after `after`, skips replay,
    /// jumps `last` to the newest message id, and sets [`Feed::missed_overflow`].
    pub fn start_bounded(
        conn: &Connection,
        who: &str,
        after: Option<i64>,
        max_missed: Option<i64>,
    ) -> Result<Feed> {
        let seen = if is_owner(who) {
            Default::default()
        } else {
            conn.prepare("SELECT chat_id FROM chat_members WHERE principal=?1 AND left_at IS NULL")?
                .query_map([who], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let newest: i64 =
            conn.query_row("SELECT COALESCE(MAX(id),0) FROM chat_messages", [], |r| {
                r.get(0)
            })?;
        let mut last = after.unwrap_or(newest).clamp(0, newest);
        let mut missed_overflow = false;
        if let (Some(_), Some(cap)) = (after, max_missed) {
            let cap = cap.max(0);
            if last < newest {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM (
                        SELECT 1 FROM chat_messages m
                        WHERE m.id>?1
                          AND (?2='owner' OR m.chat_id IN (
                              SELECT chat_id FROM chat_members
                              WHERE principal=?2 AND left_at IS NULL))
                        LIMIT ?3
                     )",
                    params![last, who, cap + 1],
                    |r| r.get(0),
                )?;
                if count > cap {
                    last = newest;
                    missed_overflow = true;
                }
            }
        }
        Ok(Feed {
            who: who.to_string(),
            last,
            missed_overflow,
            seen,
            threads: Default::default(),
        })
    }

    /// Who reads.
    pub fn who(&self) -> &str {
        &self.who
    }

    /// The newest message id the reader has had (or skipped: one of a chat
    /// it does not see).
    pub fn last(&self) -> i64 {
        self.last
    }

    /// Whether more than `max_missed` visible messages waited after `after`.
    pub fn missed_overflow(&self) -> bool {
        self.missed_overflow
    }

    fn sees(&self, conn: &Connection, chat: i64) -> Result<bool> {
        if is_owner(&self.who) {
            return Ok(conn
                .query_row("SELECT 1 FROM chats WHERE id=?1", [chat], |_| Ok(()))
                .optional()?
                .is_some());
        }
        is_member(conn, chat, &self.who)
    }

    /// `{"type": kind, "chat_id": chat}`, with a thread's parent and root.
    fn frame(&mut self, conn: &Connection, kind: &str, chat: i64) -> Result<Value> {
        let thread = match self.threads.get(&chat) {
            Some(t) => *t,
            None => {
                let t: Option<(Option<i64>, Option<i64>)> = conn
                    .query_row(
                        "SELECT parent_chat_id, root_message_id FROM chats WHERE id=?1",
                        [chat],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let t = match t {
                    Some((Some(p), Some(r))) => Some((p, r)),
                    _ => None,
                };
                self.threads.insert(chat, t);
                t
            }
        };
        let mut f = json!({"type": kind, "chat_id": chat});
        if let Some((p, r)) = thread {
            f["parent_chat_id"] = json!(p);
            f["root_message_id"] = json!(r);
        }
        Ok(f)
    }

    /// The next page of messages after the cursor that the reader sees (at
    /// most [`READ_CAP`]), oldest first, as `message` frames; the cursor
    /// moves past them. A page shorter than [`READ_CAP`] means the reader
    /// is caught up.
    pub fn pull(&mut self, conn: &Connection) -> Result<Vec<Value>> {
        let page: Vec<ChatMessage> = conn
            .prepare(&format!(
                "SELECT {MSG_COLS} FROM chat_messages m WHERE m.id>?1
                   AND (?2='owner' OR m.chat_id IN (SELECT chat_id FROM chat_members
                        WHERE principal=?2 AND left_at IS NULL))
                 ORDER BY m.id LIMIT ?3"
            ))?
            .query_map(params![self.last, self.who, READ_CAP], message_row)?
            .collect::<rusqlite::Result<_>>()?;
        let mut out = Vec::with_capacity(page.len());
        for m in page {
            self.last = m.id;
            let mut f = self.frame(conn, "message", m.chat_id)?;
            f["message"] = json!(m);
            out.push(f);
        }
        Ok(out)
    }

    /// Whether event `ev` asks for a [`Feed::pull`]: a message past the
    /// cursor.
    pub fn wants_pull(&self, ev: &CoreEvent) -> bool {
        matches!(ev, CoreEvent::MessagePosted { id, .. } if *id > self.last)
    }

    /// The frames event `ev` gives the reader, other than new messages
    /// ([`Feed::wants_pull`]): an edit or delete of a message it has (a
    /// newer one comes with its pull), a read cursor, a context's state, a
    /// chat that changed (or that it no longer sees: `chat_removed`), or a
    /// new thread. Nothing for a chat it does not see.
    pub fn on(&mut self, conn: &Connection, ev: &CoreEvent) -> Result<Vec<Value>> {
        let Some(chat) = ev.chat() else {
            return Ok(Vec::new());
        };
        if let CoreEvent::ChatChanged { .. } = ev {
            if self.sees(conn, chat)? {
                if !is_owner(&self.who) {
                    self.seen.insert(chat);
                }
                let mut f = self.frame(conn, "chat_changed", chat)?;
                f["chat"] = json!(load(conn, &self.who, chat)?);
                return Ok(vec![f]);
            }
            // The owner sees every chat: one it no longer sees is gone.
            if self.seen.remove(&chat) || is_owner(&self.who) {
                return Ok(vec![json!({"type": "chat_removed", "chat_id": chat})]);
            }
            return Ok(Vec::new());
        }
        if !self.sees(conn, chat)? {
            return Ok(Vec::new());
        }
        Ok(match ev {
            CoreEvent::MessagePosted { .. } | CoreEvent::ChatChanged { .. } => Vec::new(),
            CoreEvent::MessageUpdated { id, .. } | CoreEvent::MessageDeleted { id, .. } => {
                if *id > self.last {
                    return Ok(Vec::new());
                }
                let kind = match ev {
                    CoreEvent::MessageDeleted { .. } => "message_deleted",
                    _ => "message_updated",
                };
                let mut f = self.frame(conn, kind, chat)?;
                f["message"] = json!(message(conn, &self.who, chat, *id)?);
                vec![f]
            }
            // The reader may be out of the thread by now, or it may be gone.
            CoreEvent::ThreadCreated { thread, .. } if !self.sees(conn, *thread)? => Vec::new(),
            CoreEvent::ThreadCreated { thread, root, .. } => {
                let mut f = json!({"type": "thread_created", "chat_id": chat,
                    "root_message_id": root});
                f["thread"] = json!(load(conn, &self.who, *thread)?);
                vec![f]
            }
            CoreEvent::ReadCursorUpdated { principal, seq, .. } => {
                let mut f = self.frame(conn, "read_cursor_updated", chat)?;
                f["principal"] = json!(principal);
                f["seq"] = json!(seq);
                vec![f]
            }
            CoreEvent::ContextStateChanged { bot, context } => {
                let mut f = self.frame(conn, "context_state_changed", chat)?;
                f["bot"] = json!(bot);
                f["context"] = json!(context);
                vec![f]
            }
        })
    }
}

/// Moves `who`'s read cursor in chat `chat` up to `seq` (never back).
pub fn mark_read(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    seq: i64,
) -> Result<i64> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    visible(&tx, who, chat)?;
    let Some((_, now)) = move_read(&tx, who, chat, seq)? else {
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    };
    tx.commit()?;
    sink.emit(CoreEvent::ReadCursorUpdated {
        chat,
        principal: who.to_string(),
        seq: now,
    });
    Ok(now)
}

/// Moves `who`'s read cursor in chat `chat` up to `seq` (never back) inside
/// the caller's transaction: where it was and where it is. `None`: `who` is
/// no member.
pub(crate) fn move_read(
    tx: &Transaction,
    who: &str,
    chat: i64,
    seq: i64,
) -> Result<Option<(i64, i64)>> {
    let Some(old) = read_mark(tx, who, chat)? else {
        return Ok(None);
    };
    let last: i64 = tx.query_row(
        "SELECT COALESCE(MAX(id),0) FROM chat_messages WHERE chat_id=?1",
        [chat],
        |r| r.get(0),
    )?;
    let now = old.max(seq.min(last));
    tx.execute(
        "UPDATE chat_members SET read_seq=?3 WHERE chat_id=?1 AND principal=?2",
        params![chat, who, now],
    )?;
    crate::READ_SINK(tx, chat, who, now)?;
    Ok(Some((old, now)))
}

/// Puts `who`'s read cursor in chat `chat` back to `seq`, inside the caller's
/// transaction. After it commits, tell the chat ([`CoreEvent::ChatChanged`]):
/// a client counts what is unread from the whole chat, and takes a read
/// cursor only forward.
pub(crate) fn put_read_back(tx: &Transaction, who: &str, chat: i64, seq: i64) -> Result<()> {
    tx.execute(
        "UPDATE chat_members SET read_seq=?3 WHERE chat_id=?1 AND principal=?2
           AND left_at IS NULL AND read_seq>?3",
        params![chat, who, seq],
    )?;
    Ok(())
}

/// Where `who`'s read cursor in chat `chat` is; `None`: `who` is no member.
pub(crate) fn read_mark(conn: &Connection, who: &str, chat: i64) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT read_seq FROM chat_members WHERE chat_id=?1 AND principal=?2
               AND left_at IS NULL",
            params![chat, who],
            |r| r.get(0),
        )
        .optional()?)
}

/// Changes message `id` of chat `chat`: edit its text or buttons and delete
/// it (the sender's own messages; the owner may delete any), or react to it
/// (any member).
pub fn change(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    id: i64,
    e: &MessageEdit,
    now: i64,
) -> Result<ChatMessage> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let c = visible(&tx, who, chat)?;
    if !c.members.iter().any(|m| m.principal == who) {
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    }
    let m = message_in(&tx, chat, id)?;
    let own = m.sender == who;
    let edits = e.text.is_some() || e.buttons.is_some();
    if edits && !own {
        return Err(Forbidden(format!("{who} may edit only its own messages")).into());
    }
    if e.delete && !own && !is_owner(who) {
        return Err(Forbidden(format!("{who} may delete only its own messages")).into());
    }
    if m.flags["deleted"] == true && (edits || e.react.is_some()) {
        bail!("message {id} is deleted");
    }
    if let Some(t) = &e.text {
        if t.trim().is_empty() || t.len() > TEXT_CAP {
            bail!("text: 1 to {TEXT_CAP} bytes");
        }
        // The refs only given explicitly stay (one also cited by the old
        // text counts as the text's); the text's are read again.
        let cited = crate::refs::cited(&m.text);
        let explicit: Vec<String> = crate::refs::stored(&m.refs)
            .into_iter()
            .filter(|r| !cited.contains(r))
            .map(|r| r.to_string())
            .collect();
        let refs = crate::refs::collect(t, &explicit)?;
        tx.execute(
            "UPDATE chat_messages SET text=?2, refs=?4, flags=json_set(flags,'$.edited_at',?3)
             WHERE id=?1",
            params![id, t, ts(now), json!(refs).to_string()],
        )?;
    }
    if let Some(b) = &e.buttons {
        check_buttons(b)?;
        if b.is_empty() {
            tx.execute(
                "UPDATE chat_messages SET flags=json_remove(flags,'$.buttons') WHERE id=?1",
                [id],
            )?;
        } else {
            tx.execute(
                "UPDATE chat_messages SET flags=json_set(flags,'$.buttons',json(?2)) WHERE id=?1",
                params![id, json!(b).to_string()],
            )?;
        }
    }
    if let Some(r) = &e.react {
        let r = r.trim();
        if r.chars().count() > 8 {
            bail!("react: one emoji");
        }
        let path = format!("$.reactions.\"{who}\"");
        // When it reacted: a bot's reaction can be its answer
        // (`bot::unanswered`).
        let at = format!("$.reacted_at.\"{who}\"");
        if r.is_empty() {
            tx.execute(
                "UPDATE chat_messages SET flags=json_remove(flags,?2,?3) WHERE id=?1",
                params![id, path, at],
            )?;
        } else {
            tx.execute(
                "UPDATE chat_messages SET flags=json_set(flags,?2,?3,?4,?5) WHERE id=?1",
                params![id, path, r, at, ts(now)],
            )?;
        }
    }
    if e.delete {
        tx.execute(
            "UPDATE chat_messages SET text='', attachments='[]', refs='[]',
               flags=json_set(json_remove(flags,'$.buttons'),'$.deleted',json('true'),'$.deleted_at',?2)
             WHERE id=?1",
            params![id, ts(now)],
        )?;
        // A deleted message wakes nobody it has not woken yet.
        tx.execute(
            "DELETE FROM bot_wakes WHERE chat_message_ref=?1 AND run_id IS NULL",
            [id],
        )?;
    }
    let m = message_in(&tx, chat, id)?;
    tx.commit()?;
    sink.emit(if e.delete {
        CoreEvent::MessageDeleted { chat, id }
    } else {
        CoreEvent::MessageUpdated { chat, id }
    });
    Ok(m)
}

/// Moves each bot's read cursor past the chat messages its run `run` took
/// (§4.3: cursors advance when the run takes the wake).
pub(crate) fn advance_reads(tx: &Connection, run: i64) -> Result<()> {
    tx.execute(
        "UPDATE chat_members SET read_seq=MAX(read_seq, (
           SELECT MAX(w.chat_message_ref) FROM bot_wakes w JOIN chat_messages m
             ON m.id=w.chat_message_ref
           WHERE w.run_id=?1 AND m.chat_id=chat_members.chat_id))
         WHERE principal=(SELECT 'bot:'||b.name FROM bot_runs r JOIN bots b ON b.id=r.bot_id
                          WHERE r.id=?1)
           AND chat_id IN (SELECT m.chat_id FROM bot_wakes w JOIN chat_messages m
                           ON m.id=w.chat_message_ref WHERE w.run_id=?1)",
        [run],
    )?;
    Ok(())
}

/// The title of chat `chat`, if it exists.
pub fn title(conn: &Connection, chat: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT title FROM chats WHERE id=?1", [chat], |r| r.get(0))
        .optional()?)
}

/// What the owner calls chat `chat`, if it exists, and whether it is a
/// thread: a thread's title, a chat's bots (both, between two of them).
pub(crate) fn named(conn: &Connection, chat: i64) -> Result<Option<(String, bool)>> {
    Ok(conn
        .prepare_cached(
            "SELECT CASE WHEN kind='thread' AND title<>'' THEN title ELSE COALESCE((
               SELECT group_concat(substr(principal,5), ' ↔ ') FROM (
                 SELECT principal FROM chat_members WHERE chat_id=c.id AND left_at IS NULL
                   AND principal LIKE 'bot:%' ORDER BY principal)), title) END, kind='thread'
             FROM chats c WHERE id=?1",
        )?
        .query_row([chat], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get(1)?,
            ))
        })
        .optional()?)
}

/// The other bots in chat `chat` (`bot:<name>`, active members but `me`).
pub fn other_bots(conn: &Connection, chat: i64, me: &str) -> Result<Vec<String>> {
    Ok(conn
        .prepare(
            "SELECT principal FROM chat_members WHERE chat_id=?1 AND left_at IS NULL
             AND principal LIKE 'bot:%' AND principal != ?2 ORDER BY principal",
        )?
        .query_map(params![chat, me], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

/// After a bot rename: its memberships and messages follow it.
pub(crate) fn rename(tx: &Connection, old: &str, new: &str) -> Result<()> {
    let (o, n) = (format!("bot:{old}"), format!("bot:{new}"));
    tx.execute(
        "UPDATE chat_members SET principal=?2 WHERE principal=?1",
        params![o, n],
    )?;
    tx.execute(
        "UPDATE chat_messages SET sender=?2 WHERE sender=?1",
        params![o, n],
    )?;
    tx.execute(
        "UPDATE chats SET created_by=?2 WHERE created_by=?1",
        params![o, n],
    )?;
    Ok(())
}
