//! Which of a bot's open board lines a task event relates to, so a task
//! wake can say so (`-> board item 436 (doc:...)`) and the bot updates the
//! line in the same run. Nobody tags tasks: the refs a task cites are read
//! from what it already has, at wake-render time, and compared with the
//! refs of the bot's open lines ([`crate::board`]). Nothing is stored.
//!
//! A task cites ([`refs_of`]):
//!
//! - `task:N`: its own id, the tasks it is blocked by, and task numbers in
//!   its title or spec written `task N`, `tasks N-M` (up to [`RANGE_CAP`]),
//!   `#N`, `task:N` or a task page URL (`/tasks/N`). `#N` right after
//!   `msg`, `card`, `button`, `PR` or `issue` (or in a list that follows
//!   one) is not a task.
//! - `goal:N`: the goal it is linked to (`--goal`), and goals named by
//!   `goal:NAME` or a goal page URL (`/goals/NAME`) in its title or spec.
//! - `doc:PATH`: every path-like word in its title or spec (a word with a
//!   `/`, backticks and a trailing `:line` dropped), `doc:PATH`, and doc page
//!   links (`/d/PATH`, `/doc?path=PATH`). A path only counts when an open
//!   board line refers to it, so the board stands in for the store check.
//!
//! A line's other refs (`card:`, `blob:`, URLs) never match.
use std::collections::BTreeSet;

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};

/// The widest `tasks N-M` range read as task numbers.
pub const RANGE_CAP: i64 = 50;
/// Words after which `#N` is not a task.
const NOT_TASK: [&str; 10] = [
    "msg", "msgs", "message", "messages", "card", "cards", "button", "pr", "prs", "issue",
];

/// What a text cites, before goal names are resolved.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Cited {
    pub tasks: BTreeSet<i64>,
    pub goals: BTreeSet<String>,
    pub docs: BTreeSet<String>,
}

pub(crate) fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = s
                .get(i + 1..i + 3)
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `s` up to the first of `stops`.
pub(crate) fn until<'a>(s: &'a str, stops: &[char]) -> &'a str {
    s.split(|c| stops.contains(&c)).next().unwrap_or("")
}

pub(crate) fn number(s: &str) -> Option<i64> {
    let d: &str = until(s, &['/', '?', '#', '-']);
    (!d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
        .then(|| d.parse().ok())
        .flatten()
}

/// A doc path as written: no leading `./` or `/`, no `#anchor`, no
/// trailing `:line` or `:line-line`.
fn doc_path(s: &str) -> Option<String> {
    let s = until(s, &['#', '?']);
    let s = s.trim_start_matches("./").trim_start_matches('/');
    let s = match s.rsplit_once(':') {
        Some((p, l)) if !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit() || b == b'-') => p,
        _ => s,
    };
    (s.contains('/') && !s.ends_with('/')).then(|| s.to_string())
}

/// `N` or `N-M` (a range of at most [`RANGE_CAP`]).
fn numbers(s: &str) -> Vec<i64> {
    let (a, b) = s.split_once('-').unwrap_or((s, s));
    match (a.parse::<i64>(), b.parse::<i64>()) {
        (Ok(a), Ok(b)) if a <= b && b - a <= RANGE_CAP => (a..=b).collect(),
        _ => Vec::new(),
    }
}

/// The words of `text` refs are read from: split at whitespace, quotes,
/// brackets, `,`, `|` and `*`, trailing `.:;!?` dropped. Also what
/// [`crate::refs::cited`] reads.
pub(crate) fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|ch: char| ch.is_whitespace() || "`\"'()[]<>{},|*".contains(ch))
        .map(|w| w.trim_end_matches(['.', ':', ';', '!', '?']))
        .filter(|w| !w.is_empty())
}

/// The refs `text` cites (rules in the module doc).
pub fn cited(text: &str) -> Cited {
    let mut c = Cited::default();
    let words = words(text);
    let mut after_task = false;
    let mut not_task = false;
    for w in words {
        let lower = w.to_ascii_lowercase();
        let task_word = lower == "task" || lower == "tasks";
        if after_task {
            c.tasks.extend(numbers(w));
        }
        after_task = task_word;
        if let Some(n) = w.strip_prefix('#') {
            if !not_task {
                c.tasks.extend(number(n));
            }
            continue;
        }
        if lower != "and" && lower != "or" {
            not_task = NOT_TASK.contains(&lower.as_str());
        }
        if task_word {
            continue;
        }
        if let Some(rest) = lower.strip_prefix("task:") {
            c.tasks.extend(number(rest.trim_start_matches('#')));
        } else if let Some(rest) = w.strip_prefix("goal:") {
            if !rest.is_empty() {
                c.goals.insert(rest.to_string());
            }
        } else if let Some(rest) = w.strip_prefix("doc:") {
            c.docs.extend(doc_path(rest));
        } else if let Some((_, rest)) = w.split_once("/tasks/") {
            c.tasks.extend(number(rest));
        } else if let Some((_, rest)) = w.split_once("/goals/") {
            let name = decode(until(rest, &['/', '?', '#']));
            if !name.is_empty() {
                c.goals.insert(name);
            }
        } else if let Some((_, rest)) = w.split_once("/doc?path=") {
            c.docs.extend(doc_path(&decode(until(rest, &['&', '#']))));
        } else if let Some(rest) = w.strip_prefix("/d/").or_else(|| {
            w.contains("://")
                .then(|| w.split_once("/d/").map(|p| p.1))
                .flatten()
        }) {
            c.docs.extend(doc_path(&decode(until(rest, &['?', '#']))));
        } else if !w.contains("://") {
            c.docs.extend(doc_path(w));
        }
    }
    c
}

/// The refs task `id` cites, in board form (`task:N`, `goal:N`,
/// `doc:PATH`); empty when the task is gone.
pub fn refs_of(conn: &Connection, id: i64) -> Result<BTreeSet<String>> {
    let Some((title, detail)): Option<(String, String)> = conn
        .query_row("SELECT title, detail FROM tasks WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?
    else {
        return Ok(BTreeSet::new());
    };
    let mut c = cited(&format!("{title}\n{detail}"));
    c.tasks.insert(id);
    let mut deps = conn.prepare_cached("SELECT prereq_id FROM deps WHERE task_id=?1")?;
    for p in deps.query_map([id], |r| r.get::<_, i64>(0))? {
        c.tasks.insert(p?);
    }
    c.goals.extend(crate::db::current_goal(conn, id)?);
    let mut out: BTreeSet<String> = c.tasks.iter().map(|t| format!("task:{t}")).collect();
    out.extend(c.docs.iter().map(|d| format!("doc:{d}")));
    let mut goal = conn.prepare_cached("SELECT id FROM goals WHERE name=?1")?;
    for name in &c.goals {
        if let Some(g) = goal.query_row([name], |r| r.get::<_, i64>(0)).optional()? {
            out.insert(format!("goal:{g}"));
        }
    }
    Ok(out)
}

/// Bot `bot_id`'s open board lines that have a ref: (item id, ref).
pub fn open_lines(conn: &Connection, bot_id: i64) -> Result<Vec<(i64, String)>> {
    Ok(conn
        .prepare_cached(
            "SELECT id, ref FROM board_items WHERE bot_id=?1 AND state='open' AND ref IS NOT NULL
             ORDER BY id",
        )?
        .query_map(params![bot_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

/// ` -> board item 436 (doc:...)` for each of `lines` that task `task`
/// cites; empty when none does (or the lookup fails: a mark is a hint and
/// never blocks the task write that renders it).
pub fn mark(conn: &Connection, lines: &[(i64, String)], task: i64) -> String {
    if lines.is_empty() || task <= 0 {
        return String::new();
    }
    let Ok(refs) = refs_of(conn, task) else {
        return String::new();
    };
    let hits: Vec<String> = lines
        .iter()
        .filter(|(_, r)| refs.contains(r))
        .map(|(id, r)| format!("board item {id} ({r})"))
        .collect();
    if hits.is_empty() {
        String::new()
    } else {
        format!(" -> {}", hits.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set<T: Ord + Clone>(v: &[T]) -> BTreeSet<T> {
        v.iter().cloned().collect()
    }

    #[test]
    fn doc_path_in_backticks_and_with_a_line_anchor() {
        // The P1b case: a spec citing the design doc in backticks.
        let c = cited(
            "Build P1b per `harvis/docs/decisions/axe-channels-and-cloud-login.md` \
             (see docs/user/bots.md:120).",
        );
        assert_eq!(
            c.docs,
            set(&[
                "docs/user/bots.md".to_string(),
                "harvis/docs/decisions/axe-channels-and-cloud-login.md".to_string()
            ])
        );
    }

    #[test]
    fn doc_page_links() {
        let c = cited(
            "Read https://axe.example/d/a/b%20c.md?version=X and \
             https://axe.example/doc?path=x%2Fy.md&diff=1, and /d/p/q.md#top.",
        );
        assert_eq!(
            c.docs,
            set(&[
                "a/b c.md".to_string(),
                "p/q.md".to_string(),
                "x/y.md".to_string()
            ])
        );
        assert!(cited("doc:z/w.md").docs.contains("z/w.md"));
    }

    #[test]
    fn task_numbers() {
        let c = cited(
            "After task 12, Task #13 and tasks 20-22; see #14, task:15 and \
             https://axe.example/tasks/16. Owner msgs #900, #901 and card #902, PR #369.",
        );
        assert_eq!(c.tasks, set(&[12, 13, 14, 15, 16, 20, 21, 22]));
        assert!(cited("tasks 1-100").tasks.is_empty(), "range too wide");
    }

    #[test]
    fn goals() {
        let c = cited("For goal:cut-cost, see https://axe.example/goals/bot%20cost/x.");
        assert_eq!(
            c.goals,
            set(&["bot cost".to_string(), "cut-cost".to_string()])
        );
    }

    #[test]
    fn urls_and_plain_words_are_not_docs() {
        let c = cited("https://github.com/o/r/pull/1 and a word, and 3/4");
        assert_eq!(c.docs, set(&["3/4".to_string()]));
    }
}
