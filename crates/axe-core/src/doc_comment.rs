//! Doc comments: line, section and general comments on a stored doc (the
//! `/d/<path>` page), with a reply thread, kept in the server's database
//! (store doc harvis/docs/decisions/axe-doc-comments.md, rev 2). Based on
//! CliffLin's popodidi/axe#466.
//!
//! A comment is tied to the doc version it was left on. Removing one
//! ([`remove`]) removes its whole thread; a reply can be removed alone
//! ([`remove_reply`]). Who may remove is the server's call (the author or
//! the owner).
//! Line and section comments are on Markdown docs only ([`is_markdown`]);
//! every other doc takes general comments, shown below it. When a newer
//! version is shown, each comment is relocated in it ([`locate`]): a line
//! comment's quote found again (even moved) stays anchored; a quote gone
//! while its section heading is still there attaches to that section
//! ("original text changed"); a section gone makes it stale. General
//! comments never go stale. A doc write reconciles the stored state
//! ([`reconcile`]): open comments whose anchor is gone become `stale`, and
//! a stale one whose anchor comes back is `open` again.
//!
//! Who may comment is the doc permission's call (the server's `doc.rw`):
//! this module checks no principal. Each comment and thread entry keeps its
//! author, the principal that wrote it.
//!
//! Schema: two tables ([`SCHEMA`]), added in v50 ([`migrate`]).

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use crate::db::{self, Actor};

/// The feature's tables (v50, additive).
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS doc_comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    path        TEXT NOT NULL,
    version     TEXT NOT NULL,
    anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('line', 'section', 'general')),
    anchor      TEXT NOT NULL DEFAULT '{}',
    body        TEXT NOT NULL,
    author      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'stale')),
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_comments_path ON doc_comments(path, state);
CREATE TABLE IF NOT EXISTS doc_comment_replies (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id INTEGER NOT NULL REFERENCES doc_comments(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL DEFAULT 'reply',
    author     TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_comment_replies_comment ON doc_comment_replies(comment_id);
";

/// Longest comment or reply body, in bytes.
pub const MAX_BODY: usize = 16 * 1024;
/// Longest quote kept with a line comment, in characters.
pub const MAX_QUOTE: usize = 2000;
/// Longest prefix or suffix context, in characters.
pub const MAX_CONTEXT: usize = 200;

/// v50: the comment tables. Additive: a v50 database lowered to 49 still
/// opens with that binary (it never reads them).
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    tx.execute_batch(SCHEMA)?;
    Ok(())
}

/// What a comment is attached to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// A quoted span of text (a selection, or a whole line or block).
    Line,
    /// A heading and the section under it.
    Section,
    /// The whole doc.
    General,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Line => "line",
            Kind::Section => "section",
            Kind::General => "general",
        }
    }
    fn parse(s: &str) -> Result<Kind> {
        Ok(match s {
            "line" => Kind::Line,
            "section" => Kind::Section,
            "general" => Kind::General,
            _ => bail!("unknown anchor kind {s:?}: use line, section or general"),
        })
    }
}

/// A heading: its id in the rendered page and its text.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Section {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub text: String,
}

/// Where a comment points, in the version it was left on. A line comment has
/// its quote, a little context either side, the block's index in the page
/// and the section it sits in; a section comment its heading.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Anchor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    /// The quoted block's index among the page's blocks (0-based).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<Section>,
}

/// One entry of a comment's thread: a reply, or a state change with its note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reply {
    pub id: i64,
    /// `reply`, `resolve`, `reopen`, `stale` or `unstale`.
    pub kind: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
}

/// How a comment sits in the version being shown ([`locate`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Found: the quote (anywhere, moved or not), the heading, or a general
    /// comment.
    Anchored,
    /// The quote is gone but its section is still there: shown on the section,
    /// marked "original text changed".
    Changed,
    /// Neither the quote nor its section is there.
    Stale,
}

/// A comment's place in a shown version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Placement {
    pub status: Status,
    /// The version it was located in.
    pub version: String,
    /// The section it sits in there, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<Section>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Comment {
    pub id: i64,
    pub path: String,
    /// The doc version the comment was left on.
    pub version: String,
    pub kind: Kind,
    pub anchor: Anchor,
    pub body: String,
    pub author: String,
    pub created_at: String,
    /// `open`, `resolved` or `stale`.
    pub state: String,
    pub updated_at: String,
    pub replies: Vec<Reply>,
    /// Where it is in the version asked for (set by the server's list).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placement: Option<Placement>,
    /// Where it is in the doc's latest version, when the version asked for
    /// is an older one (set by the server's list): an old version's page
    /// links each comment to its place now, or says it is outdated there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest: Option<Placement>,
}

/// A new comment.
#[derive(Debug, Clone, Deserialize)]
pub struct New {
    pub path: String,
    pub version: String,
    pub kind: Kind,
    #[serde(default)]
    pub anchor: Anchor,
    pub body: String,
}

/// Which comments a list returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Filter {
    /// Open and stale: everything not yet resolved.
    Unresolved,
    Open,
    Resolved,
    Stale,
    All,
}

impl Filter {
    pub fn parse(s: &str) -> Result<Filter> {
        Ok(match s {
            "" | "unresolved" => Filter::Unresolved,
            "open" => Filter::Open,
            "resolved" => Filter::Resolved,
            "stale" => Filter::Stale,
            "all" => Filter::All,
            _ => bail!("unknown state {s:?}: use open, resolved, stale, unresolved or all"),
        })
    }
    fn keeps(self, state: &str) -> bool {
        match self {
            Filter::Unresolved => state != "resolved",
            Filter::Open => state == "open",
            Filter::Resolved => state == "resolved",
            Filter::Stale => state == "stale",
            Filter::All => true,
        }
    }
}

fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn check_body(body: &str) -> Result<String> {
    let b = body.trim();
    if b.is_empty() {
        bail!("comment body must not be empty");
    }
    if b.len() > MAX_BODY {
        bail!("comment body is longer than {MAX_BODY} bytes");
    }
    Ok(b.to_string())
}

/// Saves a new comment by `actor` and returns it. Line and section
/// comments need a Markdown doc ([`is_markdown`]).
pub fn create(conn: &Connection, actor: &Actor, new: &New) -> Result<Comment> {
    if new.kind != Kind::General && !is_markdown(&new.path) {
        bail!("inline comments are on markdown docs only: use a general comment");
    }
    let body = check_body(&new.body)?;
    if new.version.trim().is_empty() {
        bail!("version is required");
    }
    let mut anchor = new.anchor.clone();
    match new.kind {
        Kind::Line => {
            let q = anchor.quote.as_deref().map(str::trim).unwrap_or("");
            if key(q).is_empty() {
                bail!("a line comment needs the quoted text");
            }
            anchor.quote = Some(clip(q, MAX_QUOTE));
            anchor.prefix = anchor.prefix.map(|p| {
                let n = p.chars().count();
                p.chars().skip(n.saturating_sub(MAX_CONTEXT)).collect()
            });
            anchor.suffix = anchor.suffix.map(|s| clip(&s, MAX_CONTEXT));
        }
        Kind::Section => {
            let s = anchor.section.as_ref();
            if s.is_none_or(|s| s.text.trim().is_empty() && s.id.trim().is_empty()) {
                bail!("a section comment needs its heading");
            }
            anchor = Anchor {
                section: anchor.section,
                ..Anchor::default()
            };
        }
        Kind::General => anchor = Anchor::default(),
    }
    let now = db::now();
    conn.execute(
        "INSERT INTO doc_comments (path, version, anchor_kind, anchor, body, author, created_at, state, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?7)",
        params![
            new.path,
            new.version,
            new.kind.as_str(),
            serde_json::to_string(&anchor)?,
            body,
            actor.name,
            now
        ],
    )?;
    get(conn, conn.last_insert_rowid())
}

fn row_comment(r: &rusqlite::Row) -> rusqlite::Result<(Comment, String)> {
    let kind: String = r.get(3)?;
    let anchor: String = r.get(4)?;
    Ok((
        Comment {
            id: r.get(0)?,
            path: r.get(1)?,
            version: r.get(2)?,
            kind: Kind::parse(&kind).unwrap_or(Kind::General),
            anchor: serde_json::from_str(&anchor).unwrap_or_default(),
            body: r.get(5)?,
            author: r.get(6)?,
            created_at: r.get(7)?,
            state: r.get(8)?,
            updated_at: r.get(9)?,
            replies: Vec::new(),
            placement: None,
            latest: None,
        },
        kind,
    ))
}

const COLUMNS: &str =
    "id, path, version, anchor_kind, anchor, body, author, created_at, state, updated_at";

fn replies(conn: &Connection, id: i64) -> Result<Vec<Reply>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, author, body, created_at FROM doc_comment_replies
         WHERE comment_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok(Reply {
            id: r.get(0)?,
            kind: r.get(1)?,
            author: r.get(2)?,
            body: r.get(3)?,
            created_at: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// One comment with its thread; "not found" (404) when there is none.
pub fn get(conn: &Connection, id: i64) -> Result<Comment> {
    let found = conn
        .query_row(
            &format!("SELECT {COLUMNS} FROM doc_comments WHERE id = ?1"),
            [id],
            row_comment,
        )
        .optional()?;
    let Some((mut c, _)) = found else {
        bail!("doc comment {id} not found");
    };
    c.replies = replies(conn, id)?;
    Ok(c)
}

/// A doc's comments (oldest first) that `filter` keeps, with their threads.
pub fn list(conn: &Connection, path: &str, filter: Filter) -> Result<Vec<Comment>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM doc_comments WHERE path = ?1 ORDER BY id"
    ))?;
    let rows: Vec<Comment> = stmt
        .query_map([path], row_comment)?
        .map(|r| r.map(|(c, _)| c))
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for mut c in rows.into_iter().filter(|c| filter.keeps(&c.state)) {
        c.replies = replies(conn, c.id)?;
        out.push(c);
    }
    Ok(out)
}

fn add_entry(conn: &Connection, id: i64, kind: &str, author: &str, body: &str) -> Result<()> {
    let now = db::now();
    conn.execute(
        "INSERT INTO doc_comment_replies (comment_id, kind, author, body, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, kind, author, body, now],
    )?;
    conn.execute(
        "UPDATE doc_comments SET updated_at = ?2 WHERE id = ?1",
        params![id, now],
    )?;
    Ok(())
}

/// Adds `actor`'s reply to comment `id`'s thread. A reply changes no state.
pub fn reply(conn: &Connection, actor: &Actor, id: i64, body: &str) -> Result<Comment> {
    let body = check_body(body)?;
    get(conn, id)?;
    add_entry(conn, id, "reply", &actor.name, &body)?;
    get(conn, id)
}

/// The prefilled Ask a bot note for `path`'s open comments `open` (ids; store
/// doc harvis/docs/decisions/axe-doc-comments.md §3): which comments, how
/// to read, answer and close them, and the doc's page `link`. The
/// dashboard builds the same text (`askNote` in web/lib/doc-comments.ts);
/// the owner may edit it before it goes out as a wake.
pub fn ask_note(path: &str, open: &[i64], link: Option<&str>) -> String {
    let ids: Vec<String> = open.iter().map(|id| format!("#{id}")).collect();
    let mut out = format!(
        "Please handle the open comments on doc {path} ({n} open: {ids}).\n\
         Read them: axe doc comment list {path}\n\
         Put the content in the doc (axe doc set); reply in one short line (done / changed in section X): \
         axe doc comment reply <id> --body \"...\" or resolve <id> --note \"...\"; acks and results go where I get notified (Telegram if paired), not the threads.",
        n = open.len(),
        ids = ids.join(", "),
    );
    if let Some(l) = link.filter(|l| !l.is_empty()) {
        out.push_str(&format!("\nPage: {l}"));
    }
    out
}

/// Resolves comment `id` (open or stale), with an optional note in its
/// thread. Resolving a resolved comment changes nothing.
pub fn resolve(conn: &Connection, actor: &Actor, id: i64, note: Option<&str>) -> Result<Comment> {
    set_state(conn, actor, id, "resolved", note)
}

/// Opens a resolved comment again.
pub fn reopen(conn: &Connection, actor: &Actor, id: i64, note: Option<&str>) -> Result<Comment> {
    set_state(conn, actor, id, "open", note)
}

fn set_state(
    conn: &Connection,
    actor: &Actor,
    id: i64,
    to: &str,
    note: Option<&str>,
) -> Result<Comment> {
    let c = get(conn, id)?;
    let note = note.map(str::trim).filter(|n| !n.is_empty());
    if note.is_some_and(|n| n.len() > MAX_BODY) {
        bail!("note is longer than {MAX_BODY} bytes");
    }
    let changes = (to == "resolved") != (c.state == "resolved");
    if !changes {
        return Ok(c);
    }
    conn.execute(
        "UPDATE doc_comments SET state = ?2 WHERE id = ?1",
        params![id, to],
    )?;
    let kind = if to == "resolved" {
        "resolve"
    } else {
        "reopen"
    };
    add_entry(conn, id, kind, &actor.name, note.unwrap_or(""))?;
    get(conn, id)
}

/// Removes comment `id` with its whole thread and returns it as it was.
/// A thread goes with its root rather than leaving a tombstone: nothing
/// else points at a comment, so nothing is left dangling.
pub fn remove(conn: &Connection, id: i64) -> Result<Comment> {
    let c = get(conn, id)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM doc_comment_replies WHERE comment_id = ?1",
        [id],
    )?;
    tx.execute("DELETE FROM doc_comments WHERE id = ?1", [id])?;
    tx.commit()?;
    Ok(c)
}

/// Removes reply `reply` from comment `id`'s thread and returns the
/// comment. Only a reply goes: a state change (resolve, reopen, outdated)
/// stays in the thread.
pub fn remove_reply(conn: &Connection, id: i64, reply: i64) -> Result<Comment> {
    let c = get(conn, id)?;
    match c.replies.iter().find(|r| r.id == reply) {
        None => bail!("reply {reply} of doc comment {id} not found"),
        Some(r) if r.kind != "reply" => {
            bail!(
                "entry {reply} of doc comment {id} is a {}, not a reply",
                r.kind
            )
        }
        Some(_) => {}
    }
    conn.execute(
        "DELETE FROM doc_comment_replies WHERE id = ?1 AND comment_id = ?2",
        params![reply, id],
    )?;
    get(conn, id)
}

/// Brings the stored open/stale state of `path`'s comments in line with
/// `doc` (the doc's current version `version`): open comments whose anchor
/// is gone become stale, stale ones found again open. Returns the ids changed.
pub fn reconcile(conn: &Connection, path: &str, version: &str, doc: &DocText) -> Result<Vec<i64>> {
    let mut changed = Vec::new();
    for c in list(conn, path, Filter::Unresolved)? {
        let stale = locate(c.kind, &c.anchor, doc).status == Status::Stale;
        let to = match (c.state.as_str(), stale) {
            ("open", true) => "stale",
            ("stale", false) => "open",
            _ => continue,
        };
        conn.execute(
            "UPDATE doc_comments SET state = ?2 WHERE id = ?1",
            params![c.id, to],
        )?;
        let (kind, note) = if stale {
            (
                "stale",
                format!("anchor not found in version {}", short(version)),
            )
        } else {
            (
                "unstale",
                format!("anchor found again in version {}", short(version)),
            )
        };
        add_entry(conn, c.id, kind, "axe", &note)?;
        changed.push(c.id);
    }
    Ok(changed)
}

fn short(v: &str) -> &str {
    &v[..v.len().min(12)]
}

// ---------------------------------------------------------------------------
// Re-anchoring

/// A doc version's text as a reader sees it, for relocating comments: the
/// text with markup removed ([`key`] form) and its headings with where each
/// starts in that text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DocText {
    pub text: String,
    pub headings: Vec<Heading>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    pub id: String,
    pub text: String,
    /// Byte offset in [`DocText::text`] where the heading starts.
    pub at: usize,
}

/// The comparable form of a piece of text, the same as the dashboard's
/// (`web/lib/doc-comments.ts` `commentKey`): inline markup characters
/// (`* _ ` ~ | # >`) dropped, whitespace runs one space, trimmed. Rendered
/// text and its source reduce to the same key.
pub fn key(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for ch in s.chars() {
        if matches!(ch, '*' | '_' | '`' | '~' | '|' | '#' | '>') {
            continue;
        }
        if ch.is_whitespace() {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(ch);
    }
    out
}

/// A heading's anchor like the dashboard's (`web/lib/doc-toc.ts` `slugify`):
/// lower case, punctuation dropped, each space a `-`.
pub fn slugify(text: &str) -> String {
    let s: String = text
        .to_lowercase()
        .trim()
        .chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace() || *c == '_' || *c == '-')
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .collect();
    if s.is_empty() {
        "section".into()
    } else {
        s
    }
}

/// Whether `path` is a Markdown doc (`.md` or `.markdown`), the only kind
/// with inline (line and section) comments; the dashboard's `docKind`
/// (`web/lib/doc-render.ts`) reads a stored doc the same way.
pub fn is_markdown(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    p.ends_with(".md") || p.ends_with(".markdown")
}

/// The [`DocText`] of a Markdown doc's content.
pub fn doc_text(content: &str) -> DocText {
    markdown_text(content)
}

/// Builds a [`DocText`] from (segment, is-heading) pieces.
#[derive(Default)]
struct Builder {
    doc: DocText,
    seen: std::collections::HashMap<String, usize>,
}

impl Builder {
    fn push(&mut self, s: &str) {
        let k = key(s);
        if k.is_empty() {
            return;
        }
        if !self.doc.text.is_empty() {
            self.doc.text.push(' ');
        }
        self.doc.text.push_str(&k);
    }
    fn heading(&mut self, text: &str, id: Option<String>) {
        let k = key(text);
        let id = id.unwrap_or_else(|| {
            let base = slugify(&k);
            let n = self.seen.entry(base.clone()).or_insert(0);
            let id = if *n == 0 {
                base.clone()
            } else {
                format!("{base}-{n}")
            };
            *n += 1;
            id
        });
        let at = if self.doc.text.is_empty() {
            0
        } else {
            self.doc.text.len() + 1
        };
        self.push(text);
        self.doc.headings.push(Heading { id, text: k, at });
    }
}

/// Inline markdown reduced to its text: links and images to their text.
fn inline_text(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(i) = rest.find("](") {
        let (before, after) = rest.split_at(i);
        match after[2..].find(')') {
            Some(j) => {
                out.push_str(before);
                rest = &after[2 + j + 1..];
            }
            None => {
                out.push_str(before);
                out.push_str("](");
                rest = &after[2..];
            }
        }
    }
    out.push_str(rest);
    out.replace("![", "").replace(['[', ']'], "")
}

fn markdown_text(content: &str) -> DocText {
    let mut b = Builder::default();
    let mut fence: Option<&str> = None;
    let mut lines = content.lines().peekable();
    // Frontmatter shows in the page's rail, not the body.
    if content.starts_with("---\n") || content.starts_with("---\r\n") {
        lines.next();
        for l in lines.by_ref() {
            if l.trim_end() == "---" {
                break;
            }
        }
    }
    while let Some(line) = lines.next() {
        let t = line.trim_start();
        if let Some(f) = fence {
            if t.starts_with(f) {
                fence = None;
            } else {
                b.push(line);
            }
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = Some(&t[..3]);
            continue;
        }
        let hashes = t.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes) && t[hashes..].starts_with([' ', '\t'])
            || hashes > 0 && t.len() == hashes
        {
            let text = inline_text(t[hashes..].trim().trim_end_matches('#').trim());
            if hashes <= 6 {
                b.heading(&text, None);
            } else {
                b.push(&text);
            }
            continue;
        }
        // A setext heading: text over a line of `=` or `-`.
        if let Some(next) = lines.peek() {
            let n = next.trim();
            if !t.is_empty()
                && !n.is_empty()
                && (n.chars().all(|c| c == '=') || n.chars().all(|c| c == '-') && n.len() >= 2)
                && !t.starts_with(['-', '*', '+', '|'])
            {
                b.heading(&inline_text(t), None);
                lines.next();
                continue;
            }
        }
        // Table delimiter rows have no text.
        if t.starts_with('|') && t.chars().all(|c| matches!(c, '|' | '-' | ':' | ' ')) {
            continue;
        }
        let body = strip_list_marker(t);
        b.push(&inline_text(body));
    }
    b.doc
}

fn strip_list_marker(t: &str) -> &str {
    for m in ["- [ ] ", "- [x] ", "* [ ] ", "* [x] ", "- ", "* ", "+ "] {
        if let Some(r) = t.strip_prefix(m) {
            return r;
        }
    }
    let digits = t.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 {
        if let Some(r) = t[digits..]
            .strip_prefix(". ")
            .or_else(|| t[digits..].strip_prefix(") "))
        {
            return r;
        }
    }
    t
}

/// The heading `s` points at in `doc`: same text first, else the same id.
fn find_section<'a>(doc: &'a DocText, s: &Section) -> Option<&'a Heading> {
    let k = key(&s.text);
    doc.headings
        .iter()
        .find(|heading| !s.id.is_empty() && heading.id == s.id && heading.text == k)
        .or_else(|| {
            doc.headings
                .iter()
                .find(|heading| !k.is_empty() && heading.text == k)
        })
        .or_else(|| {
            doc.headings
                .iter()
                .find(|h| !s.id.is_empty() && h.id == s.id)
        })
}

/// The heading a text offset sits under.
fn section_at(doc: &DocText, at: usize) -> Option<&Heading> {
    doc.headings.iter().take_while(|h| h.at <= at).last()
}

fn section_of(h: &Heading) -> Section {
    Section {
        id: h.id.clone(),
        text: h.text.clone(),
    }
}

/// Common characters at the end of `a` and the end of `b`.
fn common_suffix(a: &str, b: &str) -> usize {
    a.chars()
        .rev()
        .zip(b.chars().rev())
        .take_while(|(x, y)| x == y)
        .count()
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

/// Where `quote` best sits in `text` (byte offset), all in [`key`] form: of
/// every exact occurrence, one inside `within` (the comment's section, a
/// byte range of `text`) when there is one there, and of those the one
/// whose surroundings share the most with `prefix` and `suffix`. A value
/// repeated in several places (a table cell's) stays in its own section.
/// As the dashboard's `findQuote` (which also prefers the comment's own
/// block in the version it was left on).
pub fn find_quote(
    text: &str,
    quote: &str,
    prefix: &str,
    suffix: &str,
    within: Option<(usize, usize)>,
) -> Option<usize> {
    if quote.is_empty() {
        return None;
    }
    let mut best: Option<(usize, usize)> = None;
    let mut from = 0;
    while let Some(i) = text[from..].find(quote) {
        let at = from + i;
        let inside = within.is_some_and(|(a, b)| at >= a && at + quote.len() <= b);
        let score = usize::from(inside) * 1_000_000
            + common_suffix(text[..at].trim_end(), prefix.trim_end())
            + common_prefix(text[at + quote.len()..].trim_start(), suffix.trim_start());
        if best.is_none_or(|(_, s)| score > s) {
            best = Some((at, score));
        }
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
    }
    best.map(|(at, _)| at)
}

/// Where a comment sits in `doc` ([`Status`]; the placement's version is left
/// empty for the caller to fill).
pub fn locate(kind: Kind, anchor: &Anchor, doc: &DocText) -> Placement {
    let place = |status, section: Option<&Heading>| Placement {
        status,
        version: String::new(),
        section: section.map(section_of),
    };
    match kind {
        Kind::General => place(Status::Anchored, None),
        Kind::Section => match anchor.section.as_ref().and_then(|s| find_section(doc, s)) {
            Some(h) => place(Status::Anchored, Some(h)),
            None => place(Status::Stale, None),
        },
        Kind::Line => {
            let quote = key(anchor.quote.as_deref().unwrap_or(""));
            let prefix = key(anchor.prefix.as_deref().unwrap_or(""));
            let suffix = key(anchor.suffix.as_deref().unwrap_or(""));
            let section = anchor.section.as_ref().and_then(|s| find_section(doc, s));
            let within = section.map(|h| {
                let end = doc
                    .headings
                    .iter()
                    .find(|n| n.at > h.at)
                    .map_or(doc.text.len(), |n| n.at);
                (h.at, end)
            });
            if let Some(at) = find_quote(&doc.text, &quote, &prefix, &suffix, within) {
                return place(Status::Anchored, section_at(doc, at));
            }
            match section {
                Some(h) => place(Status::Changed, Some(h)),
                None => place(Status::Stale, None),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.pragma_update(None, "foreign_keys", "ON").unwrap();
        c.execute_batch(SCHEMA).unwrap();
        c.execute_batch(SCHEMA).unwrap(); // idempotent
        c
    }

    fn line(quote: &str, section: &str) -> Anchor {
        Anchor {
            quote: Some(quote.into()),
            prefix: None,
            suffix: None,
            block: Some(1),
            section: Some(Section {
                id: slugify(section),
                text: section.into(),
            }),
        }
    }

    const V1: &str = "# Title\n\n## Plan\n\nWe ship the **first** cut on Monday.\n\nThen we test.\n\n## Risks\n\nThe `db_path` may move.\n";

    #[test]
    fn storage_round_trip() {
        let c = conn();
        let owner = Actor::new("owner");
        let new = New {
            path: "notes/a.md".into(),
            version: "v1".into(),
            kind: Kind::Line,
            anchor: line("first cut", "Plan"),
            body: "  Why Monday?  ".into(),
        };
        let made = create(&c, &owner, &new).unwrap();
        assert_eq!(made.body, "Why Monday?");
        assert_eq!(made.state, "open");
        assert_eq!(made.anchor.quote.as_deref(), Some("first cut"));
        // Any principal comments (the doc permission decides); each entry
        // keeps its author.
        let bot = Actor::new("bot:ops");
        let by_bot = create(&c, &bot, &new).unwrap();
        assert_eq!(by_bot.author, "bot:ops");
        let r = reply(&c, &bot, made.id, "Because of the release train.").unwrap();
        assert_eq!(r.replies.len(), 1);
        assert_eq!(r.replies[0].author, "bot:ops");
        let r = resolve(&c, &bot, made.id, Some("done in v2")).unwrap();
        assert_eq!(r.state, "resolved");
        assert_eq!(r.replies[1].kind, "resolve");
        assert_eq!(r.replies[1].body, "done in v2");
        // Resolving again adds nothing.
        assert_eq!(resolve(&c, &bot, made.id, None).unwrap().replies.len(), 2);
        assert!(list(&c, "notes/a.md", Filter::Unresolved)
            .unwrap()
            .iter()
            .all(|c| c.id != made.id));
        assert_eq!(list(&c, "notes/a.md", Filter::All).unwrap().len(), 2);
        // A reply to a resolved comment leaves it resolved; a bot reopens.
        let r = reply(&c, &owner, made.id, "one more thing").unwrap();
        assert_eq!(r.state, "resolved");
        let r = reopen(&c, &bot, made.id, None).unwrap();
        assert_eq!(r.state, "open");
        assert_eq!(r.replies.last().unwrap().author, "bot:ops");
        assert_eq!(list(&c, "notes/a.md", Filter::Open).unwrap().len(), 2);
        assert!(get(&c, 999).unwrap_err().to_string().ends_with("not found"));
        // A general comment keeps no anchor; an empty body is refused.
        let g = create(
            &c,
            &owner,
            &New {
                kind: Kind::General,
                anchor: line("x", "y"),
                ..new.clone()
            },
        )
        .unwrap();
        assert_eq!(g.anchor, Anchor::default());
        assert!(create(
            &c,
            &owner,
            &New {
                body: " ".into(),
                ..new.clone()
            }
        )
        .is_err());
        assert!(create(
            &c,
            &owner,
            &New {
                anchor: Anchor::default(),
                ..new.clone()
            }
        )
        .is_err());
        // Inline comments on Markdown only; any doc takes a general one.
        let html = New {
            path: "r/report.html".into(),
            ..new.clone()
        };
        let e = create(&c, &owner, &html).unwrap_err().to_string();
        assert!(e.contains("markdown docs only"), "{e}");
        let g = create(
            &c,
            &owner,
            &New {
                kind: Kind::General,
                anchor: Anchor::default(),
                ..html
            },
        )
        .unwrap();
        assert_eq!(g.path, "r/report.html");
        assert!(is_markdown("a/B.MD") && is_markdown("x.markdown") && !is_markdown("x.txt"));
    }

    #[test]
    fn remove_takes_the_thread_and_reply_removal_keeps_state_changes() {
        let c = conn();
        let owner = Actor::new("owner");
        let bot = Actor::new("bot:ops");
        let new = New {
            path: "notes/a.md".into(),
            version: "v1".into(),
            kind: Kind::General,
            anchor: Anchor::default(),
            body: "Root".into(),
        };
        let root = create(&c, &bot, &new).unwrap();
        let keep = create(&c, &bot, &new).unwrap();
        reply(&c, &owner, root.id, "First").unwrap();
        let r = reply(&c, &bot, root.id, "Second").unwrap();
        let resolved = resolve(&c, &owner, root.id, Some("done")).unwrap();
        let second = r.replies[1].id;
        let note = resolved.replies[2].id;
        // A reply goes alone; a state change is not a reply.
        let after = remove_reply(&c, root.id, second).unwrap();
        assert_eq!(after.replies.len(), 2);
        assert!(after.replies.iter().all(|x| x.id != second));
        let e = remove_reply(&c, root.id, note).unwrap_err().to_string();
        assert!(e.contains("not a reply"), "{e}");
        let e = remove_reply(&c, keep.id, after.replies[0].id)
            .unwrap_err()
            .to_string();
        assert!(e.contains("not found"), "{e}");
        // The root goes with its whole thread; other comments stay.
        let gone = remove(&c, root.id).unwrap();
        assert_eq!(gone.body, "Root");
        assert!(get(&c, root.id).is_err());
        let left: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM doc_comment_replies WHERE comment_id = ?1",
                [root.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
        assert_eq!(list(&c, "notes/a.md", Filter::All).unwrap().len(), 1);
        assert!(remove(&c, root.id)
            .unwrap_err()
            .to_string()
            .contains("not found"));
    }

    #[test]
    fn markdown_text_and_headings() {
        let d = doc_text(V1);
        assert!(
            d.text.contains("We ship the first cut on Monday."),
            "{}",
            d.text
        );
        assert!(d.text.contains("The dbpath may move."));
        let ids: Vec<_> = d.headings.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["title", "plan", "risks"]);
        let h = &d.headings[1];
        assert!(d.text[h.at..].starts_with("Plan"));
    }

    #[test]
    fn repeated_subheadings_keep_their_ids() {
        let anchor = Anchor {
            section: Some(Section {
                id: "plan-1".into(),
                text: "Plan".into(),
            }),
            ..Anchor::default()
        };
        let doc = doc_text("#### Plan\n\n#### Plan\n");
        assert_eq!(locate(Kind::Section, &anchor, &doc).section, anchor.section);
    }

    #[test]
    fn relocates_a_moved_quote() {
        let a = line("first cut on Monday", "Plan");
        let v2 = "# Title\n\n## Risks\n\nThe `db_path` may move.\n\n## Plan\n\nThen we test.\n\nAfter that we ship the first cut on Monday.\n";
        let p = locate(Kind::Line, &a, &doc_text(v2));
        assert_eq!(p.status, Status::Anchored);
        assert_eq!(p.section.unwrap().id, "plan");
        // Moved to another section: found there.
        let v3 = "# Title\n\n## Plan\n\nTBD.\n\n## Risks\n\nWe ship the first cut on Monday.\n";
        let p = locate(Kind::Line, &a, &doc_text(v3));
        assert_eq!(p.status, Status::Anchored);
        assert_eq!(p.section.unwrap().id, "risks");
    }

    #[test]
    fn edited_quote_falls_back_to_its_section() {
        let a = line("first cut on Monday", "Plan");
        let v2 = "# Title\n\n## Plan\n\nWe ship the first cut on Tuesday.\n";
        let p = locate(Kind::Line, &a, &doc_text(v2));
        assert_eq!(p.status, Status::Changed);
        assert_eq!(p.section.unwrap().text, "Plan");
    }

    #[test]
    fn removed_section_is_stale_and_general_never() {
        let a = line("first cut on Monday", "Plan");
        let v2 = "# Title\n\n## Risks\n\nNothing.\n";
        let d = doc_text(v2);
        assert_eq!(locate(Kind::Line, &a, &d).status, Status::Stale);
        let s = Anchor {
            section: Some(Section {
                id: "plan".into(),
                text: "Plan".into(),
            }),
            ..Anchor::default()
        };
        assert_eq!(locate(Kind::Section, &s, &d).status, Status::Stale);
        assert_eq!(
            locate(Kind::Section, &s, &doc_text(V1)).status,
            Status::Anchored
        );
        assert_eq!(
            locate(Kind::General, &Anchor::default(), &doc_text("")).status,
            Status::Anchored
        );
    }

    #[test]
    fn context_picks_the_right_occurrence() {
        let d = doc_text("## A\n\nfix it now\n\n## B\n\nplease fix it today\n");
        let a = Anchor {
            quote: Some("fix it".into()),
            prefix: Some("please ".into()),
            suffix: Some(" today".into()),
            ..Anchor::default()
        };
        let p = locate(Kind::Line, &a, &d);
        assert_eq!(p.section.unwrap().id, "b");
    }

    #[test]
    fn reconcile_marks_stale_and_back() {
        let c = conn();
        let owner = Actor::new("owner");
        let made = create(
            &c,
            &owner,
            &New {
                path: "a.md".into(),
                version: "v1".into(),
                kind: Kind::Section,
                anchor: Anchor {
                    section: Some(Section {
                        id: "plan".into(),
                        text: "Plan".into(),
                    }),
                    ..Anchor::default()
                },
                body: "tighten".into(),
            },
        )
        .unwrap();
        let gen = create(
            &c,
            &owner,
            &New {
                path: "a.md".into(),
                version: "v1".into(),
                kind: Kind::General,
                anchor: Anchor::default(),
                body: "overall".into(),
            },
        )
        .unwrap();
        let gone = doc_text("# T\n\n## Other\n");
        assert_eq!(reconcile(&c, "a.md", "v2", &gone).unwrap(), vec![made.id]);
        assert_eq!(get(&c, made.id).unwrap().state, "stale");
        assert_eq!(get(&c, gen.id).unwrap().state, "open");
        assert_eq!(list(&c, "a.md", Filter::Unresolved).unwrap().len(), 2);
        assert_eq!(list(&c, "a.md", Filter::Stale).unwrap().len(), 1);
        let back = doc_text(V1);
        assert_eq!(reconcile(&c, "a.md", "v3", &back).unwrap(), vec![made.id]);
        let c1 = get(&c, made.id).unwrap();
        assert_eq!(c1.state, "open");
        assert_eq!(
            c1.replies
                .iter()
                .map(|r| r.kind.as_str())
                .collect::<Vec<_>>(),
            ["stale", "unstale"]
        );
    }

    #[test]
    fn a_repeated_cell_value_stays_in_its_section() {
        // Repeated quote: "book_code" in a list in section 2 and in a
        // table cell in section 3.3; a cell comment saved with no context.
        let md = "## 2. Architecture\n\ntitle, author, book_code, publisher\n\n\
            ### 3.3 Keys\n\n| Field | Rule |\n|---|---|\n| book_code | UNIQUE (shelf, code) |\n\n\
            ### 3.4 Names\n\ninvalid book_code rows\n";
        let doc = doc_text(md);
        let cell = Anchor {
            quote: Some("book_code".into()),
            prefix: Some(String::new()),
            suffix: Some(String::new()),
            block: Some(7),
            section: Some(Section {
                id: "33-keys".into(),
                text: "3.3 Keys".into(),
            }),
        };
        let p = locate(Kind::Line, &cell, &doc);
        assert_eq!(p.status, Status::Anchored);
        assert_eq!(p.section.unwrap().id, "33-keys");
        // Its section gone: the best context anywhere.
        let elsewhere = Anchor {
            prefix: Some("invalid".into()),
            section: Some(Section {
                id: "gone".into(),
                text: "Gone".into(),
            }),
            ..cell.clone()
        };
        assert_eq!(
            locate(Kind::Line, &elsewhere, &doc).section.unwrap().id,
            "34-names"
        );
        // The section is a preference, not a limit: a quote moved out of it
        // is still found.
        let moved = Anchor {
            quote: Some("title, author".into()),
            ..cell
        };
        let p = locate(Kind::Line, &moved, &doc);
        assert_eq!(
            (p.status, p.section.unwrap().id.as_str()),
            (Status::Anchored, "2-architecture")
        );
    }

    #[test]
    fn ask_note_names_the_comments_and_the_commands() {
        let c = conn();
        let owner = Actor::new("owner");
        let new = |body: &str| New {
            path: "notes/a.md".into(),
            version: "v1".into(),
            kind: Kind::General,
            anchor: Anchor::default(),
            body: body.into(),
        };
        let a = create(&c, &owner, &new("one")).unwrap();
        let b = create(&c, &owner, &new("two")).unwrap();
        let note = ask_note("notes/a.md", &[a.id, b.id], Some("http://axe/d/notes/a.md"));
        assert_eq!(
            note,
            "Please handle the open comments on doc notes/a.md (2 open: #1, #2).\n\
             Read them: axe doc comment list notes/a.md\n\
             Put the content in the doc (axe doc set); reply in one short line (done / changed in section X): \
             axe doc comment reply <id> --body \"...\" or resolve <id> --note \"...\"; acks and results go where I get notified (Telegram if paired), not the threads.\n\
             Page: http://axe/d/notes/a.md"
        );
        assert!(!ask_note("x.md", &[], None).contains("Page:"));
    }

    #[test]
    fn keys_and_slugs_match_the_dashboard() {
        assert_eq!(key("  a **b**\n\t `c_d` "), "a b cd");
        assert_eq!(slugify("1. Objective & Plan"), "1-objective--plan");
        assert_eq!(slugify("!!!"), "section");
    }
}
