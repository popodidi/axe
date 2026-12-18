//! Shared metadata-only SQLite substring search index for bots, tasks, docs,
//! and blobs (`GET /api/search`).
//!
//! Design contract:
//! - Metadata only (names, titles, paths, recorded filenames, MIME, owner,
//!   timestamps). Never indexes task bodies, doc bodies, or chat message text.
//! - Symmetric Unicode NFKC + case-fold normalization on both indexed FTS5
//!   columns (`norm_title`, `norm_path_or_id`, `norm_owner`, `norm_mime`) and
//!   incoming queries so trigram and short-query matching never disagree.
//! - Query execution paths by normalized Unicode codepoint length:
//!   - `0` chars: contextual B-tree recents.
//!   - `1` char: exact ID + B-tree prefix suggestions with honest hint when 0 hits.
//!   - `2` chars (incl. 2-char CJK like `"文件"` in `"設計文件"`): exact ID/title
//!     priority + `instr(norm_text, ?)` short-query substring path.
//!   - `>= 3` chars: FTS5 `trigram` with escaped literal tokens (+ `instr` for
//!     any mixed short tokens in multi-word queries) and exact-ID boost.
//! - Hard result caps, deterministic keyset pagination, and SQLite
//!   `progress_handler` time-budget / cancellation guardrails that surface
//!   `status: "truncated"` rather than false empty or complete results.
//! - Per-kind IAM is checked before SQL execution, ranking, and limits.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rusqlite::{
    params, types::Value as SqlValue, Connection, OptionalExtension, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::db::Db;
use crate::iam;

/// Additive v58 schema for the rebuildable search index.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS search_resources (
    kind            TEXT NOT NULL,
    ref_id          TEXT NOT NULL,
    title           TEXT NOT NULL,
    path_or_id      TEXT NOT NULL,
    subtitle        TEXT NOT NULL DEFAULT '',
    norm_title      TEXT NOT NULL,
    norm_path_or_id TEXT NOT NULL,
    norm_owner      TEXT NOT NULL DEFAULT '',
    norm_mime       TEXT NOT NULL DEFAULT '',
    norm_text       TEXT NOT NULL,
    owner           TEXT NOT NULL DEFAULT '',
    chat_id         INTEGER,
    archived        INTEGER NOT NULL DEFAULT 0,
    updated_at      TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (kind, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_search_resources_kind_updated
    ON search_resources(kind, updated_at DESC, ref_id ASC);
CREATE INDEX IF NOT EXISTS idx_search_resources_kind_chat_updated
    ON search_resources(kind, chat_id, updated_at DESC, ref_id ASC);
CREATE INDEX IF NOT EXISTS idx_search_resources_kind_norm_title
    ON search_resources(kind, norm_title, ref_id ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_resources_fts USING fts5(
    norm_title,
    norm_path_or_id,
    norm_owner,
    norm_mime,
    content='search_resources',
    content_rowid='rowid',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS search_resources_ai AFTER INSERT ON search_resources BEGIN
    INSERT INTO search_resources_fts(rowid, norm_title, norm_path_or_id, norm_owner, norm_mime)
    VALUES (new.rowid, new.norm_title, new.norm_path_or_id, new.norm_owner, new.norm_mime);
END;

CREATE TRIGGER IF NOT EXISTS search_resources_ad AFTER DELETE ON search_resources BEGIN
    INSERT INTO search_resources_fts(search_resources_fts, rowid, norm_title, norm_path_or_id, norm_owner, norm_mime)
    VALUES ('delete', old.rowid, old.norm_title, old.norm_path_or_id, old.norm_owner, old.norm_mime);
END;

CREATE TRIGGER IF NOT EXISTS search_resources_au AFTER UPDATE ON search_resources BEGIN
    INSERT INTO search_resources_fts(search_resources_fts, rowid, norm_title, norm_path_or_id, norm_owner, norm_mime)
    VALUES ('delete', old.rowid, old.norm_title, old.norm_path_or_id, old.norm_owner, old.norm_mime);
    INSERT INTO search_resources_fts(rowid, norm_title, norm_path_or_id, norm_owner, norm_mime)
    VALUES (new.rowid, new.norm_title, new.norm_path_or_id, new.norm_owner, new.norm_mime);
END;

CREATE TABLE IF NOT EXISTS search_index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// Current backfill format version stored in `search_index_meta`.
const BACKFILL_VERSION: &str = "1";
const META_BACKFILL_STATE: &str = "backfill_state";
const META_BACKFILL_VERSION: &str = "backfill_version";
const META_DOCS_HEAD: &str = "docs_head";

/// Default bounded chunk size for batched backfill/rebuild transactions so
/// concurrent chat writes are not starved.
pub const DEFAULT_BATCH_SIZE: usize = 250;

/// Default query execution time budget before returning `status: "truncated"`.
pub const DEFAULT_TIME_BUDGET: Duration = Duration::from_millis(250);

/// Hard caps for search responses.
pub const MULTI_KIND_DEFAULT_LIMIT: usize = 5;
pub const MULTI_KIND_MAX_LIMIT: usize = 5;
pub const MULTI_KIND_GLOBAL_CAP: usize = 20;
pub const SINGLE_KIND_DEFAULT_LIMIT: usize = 15;
pub const SINGLE_KIND_MAX_LIMIT: usize = 25;

/// Candidate fetch cap per kind inside SQLite before ranking/slicing.
const CANDIDATE_CAP: usize = 500;

/// Maximum bytes read from each doc blob when extracting frontmatter / `# H1`.
const DOC_HEADER_BYTES: usize = 2048;

/// Resource kinds supported by v1 shared search.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SearchKind {
    Bot,
    Task,
    Doc,
    Blob,
}

impl SearchKind {
    pub const ALL: [SearchKind; 4] = [
        SearchKind::Bot,
        SearchKind::Task,
        SearchKind::Doc,
        SearchKind::Blob,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            SearchKind::Bot => "bot",
            SearchKind::Task => "task",
            SearchKind::Doc => "doc",
            SearchKind::Blob => "blob",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "bot" | "bots" => Some(SearchKind::Bot),
            "task" | "tasks" => Some(SearchKind::Task),
            "doc" | "docs" => Some(SearchKind::Doc),
            "blob" | "blobs" => Some(SearchKind::Blob),
            _ => None,
        }
    }

    /// IAM permission required to search this kind.
    pub fn iam_perm(self) -> &'static str {
        match self {
            SearchKind::Bot => "bot.read",
            SearchKind::Task => "task.rw",
            SearchKind::Doc => "doc.rw",
            SearchKind::Blob => "blob.rw",
        }
    }
}

/// One matched resource returned by `GET /api/search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SearchItem {
    #[serde(rename = "ref")]
    pub ref_str: String,
    pub kind: SearchKind,
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub path_or_id: String,
    pub owner: String,
    pub archived: bool,
    pub updated_at: String,
}

/// Per-kind facet status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum FacetStatus {
    Ok,
    Denied,
    Truncated,
    Stale,
    Error,
}

/// Per-kind status, pagination cursor, and optional quiet hint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SearchFacet {
    pub status: FacetStatus,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// Response body of `GET /api/search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SearchResponse {
    pub q: String,
    pub items: Vec<SearchItem>,
    pub facets: BTreeMap<String, SearchFacet>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Input parameters for [`query`].
#[derive(Debug, Clone)]
pub struct SearchRequest<'a> {
    pub q: &'a str,
    pub kinds: Vec<SearchKind>,
    /// Optional chat ID for contextual ranking boost ONLY (never broadens
    /// authorization; caller membership must be checked before setting).
    pub scope_chat_id: Option<i64>,
    /// Optional bot principal (`bot:<name>`) in the active chat for ranking boost.
    pub scope_chat_bot: Option<&'a str>,
    pub limit: Option<usize>,
    pub cursor: Option<&'a str>,
    pub time_budget: Duration,
    pub cancel: Option<Arc<AtomicBool>>,
    /// Set true when `docs.git` incremental sync failed and docs index may lag.
    pub docs_stale: bool,
}

impl<'a> Default for SearchRequest<'a> {
    fn default() -> Self {
        Self {
            q: "",
            kinds: SearchKind::ALL.to_vec(),
            scope_chat_id: None,
            scope_chat_bot: None,
            limit: None,
            cursor: None,
            time_budget: DEFAULT_TIME_BUDGET,
            cancel: None,
            docs_stale: false,
        }
    }
}

/// Deterministic keyset pagination cursor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CursorKey {
    rank: i32,
    archived: i32,
    boost: i32,
    updated_at: String,
    ref_id: String,
}

impl CursorKey {
    fn encode(&self) -> String {
        let json = serde_json::to_vec(self).unwrap_or_default();
        URL_SAFE_NO_PAD.encode(json)
    }

    fn decode(s: &str) -> Result<Self> {
        let bytes = URL_SAFE_NO_PAD
            .decode(s.as_bytes())
            .map_err(|_| anyhow!("invalid search cursor"))?;
        serde_json::from_slice(&bytes).map_err(|_| anyhow!("invalid search cursor"))
    }
}

/// Symmetric Unicode NFKC + case-fold + whitespace normalization used on BOTH
/// indexed metadata fields and incoming search queries.
pub fn normalize(input: &str) -> String {
    let folded: String = input.nfkc().flat_map(char::to_lowercase).collect();
    let mut out = String::with_capacity(folded.len());
    let mut in_space = true;
    for ch in folded.chars() {
        if ch.is_whitespace() {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Upper bound for a B-tree prefix range `col >= prefix AND col < prefix_upper_bound(prefix)`.
fn prefix_upper_bound(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(last) = chars.pop() {
        if let Some(next) = char::from_u32(last as u32 + 1) {
            chars.push(next);
            return Some(chars.into_iter().collect());
        }
    }
    None
}

/// Escapes one literal token for FTS5 `trigram` MATCH syntax by wrapping in
/// double quotes and doubling any embedded `"` characters.
pub fn escape_fts5_literal(token: &str) -> String {
    let mut out = String::with_capacity(token.len() + 2);
    out.push('"');
    for ch in token.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

/// Builds an FTS5 `MATCH` expression requiring all `>= 3`-codepoint tokens to
/// appear literally (`"tok1" AND "tok2"`).
pub fn build_fts5_query(tokens: &[&str]) -> Option<String> {
    let long: Vec<String> = tokens
        .iter()
        .copied()
        .filter(|t| t.chars().count() >= 3)
        .map(escape_fts5_literal)
        .collect();
    if long.is_empty() {
        None
    } else {
        Some(long.join(" AND "))
    }
}

/// Checks per-kind IAM authorization upfront before any SQL resolution.
/// When `iam_ctx` is `None` (open/owner caller), every requested kind is allowed.
pub fn allowed_kinds(
    conn: &Connection,
    iam_ctx: Option<&iam::Ctx>,
    requested: &[SearchKind],
) -> Result<(Vec<SearchKind>, Vec<SearchKind>)> {
    let mut allowed = Vec::with_capacity(requested.len());
    let mut denied = Vec::new();
    for &kind in requested {
        let ok = match iam_ctx {
            None => true,
            Some(ctx) => iam::check(conn, ctx, kind.iam_perm(), "*")?,
        };
        if ok {
            allowed.push(kind);
        } else {
            denied.push(kind);
        }
    }
    Ok((allowed, denied))
}

#[derive(Debug, Clone)]
struct RawRow {
    kind: SearchKind,
    ref_id: String,
    title: String,
    path_or_id: String,
    subtitle: String,
    norm_title: String,
    norm_path_or_id: String,
    norm_text: String,
    owner: String,
    chat_id: Option<i64>,
    archived: i32,
    updated_at: String,
}

#[derive(Debug, Clone)]
struct RankedRow {
    key: CursorKey,
    item: SearchItem,
}

fn is_word_start_match(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(needle) {
        let abs = start + pos;
        if abs == 0 {
            return true;
        }
        if let Some(prev) = haystack[..abs].chars().next_back() {
            if matches!(prev, ' ' | '/' | '-' | '_' | '.' | ':' | '(' | '[' | '{') {
                return true;
            }
        }
        start = abs + needle.len();
    }
    false
}

fn score_row(
    row: &RawRow,
    norm_q: &str,
    tokens: &[&str],
    scope_chat_id: Option<i64>,
    scope_chat_bot: Option<&str>,
) -> RankedRow {
    let chat_boost = (scope_chat_id.is_some() && row.chat_id == scope_chat_id)
        || (scope_chat_bot.is_some()
            && (row.owner == scope_chat_bot.unwrap_or_default()
                || (row.kind == SearchKind::Bot
                    && format!("bot:{}", row.ref_id) == scope_chat_bot.unwrap_or_default())));

    let rank = if norm_q.is_empty() {
        if chat_boost {
            0
        } else {
            1
        }
    } else if row.ref_id.eq_ignore_ascii_case(norm_q)
        || row.norm_path_or_id == norm_q
        || row.norm_title == norm_q
    {
        0
    } else if chat_boost
        && (row.norm_title.starts_with(norm_q) || row.norm_path_or_id.starts_with(norm_q))
    {
        1
    } else if row.norm_title.starts_with(norm_q)
        || row.norm_path_or_id.starts_with(norm_q)
        || (tokens.len() > 1 && tokens.iter().all(|t| row.norm_title.contains(t)))
    {
        2
    } else if is_word_start_match(&row.norm_title, norm_q)
        || is_word_start_match(&row.norm_path_or_id, norm_q)
        || (tokens.len() > 1
            && tokens
                .iter()
                .all(|t| is_word_start_match(&row.norm_text, t)))
    {
        3
    } else {
        4
    };

    let key = CursorKey {
        rank,
        archived: row.archived,
        boost: if chat_boost { 0 } else { 1 },
        updated_at: row.updated_at.clone(),
        ref_id: row.ref_id.clone(),
    };
    let item = SearchItem {
        ref_str: format!("{}:{}", row.kind.as_str(), row.ref_id),
        kind: row.kind,
        id: row.ref_id.clone(),
        title: row.title.clone(),
        subtitle: row.subtitle.clone(),
        path_or_id: row.path_or_id.clone(),
        owner: row.owner.clone(),
        archived: row.archived != 0,
        updated_at: row.updated_at.clone(),
    };
    RankedRow { key, item }
}

fn cmp_cursor(a: &CursorKey, b: &CursorKey) -> std::cmp::Ordering {
    a.rank
        .cmp(&b.rank)
        .then_with(|| a.archived.cmp(&b.archived))
        .then_with(|| a.boost.cmp(&b.boost))
        .then_with(|| b.updated_at.cmp(&a.updated_at))
        .then_with(|| a.ref_id.cmp(&b.ref_id))
}

fn is_interrupted(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(e, _) if e.code == rusqlite::ErrorCode::OperationInterrupted
    )
}

/// Runs a shared metadata-only search query with upfront per-kind IAM checks,
/// normalized substring/trigram/short-query execution, hard caps, stable
/// pagination, and time-budget/cancellation guardrails.
pub fn query(
    conn: &Connection,
    iam_ctx: Option<&iam::Ctx>,
    req: &SearchRequest<'_>,
) -> Result<SearchResponse> {
    let mut kinds = Vec::new();
    for &k in &req.kinds {
        if !kinds.contains(&k) {
            kinds.push(k);
        }
    }
    if kinds.is_empty() {
        kinds = SearchKind::ALL.to_vec();
    }

    let single_kind = kinds.len() == 1;
    let per_kind_limit = if single_kind {
        req.limit
            .unwrap_or(SINGLE_KIND_DEFAULT_LIMIT)
            .clamp(1, SINGLE_KIND_MAX_LIMIT)
    } else {
        req.limit
            .unwrap_or(MULTI_KIND_DEFAULT_LIMIT)
            .clamp(1, MULTI_KIND_MAX_LIMIT)
    };
    let global_cap = if single_kind {
        SINGLE_KIND_MAX_LIMIT
    } else {
        MULTI_KIND_GLOBAL_CAP.min(kinds.len() * per_kind_limit)
    };

    let after_cursor = match req.cursor {
        Some(c) if !c.trim().is_empty() => Some(CursorKey::decode(c.trim())?),
        _ => None,
    };

    let (allowed, denied) = allowed_kinds(conn, iam_ctx, &kinds)?;
    let mut facets: BTreeMap<String, SearchFacet> = BTreeMap::new();
    for k in denied {
        facets.insert(
            k.as_str().to_string(),
            SearchFacet {
                status: FacetStatus::Denied,
                has_more: false,
                next_cursor: None,
                hint: None,
            },
        );
    }

    let norm_q = normalize(req.q);
    let q_chars = norm_q.chars().count();
    let tokens: Vec<&str> = norm_q.split_whitespace().collect();

    let deadline = Instant::now() + req.time_budget;

    // Install SQLite progress handler so long scans interrupt cleanly on
    // budget expiry or caller cancellation.
    let cancel_clone = req.cancel.clone();
    conn.progress_handler(
        1000,
        Some(move || {
            if let Some(ref c) = cancel_clone {
                if c.load(Ordering::Relaxed) {
                    return true;
                }
            }
            Instant::now() >= deadline
        }),
    );

    let mut all_items: Vec<SearchItem> = Vec::new();
    let mut top_next_cursor: Option<String> = None;

    let run_result = (|| -> Result<()> {
        for kind in allowed {
            if let Some(ref c) = req.cancel {
                if c.load(Ordering::Relaxed) {
                    return Err(anyhow!("search cancelled"));
                }
            }
            if Instant::now() >= deadline {
                facets.insert(
                    kind.as_str().to_string(),
                    SearchFacet {
                        status: FacetStatus::Truncated,
                        has_more: true,
                        next_cursor: None,
                        hint: Some(
                            "Search time budget reached — refine query for complete results".into(),
                        ),
                    },
                );
                continue;
            }

            let fetch = fetch_kind_candidates(
                conn,
                kind,
                &norm_q,
                q_chars,
                &tokens,
                req.scope_chat_id,
                per_kind_limit,
            );

            let (rows, was_truncated) = match fetch {
                Ok(r) => r,
                Err(e) => {
                    if let Some(sql_err) = e.downcast_ref::<rusqlite::Error>() {
                        if is_interrupted(sql_err) {
                            if req
                                .cancel
                                .as_ref()
                                .is_some_and(|c| c.load(Ordering::Relaxed))
                            {
                                return Err(anyhow!("search cancelled"));
                            }
                            facets.insert(
                                kind.as_str().to_string(),
                                SearchFacet {
                                    status: FacetStatus::Truncated,
                                    has_more: true,
                                    next_cursor: None,
                                    hint: Some(
                                        "Search time budget reached — refine query for complete results"
                                            .into(),
                                    ),
                                },
                            );
                            continue;
                        }
                    }
                    return Err(e);
                }
            };

            let mut ranked: Vec<RankedRow> = rows
                .iter()
                .map(|r| score_row(r, &norm_q, &tokens, req.scope_chat_id, req.scope_chat_bot))
                .collect();
            ranked.sort_by(|a, b| cmp_cursor(&a.key, &b.key));

            if let Some(ref cur) = after_cursor {
                ranked.retain(|r| cmp_cursor(&r.key, cur) == std::cmp::Ordering::Greater);
            }

            let has_more = ranked.len() > per_kind_limit || was_truncated;
            let page: Vec<RankedRow> = ranked.into_iter().take(per_kind_limit).collect();
            let next_cursor = if has_more {
                page.last().map(|r| r.key.encode())
            } else {
                None
            };

            let hint = if q_chars == 1 && page.is_empty() && !was_truncated {
                Some("Keep typing for substring matches".into())
            } else {
                None
            };

            let status = if was_truncated {
                FacetStatus::Truncated
            } else if kind == SearchKind::Doc && req.docs_stale {
                FacetStatus::Stale
            } else {
                FacetStatus::Ok
            };

            if single_kind {
                top_next_cursor = next_cursor.clone();
            }

            facets.insert(
                kind.as_str().to_string(),
                SearchFacet {
                    status,
                    has_more,
                    next_cursor,
                    hint,
                },
            );

            for r in page {
                if all_items.len() < global_cap {
                    all_items.push(r.item);
                }
            }
        }
        Ok(())
    })();

    // Always clear the progress handler before returning so the pooled
    // connection is left clean for future queries.
    conn.progress_handler(0, None::<fn() -> bool>);

    run_result?;

    Ok(SearchResponse {
        q: req.q.to_string(),
        items: all_items,
        facets,
        next_cursor: top_next_cursor,
    })
}

fn row_from_sql(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawRow> {
    let kind_s: String = r.get(0)?;
    let kind = SearchKind::parse(&kind_s).unwrap_or(SearchKind::Task);
    Ok(RawRow {
        kind,
        ref_id: r.get(1)?,
        title: r.get(2)?,
        path_or_id: r.get(3)?,
        subtitle: r.get(4)?,
        norm_title: r.get(5)?,
        norm_path_or_id: r.get(6)?,
        norm_text: r.get(7)?,
        owner: r.get(8)?,
        chat_id: r.get(9)?,
        archived: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

const SELECT_COLS: &str = "r.kind, r.ref_id, r.title, r.path_or_id, r.subtitle, \
    r.norm_title, r.norm_path_or_id, r.norm_text, r.owner, r.chat_id, r.archived, r.updated_at";

fn fetch_kind_candidates(
    conn: &Connection,
    kind: SearchKind,
    norm_q: &str,
    q_chars: usize,
    tokens: &[&str],
    scope_chat_id: Option<i64>,
    per_kind_limit: usize,
) -> Result<(Vec<RawRow>, bool)> {
    let kind_s = kind.as_str();
    let fetch_cap = CANDIDATE_CAP.max(per_kind_limit + 1);
    let mut rows_by_id: HashMap<String, RawRow> = HashMap::new();
    let mut truncated = false;

    // 0-char query: contextual B-tree recents.
    if q_chars == 0 {
        let mut out = Vec::new();
        if let Some(cid) = scope_chat_id {
            let sql = format!(
                "SELECT {SELECT_COLS} FROM search_resources r
                 WHERE r.kind = ?1 AND r.chat_id = ?2
                 ORDER BY r.updated_at DESC, r.ref_id ASC
                 LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            for r in stmt.query_map(
                params![kind_s, cid, (per_kind_limit + 1) as i64],
                row_from_sql,
            )? {
                let row = r?;
                rows_by_id.insert(row.ref_id.clone(), row);
            }
        }
        let sql = format!(
            "SELECT {SELECT_COLS} FROM search_resources r
             WHERE r.kind = ?1
             ORDER BY r.updated_at DESC, r.ref_id ASC
             LIMIT ?2"
        );
        let mut stmt = conn.prepare(&sql)?;
        for r in stmt.query_map(
            params![kind_s, (per_kind_limit * 2 + 2) as i64],
            row_from_sql,
        )? {
            let row = r?;
            rows_by_id.entry(row.ref_id.clone()).or_insert(row);
        }
        out.extend(rows_by_id.into_values());
        return Ok((out, false));
    }

    // Exact ref_id lookup (always fast via PRIMARY KEY (kind, ref_id)).
    {
        let sql = format!(
            "SELECT {SELECT_COLS} FROM search_resources r WHERE r.kind = ?1 AND r.ref_id = ?2 LIMIT 1"
        );
        if let Some(row) = conn
            .query_row(&sql, params![kind_s, norm_q], row_from_sql)
            .optional()?
        {
            rows_by_id.insert(row.ref_id.clone(), row);
        }
    }

    // 1-char query: B-tree prefix on (kind, ref_id) and (kind, norm_title).
    if q_chars == 1 {
        if let Some(upper) = prefix_upper_bound(norm_q) {
            let sql_id = format!(
                "SELECT {SELECT_COLS} FROM search_resources r
                 WHERE r.kind = ?1 AND r.ref_id >= ?2 AND r.ref_id < ?3
                 ORDER BY r.ref_id ASC
                 LIMIT ?4"
            );
            let mut stmt = conn.prepare(&sql_id)?;
            for r in stmt.query_map(
                params![kind_s, norm_q, upper, (fetch_cap + 1) as i64],
                row_from_sql,
            )? {
                let row = r?;
                rows_by_id.entry(row.ref_id.clone()).or_insert(row);
            }

            let sql_title = format!(
                "SELECT {SELECT_COLS} FROM search_resources r
                 WHERE r.kind = ?1 AND r.norm_title >= ?2 AND r.norm_title < ?3
                 ORDER BY r.norm_title ASC, r.ref_id ASC
                 LIMIT ?4"
            );
            let mut stmt = conn.prepare(&sql_title)?;
            for r in stmt.query_map(
                params![kind_s, norm_q, upper, (fetch_cap + 1) as i64],
                row_from_sql,
            )? {
                let row = r?;
                rows_by_id.entry(row.ref_id.clone()).or_insert(row);
            }
        }
        if rows_by_id.len() > fetch_cap {
            truncated = true;
        }
        return Ok((rows_by_id.into_values().collect(), truncated));
    }

    // >= 3-char FTS5 trigram path (when at least one token has >= 3 codepoints).
    if let Some(fts_expr) = build_fts5_query(tokens) {
        let short_tokens: Vec<&str> = tokens
            .iter()
            .copied()
            .filter(|t| t.chars().count() < 3)
            .collect();

        let mut sql = format!(
            "SELECT {SELECT_COLS}
             FROM search_resources_fts f
             JOIN search_resources r ON r.rowid = f.rowid
             WHERE search_resources_fts MATCH ?1 AND r.kind = ?2"
        );
        let mut bind_vals: Vec<SqlValue> =
            vec![SqlValue::Text(fts_expr), SqlValue::Text(kind_s.to_string())];
        for (i, st) in short_tokens.iter().enumerate() {
            sql.push_str(&format!(" AND instr(r.norm_text, ?{}) > 0", i + 3));
            bind_vals.push(SqlValue::Text((*st).to_string()));
        }
        sql.push_str(&format!(
            " ORDER BY r.archived ASC, r.updated_at DESC, r.ref_id ASC LIMIT ?{}",
            bind_vals.len() + 1
        ));
        bind_vals.push(SqlValue::Integer((fetch_cap + 1) as i64));

        let mut stmt = conn.prepare(&sql)?;
        let mut count = 0usize;
        for r in stmt.query_map(rusqlite::params_from_iter(bind_vals), row_from_sql)? {
            let row = r?;
            count += 1;
            rows_by_id.entry(row.ref_id.clone()).or_insert(row);
        }
        if count > fetch_cap {
            truncated = true;
        }
        return Ok((rows_by_id.into_values().collect(), truncated));
    }

    // Dedicated 2-char (and short multi-word) substring path using parameterized
    // `instr(r.norm_text, ?)` over `search_resources` filtered by `kind`.
    let mut sql = format!("SELECT {SELECT_COLS} FROM search_resources r WHERE r.kind = ?1");
    let mut bind_vals: Vec<SqlValue> = vec![SqlValue::Text(kind_s.to_string())];
    for (i, tok) in tokens.iter().enumerate() {
        sql.push_str(&format!(" AND instr(r.norm_text, ?{}) > 0", i + 2));
        bind_vals.push(SqlValue::Text((*tok).to_string()));
    }
    sql.push_str(&format!(
        " ORDER BY r.archived ASC, r.updated_at DESC, r.ref_id ASC LIMIT ?{}",
        bind_vals.len() + 1
    ));
    bind_vals.push(SqlValue::Integer((fetch_cap + 1) as i64));

    let mut stmt = conn.prepare(&sql)?;
    let mut count = 0usize;
    for r in stmt.query_map(rusqlite::params_from_iter(bind_vals), row_from_sql)? {
        let row = r?;
        count += 1;
        rows_by_id.entry(row.ref_id.clone()).or_insert(row);
    }
    if count > fetch_cap {
        truncated = true;
    }

    Ok((rows_by_id.into_values().collect(), truncated))
}

// ---------------------------------------------------------------------------
// Upsert / delete helpers (called inside authoritative SQLite transactions)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn upsert_row(
    conn: &Connection,
    kind: SearchKind,
    ref_id: &str,
    title: &str,
    path_or_id: &str,
    subtitle: &str,
    owner: &str,
    mime: &str,
    chat_id: Option<i64>,
    archived: bool,
    updated_at: &str,
    only_if_newer: bool,
) -> Result<()> {
    let norm_title = normalize(title);
    let norm_path_or_id = normalize(path_or_id);
    let norm_owner = normalize(owner);
    let norm_mime = normalize(mime);
    let norm_text = [
        norm_title.as_str(),
        norm_path_or_id.as_str(),
        norm_owner.as_str(),
        norm_mime.as_str(),
    ]
    .iter()
    .filter(|s| !s.is_empty())
    .copied()
    .collect::<Vec<_>>()
    .join(" ");

    let where_clause = if only_if_newer {
        " WHERE excluded.updated_at >= search_resources.updated_at"
    } else {
        ""
    };

    let sql = format!(
        "INSERT INTO search_resources
            (kind, ref_id, title, path_or_id, subtitle,
             norm_title, norm_path_or_id, norm_owner, norm_mime, norm_text,
             owner, chat_id, archived, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(kind, ref_id) DO UPDATE SET
            title           = excluded.title,
            path_or_id      = excluded.path_or_id,
            subtitle        = excluded.subtitle,
            norm_title      = excluded.norm_title,
            norm_path_or_id = excluded.norm_path_or_id,
            norm_owner      = excluded.norm_owner,
            norm_mime       = excluded.norm_mime,
            norm_text       = excluded.norm_text,
            owner           = excluded.owner,
            chat_id         = COALESCE(excluded.chat_id, search_resources.chat_id),
            archived        = excluded.archived,
            updated_at      = excluded.updated_at{where_clause}"
    );

    conn.execute(
        &sql,
        params![
            kind.as_str(),
            ref_id,
            title,
            path_or_id,
            subtitle,
            norm_title,
            norm_path_or_id,
            norm_owner,
            norm_mime,
            norm_text,
            owner,
            chat_id,
            if archived { 1 } else { 0 },
            updated_at,
        ],
    )?;
    Ok(())
}

/// Syncs one task row from the authoritative `tasks` table into `search_resources`.
pub fn upsert_task(conn: &Connection, task_id: i64) -> Result<()> {
    let row: Option<(String, String, Option<String>, String)> = conn
        .query_row(
            "SELECT title, state, owner, updated_at FROM tasks WHERE id = ?1",
            [task_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let id_s = task_id.to_string();
    let Some((title, state, owner, updated_at)) = row else {
        conn.execute(
            "DELETE FROM search_resources WHERE kind = 'task' AND ref_id = ?1",
            [id_s],
        )?;
        return Ok(());
    };
    let owner = owner.unwrap_or_default();
    let archived = state == "done" || state == "cancelled";
    let subtitle = format!("#{id_s} · {state}");
    upsert_row(
        conn,
        SearchKind::Task,
        &id_s,
        &title,
        &id_s,
        &subtitle,
        &owner,
        "",
        None,
        archived,
        &updated_at,
        false,
    )
}

/// Syncs one bot row from `bots` + `bot_events` into `search_resources`.
pub fn upsert_bot(conn: &Connection, name: &str) -> Result<()> {
    let row: Option<(i64, String, String)> = conn
        .query_row(
            "SELECT id, state, updated_at FROM bots WHERE name = ?1",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((bot_id, state, updated_at)) = row else {
        conn.execute(
            "DELETE FROM search_resources WHERE kind = 'bot' AND ref_id = ?1",
            [name],
        )?;
        return Ok(());
    };
    let archived: bool = conn
        .query_row(
            "SELECT COALESCE((SELECT kind = 'archive' FROM bot_events
              WHERE bot_id = ?1 AND kind IN ('archive', 'unarchive')
              ORDER BY id DESC LIMIT 1), 0)",
            [bot_id],
            |r| r.get(0),
        )
        .unwrap_or(false);
    let subtitle = if archived {
        "archived".to_string()
    } else {
        state
    };
    upsert_row(
        conn,
        SearchKind::Bot,
        name,
        name,
        name,
        &subtitle,
        &format!("bot:{name}"),
        "",
        None,
        archived,
        &updated_at,
        false,
    )
}

/// Removes `old_name` and indexes `new_name` inside the bot rename transaction.
pub fn rename_bot(conn: &Connection, old_name: &str, new_name: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM search_resources WHERE kind = 'bot' AND ref_id = ?1",
        [old_name],
    )?;
    upsert_bot(conn, new_name)
}

/// Syncs a blob's recorded metadata (filename, MIME, size, chat_id, timestamp).
#[allow(clippy::too_many_arguments)]
pub fn upsert_blob(
    conn: &Connection,
    sha256: &str,
    name: Option<&str>,
    mime: &str,
    size: u64,
    chat_id: Option<i64>,
    updated_at: &str,
) -> Result<()> {
    let short = &sha256[..sha256.len().min(12)];
    let title = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(short);
    let subtitle = format_blob_subtitle(mime, size);
    upsert_row(
        conn,
        SearchKind::Blob,
        sha256,
        title,
        sha256,
        &subtitle,
        "",
        mime,
        chat_id,
        false,
        updated_at,
        false,
    )
}

fn format_blob_subtitle(mime: &str, size: u64) -> String {
    let size_s = if size >= 1024 * 1024 {
        format!("{:.1} MB", size as f64 / (1024.0 * 1024.0))
    } else if size >= 1024 {
        format!("{} KB", (size + 511) / 1024)
    } else {
        format!("{size} B")
    };
    if mime.is_empty() {
        size_s
    } else {
        format!("{mime} · {size_s}")
    }
}

fn doc_title_for(path: &str, header: Option<&str>) -> String {
    if let Some(text) = header {
        let (title, _) = crate::refs::doc_meta(text);
        if let Some(t) = title.filter(|s| !s.trim().is_empty()) {
            return t;
        }
    }
    path.rsplit('/').next().unwrap_or(path).to_string()
}

// ---------------------------------------------------------------------------
// docs.git watermark reconciliation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocsSyncOutcome {
    UpToDate,
    Incremental { updated: usize, deleted: usize },
    Full { indexed: usize },
}

fn get_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM search_index_meta WHERE key = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()?)
}

fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO search_index_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Reconciles `docs.git` into `search_resources` using the `docs_head`
/// watermark. Performs an incremental diff when `docs_head` is an ancestor of
/// the current `HEAD`, or a full docs resync otherwise.
pub fn sync_docs(db: &Db, docs: &crate::doc::Store, batch_size: usize) -> Result<DocsSyncOutcome> {
    let head = docs.head_commit()?;
    let prev_head = {
        let (conn, _) = db.read();
        get_meta(&conn, META_DOCS_HEAD)?
    };

    match (&prev_head, &head) {
        (Some(p), Some(h)) if p == h => return Ok(DocsSyncOutcome::UpToDate),
        (None, None) => return Ok(DocsSyncOutcome::UpToDate),
        (Some(_), None) => {
            let (mut conn, _) = db.write();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute("DELETE FROM search_resources WHERE kind = 'doc'", [])?;
            tx.execute(
                "DELETE FROM search_index_meta WHERE key = ?1",
                [META_DOCS_HEAD],
            )?;
            tx.commit()?;
            return Ok(DocsSyncOutcome::Full { indexed: 0 });
        }
        _ => {}
    }

    let head = head.unwrap();
    let batch_size = batch_size.max(1);

    // Try incremental diff if prev_head exists and is an ancestor of head.
    if let Some(prev) = prev_head.as_deref() {
        if let Some(changes) = docs.diff_paths(prev, &head)? {
            let mut to_delete: Vec<String> = Vec::new();
            let mut to_upsert: Vec<String> = Vec::new();
            for (status, path, new_path) in changes {
                match status {
                    'D' => to_delete.push(path),
                    'R' => {
                        to_delete.push(path);
                        if let Some(np) = new_path {
                            to_upsert.push(np);
                        }
                    }
                    _ => to_upsert.push(path),
                }
            }

            let headers = docs.read_prefixes_at(&head, &to_upsert, DOC_HEADER_BYTES)?;
            let now = crate::db::now();
            let (mut conn, _) = db.write();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for p in &to_delete {
                tx.execute(
                    "DELETE FROM search_resources WHERE kind = 'doc' AND ref_id = ?1",
                    [p],
                )?;
            }
            for p in &to_upsert {
                let title = doc_title_for(p, headers.get(p).map(String::as_str));
                upsert_row(
                    &tx,
                    SearchKind::Doc,
                    p,
                    &title,
                    p,
                    p,
                    "",
                    "",
                    None,
                    false,
                    &now,
                    false,
                )?;
            }
            set_meta(&tx, META_DOCS_HEAD, &head)?;
            tx.commit()?;
            return Ok(DocsSyncOutcome::Incremental {
                updated: to_upsert.len(),
                deleted: to_delete.len(),
            });
        }
    }

    // Full docs sync in bounded batches.
    let entries = docs.list(None)?;
    let paths: Vec<String> = entries.iter().map(|e| e.path.clone()).collect();
    let headers = docs.read_prefixes_at(&head, &paths, DOC_HEADER_BYTES)?;
    let live_set: HashSet<&str> = paths.iter().map(String::as_str).collect();

    for chunk in entries.chunks(batch_size) {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for e in chunk {
            let title = doc_title_for(&e.path, headers.get(&e.path).map(String::as_str));
            upsert_row(
                &tx,
                SearchKind::Doc,
                &e.path,
                &title,
                &e.path,
                &e.path,
                "",
                "",
                None,
                false,
                &e.updated_at,
                false,
            )?;
        }
        tx.commit()?;
    }

    // Remove any stale doc rows not present in current HEAD, then advance watermark.
    {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Vec<String> = {
            let mut stmt = tx.prepare("SELECT ref_id FROM search_resources WHERE kind = 'doc'")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for p in existing {
            if !live_set.contains(p.as_str()) {
                tx.execute(
                    "DELETE FROM search_resources WHERE kind = 'doc' AND ref_id = ?1",
                    [p],
                )?;
            }
        }
        set_meta(&tx, META_DOCS_HEAD, &head)?;
        tx.commit()?;
    }

    Ok(DocsSyncOutcome::Full {
        indexed: entries.len(),
    })
}

// ---------------------------------------------------------------------------
// Batched backfill & idempotent rebuild
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RebuildStats {
    pub bots: usize,
    pub tasks: usize,
    pub docs: usize,
    pub blobs: usize,
}

/// Ensures the search index has completed initial backfill. Safe to call on
/// every startup: if an earlier backfill/rebuild was interrupted by a crash,
/// `backfill_state != "complete"` triggers a resumable batched rebuild.
pub fn ensure_backfilled(
    db: &Db,
    docs: Option<&crate::doc::Store>,
    blobs: Option<&crate::blob::Store>,
    batch_size: usize,
) -> Result<Option<RebuildStats>> {
    let (state, ver) = {
        let (conn, _) = db.read();
        (
            get_meta(&conn, META_BACKFILL_STATE)?,
            get_meta(&conn, META_BACKFILL_VERSION)?,
        )
    };
    if state.as_deref() == Some("complete") && ver.as_deref() == Some(BACKFILL_VERSION) {
        if let Some(d) = docs {
            let _ = sync_docs(db, d, batch_size);
        }
        return Ok(None);
    }
    let stats = rebuild_index(db, docs, blobs, batch_size)?;
    Ok(Some(stats))
}

/// Idempotent, batched full rebuild of `search_resources` + `search_resources_fts`
/// from authoritative sources (`bots`, `tasks`, `docs.git`, `chat_messages.attachments`,
/// `blob_refs`, and `blob::Store`).
///
/// Concurrent live writes during rebuild are preserved: backfill upserts use
/// `only_if_newer = true` so a newer live mutation is never overwritten by an
/// older snapshot row, and `backfill_state` stays `"in_progress"` until every
/// authoritative source finishes cleanly.
pub fn rebuild_index(
    db: &Db,
    docs: Option<&crate::doc::Store>,
    blobs: Option<&crate::blob::Store>,
    batch_size: usize,
) -> Result<RebuildStats> {
    let batch_size = batch_size.max(1);
    let mut stats = RebuildStats::default();

    {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        set_meta(&tx, META_BACKFILL_STATE, "in_progress")?;
        set_meta(&tx, META_BACKFILL_VERSION, BACKFILL_VERSION)?;
        tx.commit()?;
    }

    // 1. Bots
    let bot_rows: Vec<(String, String, String, bool)> = {
        let (conn, _) = db.read();
        let mut stmt = conn.prepare(
            "SELECT b.name, b.state, b.updated_at,
                COALESCE((SELECT e.kind = 'archive' FROM bot_events e
                          WHERE e.bot_id = b.id AND e.kind IN ('archive', 'unarchive')
                          ORDER BY e.id DESC LIMIT 1), 0)
             FROM bots b ORDER BY b.name ASC",
        )?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let live_bots: HashSet<&str> = bot_rows.iter().map(|r| r.0.as_str()).collect();
    for chunk in bot_rows.chunks(batch_size) {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (name, state, updated_at, archived) in chunk {
            let subtitle = if *archived {
                "archived".to_string()
            } else {
                state.clone()
            };
            upsert_row(
                &tx,
                SearchKind::Bot,
                name,
                name,
                name,
                &subtitle,
                &format!("bot:{name}"),
                "",
                None,
                *archived,
                updated_at,
                true,
            )?;
        }
        tx.commit()?;
    }
    stats.bots = bot_rows.len();

    // 2. Tasks (batched by id)
    let mut last_task_id: i64 = 0;
    let mut live_tasks: HashSet<String> = HashSet::new();
    loop {
        let batch: Vec<(i64, String, String, Option<String>, String)> = {
            let (conn, _) = db.read();
            let mut stmt = conn.prepare(
                "SELECT id, title, state, owner, updated_at FROM tasks
                 WHERE id > ?1 ORDER BY id ASC LIMIT ?2",
            )?;
            let rows = stmt
                .query_map(params![last_task_id, batch_size as i64], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        if batch.is_empty() {
            break;
        }
        last_task_id = batch.last().unwrap().0;
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (id, title, state, owner, updated_at) in &batch {
            let id_s = id.to_string();
            let owner_s = owner.as_deref().unwrap_or("");
            let archived = state == "done" || state == "cancelled";
            let subtitle = format!("#{id_s} · {state}");
            upsert_row(
                &tx,
                SearchKind::Task,
                &id_s,
                title,
                &id_s,
                &subtitle,
                owner_s,
                "",
                None,
                archived,
                updated_at,
                true,
            )?;
            live_tasks.insert(id_s);
        }
        tx.commit()?;
        stats.tasks += batch.len();
    }

    // 3. Docs (via docs.git watermark sync)
    if let Some(d) = docs {
        // Clear watermark before rebuild so full docs list is reconciled.
        {
            let (conn, _) = db.write();
            conn.execute(
                "DELETE FROM search_index_meta WHERE key = ?1",
                [META_DOCS_HEAD],
            )?;
        }
        if let DocsSyncOutcome::Full { indexed } = sync_docs(db, d, batch_size)? {
            stats.docs = indexed;
        }
    }

    // 4. Blobs: gather authoritative metadata from blob store + chat_messages.attachments
    //    + task event signed links.
    struct BlobEntry {
        name: Option<String>,
        mime: String,
        size: u64,
        chat_id: Option<i64>,
        updated_at: String,
    }
    let mut blob_map: BTreeMap<String, BlobEntry> = BTreeMap::new();

    if let Some(store) = blobs.filter(|s| s.is_local()) {
        for m in store.list()? {
            blob_map.insert(
                m.sha256,
                BlobEntry {
                    name: None,
                    mime: m.content_type,
                    size: m.size,
                    chat_id: None,
                    updated_at: m.created_at.unwrap_or_default(),
                },
            );
        }
    }

    // Overlay recorded filenames + chat_id from chat_messages.attachments (newest wins).
    {
        let (conn, _) = db.read();
        let mut stmt = conn.prepare(
            "SELECT m.chat_id, m.at,
                    json_extract(a.value, '$.sha256'),
                    json_extract(a.value, '$.name'),
                    json_extract(a.value, '$.mime'),
                    json_extract(a.value, '$.size')
             FROM chat_messages m, json_each(m.attachments) a
             WHERE m.attachments IS NOT NULL AND m.attachments != '' AND m.attachments != '[]'
             ORDER BY m.id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<i64>>(5)?,
            ))
        })?;
        for row in rows.flatten() {
            let (chat_id, created_at, Some(sha), name, mime, size) = row else {
                continue;
            };
            let entry = blob_map.entry(sha).or_insert_with(|| BlobEntry {
                name: None,
                mime: mime.clone().unwrap_or_default(),
                size: size.unwrap_or(0).max(0) as u64,
                chat_id: None,
                updated_at: created_at.clone(),
            });
            if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
                entry.name = Some(n);
            }
            if entry.mime.is_empty() {
                if let Some(m) = mime {
                    entry.mime = m;
                }
            }
            if entry.size == 0 {
                if let Some(sz) = size {
                    entry.size = sz.max(0) as u64;
                }
            }
            entry.chat_id = Some(chat_id);
            if created_at > entry.updated_at {
                entry.updated_at = created_at;
            }
        }
    }

    // Overlay filenames from task event signed links (`/b/<sha>/<name>`) when missing.
    {
        let (conn, _) = db.read();
        let mut stmt =
            conn.prepare("SELECT body, at FROM events WHERE body LIKE '%/b/%' ORDER BY id ASC")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows.flatten() {
            let (Some(body), at) = row else { continue };
            for (sha, name) in extract_signed_blob_links(&body) {
                if let Some(entry) = blob_map.get_mut(&sha) {
                    if entry.name.is_none() {
                        entry.name = name;
                    }
                    if at > entry.updated_at {
                        entry.updated_at = at.clone();
                    }
                }
            }
        }
    }

    let blob_vec: Vec<(String, BlobEntry)> = blob_map.into_iter().collect();
    let live_blobs: HashSet<&str> = blob_vec.iter().map(|(s, _)| s.as_str()).collect();
    for chunk in blob_vec.chunks(batch_size) {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (sha, b) in chunk {
            let short = &sha[..sha.len().min(12)];
            let title = b
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(short);
            let subtitle = format_blob_subtitle(&b.mime, b.size);
            upsert_row(
                &tx,
                SearchKind::Blob,
                sha,
                title,
                sha,
                &subtitle,
                "",
                &b.mime,
                b.chat_id,
                false,
                &b.updated_at,
                true,
            )?;
        }
        tx.commit()?;
    }
    stats.blobs = blob_vec.len();

    // Remove stale bot/task/blob rows that no longer exist in authoritative stores.
    {
        let (mut conn, _) = db.write();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Vec<(String, String)> = {
            let mut stmt = tx.prepare(
                "SELECT kind, ref_id FROM search_resources WHERE kind IN ('bot', 'task', 'blob')",
            )?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (kind, ref_id) in existing {
            let keep = match kind.as_str() {
                "bot" => live_bots.contains(ref_id.as_str()),
                "task" => live_tasks.contains(ref_id.as_str()),
                "blob" => live_blobs.contains(ref_id.as_str()),
                _ => true,
            };
            if !keep {
                tx.execute(
                    "DELETE FROM search_resources WHERE kind = ?1 AND ref_id = ?2",
                    params![kind, ref_id],
                )?;
            }
        }
        set_meta(&tx, META_BACKFILL_STATE, "complete")?;
        set_meta(&tx, META_BACKFILL_VERSION, BACKFILL_VERSION)?;
        tx.commit()?;
    }

    Ok(stats)
}

/// Extracts `(sha256, optional_filename)` pairs from `/b/<64-hex>[/<name>]` links.
fn extract_signed_blob_links(text: &str) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(idx) = rest.find("/b/") {
        rest = &rest[idx + 3..];
        if rest.len() < 64 {
            break;
        }
        let sha = &rest[..64];
        if !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let after = &rest[64..];
        let name = if let Some(after_slash) = after.strip_prefix('/') {
            let end = after_slash
                .find(|c: char| {
                    matches!(c, '?' | '#' | ')' | ']' | '"' | '\'' | '<' | '>') || c.is_whitespace()
                })
                .unwrap_or(after_slash.len());
            let raw = &after_slash[..end];
            (!raw.is_empty()).then(|| raw.to_string())
        } else {
            None
        };
        out.push((sha.to_ascii_lowercase(), name));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_nfkc_casefold_and_spaces() {
        assert_eq!(normalize("  ＡＢＣ  １２３ "), "abc 123");
        assert_eq!(normalize("設計文件"), "設計文件");
        assert_eq!(normalize("ﬁle\t\nName"), "file name");
    }

    #[test]
    fn fts5_literal_escaping_handles_syntax_and_quotes() {
        assert_eq!(escape_fts5_literal("foo\"bar"), "\"foo\"\"bar\"");
        assert_eq!(escape_fts5_literal("a*b:c-d"), "\"a*b:c-d\"");
        assert_eq!(
            build_fts5_query(&["design", "doc", "v2"]),
            Some("\"design\" AND \"doc\"".to_string())
        );
        assert_eq!(build_fts5_query(&["go", "文件"]), None);
    }
}
