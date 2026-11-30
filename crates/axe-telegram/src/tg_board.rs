//! The board as Telegram shows it: one pinned HTML message per chat, with
//! no buttons (`telegram.rs`, the view pass). Pure rendering of the core
//! model ([`crate::board::Board`]); which items exist, their order and their
//! state are the core's.
//!
//! The text fits Telegram's limit: when it would not, lines are left out in
//! this order until it does: Done today, then the item sections from the
//! bottom, then Review from the bottom, and Decide from the bottom only as a
//! last resort. A "+N more" line says where the rest is.
use chrono::TimeZone;

use crate::board::{age, escape, utf16, Board, BoardLine, FOOTER_ROOM, TEXT_LIMIT};

/// Callback data prefix of the retired board buttons: a press on a pin
/// sent before they were removed only gets a toast.
pub const PREFIX: &str = "brd:";
/// The toast for such a press.
pub const NO_BUTTONS: &str = "The board has no buttons now; tell the bot instead";
/// Text a board pin is edited to when a newer one replaces it.
pub const MOVED_TEXT: &str = "Moved to today's board.";
/// Text a board pin is edited to when its chat's pin is turned off.
pub const OFF_TEXT: &str = "The board pin is off in this chat (/board pin on).";
/// Text a retired goal pin or overview is edited to.
pub const LEGACY_TEXT: &str = "Moved to the board (the pinned message).";

/// `Sat 28 Nov` for `now` in timezone `tz`.
fn date(now: i64, tz: &str) -> String {
    let tz: chrono_tz::Tz = tz.parse().unwrap_or(chrono_tz::UTC);
    match tz.timestamp_opt(now, 0).single() {
        Some(t) => t.format("%a %-d %b").to_string(),
        None => String::new(),
    }
}

fn link(l: &BoardLine) -> String {
    match (&l.link, &l.link_label) {
        (Some(u), Some(t)) => format!(
            "<a href=\"{}\">{}</a>",
            escape(u).replace('"', "&quot;"),
            escape(t)
        ),
        (None, Some(t)) => escape(t),
        _ => String::new(),
    }
}

/// One line: `☐ text · task #12 · 2d`; done lines are struck out. A goal
/// line has no box: its name and status, then its budget bars as monospace
/// lines, as the `/cost` reply draws them.
fn line(l: &BoardLine, n: Option<usize>, now: i64) -> String {
    if l.state == "done" {
        return format!("☑ <s>{}</s>", escape(&l.text));
    }
    let mut out = String::new();
    if let Some(n) = n {
        out.push_str(&format!("{n}. "));
    }
    if l.kind == "goal" {
        match &l.link {
            Some(_) => out.push_str(&format!(
                "<a href=\"{}\">{}</a>",
                escape(l.link.as_deref().unwrap_or("")).replace('"', "&quot;"),
                escape(&l.text)
            )),
            None => out.push_str(&format!("<b>{}</b>", escape(&l.text))),
        }
        let mut detail = l.detail.as_deref().unwrap_or("").lines();
        if let Some(d) = detail.next().filter(|d| !d.is_empty()) {
            out.push_str(&format!(" · {}", escape(d)));
        }
        for bar in detail {
            out.push_str(&format!("\n<code>{}</code>", escape(bar)));
        }
    } else {
        out.push_str("☐ ");
        out.push_str(&escape(&l.text));
        let k = link(l);
        if !k.is_empty() {
            out.push_str(&format!(" · {k}"));
        }
        if l.overdue {
            out.push_str(" · <b>overdue</b>");
        }
        if l.since > 0 && now - l.since >= 86_400 {
            out.push_str(&format!(" · {}", age(now - l.since)));
        }
    }
    out
}

struct Block {
    key: String,
    title: String,
    lines: Vec<String>,
}

fn assemble(head: &str, blocks: &[Block]) -> String {
    let mut out = head.to_string();
    for b in blocks.iter().filter(|b| !b.lines.is_empty()) {
        out.push_str(&format!(
            "\n\n<b>{}</b>\n{}",
            escape(&b.title),
            b.lines.join("\n")
        ));
    }
    out
}

/// The board of bot `board.bot` as Telegram HTML at `now` (dates in `tz`),
/// within [`TEXT_LIMIT`].
pub fn render(board: &Board, now: i64, tz: &str) -> String {
    let decide = match board.decide {
        0 => "nothing to decide".to_string(),
        n => format!("{n} to decide"),
    };
    let head = format!(
        "<b>{}</b> · {} · {decide}",
        escape(&board.bot),
        date(now, tz)
    );
    if board.sections.is_empty() {
        return format!("{head}\n\n{}", crate::board::EMPTY);
    }
    let mut blocks: Vec<Block> = board
        .sections
        .iter()
        .map(|s| Block {
            key: s.key.clone(),
            title: s.title.clone(),
            lines: s
                .lines
                .iter()
                .enumerate()
                .map(|(i, l)| line(l, (s.key == "decide").then_some(i + 1), now))
                .collect(),
        })
        .collect();
    let budget = TEXT_LIMIT - FOOTER_ROOM;
    let mut hidden = 0;
    // Drop order: done, item sections from the bottom, review, then decide.
    let order = ["done", "items", "review", "goals", "decide"];
    'fit: for key in order {
        while utf16(&assemble(&head, &blocks)) > budget {
            let Some(b) = blocks
                .iter_mut()
                .rev()
                .find(|b| b.key == key && !b.lines.is_empty())
            else {
                continue 'fit;
            };
            b.lines.pop();
            hidden += 1;
        }
        break;
    }
    let mut out = assemble(&head, &blocks);
    if hidden > 0 {
        out.push_str(&format!("\n\n+{hidden} more (axe bot board show)"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::{Section, View};

    /// A `goal` line, or an item; a `task` or `card` one is an item that
    /// links it.
    fn l(kind: &str, id: i64, text: &str) -> BoardLine {
        BoardLine {
            kind: if kind == "goal" { "goal" } else { "item" }.into(),
            id,
            text: text.into(),
            item: (kind != "goal").then_some(id),
            task: (kind == "task").then_some(id),
            reference: matches!(kind, "task" | "card").then(|| format!("{kind}:{id}")),
            link: None,
            link_label: None,
            since: 0,
            state: "open".into(),
            overdue: false,
            detail: None,
            goal: None,
        }
    }

    fn board(sections: Vec<(&str, &str, Vec<BoardLine>)>) -> Board {
        let decide = sections
            .iter()
            .filter(|s| s.0 == "decide")
            .map(|s| s.2.len())
            .sum();
        Board {
            bot: "cos".into(),
            sections: sections
                .into_iter()
                .map(|(k, t, lines)| Section {
                    key: k.into(),
                    title: t.into(),
                    lines,
                })
                .collect(),
            decide,
            open_items: 0,
            done_since: 0,
            views: Vec::<View>::new(),
        }
    }

    // 2026-11-30 (a Monday) 09:00 UTC.
    const NOW: i64 = 1_796_029_200;

    #[test]
    fn renders_sections_in_order_with_links_and_ages() {
        let mut t = l("task", 12, "Deploy <site>");
        t.link = Some("http://axe/tasks/12".into());
        t.link_label = Some("task #12".into());
        t.since = NOW - 2 * 86_400;
        let mut doc = l("item", 3, "Core fixes");
        doc.link = Some("http://axe/doc?path=a&b".into());
        doc.link_label = Some("doc".into());
        let mut g = l("goal", 1, "bot-cost");
        g.detail = Some(
            "on track · next: cache #9\nCost ░░░░░░   8% $2.85/35\nAttn ░░░░░░   0% 0/3".into(),
        );
        let mut done = l("item", 4, "Old thing");
        done.state = "done".into();
        let mut late = l("item", 5, "Log cap");
        late.overdue = true;
        let b = board(vec![
            ("decide", "Decide", vec![t, l("card", 40, "Which one?")]),
            ("review", "Review", vec![doc]),
            ("goals", "Goals", vec![g]),
            ("items", "Waiting on you", vec![l("item", 6, "Contract")]),
            ("items", "Items", vec![late]),
            ("done", "Done today", vec![done]),
        ]);
        assert_eq!(
            render(&b, NOW, "UTC"),
            "<b>cos</b> · Mon 30 Nov · 2 to decide\n\n\
             <b>Decide</b>\n\
             1. ☐ Deploy &lt;site&gt; · <a href=\"http://axe/tasks/12\">task #12</a> · 2d\n\
             2. ☐ Which one?\n\n\
             <b>Review</b>\n\
             ☐ Core fixes · <a href=\"http://axe/doc?path=a&amp;b\">doc</a>\n\n\
             <b>Goals</b>\n\
             <b>bot-cost</b> · on track · next: cache #9\n\
             <code>Cost ░░░░░░   8% $2.85/35</code>\n\
             <code>Attn ░░░░░░   0% 0/3</code>\n\n\
             <b>Waiting on you</b>\n\
             ☐ Contract\n\n\
             <b>Items</b>\n\
             ☐ Log cap · <b>overdue</b>\n\n\
             <b>Done today</b>\n\
             ☑ <s>Old thing</s>"
        );
        assert_eq!(
            render(&board(vec![]), NOW, "Asia/Taipei"),
            format!(
                "<b>cos</b> · Mon 30 Nov · nothing to decide\n\n{}",
                crate::board::EMPTY
            )
        );
    }

    #[test]
    fn overflow_drops_done_then_items_then_review_and_stays_under_the_limit() {
        let many = |kind: &str, n: i64, w: &str| -> Vec<BoardLine> {
            (0..n)
                .map(|i| l(kind, i, &format!("{w} {i} {}", "x".repeat(150))))
                .collect()
        };
        let mut done = many("item", 30, "done");
        for d in &mut done {
            d.state = "done".into();
        }
        let b = board(vec![
            ("decide", "Decide", many("task", 3, "decide")),
            ("review", "Review", many("item", 5, "review")),
            ("items", "Items", many("item", 50, "item")),
            ("done", "Done today", done),
        ]);
        let t = render(&b, NOW, "UTC");
        assert!(utf16(&t) <= TEXT_LIMIT, "{}", utf16(&t));
        assert_eq!(t.matches("☑").count(), 0, "done goes first");
        assert_eq!(t.matches("review ").count(), 5, "review is kept: {t}");
        assert_eq!(t.matches("decide ").count(), 3);
        let shown_items = t.matches("☐ item ").count();
        assert!(shown_items > 0 && shown_items < 50, "{shown_items}");
        let hidden = 30 + 50 - shown_items;
        assert!(
            t.ends_with(&format!("\n\n+{hidden} more (axe bot board show)")),
            "{t}"
        );
        // Decide alone over the limit: cut from the bottom, still counted.
        let b = board(vec![("decide", "Decide", many("task", 60, "decide"))]);
        let t = render(&b, NOW, "UTC");
        assert!(utf16(&t) <= TEXT_LIMIT);
        let shown = t.matches("☐ decide").count();
        assert!(t.contains("1. ☐ decide 0 "), "oldest first");
        assert!(
            t.ends_with(&format!("+{} more (axe bot board show)", 60 - shown)),
            "{t}"
        );
    }
}
