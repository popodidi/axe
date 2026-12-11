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
//!
//! The server serves all of it only with `[experimental] axe_chat = true`;
//! with the flag off the tables stay empty.
use std::sync::Mutex;

use anyhow::{bail, Context as _, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::bot::{self, epoch_of, ts, ts_ms, BURST_CAP_SECONDS, QUIET_MS};
use crate::bot_context;
use crate::db::{Actor, Forbidden};
use crate::iam;

/// The tables (v41) and their indexes.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (
 id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK (kind IN ('direct','group')),
 created_by TEXT NOT NULL, policy TEXT NOT NULL DEFAULT '{}',
 archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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
 at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(chat_id, id);
CREATE INDEX IF NOT EXISTS chat_members_principal ON chat_members(principal);
";

/// The channel name: context keys `axe_chat:<id>`.
pub const CHANNEL: &str = "axe_chat";
/// A chat of the owner and one bot.
pub const DIRECT: &str = "direct";
/// A chat of three or more members.
pub const GROUP: &str = "group";
/// Wake every bot member on every message.
pub const WAKE_ALL: &str = "all";
/// Wake a bot member only when a message names it (`@name`) or replies to it.
pub const WAKE_MENTION: &str = "mention";
/// Bot-to-bot replies this deep in a chain are stored but wake nobody; an
/// owner message starts a new chain (§4.3; the full loop guard is P5).
pub const MAX_HOPS: i64 = 4;
/// Message lines a prompt or hook shows of one batch; the rest is one
/// summary line pointing at `axe chat log` (§4.3).
pub const RENDER_CAP: usize = 20;
/// Longest message text.
pub const TEXT_CAP: usize = 32 * 1024;
/// Messages a read returns at most.
pub const READ_CAP: i64 = 500;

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
    ContextStateChanged {
        bot: String,
        context: String,
    },
}

/// Who hears committed changes: the WebSocket hub (P5), or a test.
pub trait EventSink: Send + Sync {
    fn emit(&self, ev: CoreEvent);
}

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
}

impl Policy {
    fn of(kind: &str, stored: &str) -> Policy {
        let v: Value = serde_json::from_str(stored).unwrap_or_default();
        let bot_wake = v["bot_wake"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| default_wake(kind).to_string());
        Policy { bot_wake }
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

/// A chat as the API shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Chat {
    pub id: i64,
    pub title: String,
    /// `direct` or `group`.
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
    /// Typed references (`task:3089`, `doc:PATH`, ...).
    #[serde(default)]
    pub refs: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// Buttons: `(label, data)`.
    #[serde(default)]
    pub buttons: Vec<(String, String)>,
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

/// The chat of a context key `axe_chat:<id>`.
pub fn chat_of_key(key: &str) -> Option<i64> {
    key.strip_prefix(CHANNEL)?.strip_prefix(':')?.parse().ok()
}

fn has_column(tx: &Transaction, table: &str, col: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, col],
        |r| r.get(0),
    )?)
}

/// v41: the chat tables and `bot_wakes.chat_message_ref`. Additive: a v41
/// database lowered to 40 still opens with that binary (it never reads
/// them). Idempotent.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    tx.execute_batch(SCHEMA)?;
    if !has_column(tx, "bot_wakes", "chat_message_ref")? {
        tx.execute_batch(
            "ALTER TABLE bot_wakes ADD COLUMN chat_message_ref INTEGER REFERENCES chat_messages(id)",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS bot_wakes_chat_message ON bot_wakes(chat_message_ref)",
    )?;
    Ok(())
}

const CHAT_COLS: &str =
    "c.id, c.title, c.kind, c.created_by, c.policy, c.archived_at, c.created_at, c.updated_at";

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

/// Chat `id` with its derived fields, as `who` sees it.
fn load(conn: &Connection, who: &str, id: i64) -> Result<Chat> {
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

fn is_member(conn: &Connection, chat: i64, who: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_members WHERE chat_id=?1 AND principal=?2
           AND left_at IS NULL)",
        params![chat, who],
        |r| r.get(0),
    )?)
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

/// Whether `who` may manage chat `c` (title, policy, members, archive): the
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
    let ctx = iam::Ctx {
        principal: who.to_string(),
        ..iam::Ctx::default()
    };
    if !iam::check(conn, &ctx, "bot.reach", principal)? {
        return Err(Forbidden(format!(
            "{who} may not reach {principal}: it is owner-only to other principals \
             (the owner can run `axe bot access allow {name} {who}`)"
        ))
        .into());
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

/// Creates a chat of `who` and `n.with` (a `direct` chat with one other
/// member, else a `group`). A bot creating one needs `bot.reach` on each
/// other bot. The owner is always a member.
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
    if !is_owner(who) && !others.iter().any(|p| is_owner(p)) {
        others.insert(0, iam::OWNER.to_string());
    }
    if others.is_empty() {
        bail!("a chat needs another member: give --with bot:<name>");
    }
    for p in &others {
        check_bot_member(&tx, who, p)?;
    }
    let kind = if others.len() == 1 { DIRECT } else { GROUP };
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

fn check_title(t: &str) -> Result<()> {
    if t.chars().count() > 200 || t.contains('\n') {
        bail!("title: one line, at most 200 characters");
    }
    Ok(())
}

/// Bot `name`'s first direct chat with the owner, created when it has none
/// (bot creation with `axe_chat` on, §9); it becomes the bot's home context
/// when it has none yet. Returns the chat id.
pub fn seed_direct(
    conn: &mut Connection,
    sink: &dyn EventSink,
    name: &str,
    now: i64,
) -> Result<i64> {
    let principal = format!("bot:{name}");
    let existing: Option<i64> = conn
        .query_row(
            "SELECT c.id FROM chats c
             JOIN chat_members a ON a.chat_id=c.id AND a.principal=?1 AND a.left_at IS NULL
             JOIN chat_members o ON o.chat_id=c.id AND o.principal='owner' AND o.left_at IS NULL
             WHERE c.kind='direct' AND c.archived_at IS NULL ORDER BY c.id LIMIT 1",
            [&principal],
            |r| r.get(0),
        )
        .optional()?;
    let id = match existing {
        Some(id) => id,
        None => {
            create(
                conn,
                sink,
                iam::OWNER,
                &NewChat {
                    title: Some(name.to_string()),
                    with: vec![principal],
                    bot_wake: None,
                },
                now,
            )?
            .id
        }
    };
    conn.execute(
        "UPDATE bots SET home_context=?2 WHERE name=?1 AND home_context IS NULL",
        params![name, context_key(id)],
    )?;
    Ok(id)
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
    ids.into_iter().map(|id| load(conn, who, id)).collect()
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
    check_manage(&c, who)?;
    if let Some(t) = &e.title {
        check_title(t)?;
        tx.execute("UPDATE chats SET title=?2 WHERE id=?1", params![id, t])?;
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
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![id, ts(now)],
    )?;
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    Ok(c)
}

/// Adds member `member` (`bot:<name>`, a bare bot name or `owner`) to chat
/// `id`: `who` must manage the chat and reach the bot. A direct chat that
/// grows becomes a group (its wake policy is kept).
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
    let role = if is_owner(&p) { "owner" } else { "member" };
    insert_member(&tx, id, &p, role, &ts(now))?;
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM chat_members WHERE chat_id=?1 AND left_at IS NULL",
        [id],
        |r| r.get(0),
    )?;
    if count > 2 {
        tx.execute(
            "UPDATE chats SET kind='group', policy=json_set(policy,'$.bot_wake',
               COALESCE(json_extract(policy,'$.bot_wake'),'all')) WHERE id=?1 AND kind='direct'",
            [id],
        )?;
    }
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![id, ts(now)],
    )?;
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    Ok(c)
}

/// Removes member `member` from chat `id` (its history stays). A member
/// may leave on its own; removing another needs [`check_manage`]. The
/// owner cannot leave.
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
        bail!("the owner stays a member of every chat: archive the chat instead");
    }
    let n = tx.execute(
        "UPDATE chat_members SET left_at=?3 WHERE chat_id=?1 AND principal=?2 AND left_at IS NULL",
        params![id, p, ts(now)],
    )?;
    if n == 0 {
        bail!("{p} is not a member of chat {id}");
    }
    // Its queued wakes in this chat go with it.
    if let Some(name) = bot_name(&p) {
        if let Some(bot) = bot::id_of(&tx, name)? {
            tx.execute(
                "DELETE FROM bot_wakes WHERE bot_id=?1 AND run_id IS NULL AND context_id IN
                   (SELECT id FROM bot_contexts WHERE bot_id=?1 AND context_key=?2)",
                params![bot, context_key(id)],
            )?;
        }
    }
    let c = load(&tx, who, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::ChatChanged { chat: id });
    Ok(c)
}

const MSG_COLS: &str = "m.id, m.chat_id, m.sender, m.kind, m.text, m.refs, m.attachments,
  m.reply_to, m.edit_of, m.cause, m.hops, m.flags, m.at";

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
    message_in(conn, chat, id)
}

/// Whether `text` names bot `name` (`@name`, a whole word).
fn mentions(text: &str, name: &str) -> bool {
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
/// bot member the chat's policy wakes (never the sender), debounced in that
/// bot's `axe_chat:<chat>` context like a Telegram burst ([`QUIET_MS`],
/// capped at [`BURST_CAP_SECONDS`]). A bot's message is one hop deeper than
/// the newest message of anyone else; at [`MAX_HOPS`] it wakes nobody.
pub fn post(
    conn: &mut Connection,
    sink: &dyn EventSink,
    who: &str,
    chat: i64,
    p: &Post,
    now_ms: i64,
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
    if p.text.trim().is_empty() && p.attachments.is_empty() {
        bail!("text must not be empty");
    }
    if p.text.len() > TEXT_CAP {
        bail!("text is over {TEXT_CAP} bytes");
    }
    check_buttons(&p.buttons)?;
    let reply_sender = match p.reply_to {
        Some(r) => Some(message_in(&tx, chat, r)?.sender),
        None => None,
    };
    let (hops, cause): (i64, Option<i64>) = if bot_name(who).is_some() {
        let prior: Option<(i64, i64)> = tx
            .query_row(
                "SELECT id, hops FROM chat_messages WHERE chat_id=?1 AND sender<>?2
                 ORDER BY id DESC LIMIT 1",
                params![chat, who],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match prior {
            Some((id, h)) => (h + 1, Some(id)),
            None => (1, None),
        }
    } else {
        (0, None)
    };
    let mut flags = json!({});
    if !p.buttons.is_empty() {
        flags["buttons"] = json!(p.buttons);
    }
    tx.execute(
        "INSERT INTO chat_messages (chat_id, sender, kind, text, refs, attachments, reply_to,
           cause, hops, flags, at)
         VALUES (?1,?2,'text',?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            chat,
            who,
            p.text,
            json!(p.refs).to_string(),
            json!(p.attachments).to_string(),
            p.reply_to,
            cause,
            hops,
            flags.to_string(),
            ts_ms(now_ms)
        ],
    )?;
    let id = tx.last_insert_rowid();
    // The sender has read its own message.
    tx.execute(
        "UPDATE chat_members SET read_seq=MAX(read_seq, ?3) WHERE chat_id=?1 AND principal=?2",
        params![chat, who, id],
    )?;
    let mut woken = Vec::new();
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
            let ctx = bot_context::ensure(&tx, bot, &context_key(chat))?;
            queue_wake(&tx, bot, ctx, id, who, now_ms)?;
            woken.push((name.to_string(), context_key(chat)));
        }
    } else {
        tx.execute(
            "UPDATE chat_messages SET flags=json_set(flags,'$.hop_capped',json('true')) WHERE id=?1",
            [id],
        )?;
    }
    tx.execute(
        "UPDATE chats SET updated_at=?2 WHERE id=?1",
        params![chat, ts(now)],
    )?;
    let m = message_in(&tx, chat, id)?;
    tx.commit()?;
    sink.emit(CoreEvent::MessagePosted { chat, id });
    for (bot, context) in woken {
        sink.emit(CoreEvent::ContextStateChanged { bot, context });
    }
    Ok(m)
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
    Ok(rows)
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
    let last: i64 = tx.query_row(
        "SELECT COALESCE(MAX(id),0) FROM chat_messages WHERE chat_id=?1",
        [chat],
        |r| r.get(0),
    )?;
    let n = tx.execute(
        "UPDATE chat_members SET read_seq=MAX(read_seq, ?3) WHERE chat_id=?1 AND principal=?2
           AND left_at IS NULL",
        params![chat, who, seq.min(last)],
    )?;
    if n == 0 {
        return Err(Forbidden(format!("{who} is not a member of chat {chat}")).into());
    }
    let now: i64 = tx.query_row(
        "SELECT read_seq FROM chat_members WHERE chat_id=?1 AND principal=?2",
        params![chat, who],
        |r| r.get(0),
    )?;
    tx.commit()?;
    sink.emit(CoreEvent::ReadCursorUpdated {
        chat,
        principal: who.to_string(),
        seq: now,
    });
    Ok(now)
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
        tx.execute(
            "UPDATE chat_messages SET text=?2, flags=json_set(flags,'$.edited_at',?3) WHERE id=?1",
            params![id, t, ts(now)],
        )?;
    }
    if let Some(b) = &e.buttons {
        check_buttons(b)?;
        let set = if b.is_empty() {
            "json_remove(flags,'$.buttons')".to_string()
        } else {
            "json_set(flags,'$.buttons',json(?2))".to_string()
        };
        tx.execute(
            &format!("UPDATE chat_messages SET flags={set} WHERE id=?1"),
            params![id, json!(b).to_string()],
        )?;
    }
    if let Some(r) = &e.react {
        let r = r.trim();
        if r.chars().count() > 8 {
            bail!("react: one emoji");
        }
        let path = format!("$.reactions.\"{who}\"");
        if r.is_empty() {
            tx.execute(
                "UPDATE chat_messages SET flags=json_remove(flags,?2) WHERE id=?1",
                params![id, path],
            )?;
        } else {
            tx.execute(
                "UPDATE chat_messages SET flags=json_set(flags,?2,?3) WHERE id=?1",
                params![id, path, r],
            )?;
        }
    }
    if e.delete {
        tx.execute(
            "UPDATE chat_messages SET text='', attachments='[]',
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
