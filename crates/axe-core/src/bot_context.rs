//! Bot conversation contexts (store doc
//! harvis/docs/decisions/axe-chat-channel.md §4.1-§4.2): one brain, many
//! contexts. A bot's identity, conduct, notes, board and goals are shared
//! (`bots`); each conversation lane (`telegram:<chat_id>`, `background`, and
//! later `axe_chat:<id>`) is a `bot_contexts` row with its own resumed
//! harness session, live-run slot and failure count. Every wake and every run
//! belongs to exactly one context; a bot runs at most
//! `bots.max_concurrent_runs` contexts at once, one run per context.
use anyhow::{bail, Context as _, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

/// The context of wakes no chat started: schedules, subscriptions, service
/// and goal notices, and wakes from outside a run.
pub const BACKGROUND: &str = "background";
/// The prefix of a Telegram chat's context key (`telegram:<chat_id>`).
pub const TELEGRAM_PREFIX: &str = "telegram:";
/// The prefix of an `axe_chat` chat's context key (`axe_chat:<chat>`).
pub const AXE_CHAT_PREFIX: &str = "axe_chat:";
/// Concurrent runs of one bot unless set (`bots.max_concurrent_runs`).
pub const DEFAULT_MAX_CONCURRENT_RUNS: i64 = 3;
/// The range `max_concurrent_runs` may take.
pub const MAX_CONCURRENT_RANGE: (i64, i64) = (1, 16);
/// Other contexts the wake prompt's summary line names at most.
const SUMMARY_CAP: usize = 4;
/// A context idle longer than this is left out of the summary line.
const SUMMARY_IDLE_SECONDS: i64 = 24 * 3600;

/// The table (v40). `live_run_id` is the context's run slot: set by the
/// claim, cleared when the run ends (`bot::finish`, `bot::reconcile`).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS bot_contexts (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 context_key TEXT NOT NULL,
 channel TEXT NOT NULL CHECK (channel IN ('axe_chat','telegram','background')),
 chat_id INTEGER, tg_chat_id INTEGER,
 session_agent TEXT, session_id TEXT, resume_count INTEGER NOT NULL DEFAULT 0,
 token_count INTEGER, live_run_id INTEGER REFERENCES bot_runs(id),
 failures INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, created_at TEXT NOT NULL,
 UNIQUE (bot_id, context_key)
);
";

/// Indexes on the v40 columns of older tables, made after they exist.
const INDEXES: &str = "
CREATE INDEX IF NOT EXISTS bot_wakes_context ON bot_wakes(context_id, run_id, due_at);
CREATE INDEX IF NOT EXISTS bot_runs_context ON bot_runs(context_id, id);
";

/// A context as the API and `axe bot contexts` show it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BotContext {
    pub id: i64,
    pub context_key: String,
    pub channel: String,
    #[serde(default)]
    pub tg_chat_id: Option<i64>,
    #[serde(default)]
    pub session_agent: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub resume_count: i64,
    #[serde(default)]
    pub live_run: Option<i64>,
    #[serde(default)]
    pub failures: i64,
    #[serde(default)]
    pub last_run_at: Option<String>,
    /// Derived: undelivered wakes.
    #[serde(default)]
    pub queued: i64,
    /// Derived: earliest undelivered wake.
    #[serde(default)]
    pub next_wake: Option<String>,
    /// The bot's home context (`bots.home_context`).
    #[serde(default)]
    pub home: bool,
    pub created_at: String,
    /// Derived: its name for people ([`label`]), e.g. `Owner Telegram chat`,
    /// `Background`, `Bot chat with hlab-admin`.
    #[serde(default)]
    pub label: String,
    /// The node (`node:<id>`) of its stored session (v61); none before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub session_node: Option<String>,
    /// Derived: the node of its latest run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_node: Option<String>,
}

/// Context `key` of bot `bot` (its name) named for people: `Background`,
/// `Owner Telegram chat` (a private chat: only the owner may write one,
/// docs/design/bots.md), `Telegram group <id>`, and for an `axe_chat` chat
/// `Bot chat with <bot>` / `Owner chat` from its one other member, else its
/// title, else its members.
pub fn label(conn: &Connection, bot: &str, key: &str) -> Result<String> {
    if key == BACKGROUND {
        return Ok("Background".into());
    }
    if let Some(id) = key.strip_prefix(TELEGRAM_PREFIX) {
        return Ok(match id.parse::<i64>() {
            Ok(n) if n > 0 => "Owner Telegram chat".into(),
            _ => format!("Telegram group {id}"),
        });
    }
    let Some(chat) = key
        .strip_prefix(AXE_CHAT_PREFIX)
        .and_then(|c| c.parse::<i64>().ok())
    else {
        return Ok(key.to_string());
    };
    let me = format!("bot:{bot}");
    let others: Vec<String> = conn
        .prepare(
            "SELECT principal FROM chat_members WHERE chat_id=?1 AND principal<>?2
             AND role<>'observer' ORDER BY joined_at, principal",
        )?
        .query_map(params![chat, me], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let bots: Vec<&str> = others
        .iter()
        .filter_map(|p| p.strip_prefix("bot:"))
        .collect();
    // A chat with one other bot is that bot's chat, the owner in it or not
    // (a pair chat's title is just that bot's name, and the owner is added to
    // bot chats); with only the owner, the owner's; else a group, by title.
    let title: Option<String> = conn
        .query_row("SELECT title FROM chats WHERE id=?1", [chat], |r| r.get(0))
        .optional()?
        .filter(|t: &String| !t.trim().is_empty());
    Ok(match (bots.as_slice(), others.len(), title) {
        ([b], n, _) if n == 1 || (n == 2 && others.iter().any(|o| o == crate::iam::OWNER)) => {
            format!("Bot chat with {b}")
        }
        ([], 1, _) if others[0] == crate::iam::OWNER => "Owner chat".into(),
        (_, _, Some(t)) => t,
        ([], 0, None) => format!("Chat {chat}"),
        (_, _, None) => format!("Group chat with {}", others.join(", ")),
    })
}

/// `key`'s channel and Telegram chat id. Keys are `background`,
/// `telegram:<chat_id>` and `axe_chat:<chat>`.
pub fn parse_key(key: &str) -> Result<(&'static str, Option<i64>)> {
    if key == BACKGROUND {
        return Ok((BACKGROUND, None));
    }
    if let Some(id) = key.strip_prefix(TELEGRAM_PREFIX) {
        let chat: i64 = id
            .parse()
            .with_context(|| format!("context {key:?}: the Telegram chat id must be a number"))?;
        return Ok(("telegram", Some(chat)));
    }
    if let Some(id) = key.strip_prefix(AXE_CHAT_PREFIX) {
        id.parse::<i64>()
            .with_context(|| format!("context {key:?}: the chat id must be a number"))?;
        return Ok((crate::messaging::CHANNEL, None));
    }
    bail!("unknown context {key:?}: use background, telegram:<chat_id> or axe_chat:<chat>")
}

/// The channel of context `key` (`rule::CHANNELS`); `None` for a malformed key.
pub fn channel_of(key: &str) -> Option<&'static str> {
    parse_key(key).ok().map(|(c, _)| c)
}

/// The key of bot `bot`'s context whose undelivered wake is due first, if
/// any: the run its bot-wide views (a held wake) are about.
pub fn next_queued(conn: &Connection, bot: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT c.context_key FROM bot_wakes w JOIN bot_contexts c ON c.id=w.context_id
               JOIN bots b ON b.id=c.bot_id
              WHERE b.name=?1 AND w.run_id IS NULL
              ORDER BY julianday(w.due_at), w.id LIMIT 1",
            [bot],
            |r| r.get(0),
        )
        .optional()?)
}

/// The context of bot `bot` that node `node` asks about without naming it
/// (a node from before `channel=` rules): the one offered to it now, else
/// the one it would claim next.
pub fn asked_by(conn: &Connection, bot: &str, node: &str, now_ms: i64) -> Result<Option<String>> {
    let offered: Option<String> = conn
        .query_row(
            "SELECT c.context_key FROM work_leases l
               JOIN bot_contexts c ON l.work_kind='bot_context' AND l.work_id=CAST(c.id AS TEXT)
               JOIN bots b ON b.id=c.bot_id
              WHERE b.name=?1 AND 'node:' || l.node_id=?2 AND c.live_run_id IS NULL
              ORDER BY l.fence_token LIMIT 1",
            params![bot, node],
            |r| r.get(0),
        )
        .optional()?;
    match offered {
        Some(k) => Ok(Some(k)),
        None => Ok(crate::bot::ready_contexts_ms(conn, bot, now_ms)?
            .into_iter()
            .next()),
    }
}

/// Bot `bot`'s context named by `key`: a key ([`parse_key`]), or
/// `telegram` for its Telegram chat (its home context when that is one, else
/// the Telegram context that ran last).
pub fn resolve(conn: &Connection, bot: i64, key: &str) -> Result<String> {
    let key = key.trim();
    if key != "telegram" {
        parse_key(key)?;
        return Ok(key.to_string());
    }
    let home: Option<String> =
        conn.query_row("SELECT home_context FROM bots WHERE id=?1", [bot], |r| {
            r.get(0)
        })?;
    if let Some(h) = home.filter(|h| h.starts_with(TELEGRAM_PREFIX)) {
        return Ok(h);
    }
    conn.query_row(
        "SELECT context_key FROM bot_contexts WHERE bot_id=?1 AND channel='telegram'
         ORDER BY last_run_at IS NULL, last_run_at DESC, id DESC LIMIT 1",
        [bot],
        |r| r.get(0),
    )
    .optional()?
    .context("the bot has no Telegram chat yet: give telegram:<chat_id>")
}

/// The context key of Telegram chat `chat`.
pub fn telegram_key(chat: i64) -> String {
    format!("{TELEGRAM_PREFIX}{chat}")
}

/// The runtime bot `bot`'s latest saved session lives in on node `node`
/// (`node:<id>`), if its latest session is there: a run there tries it
/// first (`crate::placement`, session first).
pub fn last_session_on(conn: &Connection, bot: i64, node: &str) -> Result<Option<String>> {
    let last: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT session_node, session_agent FROM bot_contexts
              WHERE bot_id=?1 AND session_id IS NOT NULL AND session_agent IS NOT NULL
              ORDER BY last_run_at DESC, id DESC LIMIT 1",
            [bot],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(match last {
        Some((Some(n), a)) if n == node => a,
        _ => None,
    })
}

/// The id of bot `bot`'s context `key`, created on first use.
pub fn ensure(conn: &Connection, bot: i64, key: &str) -> Result<i64> {
    if let Some(id) = find(conn, bot, key)? {
        return Ok(id);
    }
    let (channel, tg) = parse_key(key)?;
    let chat = crate::messaging::chat_of_key(key);
    conn.execute(
        "INSERT INTO bot_contexts (bot_id, context_key, channel, chat_id, tg_chat_id, created_at)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            bot,
            key,
            channel,
            chat,
            tg,
            crate::bot::ts(crate::remote::epoch())
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// The id of bot `bot`'s context `key`, if it exists.
pub fn find(conn: &Connection, bot: i64, key: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT id FROM bot_contexts WHERE bot_id=?1 AND context_key=?2",
            params![bot, key],
            |r| r.get(0),
        )
        .optional()?)
}

/// The key of context `id`.
pub fn key_of(conn: &Connection, id: i64) -> Result<String> {
    Ok(conn.query_row(
        "SELECT context_key FROM bot_contexts WHERE id=?1",
        [id],
        |r| r.get(0),
    )?)
}

/// The context of bot run `run` (its key), `None` for a run from before v40.
pub fn of_run(conn: &Connection, run: i64) -> Result<Option<(i64, String)>> {
    Ok(conn
        .query_row(
            "SELECT c.id, c.context_key FROM bot_runs r JOIN bot_contexts c ON c.id=r.context_id
             WHERE r.id=?1",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Bot `name`'s contexts, the home one first, then by latest run.
pub fn list(conn: &Connection, name: &str) -> Result<Vec<BotContext>> {
    let b = crate::bot::get(conn, name)?;
    let mut rows: Vec<BotContext> = conn
        .prepare(
            "SELECT c.id, c.context_key, c.channel, c.tg_chat_id, c.session_agent, c.session_id,
               c.resume_count, c.live_run_id, c.failures, c.last_run_at, c.created_at,
               (SELECT COUNT(*) FROM bot_wakes w WHERE w.context_id=c.id AND w.run_id IS NULL),
               (SELECT MIN(due_at) FROM bot_wakes w WHERE w.context_id=c.id AND w.run_id IS NULL),
               c.session_node,
               (SELECT 'node:' || r.dispatcher FROM bot_runs r WHERE r.context_id=c.id
                 ORDER BY r.id DESC LIMIT 1)
             FROM bot_contexts c WHERE c.bot_id=?1
             ORDER BY c.last_run_at IS NULL, c.last_run_at DESC, c.id",
        )?
        .query_map([b.id], |r| {
            Ok(BotContext {
                id: r.get(0)?,
                context_key: r.get(1)?,
                channel: r.get(2)?,
                tg_chat_id: r.get(3)?,
                session_agent: r.get(4)?,
                session_id: r.get(5)?,
                resume_count: r.get(6)?,
                live_run: r.get(7)?,
                failures: r.get(8)?,
                last_run_at: r.get(9)?,
                created_at: r.get(10)?,
                queued: r.get(11)?,
                next_wake: r.get(12)?,
                home: false,
                label: String::new(),
                session_node: r.get(13)?,
                last_node: r.get(14)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    for c in &mut rows {
        c.home = b.home_context.as_deref() == Some(c.context_key.as_str());
        c.label = label(conn, &b.name, &c.context_key)?;
    }
    rows.sort_by_key(|c| !c.home);
    Ok(rows)
}

/// The prompt line naming bot `bot`'s other recently active contexts
/// beside `context` (§4.1), e.g. `[other contexts: telegram:42 (running),
/// background (idle 4m)]`; `None` when there are none.
pub fn others_line(conn: &Connection, bot: i64, context: i64, now: i64) -> Result<Option<String>> {
    let rows: Vec<(String, Option<i64>, Option<String>, i64)> = conn
        .prepare(
            "SELECT c.context_key, c.live_run_id, c.last_run_at,
               (SELECT COUNT(*) FROM bot_wakes w WHERE w.context_id=c.id AND w.run_id IS NULL)
             FROM bot_contexts c WHERE c.bot_id=?1 AND c.id<>?2
             ORDER BY c.live_run_id IS NULL, c.last_run_at IS NULL, c.last_run_at DESC, c.id",
        )?
        .query_map(params![bot, context], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let parts: Vec<String> = rows
        .iter()
        .filter_map(|(key, live, last, queued)| {
            let state = if live.is_some() {
                "running".to_string()
            } else {
                let idle = now - last.as_deref().and_then(crate::bot::epoch_of)?;
                if idle > SUMMARY_IDLE_SECONDS && *queued == 0 {
                    return None;
                }
                format!("idle {}", short_age(idle.max(0)))
            };
            let queued = if *queued > 0 {
                format!(", {queued} queued")
            } else {
                String::new()
            };
            Some(format!("{key} ({state}{queued})"))
        })
        .take(SUMMARY_CAP)
        .collect();
    if parts.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!("[other contexts: {}]", parts.join(", "))))
}

fn short_age(s: i64) -> String {
    match s {
        s if s < 60 => format!("{s}s"),
        s if s < 3600 => format!("{}m", s / 60),
        s if s < 86_400 => format!("{}h", s / 3600),
        s => format!("{}d", s / 86_400),
    }
}

fn has_column(tx: &Transaction, table: &str, col: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, col],
        |r| r.get(0),
    )?)
}

/// v40: the context columns and, for each bot, its contexts. A bot's
/// stored session moves into the context of the Telegram chat its owner
/// wrote in last (`telegram:<chat_id>`, its home context), else into
/// `background`, with its resume count; its runs, its queued non-message
/// wakes and its live run (if any) go with it. A message or button wake goes
/// to its chat's context. `bots.session_*` stay as they were, so a database
/// lowered to 39 still resumes the same session. Idempotent: rows that
/// already have a context are skipped, so a database lowered to 39 and used
/// there upgrades again in place.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    add_columns(tx)?;
    backfill(tx)
}

/// The v40 table, columns and indexes, without data. Also run before the
/// v35 table rebuilds (`db::migrate_drop_project`), which copy every column
/// the base schema declares.
pub(crate) fn add_columns(tx: &Transaction) -> Result<()> {
    tx.execute_batch(SCHEMA)?;
    let columns: [(&str, &str, &str); 7] = [
        ("bots", "max_concurrent_runs", "INTEGER NOT NULL DEFAULT 3"),
        ("bots", "notes_rev", "INTEGER NOT NULL DEFAULT 0"),
        ("bots", "home_context", "TEXT"),
        (
            "bot_wakes",
            "context_id",
            "INTEGER REFERENCES bot_contexts(id)",
        ),
        (
            "bot_runs",
            "context_id",
            "INTEGER REFERENCES bot_contexts(id)",
        ),
        ("bot_schedules", "context_key", "TEXT"),
        ("bot_subscriptions", "context_key", "TEXT"),
    ];
    for (table, col, decl) in columns {
        if !has_column(tx, table, col)? {
            tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {decl}"))?;
        }
    }
    tx.execute_batch(INDEXES)?;
    Ok(())
}

/// Every bot's contexts, and a context for each run and wake without one.
fn backfill(tx: &Transaction) -> Result<()> {
    // (bot, session agent, session id, resume count, failures)
    type Stored = (i64, Option<String>, Option<String>, i64, i64);
    let bots: Vec<Stored> = tx
        .prepare(
            "SELECT id, session_agent, session_id, resume_count, failures FROM bots
             WHERE EXISTS (SELECT 1 FROM bot_runs r WHERE r.bot_id=bots.id AND r.context_id IS NULL)
                OR EXISTS (SELECT 1 FROM bot_wakes w WHERE w.bot_id=bots.id AND w.context_id IS NULL)
                OR NOT EXISTS (SELECT 1 FROM bot_contexts c WHERE c.bot_id=bots.id)",
        )?
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (bot, agent, session, resumes, failures) in bots {
        let first = !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_contexts WHERE bot_id=?1)",
            [bot],
            |r| r.get::<_, bool>(0),
        )?;
        let chat: Option<i64> = tx
            .query_row(
                "SELECT chat_id FROM bot_messages WHERE bot_id=?1 AND direction='in'
                 ORDER BY id DESC LIMIT 1",
                [bot],
                |r| r.get(0),
            )
            .optional()?;
        let home = chat.map_or_else(|| BACKGROUND.to_string(), telegram_key);
        let home_id = ensure(tx, bot, &home)?;
        ensure(tx, bot, BACKGROUND)?;
        if first {
            let last: Option<String> = tx.query_row(
                "SELECT MAX(started_at) FROM bot_runs WHERE bot_id=?1",
                [bot],
                |r| r.get(0),
            )?;
            tx.execute(
                "UPDATE bot_contexts SET session_agent=?2, session_id=?3, resume_count=?4,
                   failures=?5, last_run_at=?6 WHERE id=?1",
                params![home_id, agent, session, resumes, failures, last],
            )?;
            if chat.is_some() {
                tx.execute(
                    "UPDATE bots SET home_context=?2 WHERE id=?1 AND home_context IS NULL",
                    params![bot, home],
                )?;
            }
        }
        tx.execute(
            "UPDATE bot_runs SET context_id=?2 WHERE bot_id=?1 AND context_id IS NULL",
            params![bot, home_id],
        )?;
        // The live run (a run the node had not finished): the home slot.
        tx.execute(
            "UPDATE bot_contexts SET live_run_id=(SELECT MAX(id) FROM bot_runs
               WHERE bot_id=?1 AND ended_at IS NULL AND context_id=?2)
             WHERE id=?2 AND live_run_id IS NULL",
            params![bot, home_id],
        )?;
        // Message and button wakes: their chat's context.
        let chats: Vec<i64> = tx
            .prepare(
                "SELECT DISTINCT m.chat_id FROM bot_wakes w JOIN bot_messages m ON m.id=w.message_ref
                 WHERE w.bot_id=?1 AND w.context_id IS NULL",
            )?
            .query_map([bot], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for c in chats {
            let ctx = ensure(tx, bot, &telegram_key(c))?;
            tx.execute(
                "UPDATE bot_wakes SET context_id=?3 WHERE bot_id=?1 AND context_id IS NULL
                   AND message_ref IN (SELECT id FROM bot_messages WHERE chat_id=?2)",
                params![bot, c, ctx],
            )?;
        }
        // Wakes a delivered run took: that run's context; the rest: home.
        tx.execute(
            "UPDATE bot_wakes SET context_id=(SELECT context_id FROM bot_runs r WHERE r.id=run_id)
             WHERE bot_id=?1 AND context_id IS NULL AND run_id IS NOT NULL",
            [bot],
        )?;
        tx.execute(
            "UPDATE bot_wakes SET context_id=?2 WHERE bot_id=?1 AND context_id IS NULL",
            params![bot, home_id],
        )?;
    }
    Ok(())
}

/// v61 (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
/// §4.3, Phase 3): `bot_contexts.session_node`, the node (`node:<id>`) the
/// context's last session ran on, backfilled from the run that saved it;
/// and `bot_wakes.node`, the node a wake asked for (`axe bot wake --node`).
/// Additive: a binary from before v61 ignores both (it rotates sessions by
/// `bot_runs.dispatcher` and runs wakes on any allowed node).
pub fn migrate_session_node(tx: &Transaction) -> Result<()> {
    if !crate::db::has_column(tx, "bot_contexts", "session_node")? {
        tx.execute_batch("ALTER TABLE bot_contexts ADD COLUMN session_node TEXT")?;
        tx.execute(
            "UPDATE bot_contexts SET session_node=(SELECT 'node:' || r.dispatcher
               FROM bot_runs r WHERE r.context_id=bot_contexts.id
                 AND r.session_id=bot_contexts.session_id
               ORDER BY r.id DESC LIMIT 1)
             WHERE session_id IS NOT NULL",
            [],
        )?;
    }
    if !crate::db::has_column(tx, "bot_wakes", "node")? {
        tx.execute_batch("ALTER TABLE bot_wakes ADD COLUMN node TEXT")?;
    }
    Ok(())
}
