//! API-managed bot channels (store doc
//! `harvis/docs/decisions/axe-channels-and-cloud-login.md`, section 3.4):
//! each bot's Telegram connection, its allowlisted chats, its token sealed
//! at rest, owner pairing codes, the instance owner identity, an audit log,
//! and the one-time import of the old `[telegram]` server config.
//!
//! Telegram is the only kind today; the tables are named for channels so a
//! later kind adds rows, not tables. Messages stay in `bot_messages`
//! (`channel.rs`).
//!
//! A token is sealed with AES-256-GCM under a 32-byte server key kept in
//! `<state dir>/channel.key` (0600, made on first use), bound to its
//! channel id. A copied database alone does not expose tokens; losing the
//! key makes every channel's token unreadable until it is replaced. A token
//! is never logged, never returned by an API and never in `channel_events`.
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::bot;
use crate::config;
use crate::db::Actor;

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY,
  bot_id INTEGER NOT NULL REFERENCES bots(id),
  kind TEXT NOT NULL CHECK (kind IN ('telegram')),
  external_id TEXT,
  username TEXT,
  state TEXT NOT NULL CHECK (state IN ('pairing','active','disabled','error')),
  ops INTEGER NOT NULL DEFAULT 0,
  options TEXT NOT NULL DEFAULT '{}',
  last_ok_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (bot_id, kind), UNIQUE (kind, external_id)
);
CREATE TABLE IF NOT EXISTS channel_chats (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL, title TEXT,
  added_at TEXT NOT NULL, PRIMARY KEY (channel_id, chat_id)
);
CREATE TABLE IF NOT EXISTS channel_secrets (
  channel_id INTEGER PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  sealed BLOB NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_pairings (
  code_hash TEXT PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, used_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS owner_identities (
  kind TEXT PRIMARY KEY,
  external_user_id TEXT NOT NULL, display TEXT, verified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_events (
  id INTEGER PRIMARY KEY, channel_id INTEGER, kind TEXT NOT NULL,
  actor TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_events_channel ON channel_events(channel_id);
";

/// The one channel kind today.
pub const TELEGRAM: &str = "telegram";
/// Channel states.
pub const PAIRING: &str = "pairing";
pub const ACTIVE: &str = "active";
pub const DISABLED: &str = "disabled";
pub const ERROR: &str = "error";
/// How long a pairing code is valid.
pub const PAIR_TTL: i64 = 10 * 60;
/// Wrong codes sent to a channel before its open pairing codes are void.
pub const PAIR_ATTEMPTS: i64 = 10;
/// The server key's file name, next to the database.
pub const KEY_FILE: &str = "channel.key";
/// `last_error` when a sealed token cannot be opened (the key file was lost
/// or replaced).
pub const TOKEN_UNREADABLE: &str = "token unreadable (the server key changed?): replace token";
/// `last_error` of an imported bot whose token file was missing.
pub const TOKEN_MISSING: &str = "token missing: replace token";
/// The `/start` reply when someone else pairs.
pub const OTHER_OWNER: &str = "This axe already has an owner.";

/// Per-channel options (`channels.options`). Unknown keys are ignored, so
/// rows written by older servers (with the removed `web_links`: portal links
/// now follow `[server] domain`) still load.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Options {
    /// The thinking status line adds the woken run's current activity.
    #[serde(default)]
    pub thinking_activity: bool,
}

/// A channel as the API shows it: never its token.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Channel {
    pub id: i64,
    pub bot: String,
    pub bot_id: i64,
    pub kind: String,
    pub external_id: Option<String>,
    pub username: Option<String>,
    pub state: String,
    pub ops: bool,
    pub options: Options,
    pub chats: Vec<i64>,
    /// The instance owner's identity of this kind is set.
    pub owner_paired: bool,
    /// The channel holds a sealed token.
    pub has_token: bool,
    pub last_ok_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// The instance owner on one channel kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Identity {
    pub kind: String,
    pub external_user_id: String,
    pub display: Option<String>,
    pub verified_at: String,
}

pub fn now() -> String {
    bot::ts(crate::remote::epoch())
}

pub fn check_kind(kind: &str) -> Result<()> {
    if kind != TELEGRAM {
        bail!("unknown channel kind {kind:?}: only telegram");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The server key and sealed tokens.

/// The server key that seals channel tokens.
pub struct Key([u8; 32]);

/// Sealed token layout version.
const SEAL_V1: u8 = 1;
const NONCE_LEN: usize = 12;

impl Key {
    /// `<state dir>/channel.key` for a database at `db_path`.
    pub fn path_for(db_path: &Path) -> PathBuf {
        db_path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join(KEY_FILE)
    }

    /// The key at `path`; `None` when there is no file.
    pub fn load(path: &Path) -> Result<Option<Key>> {
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
        };
        let raw = B64
            .decode(String::from_utf8_lossy(&bytes).trim())
            .ok()
            .filter(|k| k.len() == 32)
            .with_context(|| format!("{}: not a channel key", path.display()))?;
        let mode = std::fs::metadata(path)?.permissions().mode();
        if mode & 0o077 != 0 {
            bail!(
                "{} is readable by others (mode {:o}); chmod 600 it",
                path.display(),
                mode & 0o777
            );
        }
        let mut k = [0u8; 32];
        k.copy_from_slice(&raw);
        Ok(Some(Key(k)))
    }

    /// The key at `path`, made (0600) when there is none.
    pub fn load_or_create(path: &Path) -> Result<Key> {
        if let Some(k) = Key::load(path)? {
            return Ok(k);
        }
        let mut k = [0u8; 32];
        random(&mut k);
        // Only the file is private: the state dir may belong to someone
        // else (a volume root), so it is created when missing, never chmod'ed.
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            if !dir.exists() {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(dir)
                    .with_context(|| format!("create {}", dir.display()))?;
            }
        }
        crate::sealed::write_private(path, format!("{}\n", B64.encode(k)).as_bytes())?;
        Ok(Key(k))
    }

    fn aad(channel: i64) -> Vec<u8> {
        format!("axe-channel-token|{channel}").into_bytes()
    }

    /// `token` sealed for channel `channel`.
    pub fn seal(&self, channel: i64, token: &str) -> Vec<u8> {
        let cipher = Aes256Gcm::new_from_slice(&self.0).expect("32-byte key");
        let mut nonce = [0u8; NONCE_LEN];
        random(&mut nonce);
        let ct = cipher
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: token.as_bytes(),
                    aad: &Key::aad(channel),
                },
            )
            .expect("AES-GCM encryption cannot fail");
        let mut out = vec![SEAL_V1];
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        out
    }

    /// The token sealed for `channel`; an error when this key did not seal it.
    pub fn open(&self, channel: i64, sealed: &[u8]) -> Result<String> {
        if sealed.len() < 1 + NONCE_LEN + 16 || sealed[0] != SEAL_V1 {
            bail!("{TOKEN_UNREADABLE}");
        }
        let cipher = Aes256Gcm::new_from_slice(&self.0).expect("32-byte key");
        let pt = cipher
            .decrypt(
                &Nonce::from(
                    <[u8; NONCE_LEN]>::try_from(&sealed[1..1 + NONCE_LEN]).expect("length checked"),
                ),
                Payload {
                    msg: &sealed[1 + NONCE_LEN..],
                    aad: &Key::aad(channel),
                },
            )
            .map_err(|_| anyhow::anyhow!("{TOKEN_UNREADABLE}"))?;
        String::from_utf8(pt).map_err(|_| anyhow::anyhow!("{TOKEN_UNREADABLE}"))
    }
}

fn random(buf: &mut [u8]) {
    use rand_core::RngCore;
    rand_core::OsRng.fill_bytes(buf);
}

/// A BotFather token's shape (`<digits>:<35 chars>`), checked before any
/// network call; the message never quotes it.
pub fn check_token(token: &str) -> Result<()> {
    let ok = token.split_once(':').is_some_and(|(id, rest)| {
        !id.is_empty()
            && id.bytes().all(|b| b.is_ascii_digit())
            && !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    });
    if !ok {
        bail!("invalid token: a BotFather token looks like 123456789:AA...");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Rows.

const COLS: &str = "c.id, b.name, c.bot_id, c.kind, c.external_id, c.username, c.state, c.ops,
  c.options, c.last_ok_at, c.last_error, c.created_at, c.updated_at,
  EXISTS(SELECT 1 FROM channel_secrets s WHERE s.channel_id=c.id),
  EXISTS(SELECT 1 FROM owner_identities o WHERE o.kind=c.kind)";

fn from_row(r: &rusqlite::Row) -> rusqlite::Result<Channel> {
    let options: String = r.get(8)?;
    Ok(Channel {
        id: r.get(0)?,
        bot: r.get(1)?,
        bot_id: r.get(2)?,
        kind: r.get(3)?,
        external_id: r.get(4)?,
        username: r.get(5)?,
        state: r.get(6)?,
        ops: r.get(7)?,
        options: serde_json::from_str(&options).unwrap_or_default(),
        last_ok_at: r.get(9)?,
        last_error: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
        has_token: r.get(13)?,
        owner_paired: r.get(14)?,
        chats: Vec::new(),
    })
}

fn with_chats(conn: &Connection, mut c: Channel) -> Result<Channel> {
    c.chats = chats(conn, c.id)?;
    Ok(c)
}

/// Every channel, oldest first.
pub fn list(conn: &Connection) -> Result<Vec<Channel>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLS} FROM channels c JOIN bots b ON b.id=c.bot_id ORDER BY c.id"
    ))?;
    let rows = stmt
        .query_map([], from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter().map(|c| with_chats(conn, c)).collect()
}

/// Channel `id`.
pub fn get(conn: &Connection, id: i64) -> Result<Channel> {
    let c = conn
        .query_row(
            &format!("SELECT {COLS} FROM channels c JOIN bots b ON b.id=c.bot_id WHERE c.id=?1"),
            [id],
            from_row,
        )
        .optional()?
        .with_context(|| format!("channel {id} not found"))?;
    with_chats(conn, c)
}

/// Bot `bot`'s channel of `kind`, if any.
pub fn for_bot(conn: &Connection, bot: &str, kind: &str) -> Result<Option<Channel>> {
    let c = conn
        .query_row(
            &format!(
                "SELECT {COLS} FROM channels c JOIN bots b ON b.id=c.bot_id
                 WHERE b.name=?1 AND c.kind=?2"
            ),
            [bot, kind],
            from_row,
        )
        .optional()?;
    c.map(|c| with_chats(conn, c)).transpose()
}

/// The channel of `kind` bound to external bot id `external_id`, if any.
pub fn by_external(conn: &Connection, kind: &str, external_id: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT id FROM channels WHERE kind=?1 AND external_id=?2",
            [kind, external_id],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn chats(conn: &Connection, id: i64) -> Result<Vec<i64>> {
    let mut stmt =
        conn.prepare("SELECT chat_id FROM channel_chats WHERE channel_id=?1 ORDER BY rowid")?;
    let rows = stmt
        .query_map([id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i64>>>()?;
    Ok(rows)
}

/// A new channel row. `ops` on clears it on every other channel of `kind`.
pub struct NewChannel<'a> {
    pub bot_id: i64,
    pub kind: &'a str,
    pub external_id: Option<String>,
    pub username: Option<String>,
    pub state: &'a str,
    pub ops: bool,
    pub options: Options,
    pub last_error: Option<String>,
}

pub fn insert(conn: &Connection, c: &NewChannel) -> Result<i64> {
    let at = now();
    if c.ops {
        conn.execute("UPDATE channels SET ops=0 WHERE kind=?1", [c.kind])?;
    }
    conn.execute(
        "INSERT INTO channels (bot_id, kind, external_id, username, state, ops, options,
           last_error, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![
            c.bot_id,
            c.kind,
            c.external_id,
            c.username,
            c.state,
            c.ops,
            serde_json::to_string(&c.options)?,
            c.last_error,
            at
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Sets a channel's state; `error` is its `last_error` (cleared otherwise).
pub fn set_state(conn: &Connection, id: i64, state: &str, error: Option<&str>) -> Result<()> {
    conn.execute(
        "UPDATE channels SET state=?2, last_error=?3, updated_at=?4 WHERE id=?1",
        params![id, state, error, now()],
    )?;
    Ok(())
}

/// The channel's token works: its bot id and handle, and when.
pub fn mark_ok(
    conn: &Connection,
    id: i64,
    external_id: &str,
    username: Option<&str>,
) -> Result<()> {
    conn.execute(
        "UPDATE channels SET external_id=?2, username=COALESCE(?3, username), last_ok_at=?4
         WHERE id=?1",
        params![id, external_id, username, now()],
    )?;
    Ok(())
}

pub fn set_ops(conn: &Connection, id: i64, kind: &str, on: bool) -> Result<()> {
    if on {
        conn.execute(
            "UPDATE channels SET ops=0 WHERE kind=?1 AND id!=?2",
            params![kind, id],
        )?;
    }
    conn.execute(
        "UPDATE channels SET ops=?2, updated_at=?3 WHERE id=?1",
        params![id, on, now()],
    )?;
    Ok(())
}

pub fn set_options(conn: &Connection, id: i64, o: &Options) -> Result<()> {
    conn.execute(
        "UPDATE channels SET options=?2, updated_at=?3 WHERE id=?1",
        params![id, serde_json::to_string(o)?, now()],
    )?;
    Ok(())
}

pub fn set_identity_fields(
    conn: &Connection,
    id: i64,
    external_id: Option<&str>,
    username: Option<&str>,
) -> Result<()> {
    conn.execute(
        "UPDATE channels SET external_id=?2, username=?3, updated_at=?4 WHERE id=?1",
        params![id, external_id, username, now()],
    )?;
    Ok(())
}

pub fn set_secret(conn: &Connection, id: i64, sealed: &[u8]) -> Result<()> {
    conn.execute(
        "INSERT INTO channel_secrets (channel_id, sealed, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(channel_id) DO UPDATE SET sealed=excluded.sealed, updated_at=excluded.updated_at",
        params![id, sealed, now()],
    )?;
    Ok(())
}

pub fn secret(conn: &Connection, id: i64) -> Result<Option<Vec<u8>>> {
    Ok(conn
        .query_row(
            "SELECT sealed FROM channel_secrets WHERE channel_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?)
}

/// Adds `chat` to the channel's allowlist; false when it was there.
pub fn add_chat(conn: &Connection, id: i64, chat: i64, title: Option<&str>) -> Result<bool> {
    Ok(conn.execute(
        "INSERT OR IGNORE INTO channel_chats (channel_id, chat_id, title, added_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![id, chat, title, now()],
    )? == 1)
}

/// Empties the channel's chat allowlist.
pub fn clear_chats(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM channel_chats WHERE channel_id=?1", [id])?;
    Ok(())
}

/// When the first `[telegram]` import ran, if one did.
pub fn first_import(conn: &Connection) -> Result<Option<String>> {
    Ok(conn.query_row(
        "SELECT MIN(at) FROM channel_events WHERE kind='import'",
        [],
        |r| r.get(0),
    )?)
}

/// Deletes the channel, its chats, secret and pairings; its events stay.
pub fn delete(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM channel_pairings WHERE channel_id=?1", [id])?;
    conn.execute("DELETE FROM channel_secrets WHERE channel_id=?1", [id])?;
    conn.execute("DELETE FROM channel_chats WHERE channel_id=?1", [id])?;
    conn.execute("DELETE FROM channels WHERE id=?1", [id])?;
    Ok(())
}

/// Records an audit event. `detail` never carries a token.
pub fn event(
    conn: &Connection,
    channel: Option<i64>,
    kind: &str,
    actor: &Actor,
    detail: &Value,
) -> Result<()> {
    conn.execute(
        "INSERT INTO channel_events (channel_id, kind, actor, detail, at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![channel, kind, actor.name, detail.to_string(), now()],
    )?;
    Ok(())
}

/// The channel's audit events, newest first.
pub fn events(conn: &Connection, id: i64, limit: i64) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, actor, detail, at FROM channel_events WHERE channel_id=?1
         ORDER BY id DESC LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![id, limit], |r| {
            let detail: String = r.get(3)?;
            Ok(
                json!({"id": r.get::<_, i64>(0)?, "kind": r.get::<_, String>(1)?,
                "actor": r.get::<_, String>(2)?,
                "detail": serde_json::from_str::<Value>(&detail).unwrap_or(Value::Null),
                "at": r.get::<_, String>(4)?}),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Owner identity.

pub fn owner(conn: &Connection, kind: &str) -> Result<Option<Identity>> {
    Ok(conn
        .query_row(
            "SELECT kind, external_user_id, display, verified_at FROM owner_identities WHERE kind=?1",
            [kind],
            |r| {
                Ok(Identity {
                    kind: r.get(0)?,
                    external_user_id: r.get(1)?,
                    display: r.get(2)?,
                    verified_at: r.get(3)?,
                })
            },
        )
        .optional()?)
}

/// The Telegram owner's numeric user id, if set.
pub fn telegram_owner(conn: &Connection) -> Result<Option<i64>> {
    Ok(owner(conn, TELEGRAM)?.and_then(|o| o.external_user_id.parse().ok()))
}

pub fn identities(conn: &Connection) -> Result<Vec<Identity>> {
    let mut stmt = conn.prepare(
        "SELECT kind, external_user_id, display, verified_at FROM owner_identities ORDER BY kind",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Identity {
                kind: r.get(0)?,
                external_user_id: r.get(1)?,
                display: r.get(2)?,
                verified_at: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn set_owner(conn: &Connection, kind: &str, user: &str, display: Option<&str>) -> Result<()> {
    conn.execute(
        "INSERT INTO owner_identities (kind, external_user_id, display, verified_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(kind) DO UPDATE SET external_user_id=excluded.external_user_id,
           display=excluded.display, verified_at=excluded.verified_at",
        params![kind, user, display, now()],
    )?;
    Ok(())
}

/// Removes the owner identity of `kind`; false when there was none.
pub fn delete_owner(conn: &Connection, kind: &str) -> Result<bool> {
    Ok(conn.execute("DELETE FROM owner_identities WHERE kind=?1", [kind])? == 1)
}

// ---------------------------------------------------------------------------
// Pairing.

fn code_hash(code: &str) -> String {
    Sha256::digest(code.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A new single-use pairing code for channel `id` (128-bit, base64url, 22
/// characters: valid as Telegram's `start` parameter); only its hash is
/// stored. Returns the code and when it expires.
pub fn new_pairing(conn: &Connection, id: i64, at: i64) -> Result<(String, String)> {
    let mut raw = [0u8; 16];
    random(&mut raw);
    let code = B64.encode(raw);
    let expires = bot::ts(at + PAIR_TTL);
    conn.execute(
        "INSERT INTO channel_pairings (code_hash, channel_id, expires_at) VALUES (?1, ?2, ?3)",
        params![code_hash(&code), id, expires],
    )?;
    Ok((code, expires))
}

/// What a `/start <code>` did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "outcome")]
pub enum Paired {
    /// The sender is the owner now (or was), the chat is allowlisted and
    /// the channel is active.
    Paired {
        bot: String,
        owner: i64,
        /// This pairing set the instance owner.
        new_owner: bool,
    },
    /// The instance has another owner: reply [`OTHER_OWNER`].
    OtherOwner,
    /// No valid code: no reply.
    Invalid,
}

/// Redeems `code` sent to channel `id` by Telegram user `from` in its
/// private chat `chat` (the caller checks both are the same, human user).
/// A wrong or expired code counts against the channel's open codes, which
/// are void after [`PAIR_ATTEMPTS`].
pub fn pair(
    conn: &mut Connection,
    id: i64,
    code: &str,
    from: i64,
    display: Option<&str>,
    chat: i64,
    at: i64,
) -> Result<Paired> {
    let tx = conn.transaction()?;
    let now_ts = bot::ts(at);
    let hit: Option<String> = tx
        .query_row(
            "SELECT code_hash FROM channel_pairings
             WHERE code_hash=?1 AND channel_id=?2 AND used_at IS NULL AND expires_at>?3
               AND attempts<?4",
            params![code_hash(code), id, now_ts, PAIR_ATTEMPTS],
            |r| r.get(0),
        )
        .optional()?;
    let actor = Actor::new(&format!("tg:{from}"));
    let Some(hash) = hit else {
        tx.execute(
            "UPDATE channel_pairings SET attempts=attempts+1
             WHERE channel_id=?1 AND used_at IS NULL AND expires_at>?2",
            params![id, now_ts],
        )?;
        let void = tx.execute(
            "UPDATE channel_pairings SET used_at=?2
             WHERE channel_id=?1 AND used_at IS NULL AND attempts>=?3",
            params![id, now_ts, PAIR_ATTEMPTS],
        )?;
        if void > 0 {
            event(
                &tx,
                Some(id),
                "error",
                &actor,
                &json!({"error": "pairing voided after too many wrong codes"}),
            )?;
        }
        tx.commit()?;
        return Ok(Paired::Invalid);
    };
    tx.execute(
        "UPDATE channel_pairings SET used_at=?2 WHERE code_hash=?1",
        params![hash, now_ts],
    )?;
    let current = owner(&tx, TELEGRAM)?;
    if let Some(o) = &current {
        if o.external_user_id != from.to_string() {
            event(
                &tx,
                Some(id),
                "error",
                &actor,
                &json!({"error": "pairing by someone other than the owner", "user": from}),
            )?;
            tx.commit()?;
            return Ok(Paired::OtherOwner);
        }
    } else {
        set_owner(&tx, TELEGRAM, &from.to_string(), display)?;
    }
    add_chat(&tx, id, chat, display)?;
    let state: String =
        tx.query_row("SELECT state FROM channels WHERE id=?1", [id], |r| r.get(0))?;
    if state == PAIRING {
        set_state(&tx, id, ACTIVE, None)?;
    }
    event(
        &tx,
        Some(id),
        "pair",
        &actor,
        &json!({"user": from, "chat": chat, "new_owner": current.is_none()}),
    )?;
    let bot: String = tx.query_row(
        "SELECT b.name FROM channels c JOIN bots b ON b.id=c.bot_id WHERE c.id=?1",
        [id],
        |r| r.get(0),
    )?;
    tx.commit()?;
    Ok(Paired::Paired {
        bot,
        owner: from,
        new_owner: current.is_none(),
    })
}

/// Whether channel `id` has an open pairing code.
pub fn pairing_open(conn: &Connection, id: i64, at: i64) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM channel_pairings
           WHERE channel_id=?1 AND used_at IS NULL AND expires_at>?2)",
        params![id, bot::ts(at)],
        |r| r.get(0),
    )?)
}

// ---------------------------------------------------------------------------
// Import of `[telegram]` (release N).

/// One `[[telegram.bot]]` in an import plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportBot {
    /// Its `name` in the config.
    pub config: String,
    /// The axe bot it stands for now (`bot::bound_name`); `None`: no such bot.
    pub bot: Option<String>,
    pub chats: Vec<i64>,
    pub ops: bool,
    pub options: Options,
    /// The token file could be read and holds a token.
    pub token_readable: bool,
    /// What happens: `import`, `import as error` (no token), `wait for bot`
    /// (imported once the bot exists), `skip: ...`.
    pub action: String,
}

/// What an import would do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportPlan {
    /// The config's `owner_user_id`.
    pub owner: i64,
    /// The owner identity in the database, when one is set.
    pub current_owner: Option<String>,
    pub bots: Vec<ImportBot>,
}

impl ImportPlan {
    /// The bots this import inserts now.
    pub fn importing(&self) -> impl Iterator<Item = &ImportBot> {
        self.bots.iter().filter(|b| b.action.starts_with("import"))
    }

    /// Every configured bot was imported before (or is not importable at
    /// all): `[telegram]` is only a leftover.
    pub fn settled(&self) -> bool {
        self.bots.iter().all(|b| b.action.starts_with("skip"))
    }

    /// The plan as lines for an operator; never a token.
    pub fn render(&self) -> String {
        let mut out = format!(
            "owner: telegram user {} (database: {})\n",
            self.owner,
            self.current_owner
                .as_deref()
                .unwrap_or("none, set by this import")
        );
        if self.bots.is_empty() {
            out.push_str("no [[telegram.bot]] entries\n");
        }
        for b in &self.bots {
            out.push_str(&format!(
                "bot {}{}: {}; chats {:?}; ops {}; thinking_activity {}; token readable {}\n",
                b.config,
                match &b.bot {
                    Some(n) if n != &b.config => format!(" (axe bot {n})"),
                    Some(_) => String::new(),
                    None => " (no such axe bot)".into(),
                },
                b.action,
                b.chats,
                if b.ops { "yes" } else { "no" },
                if b.options.thinking_activity {
                    "on"
                } else {
                    "off"
                },
                if b.token_readable { "yes" } else { "no" },
            ));
        }
        out
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

/// Whether `[[telegram.bot]] name` was imported before (its `import` event).
fn imported(conn: &Connection, config_name: &str) -> Result<bool> {
    if !table_exists(conn, "channel_events")? {
        return Ok(false);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM channel_events
           WHERE kind='import' AND json_extract(detail,'$.config')=?1)",
        [config_name],
        |r| r.get(0),
    )?)
}

/// What importing `cfg` into the database would do. Read only: works on a
/// database of an older schema (no channel tables yet) and reads each token
/// file only to say whether it holds a token.
pub fn import_plan(conn: &Connection, cfg: &config::Telegram) -> Result<ImportPlan> {
    let tables = table_exists(conn, "channels")?;
    let current_owner = if tables {
        owner(conn, TELEGRAM)?.map(|o| o.external_user_id)
    } else {
        None
    };
    let ops_name = cfg
        .ops_bot
        .clone()
        .or_else(|| cfg.bots.first().map(|b| b.name.clone()));
    let options = Options {
        thinking_activity: cfg.thinking_activity,
    };
    let mut bots = Vec::new();
    for b in &cfg.bots {
        let bound = bot::bound_name(conn, &b.name)?;
        let token_readable = matches!(
            config::read_token(&config::expand_tilde(&b.token_file)),
            Ok(Some(_))
        );
        let existing = match (&bound, tables) {
            (Some(name), true) => for_bot(conn, name, TELEGRAM)?.is_some(),
            _ => false,
        };
        let action = if imported(conn, &b.name)? {
            "skip: imported before".to_string()
        } else if bound.is_none() {
            "wait for bot: imported when the axe bot is created".to_string()
        } else if existing {
            "skip: the bot already has a Telegram channel".to_string()
        } else if token_readable {
            "import".to_string()
        } else {
            format!("import as error ({TOKEN_MISSING})")
        };
        bots.push(ImportBot {
            config: b.name.clone(),
            bot: bound,
            chats: b.chats.clone(),
            ops: ops_name.as_deref() == Some(b.name.as_str()),
            options: options.clone(),
            token_readable,
            action,
        });
    }
    Ok(ImportPlan {
        owner: cfg.owner_user_id,
        current_owner,
        bots,
    })
}

/// Imports `cfg` in one transaction: the owner identity (when none is set),
/// then each `[[telegram.bot]]` not imported before whose axe bot exists,
/// as an `active` channel with its chats, ops flag and options and its
/// token sealed under `key` (`error` when its token file is missing). Each
/// imported bot gets an `import` event, which also keeps it from being
/// imported again. Returns the plan it carried out.
pub fn import(
    conn: &mut Connection,
    key: &Key,
    cfg: &config::Telegram,
    actor: &Actor,
) -> Result<ImportPlan> {
    let plan = import_plan(conn, cfg)?;
    if plan.importing().next().is_none() {
        return Ok(plan);
    }
    let tx = conn.transaction()?;
    let owner_set = owner(&tx, TELEGRAM)?.is_none();
    if owner_set {
        set_owner(
            &tx,
            TELEGRAM,
            &cfg.owner_user_id.to_string(),
            Some("imported from [telegram]"),
        )?;
    }
    for b in plan.importing() {
        let name = b.bot.as_deref().expect("importing bots exist");
        let bot_id: i64 =
            tx.query_row("SELECT id FROM bots WHERE name=?1", [name], |r| r.get(0))?;
        let token = config::read_token(&config::expand_tilde(
            &cfg.bots
                .iter()
                .find(|c| c.name == b.config)
                .expect("planned from cfg")
                .token_file,
        ))
        .ok()
        .flatten();
        let id = insert(
            &tx,
            &NewChannel {
                bot_id,
                kind: TELEGRAM,
                external_id: None,
                username: None,
                state: if token.is_some() { ACTIVE } else { ERROR },
                ops: b.ops,
                options: b.options.clone(),
                last_error: token.is_none().then(|| TOKEN_MISSING.to_string()),
            },
        )?;
        if let Some(t) = &token {
            set_secret(&tx, id, &key.seal(id, t))?;
        }
        for chat in &b.chats {
            add_chat(&tx, id, *chat, None)?;
        }
        event(
            &tx,
            Some(id),
            "import",
            actor,
            &json!({"config": b.config, "bot": name, "chats": b.chats, "ops": b.ops,
                "options": b.options, "token": token.is_some(), "owner_set": owner_set}),
        )?;
    }
    tx.commit()?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_tokens_open_only_with_their_key_and_channel() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(KEY_FILE);
        let k = Key::load_or_create(&path).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let sealed = k.seal(7, "123:abc");
        assert!(!String::from_utf8_lossy(&sealed).contains("123:abc"));
        assert_eq!(k.open(7, &sealed).unwrap(), "123:abc");
        assert!(k.open(8, &sealed).is_err(), "bound to its channel");
        let again = Key::load_or_create(&path).unwrap();
        assert_eq!(again.open(7, &sealed).unwrap(), "123:abc");
        std::fs::remove_file(&path).unwrap();
        let other = Key::load_or_create(&path).unwrap();
        let e = other.open(7, &sealed).unwrap_err().to_string();
        assert!(e.contains("replace token"), "{e}");
    }

    #[test]
    fn the_key_leaves_an_existing_state_dir_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("data");
        std::fs::create_dir(&state).unwrap();
        std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o777)).unwrap();
        Key::load_or_create(&state.join(KEY_FILE)).unwrap();
        let mode = std::fs::metadata(&state).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o777,
            "a volume root's mode is not the key's business"
        );
        let key = std::fs::metadata(state.join(KEY_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(key, 0o600);
        // A missing state dir is made, private.
        let fresh = dir.path().join("new/state");
        Key::load_or_create(&fresh.join(KEY_FILE)).unwrap();
        assert!(fresh.join(KEY_FILE).exists());
    }

    #[test]
    fn token_shape() {
        assert!(check_token("123456:AAH-x_y").is_ok());
        for bad in ["", "abc", "123:", ":abc", "12a:abc", "123:a b", "123:a/b"] {
            assert!(check_token(bad).is_err(), "{bad}");
        }
    }
}
