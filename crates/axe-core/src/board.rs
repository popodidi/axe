//! The board: one core primitive per bot, always on, that lists what the
//! owner should see about the bot (design: `docs/design/bots.md`, "Board").
//! The bot keeps it: its lines are rows of one small table (`board_items`),
//! written only through typed verbs ([`add`], [`edit`], [`set_state`],
//! [`park`]). The server stores and renders them; it derives no line from
//! tasks or cards and reads nothing from what a line links to except the
//! name a goal URL needs ([`link_of`]). A line's `ref` becomes its link at
//! render time; its text, state and section are the bot's.
//!
//! Sections, in this fixed order ([`board`]):
//!
//! - **Decide**: items in the `Decide` section, what the bot asks the owner
//!   to decide (an escalation it owns, a card).
//! - **Review**: parked decisions, items in the `Review` section ([`park`]).
//! - **Goals**: the bot's active goals, one line each.
//! - The bot's named item sections (up to [`MAX_SECTIONS`]), then **Items**.
//! - **Done today**: items ticked since `done_since` (the view's choice).
//!
//! Views are thin adapters: the web shows the board as a tab on the bot
//! page, and a channel renders it (Telegram: one pinned message per chat,
//! `tg_board.rs`). A view's per-chat settings are rows of `board_views`
//! ([`set_view`]); the pinned message itself is channel state.
//!
//! An escalated task with no card since its escalation wakes one bot to post
//! a card and add its Decide line ([`card_needs`], [`card_wake_note`]): its
//! owner bot, else each bot following it (a subscription to one of its
//! labels, to all, or a watch). A watch on the task that wakes on
//! `escalated` routes it to the watch's context, at that context's pending
//! subscription batch, so the escalation reaches the bot once
//! ([`crate::subscription::watch_route`]). [`convert`] turned what the server once derived into stored
//! lines, once per bot.
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::bot::{self, epoch_of};
use crate::channel::{bot_id, get_message};
use crate::db::Actor;
use crate::goal_board::{self, GoalLine};

/// The board tables (schema v26, `db::open`). `board_views.keyboard` is
/// unused: the pin's buttons were removed (kept to avoid a schema change).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS board_items (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 text TEXT NOT NULL DEFAULT '', ref TEXT, section TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','dropped')),
 source TEXT, pos INTEGER, until TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS board_items_bot ON board_items (bot_id, state);
CREATE TABLE IF NOT EXISTS board_views (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id), channel TEXT NOT NULL,
 chat_id INTEGER NOT NULL, thread_id INTEGER NOT NULL DEFAULT 0,
 pin INTEGER NOT NULL DEFAULT 1, keyboard INTEGER NOT NULL DEFAULT 1, repost TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE (bot_id, channel, chat_id, thread_id)
);
";

/// v26: the board tables, and a Telegram view (pin on) for each bot's old
/// inbox chat (the chat of its message with `flags.board`). The old pins
/// (`flags.card_pin`, `flags.goal_pin`, the overview) are unpinned by the
/// gateway's first pass ([`legacy_pins`]). Idempotent.
pub(crate) fn migrate(tx: &rusqlite::Transaction) -> Result<()> {
    tx.execute_batch(SCHEMA)?;
    let now = bot::ts(crate::remote::epoch());
    tx.execute(
        "INSERT OR IGNORE INTO board_views (bot_id, channel, chat_id, thread_id, repost, created_at, updated_at)
         SELECT m.bot_id, 'telegram', m.chat_id, COALESCE(m.thread_id, 0), ?1, ?2, ?2
         FROM bot_messages m WHERE json_extract(m.flags,'$.board')=1
           AND m.id = (SELECT MAX(id) FROM bot_messages x WHERE x.bot_id=m.bot_id
                       AND json_extract(x.flags,'$.board')=1)",
        params![DEFAULT_REPOST, now],
    )?;
    Ok(())
}

/// Telegram's text limit (UTF-16 units).
pub const TEXT_LIMIT: usize = 4096;
/// Room kept for the "+N more" line and the footer.
pub const FOOTER_ROOM: usize = 120;
const TITLE_CAP: usize = 60;
pub const EMPTY: &str = "Nothing on the board.";
/// Open items per bot.
pub const MAX_OPEN: usize = 50;
/// Characters of an item's text.
pub const ITEM_CAP: usize = 200;
/// Named item sections per bot, besides Items, Decide and Review.
pub const MAX_SECTIONS: usize = 3;
/// Characters of a section name.
pub const SECTION_CAP: usize = 24;
/// The section of what the bot asks the owner to decide.
pub const DECIDE: &str = "Decide";
/// The section of parked decisions.
pub const REVIEW: &str = "Review";
/// The default repost cadence of a new view: workdays at 10:00 in the
/// bot's timezone ([`timezone`]).
pub const DEFAULT_REPOST: &str = "0 10 * * 1-5";
/// Channels a view can be on.
pub const CHANNELS: [&str; 1] = ["telegram"];

/// One item the bot keeps on its board.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BoardItem"))]
pub struct Item {
    pub id: i64,
    /// Its own words.
    pub text: String,
    /// `task:N`, `goal:N`, `card:N` (a local message id), `doc:<path>`,
    /// `blob:<sha256>` or an `http(s)://` URL.
    #[serde(rename = "ref")]
    #[cfg_attr(feature = "ts", ts(rename = "ref"))]
    pub reference: Option<String>,
    /// Empty: Items; `Decide`, `Review` (a parked decision) or a named
    /// section.
    pub section: String,
    /// What a parked decision came from: `card:N` or `task:N` ([`park`]).
    pub source: Option<String>,
    /// `open`, `done` or `dropped`.
    pub state: String,
    pub pos: Option<i64>,
    /// Shown as overdue after this time (RFC3339); never removed by it.
    pub until: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub closed_at: Option<String>,
}

/// One line of the board, as every view renders it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BoardLine"))]
pub struct BoardLine {
    /// `goal` or `item`.
    pub kind: String,
    /// Goal id or item id.
    pub id: i64,
    /// What the line says (plain text).
    pub text: String,
    /// The item behind the line.
    pub item: Option<i64>,
    /// The task an item's ref names.
    pub task: Option<i64>,
    /// The item's ref, as written.
    #[serde(rename = "ref")]
    #[cfg_attr(feature = "ts", ts(rename = "ref"))]
    pub reference: Option<String>,
    /// Where the line links to, signed or built at render time.
    pub link: Option<String>,
    /// What the link is: `task #12`, `goal`, `doc`, `file`, `link`.
    pub link_label: Option<String>,
    /// When it started (epoch seconds).
    pub since: i64,
    /// `open` or `done`.
    pub state: String,
    /// Past its `until`.
    pub overdue: bool,
    /// A goal's status and budget, one line.
    pub detail: Option<String>,
    /// A goal line's status and weekly budgets as numbers, for views that
    /// draw them (the web board's meters); `detail` is the text form.
    pub goal: Option<LineGoal>,
}

/// A goal line's status, weekly budgets (the last 7 days) and next task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BoardGoal"))]
pub struct LineGoal {
    /// `on track`, `at risk` or `off track`, else the goal's state.
    pub status: String,
    pub cost_spent: f64,
    /// The weekly cost limit (USD); none without one.
    pub cost_week: Option<f64>,
    pub attention_spent: i64,
    /// The weekly attention limit; none without one.
    pub attention_week: Option<i64>,
    /// The open linked task to work next.
    pub next_task: Option<i64>,
    pub next_title: Option<String>,
    /// Escalated linked tasks.
    pub needs_you: usize,
}

/// One section of the board.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BoardSection"))]
pub struct Section {
    /// `decide`, `review`, `goals`, `items` (Items and named item sections)
    /// or `done`.
    pub key: String,
    pub title: String,
    pub lines: Vec<BoardLine>,
}

/// A bot's board: its non-empty sections in order, and its views.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Board {
    pub bot: String,
    pub sections: Vec<Section>,
    /// Decide lines.
    pub decide: usize,
    /// Open items.
    pub open_items: usize,
    /// Done today counts from this time (epoch seconds).
    pub done_since: i64,
    pub views: Vec<View>,
}

/// Where a board is shown in a channel, with its settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "BoardView"))]
pub struct View {
    pub id: i64,
    pub channel: String,
    pub chat_id: i64,
    /// 0: the chat itself, not a topic.
    pub thread_id: i64,
    /// The board is pinned in this chat; off, it does not appear there.
    pub pin: bool,
    /// When a changed board is posted again as a new pin (cron, in the bot's
    /// timezone); `None` edits in place only.
    pub repost: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// A new item ([`add`]).
#[derive(Debug, Default, Clone, Deserialize)]
pub struct NewItem {
    #[serde(default)]
    pub text: String,
    #[serde(default, rename = "ref")]
    pub reference: Option<String>,
    #[serde(default)]
    pub section: Option<String>,
    #[serde(default)]
    pub until: Option<String>,
}

/// An item change ([`edit`]); absent fields stay, an empty string clears
/// `ref`, `section` or `until`.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct ItemEdit {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default, rename = "ref")]
    pub reference: Option<String>,
    #[serde(default)]
    pub section: Option<String>,
    #[serde(default)]
    pub until: Option<String>,
    #[serde(default)]
    pub pos: Option<i64>,
}

/// What to park for review ([`park`]): an item (a Decide line), a card, a
/// task, or text alone, with an optional doc ref.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Park {
    #[serde(default)]
    pub item: Option<i64>,
    #[serde(default)]
    pub card: Option<i64>,
    #[serde(default)]
    pub task: Option<i64>,
    #[serde(default)]
    pub text: String,
    #[serde(default, rename = "ref")]
    pub reference: Option<String>,
}

/// A view change ([`set_view`]); absent fields stay. `repost` `off` turns
/// reposts off.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct ViewEdit {
    #[serde(default)]
    pub pin: Option<bool>,
    #[serde(default)]
    pub repost: Option<String>,
}

/// Builds the links of a board.
pub struct Links<'a> {
    /// The portal's base URL (`hosts::Links::portal`), `None` with no
    /// `[server] domain`.
    pub web: Option<&'a str>,
    /// A fresh signed link to a blob, when the server has a blob store.
    pub blob: &'a dyn Fn(&str) -> Option<String>,
}

/// An escalated task without a card since its escalation.
#[derive(Debug, Clone, PartialEq)]
pub struct CardNeed {
    pub task: i64,
    pub title: String,
    /// When it was escalated (epoch seconds).
    pub since: i64,
    /// The context of the bot's watch on the task (none: `background`).
    pub context: Option<String>,
    /// When to wake (epoch seconds): the pending subscription batch of
    /// `context`, so one run takes both; none: now.
    pub due: Option<i64>,
}

/// Whether bot `bot` follows an escalated task: it subscribes to all, to
/// one of the task's labels, or watches it.
fn follows(conn: &Connection, bot: i64, task: &Escalated) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM subscriptions WHERE bot_id=?1 AND (target_kind='all'
           OR (target_kind='task' AND target_id=?2)
           OR (target_kind='label' AND target_id IN (SELECT value FROM json_each(?3)))))",
        params![
            bot,
            task.id.to_string(),
            serde_json::json!(task.labels).to_string()
        ],
        |r| r.get(0),
    )?)
}

/// An escalated task.
struct Escalated {
    id: i64,
    labels: Vec<String>,
    title: String,
    /// When it was escalated (epoch seconds).
    since: i64,
    owner: Option<String>,
}

/// Every escalated task, by id.
fn escalated_tasks(conn: &Connection) -> Result<Vec<Escalated>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.title, t.updated_at,
                (SELECT MAX(e.at) FROM events e WHERE e.task_id=t.id
                   AND e.kind='state' AND e.to_value='escalated'),
                t.owner, t.labels
         FROM tasks t WHERE t.state='escalated' ORDER BY t.id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, title, updated, escalated, owner, labels) = row?;
        let since = escalated
            .as_deref()
            .and_then(epoch_of)
            .or_else(|| epoch_of(&updated))
            .unwrap_or(0);
        out.push(Escalated {
            id,
            labels: crate::subscription::label_list(labels.as_deref()),
            title,
            since,
            owner,
        });
    }
    Ok(out)
}

/// The one bot woken to post the card of an escalated task: its owner bot
/// (`owner` is `bot:<name>`, renames followed). `None`: it has none, and every
/// bot following the task ([`follows`]) gets it; with no such bot, the task
/// waits for the owner directly.
fn card_bot(conn: &Connection, owner: Option<&str>) -> Result<Option<i64>> {
    if let Some(name) = owner.and_then(|o| o.strip_prefix("bot:")) {
        if let Some(name) = bot::bound_name(conn, name)? {
            return Ok(Some(bot_id(conn, &name)?));
        }
    }
    Ok(None)
}

/// SQL condition on `bot_messages` for an open card.
const OPEN_CARD: &str = "direction='out' AND kind='text'
    AND json_type(flags,'$.buttons')='array' AND json_array_length(flags,'$.buttons')>0
    AND json_type(flags,'$.answered') IS NULL
    AND json_type(flags,'$.deleted') IS NULL
    AND json_type(flags,'$.board_view') IS NULL
    AND json_type(flags,'$.retro') IS NULL";

/// The bot's open cards for an owner-message wake, oldest first
/// (`bot::render_prompt`, `bot::hook_output`).
pub fn open_card_list(conn: &Connection, bot: i64) -> Result<Vec<bot::OpenCard>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT id, text, flags, at FROM bot_messages WHERE bot_id=?1 AND {OPEN_CARD} ORDER BY id"
    ))?;
    let rows = stmt.query_map([bot], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, text, flags, at) = row?;
        let flags: serde_json::Value = serde_json::from_str(&flags).unwrap_or_default();
        out.push(bot::OpenCard {
            id,
            text: short(&first_line(&text, &flags)),
            at,
        });
    }
    Ok(out)
}

/// The first non-empty line of a message's text, plain.
pub(crate) fn first_line(text: &str, flags: &serde_json::Value) -> String {
    let plain = if flags["html"] == true {
        strip_html(text)
    } else {
        text.to_string()
    };
    plain
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

/// What bot row `bot`'s Telegram board pass reads, so its loop wakes only
/// for these (`topic.rs`): its own messages, items, views and wakes; tasks
/// (escalation cards, Decide lines, task refs); goals (pinned goal lines);
/// and the node's runtimes (runtime cards). Not run activity, node
/// heartbeats or other bots' writes. Goal spend and "done today" drift with
/// time and activity; the loop's resync covers them.
pub fn topics(bot: i64) -> crate::topic::Topics {
    use crate::topic::Topic;
    crate::topic::Topics::of([Topic::Bot(bot), Topic::Tasks, Topic::Goals, Topic::Runtimes])
}

/// Escalated tasks whose card bot ([`card_bot`]) is bot `name`, with no card
/// sent for them by any bot since their escalation (open or already closed),
/// oldest first.
pub fn card_needs(conn: &Connection, name: &str) -> Result<Vec<CardNeed>> {
    let b = bot_id(conn, name)?;
    let mut out = Vec::new();
    // Every bot's board pass asks after the same change: read once.
    static ESCALATED: crate::db::Shared<Vec<Escalated>> = crate::db::Shared::new();
    for e in ESCALATED.get(conn, 0, escalated_tasks)?.iter() {
        let mine = match card_bot(conn, e.owner.as_deref())? {
            Some(id) => id == b,
            None => follows(conn, b, e)?,
        };
        if !mine {
            continue;
        }
        let (task, title, since) = (e.id, e.title.clone(), e.since);
        let sent: Vec<String> = conn
            .prepare(
                "SELECT at FROM bot_messages WHERE direction='out'
                   AND json_extract(flags,'$.task')=?1",
            )?
            .query_map([task], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if sent
            .iter()
            .any(|at| epoch_of(at).is_some_and(|t| t >= since))
        {
            continue;
        }
        let (context, due) = match crate::subscription::watch_route(conn, b, task)? {
            Some((c, due)) => (Some(c), due),
            None => (None, None),
        };
        out.push(CardNeed {
            task,
            title,
            since,
            context,
            due,
        });
    }
    Ok(out)
}

/// The note of the wake asking the bot to post the card of escalated task
/// `n` and add its Decide line.
pub fn card_wake_note(n: &CardNeed) -> String {
    format!(
        "Task #{} ({}) is escalated and has no card. Post one with its real options: \
         axe bot tg send --task {} --buttons \"<label>=<data>;...\" \"<short blocked/resolver text>\", \
         and add its Decide line: axe bot board add '<one sentence>' --ref task:{} --section Decide. \
         Remove the line when the owner answers.",
        n.task, n.title, n.task, n.task
    )
}

const ITEM_COLS: &str =
    "id, text, ref, section, source, state, pos, until, created_at, updated_at, closed_at";

fn item_row(r: &rusqlite::Row) -> rusqlite::Result<Item> {
    Ok(Item {
        id: r.get(0)?,
        text: r.get(1)?,
        reference: r.get(2)?,
        section: r.get(3)?,
        source: r.get(4)?,
        state: r.get(5)?,
        pos: r.get(6)?,
        until: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        closed_at: r.get(10)?,
    })
}

/// Bot `bot`'s items: the open ones, and those closed at or after `since`
/// (epoch seconds; `None`: none closed). Ordered by `pos`, then age.
fn items_of(conn: &Connection, bot: i64, since: Option<i64>) -> Result<Vec<Item>> {
    let since = since.map(bot::ts);
    Ok(conn
        .prepare(&format!(
            "SELECT {ITEM_COLS} FROM board_items WHERE bot_id=?1
               AND (state='open' OR (?2 IS NOT NULL AND closed_at>=?2))
             ORDER BY pos IS NULL, pos, id"
        ))?
        .query_map(params![bot, since], item_row)?
        .collect::<rusqlite::Result<_>>()?)
}

/// Bot `name`'s open items, for `board show` and the API.
pub fn items(conn: &Connection, name: &str) -> Result<Vec<Item>> {
    items_of(conn, bot_id(conn, name)?, None)
}

fn get_item(conn: &Connection, bot: i64, name: &str, id: i64) -> Result<Item> {
    conn.query_row(
        &format!("SELECT {ITEM_COLS} FROM board_items WHERE id=?1 AND bot_id=?2"),
        params![id, bot],
        item_row,
    )
    .optional()?
    .with_context(|| format!("board item {id} not found for bot {name}"))
}

fn open_count(conn: &Connection, bot: i64) -> Result<usize> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM board_items WHERE bot_id=?1 AND state='open'",
        [bot],
        |r| r.get(0),
    )?;
    Ok(n as usize)
}

/// A ref, checked and in its stored form: `task:N`, `goal:N` (a goal name
/// becomes its id), `card:N` (one of bot `name`'s own messages), `doc:<path>`,
/// `blob:<sha256>` or an `http(s)://` URL.
fn check_ref(conn: &Connection, name: &str, r: &str) -> Result<String> {
    let r = r.trim();
    let (kind, rest) = r.split_once(':').unwrap_or((r, ""));
    let rest = rest.trim();
    let id = || -> Result<i64> {
        rest.trim_start_matches('#')
            .parse()
            .with_context(|| format!("ref {r:?}: expected {kind}:<id>"))
    };
    Ok(match kind {
        "task" => {
            let n = id()?;
            crate::db::get_task(conn, n)?;
            format!("task:{n}")
        }
        "goal" => {
            let n = match rest.parse::<i64>() {
                Ok(n) => {
                    crate::goal::name_of(conn, n)?.with_context(|| format!("goal {n} not found"))?;
                    n
                }
                Err(_) => crate::goal::get(conn, rest)?.id,
            };
            format!("goal:{n}")
        }
        "card" => {
            let n = id()?;
            let m = get_message(conn, name, n)?;
            if m.direction != "out" {
                bail!("ref {r:?}: message {n} is not one of the bot's own");
            }
            format!("card:{n}")
        }
        "doc" if !rest.is_empty() => format!("doc:{rest}"),
        "blob" => {
            crate::blob::check_sha(rest)?;
            format!("blob:{rest}")
        }
        "http" | "https" if rest.starts_with("//") && r.len() <= 1000 => r.to_string(),
        _ => bail!(
            "ref {r:?}: expected task:N, goal:N, card:N, doc:<path>, blob:<sha256> or an http(s) URL"
        ),
    })
}

fn check_text(text: &str) -> Result<String> {
    let t = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        bail!("an item needs text: one sentence, and link the detail with --ref");
    }
    let n = t.chars().count();
    if n > ITEM_CAP {
        bail!("item text is {n} characters (max {ITEM_CAP}): shorten it, and link the detail with --ref");
    }
    Ok(t)
}

/// A section name in its stored form: empty (or `Items`) is Items, any
/// case of `decide` or `review` is [`DECIDE`] or [`REVIEW`].
fn check_section(s: &str) -> Result<String> {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() || s.eq_ignore_ascii_case("items") {
        return Ok(String::new());
    }
    for fixed in [DECIDE, REVIEW] {
        if s.eq_ignore_ascii_case(fixed) {
            return Ok(fixed.into());
        }
    }
    if s.chars().count() > SECTION_CAP {
        bail!("section name {s:?} is over {SECTION_CAP} characters");
    }
    Ok(s)
}

/// A new named section must leave at most [`MAX_SECTIONS`] in use.
fn check_new_section(conn: &Connection, bot: i64, section: &str) -> Result<()> {
    if section.is_empty() || section == DECIDE || section == REVIEW {
        return Ok(());
    }
    let used: Vec<String> = conn
        .prepare(
            "SELECT DISTINCT section FROM board_items WHERE bot_id=?1 AND state='open'
               AND section NOT IN ('', 'Decide', 'Review')",
        )?
        .query_map([bot], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if !used.iter().any(|u| u == section) && used.len() >= MAX_SECTIONS {
        bail!(
            "the board has {MAX_SECTIONS} named sections already ({}): use one of them or Items",
            used.join(", ")
        );
    }
    Ok(())
}

/// `until` as RFC3339: a time, a date (end of that day, UTC) or a
/// duration from now (`3d`).
fn check_until(s: &str, now: i64) -> Result<Option<String>> {
    let s = s.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if let Some(t) = epoch_of(s) {
        return Ok(Some(bot::ts(t)));
    }
    if let Some(t) = epoch_of(&format!("{s}T23:59:59Z")) {
        return Ok(Some(bot::ts(t)));
    }
    let d = bot::parse_duration(s)
        .with_context(|| format!("--until {s:?}: expected a time, a date or a duration"))?;
    Ok(Some(bot::ts(now + d)))
}

fn item_event(
    conn: &Connection,
    bot: i64,
    actor: &Actor,
    action: &str,
    item: &Item,
    why: &str,
) -> Result<()> {
    let mut body = serde_json::json!({"action": action, "item": item.id, "text": item.text,
        "ref": item.reference, "section": item.section, "state": item.state});
    if !why.is_empty() {
        body["why"] = why.into();
    }
    bot::event(conn, bot, actor, "board", &body.to_string())
}

/// Adds an item to bot `name`'s board. At most [`MAX_OPEN`] are open; an
/// open item with the same ref in the same section is refused (edit it).
pub fn add(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    n: &NewItem,
    now: i64,
) -> Result<Item> {
    let b = bot_id(conn, name)?;
    let reference = n
        .reference
        .as_deref()
        .filter(|r| !r.trim().is_empty())
        .map(|r| check_ref(conn, name, r))
        .transpose()?;
    let text = check_text(&n.text)?;
    let section = check_section(n.section.as_deref().unwrap_or(""))?;
    let until = check_until(n.until.as_deref().unwrap_or(""), now)?;
    insert(
        conn, actor, name, b, text, reference, section, None, until, now, "add",
    )
}

#[allow(clippy::too_many_arguments)]
fn insert(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    b: i64,
    text: String,
    reference: Option<String>,
    section: String,
    source: Option<String>,
    until: Option<String>,
    now: i64,
    action: &str,
) -> Result<Item> {
    let tx = conn.transaction()?;
    if open_count(&tx, b)? >= MAX_OPEN {
        bail!("bot {name} has {MAX_OPEN} open board items (the most): drop or merge some first (axe bot board rm ID)");
    }
    check_new_section(&tx, b, &section)?;
    for (col, v) in [("ref", &reference), ("source", &source)] {
        if let Some(r) = v {
            let dup: Option<i64> = tx
                .query_row(
                    &format!(
                        "SELECT id FROM board_items WHERE bot_id=?1 AND state='open' AND section=?2 AND {col}=?3"
                    ),
                    params![b, section, r],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(d) = dup {
                bail!("item {d} already refers to {r}: edit it (axe bot board set {d})");
            }
        }
    }
    let at = bot::ts(now);
    tx.execute(
        "INSERT INTO board_items (bot_id, text, ref, section, source, until, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
        params![b, text, reference, section, source, until, at],
    )?;
    let item = get_item(&tx, b, name, tx.last_insert_rowid())?;
    item_event(&tx, b, actor, action, &item, "")?;
    tx.commit()?;
    Ok(item)
}

/// Changes item `id` of bot `name`: its text, ref, section, until or
/// position (`pos`, lower first).
pub fn edit(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    id: i64,
    e: &ItemEdit,
    now: i64,
) -> Result<Item> {
    let b = bot_id(conn, name)?;
    let old = get_item(conn, b, name, id)?;
    let reference = match e.reference.as_deref() {
        None => old.reference.clone(),
        Some(r) if r.trim().is_empty() => None,
        Some(r) => Some(check_ref(conn, name, r)?),
    };
    let text = check_text(e.text.as_deref().unwrap_or(&old.text))?;
    let section = match e.section.as_deref() {
        None => old.section.clone(),
        Some(s) => check_section(s)?,
    };
    let until = match e.until.as_deref() {
        None => old.until.clone(),
        Some(u) => check_until(u, now)?,
    };
    let pos = e.pos.or(old.pos);
    let tx = conn.transaction()?;
    if section != old.section && old.state == "open" {
        check_new_section(&tx, b, &section)?;
    }
    tx.execute(
        "UPDATE board_items SET text=?1, ref=?2, section=?3, until=?4, pos=?5, updated_at=?6 WHERE id=?7",
        params![text, reference, section, until, pos, bot::ts(now), id],
    )?;
    let item = get_item(&tx, b, name, id)?;
    item_event(&tx, b, actor, "edit", &item, "")?;
    tx.commit()?;
    Ok(item)
}

/// `done`, `drop` or `reopen` item `id` of bot `name`.
pub fn set_state(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    id: i64,
    action: &str,
    why: &str,
    now: i64,
) -> Result<Item> {
    let b = bot_id(conn, name)?;
    let to = match action {
        "done" => "done",
        "drop" => "dropped",
        "reopen" => "open",
        a => bail!("unknown board action {a:?} (expected done, drop or reopen)"),
    };
    let tx = conn.transaction()?;
    let old = get_item(&tx, b, name, id)?;
    if old.state == to {
        return Ok(old);
    }
    if to == "open" && open_count(&tx, b)? >= MAX_OPEN {
        bail!("bot {name} has {MAX_OPEN} open board items (the most): drop or merge some first");
    }
    let at = bot::ts(now);
    let closed = (to != "open").then_some(at.clone());
    tx.execute(
        "UPDATE board_items SET state=?1, closed_at=?2, updated_at=?3 WHERE id=?4",
        params![to, closed, at, id],
    )?;
    let item = get_item(&tx, b, name, id)?;
    item_event(&tx, b, actor, action, &item, why)?;
    tx.commit()?;
    Ok(item)
}

/// Parks a decision for review. Item `item` (a Decide line) moves to Review.
/// Card `card` (which closes, `flags.closed`; the channel drops its
/// keyboard, `flags.parked`) or task `task`: the open Decide line that links
/// it moves to Review, else a Review item is made; so does `text` alone.
/// `ref` is its doc. Parking the same card or task again returns the open
/// item.
pub fn park(conn: &mut Connection, actor: &Actor, name: &str, p: &Park, now: i64) -> Result<Item> {
    let b = bot_id(conn, name)?;
    if let Some(id) = p.item {
        if p.card.is_some() || p.task.is_some() {
            bail!("park an item, a card or a task, not more than one");
        }
        let i = get_item(conn, b, name, id)?;
        if i.state != "open" {
            bail!("board item {id} is {}", i.state);
        }
        let card = i
            .reference
            .as_deref()
            .and_then(|r| r.strip_prefix("card:"))
            .and_then(|c| c.parse().ok());
        return to_review(conn, actor, name, b, i, card, now);
    }
    let mut card_task = None;
    let source = match (p.card, p.task) {
        (Some(_), Some(_)) => bail!("park a card or a task, not both"),
        (Some(c), None) => {
            let m = get_message(conn, name, c)?;
            if m.direction != "out" || m.kind != "text" {
                bail!("message {c} is not one of the bot's own cards");
            }
            card_task = m.flags["task"].as_i64();
            // A card for a task parks the task.
            Some(match card_task {
                Some(t) => format!("task:{t}"),
                None => format!("card:{c}"),
            })
        }
        (None, Some(t)) => {
            crate::db::get_task(conn, t)?;
            Some(format!("task:{t}"))
        }
        (None, None) => None,
    };
    if let Some(s) = &source {
        let open: Option<i64> = conn
            .query_row(
                "SELECT id FROM board_items WHERE bot_id=?1 AND state='open' AND source=?2",
                params![b, s],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = open {
            return get_item(conn, b, name, id);
        }
        // The bot's Decide line for it moves.
        let card_ref = p.card.map(|c| format!("card:{c}"));
        let task_ref = p.task.or(card_task).map(|t| format!("task:{t}"));
        let line: Option<i64> = conn
            .query_row(
                "SELECT id FROM board_items WHERE bot_id=?1 AND state='open' AND section=?2
                   AND (ref=?3 OR ref=?4) ORDER BY id LIMIT 1",
                params![b, DECIDE, card_ref, task_ref],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = line {
            let i = get_item(conn, b, name, id)?;
            return to_review(conn, actor, name, b, i, p.card, now);
        }
    }
    let reference = p
        .reference
        .as_deref()
        .filter(|r| !r.trim().is_empty())
        .map(|r| check_ref(conn, name, r))
        .transpose()?;
    let mut text = p.text.clone();
    if text.trim().is_empty() {
        text = match (p.card, p.task) {
            (Some(c), _) => {
                let m = get_message(conn, name, c)?;
                first_line(&m.text, &m.flags)
            }
            (_, Some(t)) => crate::db::get_task(conn, t)?.title,
            _ => String::new(),
        };
    }
    let text = check_text(&cap(text.trim(), ITEM_CAP))?;
    let item = insert(
        conn,
        actor,
        name,
        b,
        text,
        reference,
        REVIEW.into(),
        source,
        None,
        now,
        "park",
    )?;
    if let Some(c) = p.card {
        park_card(conn, c, item.id)?;
    }
    Ok(item)
}

/// Moves open item `i` to Review (a parked decision); card `card` closes.
#[allow(clippy::too_many_arguments)]
fn to_review(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    b: i64,
    i: Item,
    card: Option<i64>,
    now: i64,
) -> Result<Item> {
    let source = i
        .reference
        .clone()
        .filter(|r| r.starts_with("task:") || r.starts_with("card:"));
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE board_items SET section=?1, source=?2, updated_at=?3 WHERE id=?4",
        params![REVIEW, source, bot::ts(now), i.id],
    )?;
    let item = get_item(&tx, b, name, i.id)?;
    item_event(&tx, b, actor, "park", &item, "")?;
    if let Some(c) = card {
        park_card(&tx, c, item.id)?;
    }
    tx.commit()?;
    Ok(item)
}

/// Card `c` closes, parked as item `item`.
fn park_card(conn: &Connection, c: i64, item: i64) -> Result<()> {
    crate::channel::close_card(conn, c, "parked for review")?;
    crate::channel::set_flag(conn, c, "$.parked", &serde_json::json!(item))
}

/// Whether item `i` links its decision doc: a ref that is not a task, goal
/// or card (a parked Decide line keeps the one it had).
pub fn has_doc(i: &Item) -> bool {
    i.reference
        .as_deref()
        .is_some_and(|r| !["task:", "goal:", "card:"].iter().any(|p| r.starts_with(p)))
}

/// The note of the wake that asks bot `name` for the doc of parked item `i`.
pub fn park_wake_note(i: &Item) -> String {
    format!(
        "The owner parked \"{}\" for review (board item {}). Write a short decision doc \
         (options, a recommendation) and attach it: axe bot board set {} --ref doc:<path>.",
        i.text, i.id, i.id
    )
}

/// The bot's timezone: that of its first schedule, else UTC.
pub fn timezone(conn: &Connection, bot: i64) -> Result<String> {
    Ok(conn
        .query_row(
            "SELECT timezone FROM bot_schedules WHERE bot_id=?1 ORDER BY id LIMIT 1",
            [bot],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "UTC".into()))
}

/// The start of the day of `now` in `tz` (epoch seconds).
pub fn day_start(tz: &str, now: i64) -> i64 {
    crate::routine::latest_at("0 0 * * *", tz, now).unwrap_or(now - now.rem_euclid(86_400))
}

const VIEW_COLS: &str = "id, channel, chat_id, thread_id, pin, repost, created_at, updated_at";

fn view_row(r: &rusqlite::Row) -> rusqlite::Result<View> {
    Ok(View {
        id: r.get(0)?,
        channel: r.get(1)?,
        chat_id: r.get(2)?,
        thread_id: r.get(3)?,
        pin: r.get(4)?,
        repost: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

/// Bot `name`'s views, oldest first.
pub fn views(conn: &Connection, name: &str) -> Result<Vec<View>> {
    let b = bot_id(conn, name)?;
    Ok(conn
        .prepare(&format!(
            "SELECT {VIEW_COLS} FROM board_views WHERE bot_id=?1 ORDER BY id"
        ))?
        .query_map([b], view_row)?
        .collect::<rusqlite::Result<_>>()?)
}

/// The bot's home chat: its first view with the pin on. The server asks for
/// task cards only with one.
pub fn home(conn: &Connection, name: &str) -> Result<Option<View>> {
    Ok(views(conn, name)?.into_iter().find(|v| v.pin))
}

/// Creates or changes bot `name`'s view in `chat` (and `thread`, 0: none)
/// of `channel`. A new view has the pin on and reposts at
/// [`DEFAULT_REPOST`].
#[allow(clippy::too_many_arguments)]
pub fn set_view(
    conn: &mut Connection,
    actor: &Actor,
    name: &str,
    channel: &str,
    chat: i64,
    thread: i64,
    e: &ViewEdit,
    now: i64,
) -> Result<View> {
    if !CHANNELS.contains(&channel) {
        bail!(
            "unknown channel {channel:?} (expected {})",
            CHANNELS.join(", ")
        );
    }
    let b = bot_id(conn, name)?;
    let repost = match e.repost.as_deref().map(str::trim) {
        None => None,
        Some("off") | Some("") => Some(None),
        Some(c) => {
            crate::routine::parse_cron(c, &timezone(conn, b)?)?;
            Some(Some(c.to_string()))
        }
    };
    let at = bot::ts(now);
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO board_views (bot_id, channel, chat_id, thread_id, repost, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?6)",
        params![b, channel, chat, thread, DEFAULT_REPOST, at],
    )?;
    let id: i64 = tx.query_row(
        "SELECT id FROM board_views WHERE bot_id=?1 AND channel=?2 AND chat_id=?3 AND thread_id=?4",
        params![b, channel, chat, thread],
        |r| r.get(0),
    )?;
    if let Some(p) = e.pin {
        tx.execute("UPDATE board_views SET pin=?1 WHERE id=?2", params![p, id])?;
    }
    if let Some(r) = repost {
        tx.execute(
            "UPDATE board_views SET repost=?1 WHERE id=?2",
            params![r, id],
        )?;
    }
    tx.execute(
        "UPDATE board_views SET updated_at=?1 WHERE id=?2",
        params![at, id],
    )?;
    let v = tx.query_row(
        &format!("SELECT {VIEW_COLS} FROM board_views WHERE id=?1"),
        [id],
        view_row,
    )?;
    bot::event(&tx, b, actor, "board_view", &serde_json::to_string(&v)?)?;
    tx.commit()?;
    Ok(v)
}

/// A bot with no view yet gets one (pin on) in the chat it first sends a
/// message to. Returns whether one was made.
pub fn default_view(
    conn: &mut Connection,
    name: &str,
    channel: &str,
    chat: i64,
    thread: i64,
    now: i64,
) -> Result<bool> {
    let b = bot_id(conn, name)?;
    let any: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM board_views WHERE bot_id=?1)",
        [b],
        |r| r.get(0),
    )?;
    if any {
        return Ok(false);
    }
    set_view(
        conn,
        &Actor::new("server"),
        name,
        channel,
        chat,
        thread,
        &ViewEdit::default(),
        now,
    )?;
    Ok(true)
}

/// Whether a board posted at `posted` is due its repost at `now` under
/// `view`'s cadence in timezone `tz`.
pub fn repost_due(view: &View, tz: &str, posted: i64, now: i64) -> bool {
    view.repost
        .as_deref()
        .and_then(|c| crate::routine::next_after(c, tz, posted).ok())
        .is_some_and(|t| t <= now)
}

/// A link for ref `r` and what it is (`task #12`, `goal`, `doc`, `file`,
/// `link`); a card has none.
fn link_of(conn: &Connection, r: &str, links: &Links) -> Result<(Option<String>, Option<String>)> {
    let web = links.web.map(|w| w.trim_end_matches('/'));
    let (kind, rest) = r.split_once(':').unwrap_or((r, ""));
    Ok(match kind {
        "task" => (
            web.map(|w| format!("{w}/tasks/{rest}")),
            Some(format!("task #{rest}")),
        ),
        "goal" => {
            let name = rest
                .parse()
                .ok()
                .map(|n| crate::goal::name_of(conn, n))
                .transpose()?
                .flatten();
            (
                web.zip(name).map(|(w, n)| goal_board::goal_url(w, &n)),
                Some("goal".into()),
            )
        }
        "doc" => (
            web.map(|w| crate::doc::page_url(w, rest)),
            Some("doc".into()),
        ),
        "blob" => ((links.blob)(rest), Some("file".into())),
        "http" | "https" => (Some(r.to_string()), Some("link".into())),
        _ => (None, None),
    })
}

/// One goal's line detail: status, the next task and open cards on the
/// first line, then its cost and attention bars against the weekly budgets
/// (the last 7 days, as `axe goal show` counts them), one line each.
fn goal_detail(g: &GoalLine) -> String {
    let mut parts = vec![g.status.clone().unwrap_or_else(|| g.state.clone())];
    if let Some(n) = &g.next {
        parts.push(format!("next: {} #{}", n.title, n.id));
    }
    if g.needs_you > 0 {
        parts.push(format!("{} need you", g.needs_you));
    }
    let [cost, attention] = goal_board::budget_bars(g);
    format!("{}\n{cost}\n{attention}", parts.join(" · "))
}

/// Bot `name`'s board at `now`: Decide, Review, Goals, the named item
/// sections, Items, then items done since `done_since`. Empty sections are
/// left out. Each item renders as stored; its ref becomes its link.
pub fn board(
    conn: &Connection,
    name: &str,
    done_since: i64,
    now: i64,
    links: &Links,
) -> Result<Board> {
    let b = bot_id(conn, name)?;
    let goals = goal_board::pinned_lines(conn, name, links.web)?;
    let items = items_of(conn, b, Some(done_since))?;
    let open_items = items.iter().filter(|i| i.state == "open").count();
    let goal_lines: Vec<BoardLine> = goals
        .iter()
        .map(|g| BoardLine {
            kind: "goal".into(),
            id: g.id,
            text: g.name.clone(),
            item: None,
            task: None,
            reference: None,
            link: g.url.clone(),
            link_label: Some("goal".into()),
            since: 0,
            state: "open".into(),
            overdue: false,
            detail: Some(goal_detail(g)),
            goal: Some(LineGoal {
                status: g.status.clone().unwrap_or_else(|| g.state.clone()),
                cost_spent: g.cost_spent,
                cost_week: g.cost_week,
                attention_spent: g.attention_spent,
                attention_week: g.attention_week,
                next_task: g.next.as_ref().map(|n| n.id),
                next_title: g.next.as_ref().map(|n| n.title.clone()),
                needs_you: g.needs_you,
            }),
        })
        .collect();
    let mut decide = Vec::new();
    let mut review = Vec::new();
    let mut named: Vec<(String, Vec<BoardLine>)> = Vec::new();
    let mut plain = Vec::new();
    let mut done = Vec::new();
    for i in &items {
        if i.state == "dropped" {
            continue;
        }
        let r = i.reference.as_deref();
        let (link, link_label) = match r {
            Some(r) => link_of(conn, r, links)?,
            None => (None, None),
        };
        let line = BoardLine {
            kind: "item".into(),
            id: i.id,
            text: i.text.clone(),
            item: Some(i.id),
            task: r
                .and_then(|r| r.strip_prefix("task:"))
                .and_then(|t| t.parse().ok()),
            reference: i.reference.clone(),
            link,
            link_label,
            since: epoch_of(&i.created_at).unwrap_or(0),
            state: i.state.clone(),
            overdue: i.state == "open"
                && i.until
                    .as_deref()
                    .and_then(epoch_of)
                    .is_some_and(|u| u < now),
            detail: None,
            goal: None,
        };
        if i.state == "done" {
            done.push(line);
        } else if i.section == DECIDE {
            decide.push(line);
        } else if i.section == REVIEW {
            review.push(line);
        } else if i.section.is_empty() {
            plain.push(line);
        } else {
            match named.iter_mut().find(|(s, _)| *s == i.section) {
                Some((_, ls)) => ls.push(line),
                None => named.push((i.section.clone(), vec![line])),
            }
        }
    }
    let mut sections = Vec::new();
    let mut push = |key: &str, title: &str, lines: Vec<BoardLine>| {
        if !lines.is_empty() {
            sections.push(Section {
                key: key.into(),
                title: title.into(),
                lines,
            });
        }
    };
    let n_decide = decide.len();
    push("decide", DECIDE, decide);
    push("review", REVIEW, review);
    push("goals", "Goals", goal_lines);
    for (title, lines) in named {
        push("items", &title, lines);
    }
    push("items", "Items", plain);
    push("done", "Done today", done);
    Ok(Board {
        bot: name.to_string(),
        sections,
        decide: n_decide,
        open_items,
        done_since,
        views: views(conn, name)?,
    })
}

/// The bot event that marks a bot's board as bot-kept ([`convert`]); a new
/// bot gets it at creation (`bot::create`).
pub const CONVERTED: &str = "board_convert";

/// The one-time switch to the bot-kept board, for every bot without a
/// [`CONVERTED`] event: what the server derived at render time becomes stored
/// rows, so nothing shown is lost. Each Decide line it derived (an escalated
/// task the bot followed with no open card for it, then each
/// open card; parked ones left out) becomes a Decide item, or moves the open
/// item merged into it there. Open items with no text take their linked
/// task's, goal's or card's title, and open items on a done task or a done or
/// dropped goal are ticked as of then. Returns the bots converted.
pub fn convert(conn: &mut Connection, now: i64) -> Result<usize> {
    let bots: Vec<i64> = conn
        .prepare(
            "SELECT id FROM bots b WHERE NOT EXISTS (SELECT 1 FROM bot_events e
               WHERE e.bot_id=b.id AND e.kind=?1) ORDER BY id",
        )?
        .query_map([CONVERTED], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let at = bot::ts(now);
    for b in &bots {
        let tx = conn.transaction()?;
        let parked: Vec<String> = tx
            .prepare(
                "SELECT source FROM board_items WHERE bot_id=?1 AND state='open'
                   AND section='Review' AND source IS NOT NULL",
            )?
            .query_map([b], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        // (ref, the task a card stands for, title, since), as the server
        // derived them.
        let mut derived: Vec<(String, Option<i64>, String, String)> = Vec::new();
        let cards = open_card_list(&tx, *b)?;
        let card_tasks: Vec<Option<i64>> = cards
            .iter()
            .map(|c| -> Result<Option<i64>> {
                let f: String =
                    tx.query_row("SELECT flags FROM bot_messages WHERE id=?1", [c.id], |r| {
                        r.get(0)
                    })?;
                let f: serde_json::Value = serde_json::from_str(&f).unwrap_or_default();
                Ok(f["task"].as_i64())
            })
            .collect::<Result<_>>()?;
        for t in escalated_tasks(&tx)? {
            if follows(&tx, *b, &t)? && !card_tasks.contains(&Some(t.id)) {
                derived.push((
                    format!("task:{}", t.id),
                    None,
                    short(&t.title),
                    bot::ts(t.since),
                ));
            }
        }
        for (c, task) in cards.iter().zip(&card_tasks) {
            derived.push((
                format!("card:{}", c.id),
                *task,
                c.text.clone(),
                c.at.clone(),
            ));
        }
        derived.retain(|(r, task, _, _)| {
            let task = task.map(|t| format!("task:{t}"));
            !parked.iter().any(|p| p == r || Some(p) == task.as_ref())
        });
        let mut moved = 0;
        for (r, task, title, since) in &derived {
            let task = task.map(|t| format!("task:{t}"));
            let merged: Option<(i64, String)> = tx
                .query_row(
                    "SELECT id, text FROM board_items WHERE bot_id=?1 AND state='open'
                       AND section!='Review' AND (ref=?2 OR ref=?3) ORDER BY id LIMIT 1",
                    params![b, r, task],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            match merged {
                Some((id, text)) => {
                    // The line showed the title, then the item's words.
                    let text = match text.is_empty() {
                        true => title.clone(),
                        false => cap(&format!("{title} — {text}"), ITEM_CAP),
                    };
                    tx.execute(
                        "UPDATE board_items SET section=?1, text=?2, updated_at=?3 WHERE id=?4",
                        params![DECIDE, text, at, id],
                    )?;
                    moved += 1;
                }
                None => {
                    tx.execute(
                        "INSERT INTO board_items (bot_id, text, ref, section, created_at, updated_at)
                         VALUES (?1,?2,?3,?4,?5,?6)",
                        params![b, title, r, DECIDE, since, at],
                    )?;
                }
            }
        }
        // Render-time reads on the bot's other open items, frozen.
        let open: Vec<Item> = items_of(&tx, *b, None)?;
        let (mut titled, mut ticked) = (0, 0);
        for i in open {
            let Some((kind, rest)) = i.reference.as_deref().and_then(|r| r.split_once(':')) else {
                continue;
            };
            let Ok(id) = rest.parse::<i64>() else {
                continue;
            };
            // (title, when it closed)
            let facts: Option<(String, Option<String>)> = match kind {
                "task" => tx
                    .query_row(
                        "SELECT title, CASE WHEN state='done' THEN updated_at END FROM tasks WHERE id=?1",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?,
                "goal" => tx
                    .query_row(
                        "SELECT name, CASE WHEN state IN ('done','dropped') THEN updated_at END
                         FROM goals WHERE id=?1",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?,
                "card" => tx
                    .query_row(
                        "SELECT text, flags FROM bot_messages WHERE id=?1",
                        [id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
                    .map(|(t, f)| {
                        let f = serde_json::from_str(&f).unwrap_or_default();
                        (first_line(&t, &f), None)
                    }),
                _ => None,
            };
            let Some((title, closed)) = facts else {
                continue;
            };
            if i.text.is_empty() {
                tx.execute(
                    "UPDATE board_items SET text=?1, updated_at=?2 WHERE id=?3",
                    params![short(&title), at, i.id],
                )?;
                titled += 1;
            }
            if let Some(c) = closed {
                tx.execute(
                    "UPDATE board_items SET state='done', closed_at=?1, updated_at=?2 WHERE id=?3",
                    params![c, at, i.id],
                )?;
                ticked += 1;
            }
        }
        let body = serde_json::json!({"decide": derived.len(), "merged": moved,
            "titled": titled, "ticked": ticked});
        bot::event(&tx, *b, &Actor::new("server"), CONVERTED, &body.to_string())?;
        tx.commit()?;
    }
    Ok(bots.len())
}

/// `45s`, `12m`, `3h`, `2d`.
pub fn age(secs: i64) -> String {
    let s = secs.max(0);
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m", s / 60),
        3600..=86_399 => format!("{}h", s / 3600),
        _ => format!("{}d", s / 86_400),
    }
}

pub(crate) fn short(s: &str) -> String {
    cap(s.trim(), TITLE_CAP)
}

/// At most `limit` characters.
pub fn cap(s: &str, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s.to_string();
    }
    let mut t: String = s.chars().take(limit - 1).collect();
    t.push('…');
    t
}

pub fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Text of Telegram HTML: tags dropped, the common entities decoded.
/// Only recognized tag shapes go (see [`HTML_TAGS`]): a bare `<` in
/// text (`a < b`) stays.
pub(crate) fn strip_html(s: &str) -> String {
    decode_entities(&drop_tags(s))
}

/// The tags [`strip_html`] drops: Telegram's and common HTML ones.
/// Anything else between `<` and `>` (`Vec<String>`, `a < b > c`) is text.
const HTML_TAGS: &[&str] = &[
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "code",
    "del",
    "details",
    "div",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "ins",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tg-emoji",
    "tg-spoiler",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
];

/// Block tags: dropped as a line break so words on either side stay apart.
const BLOCK_TAGS: &[&str] = &[
    "blockquote",
    "br",
    "details",
    "div",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "li",
    "ol",
    "p",
    "pre",
    "summary",
    "table",
    "tr",
    "ul",
];

/// `s` with each recognized tag ([`HTML_TAGS`]) removed; the text
/// between tags (a link's text) stays, entities untouched.
fn drop_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        match tag_len(rest) {
            Some((len, block)) => {
                if block {
                    out.push('\n');
                }
                rest = &rest[len..];
            }
            None => {
                out.push('<');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The byte length of the tag `s` starts with (`<b>`, `</a>`,
/// `<a href="x">`, `<br/>`) and whether it is a block tag; None when
/// `s` does not start with a recognized tag.
fn tag_len(s: &str) -> Option<(usize, bool)> {
    let b = s.as_bytes();
    let mut i = 1;
    if b.get(i) == Some(&b'/') {
        i += 1;
    }
    let start = i;
    while b
        .get(i)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'-')
    {
        i += 1;
    }
    let name = s[start..i].to_ascii_lowercase();
    if !HTML_TAGS.contains(&name.as_str()) {
        return None;
    }
    match b.get(i) {
        Some(b'>') => return Some((i + 1, BLOCK_TAGS.contains(&name.as_str()))),
        Some(b'/') if b.get(i + 1) == Some(&b'>') => {
            return Some((i + 2, BLOCK_TAGS.contains(&name.as_str())))
        }
        Some(c) if c.is_ascii_whitespace() => {}
        _ => return None,
    }
    // Attributes, up to the closing `>` outside quotes; a `<` or a line
    // break before it means this was text.
    let mut quote = None;
    while let Some(&c) = b.get(i) {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, b'"' | b'\'') => quote = Some(c),
            (None, b'>') => return Some((i + 1, BLOCK_TAGS.contains(&name.as_str()))),
            (None, b'<' | b'\n') => return None,
            (None, _) => {}
        }
        i += 1;
    }
    None
}

/// `s` with HTML entities decoded in one pass (`&amp;lt;` is `&lt;`):
/// `&lt; &gt; &amp; &quot; &apos; &nbsp;` and numeric ones (`&#39;`,
/// `&#x2014;`). An unknown or malformed one stays as written.
fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let end = rest[1..]
            .char_indices()
            .take(10)
            .find(|(_, c)| *c == ';')
            .map(|(j, _)| j + 1);
        let decoded = end.and_then(|e| entity(&rest[1..e]).map(|c| (c, e)));
        match decoded {
            Some((c, e)) => {
                out.push(c);
                rest = &rest[e + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn entity(name: &str) -> Option<char> {
    Some(match name {
        "lt" => '<',
        "gt" => '>',
        "amp" => '&',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        _ => {
            let n = name.strip_prefix('#')?;
            let code = match n.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => n.parse().ok()?,
            };
            return char::from_u32(code).filter(|c| *c != '\0');
        }
    })
}

/// The longest message [`plain_text`] reads, in chars: previews are far
/// shorter, and this bounds the work on a huge message.
const PLAIN_INPUT_CAP: usize = 8192;

/// A chat message (Telegram-style HTML or Markdown) as plain text, for
/// one-line previews such as notification bodies: recognized HTML tags
/// dropped (a link keeps its text), Markdown links and images as their
/// text, emphasis, code, heading, blockquote and fence markers removed,
/// MarkdownV2 escapes (`\.`) undone, then entities decoded. Bullet
/// markers and line breaks stay; callers flatten whitespace.
pub fn plain_text(s: &str) -> String {
    let s = match s.char_indices().nth(PLAIN_INPUT_CAP) {
        Some((i, _)) => &s[..i],
        None => s,
    };
    let html = drop_tags(s);
    let mut lines = Vec::new();
    let mut fenced = false;
    for line in html.lines() {
        let t = line.trim_start();
        if t.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            lines.push(line.to_string());
            continue;
        }
        let mut t = t;
        loop {
            let hashes = t.len() - t.trim_start_matches('#').len();
            if (1..=6).contains(&hashes)
                && t[hashes..].chars().next().is_none_or(char::is_whitespace)
            {
                t = t[hashes..].trim_start();
            } else if let Some(q) = t.strip_prefix('>') {
                t = q.trim_start();
            } else {
                break;
            }
        }
        lines.push(inline_plain(&t.chars().collect::<Vec<_>>()));
    }
    decode_entities(&lines.join("\n"))
}

/// One line of Markdown without its inline markup (see [`plain_text`]).
fn inline_plain(c: &[char]) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        // MarkdownV2 escape: `\.` is `.`.
        if c[i] == '\\' && c.get(i + 1).is_some_and(|n| n.is_ascii_punctuation()) {
            out.push(c[i + 1]);
            i += 2;
            continue;
        }
        // Code span: its content verbatim.
        if c[i] == '`' {
            let n = c[i..].iter().take_while(|&&x| x == '`').count();
            let close = (i + n..c.len()).find(|&j| {
                c[j..].iter().take_while(|&&x| x == '`').count() == n && (j == 0 || c[j - 1] != '`')
            });
            match close {
                Some(j) => {
                    out.extend(&c[i + n..j]);
                    i = j + n;
                }
                None => {
                    out.extend(&c[i..i + n]);
                    i += n;
                }
            }
            continue;
        }
        // Link `[t](u)` or image `![t](u)`: its text.
        let at = if c[i] == '!' && c.get(i + 1) == Some(&'[') {
            i + 1
        } else {
            i
        };
        if c[at] == '[' {
            if let Some((text, end)) = md_link(c, at) {
                out.push_str(&inline_plain(text));
                i = end;
                continue;
            }
        }
        // Autolink `<https://…>`: the URL.
        if c[i] == '<' {
            let rest: String = c[i + 1..].iter().take(8).collect();
            if rest.starts_with("http://") || rest.starts_with("https://") {
                if let Some(j) = (i + 1..c.len())
                    .take_while(|&j| !c[j].is_whitespace())
                    .find(|&j| c[j] == '>')
                {
                    out.extend(&c[i + 1..j]);
                    i = j + 1;
                    continue;
                }
            }
        }
        // Emphasis: a marker pair around non-blank text.
        if let Some((m, j)) = ["**", "__", "~~", "*", "_", "~"]
            .iter()
            .find_map(|m| emphasis(c, i, m).map(|j| (m.chars().count(), j)))
        {
            out.push_str(&inline_plain(&c[i + m..j]));
            i = j + m;
            continue;
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

/// `[text](url)` at `c[i]`: its text and the index after it.
fn md_link(c: &[char], i: usize) -> Option<(&[char], usize)> {
    let mut depth = 0;
    let close = (i..c.len()).find(|&j| {
        match c[j] {
            '[' => depth += 1,
            ']' => depth -= 1,
            _ => {}
        }
        depth == 0
    })?;
    if c.get(close + 1) != Some(&'(') {
        return None;
    }
    let mut depth = 0;
    let end = (close + 1..c.len()).find(|&j| {
        match c[j] {
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
        depth == 0
    })?;
    Some((&c[i + 1..close], end + 1))
}

/// Where the emphasis `m` opened at `c[i]` closes: the opener is followed
/// by non-blank text, the closer preceded by it; a one-char marker also
/// sits on a word boundary and not inside a longer run (`snake_case`,
/// `2 * 3`, `**` are text).
fn emphasis(c: &[char], i: usize, m: &str) -> Option<usize> {
    let m: Vec<char> = m.chars().collect();
    let n = m.len();
    let is = |j: usize| c.get(j..j + n) == Some(&m[..]);
    let single = n == 1;
    let other = |j: Option<usize>| j.and_then(|j| c.get(j)).copied();
    let opens = is(i)
        && other(Some(i + n)).is_some_and(|x| !x.is_whitespace())
        && (!single
            || (other(i.checked_sub(1)).is_none_or(|x| !x.is_alphanumeric() && x != m[0])
                && other(Some(i + 1)) != Some(m[0])));
    if !opens {
        return None;
    }
    (i + n + 1..c.len()).find(|&j| {
        is(j)
            && !c[j - 1].is_whitespace()
            && (!single
                || (c[j - 1] != m[0]
                    && other(Some(j + 1)).is_none_or(|x| !x.is_alphanumeric() && x != m[0])))
    })
}

pub fn utf16(s: &str) -> usize {
    s.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn goal_detail_shows_cost_and_attention_budgets() {
        let mut g = GoalLine {
            id: 1,
            name: "bot-cost".into(),
            state: "active".into(),
            status: Some("on track".into()),
            summary: String::new(),
            metric: None,
            others: vec![],
            latest: None,
            open_tasks: vec![],
            next: None,
            needs_you: 0,
            cost_spent: 2.85,
            cost_week: Some(35.0),
            attention_spent: 0,
            attention_week: Some(3),
            next_wake: None,
            idle_since: None,
            deadline: None,
            url: None,
        };
        assert_eq!(
            goal_detail(&g),
            "on track\nCost ░░░░░░   8% $2.85/35\nAttn ░░░░░░   0% 0/3"
        );
        g.cost_week = None;
        g.attention_week = None;
        g.attention_spent = 2;
        g.needs_you = 1;
        assert_eq!(
            goal_detail(&g),
            "on track · 1 need you\n\
             Cost ░░░░░░    - $2.85 no limit\n\
             Attn ░░░░░░    - 2 no limit"
        );
    }

    #[test]
    fn ages_and_html_titles() {
        assert_eq!(age(-3), "0s");
        assert_eq!(age(61), "1m");
        assert_eq!(age(7200), "2h");
        assert_eq!(age(200_000), "2d");
        assert_eq!(
            strip_html("<b>Merge</b> &lt;PR&gt; &amp; go"),
            "Merge <PR> & go"
        );
        assert_eq!(short(&"y".repeat(80)).chars().count(), TITLE_CAP);
    }
}
