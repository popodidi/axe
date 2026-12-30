//! The words of a chat message as Axe Desktop shows them, for find in a chat
//! ([`crate::messaging::find`]): its Markdown without the marks and link
//! addresses, its voice transcript, or its button press. Desktop counts and
//! marks the matches of the messages on its screen in the page itself
//! (`desktop/src/renderer/find/chat-find.ts`) and takes the server's count
//! for the older ones, so both must read a message the same way:
//! `desktop/src/renderer/find/shown-text.json` holds messages with the words
//! both have to find in them, and each side has a test on it.
//!
//! Ref chips, formulas and diagrams are not words of the message: like the
//! end of a block and a line break they are a [`BREAK`], which no search has.
use std::collections::HashSet;

use pulldown_cmark::{BlockQuoteKind, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde_json::Value;

/// Between blocks, and where something that is not searched stands.
const BREAK: char = '\n';

/// `text` as it is compared: lower case, every space the same, and a final
/// sigma like any other (`fold` in `text-index.ts`).
pub fn fold(text: &str) -> String {
    text.chars().map(fold_char).collect()
}

fn fold_char(c: char) -> char {
    if c.is_ascii() {
        return match c {
            '\t' | '\r' | '\x0b' | '\x0c' => ' ',
            _ => c.to_ascii_lowercase(),
        };
    }
    // JavaScript's `\s`: Unicode's spaces with the BOM and without NEL.
    if c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}') {
        return ' ';
    }
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some('ς'), None) => 'σ',
        (Some(l), None) => l,
        // Lower case with more letters (`İ`) stays as it is.
        _ => c,
    }
}

/// How often `query` ([`fold`]ed) is in `text` ([`fold`]ed), end to end.
pub fn count(text: &str, query: &str) -> i64 {
    if query.is_empty() {
        return 0;
    }
    text.matches(query).count() as i64
}

/// The [`fold`]ed words message (`kind`, `text`, `refs`, `attachments`,
/// `flags`) shows; empty for a deleted one and for a card.
pub fn of_message(
    kind: &str,
    text: &str,
    refs: &Value,
    attachments: &Value,
    flags: &Value,
) -> String {
    if flags["deleted"] == true || flags["retro"].is_object() || flags["form"].is_object() {
        return String::new();
    }
    if kind == "button" {
        let label = flags["press"]["label"].as_str().unwrap_or(text);
        return fold(&format!("Pressed {label}"));
    }
    let known: HashSet<String> = refs
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| match r {
            Value::String(s) => Some(s.clone()),
            r => Some(format!("{}:{}", r["kind"].as_str()?, r["id"].as_str()?)),
        })
        .collect();
    let mut out = Shown::new(&known);
    let prose = without_form_links(text);
    out.markdown(&prose);
    if attachments.as_array().into_iter().flatten().any(is_voice) {
        if let Some(t) = flags["transcript"]["text"].as_str() {
            out.stop();
            out.text.push_str(t);
        }
    }
    fold(&out.text)
}

/// A voice note (`isVoice` in packages/api-types).
fn is_voice(a: &Value) -> bool {
    let mime = a["mime"].as_str().unwrap_or("").to_lowercase();
    let name = a["name"].as_str().unwrap_or("").to_lowercase();
    (mime.starts_with("audio/webm") || mime.starts_with("audio/ogg"))
        && (mime.contains("opus") || name.starts_with("voice"))
}

/// `text` without the sealed form links in it, which show as cards
/// (`formLinksIn` in packages/api-types).
fn without_form_links(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("http") {
        let (before, link) = rest.split_at(at);
        out.push_str(before);
        let (len, is_form) = address(link);
        if !is_form {
            out.push_str(&link[..len]);
        }
        rest = &link[len..];
    }
    out + rest
}

/// How far the address that `s` starts with goes, and whether it is a form
/// link. One that is none holds no other: every byte is looked at once.
fn address(s: &str) -> (usize, bool) {
    let Some(address) = ["http://", "https://"]
        .iter()
        .find_map(|p| s.strip_prefix(p))
    else {
        return ("http".len(), false);
    };
    let start = s.len() - address.len();
    let end = address
        .find(|c: char| c.is_whitespace() || "<>()".contains(c))
        .unwrap_or(address.len());
    let run = &address[..end];
    let part = |s: &str| {
        s.bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || b"_-".contains(b))
            .count()
    };
    run.rmatch_indices("#f=")
        .filter(|(at, _)| *at > 0)
        .find_map(|(at, mark)| {
            let token = at + mark.len();
            let spec = part(&run[token..]);
            let sig = part(run[token + spec..].strip_prefix('.')?);
            (spec > 0 && sig > 0).then_some((start + token + spec + 1 + sig, true))
        })
        .unwrap_or((start + end, false))
}

/// Where the `kind:id` words of `text` that name a ref in `known` are
/// (`refWords` in packages/client-core): Desktop puts a chip there.
fn ref_words(text: &str, known: &HashSet<String>) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    if known.is_empty() {
        return out;
    }
    let mut from = 0;
    while let Some(colon) = text[from..].find(':').map(|i| from + i) {
        from = colon + 1;
        let start = text[..colon]
            .rfind(|c: char| !c.is_ascii_alphabetic())
            .map_or(0, |i| {
                i + text[i..].chars().next().map_or(1, char::len_utf8)
            });
        let before = text[..start].chars().next_back();
        if start == colon
            || before.is_some_and(|c| c.is_ascii_alphanumeric() || "_/:.-".contains(c))
        {
            continue;
        }
        let end = text[from..]
            .find(|c: char| c.is_whitespace() || "<>()[]{}\"'`".contains(c))
            .map_or(text.len(), |i| from + i);
        let word = text[start..end].trim_end_matches(|c| ".,;:!?'\"’”".contains(c));
        if crate::refs::parse(word).is_ok_and(|r| known.contains(&r.to_string())) {
            out.push((start, start + word.len()));
            from = start + word.len();
        }
    }
    out
}

struct Shown<'a> {
    text: String,
    /// Running text not yet in `text`: a ref word can be in several events.
    run: String,
    known: &'a HashSet<String>,
    /// Links around the current text: a ref word in one stays a word.
    links: usize,
}

impl<'a> Shown<'a> {
    fn new(known: &'a HashSet<String>) -> Self {
        Shown {
            text: String::new(),
            run: String::new(),
            known,
            links: 0,
        }
    }

    fn flush(&mut self) {
        let run = std::mem::take(&mut self.run);
        let mut at = 0;
        if self.links == 0 {
            for (start, end) in ref_words(&run, self.known) {
                self.text.push_str(&run[at..start]);
                self.text.push(BREAK);
                at = end;
            }
        }
        self.text.push_str(&run[at..]);
    }

    fn stop(&mut self) {
        self.flush();
        if !self.text.is_empty() && !self.text.ends_with(BREAK) {
            self.text.push(BREAK);
        }
    }

    fn markdown(&mut self, source: &str) {
        let options = Options::ENABLE_TABLES
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_FOOTNOTES
            | Options::ENABLE_MATH
            | Options::ENABLE_GFM;
        // A diagram's or a formula's source is not shown.
        let mut drawn = false;
        // Where the innermost image's words start.
        let mut images: Vec<usize> = Vec::new();
        for (event, range) in Parser::new_ext(source, options).into_offset_iter() {
            match event {
                Event::Text(t) => {
                    if !drawn {
                        self.run.push_str(&t);
                    }
                }
                Event::Code(t) => {
                    self.flush();
                    self.text.push_str(&t);
                }
                Event::InlineMath(t) => {
                    if is_formula(source, range.start, range.end) {
                        self.stop();
                    } else {
                        self.run.push('$');
                        self.run.push_str(&t);
                        self.run.push('$');
                    }
                }
                Event::Start(Tag::CodeBlock(kind)) => {
                    self.stop();
                    drawn = matches!(kind, CodeBlockKind::Fenced(info)
                        if matches!(info.split_whitespace().next(), Some("math" | "mermaid")));
                }
                Event::End(TagEnd::CodeBlock) => {
                    self.stop();
                    drawn = false;
                }
                Event::Start(Tag::BlockQuote(kind)) => {
                    self.stop();
                    if let Some(kind) = kind {
                        self.text.push_str(match kind {
                            BlockQuoteKind::Note => "Note",
                            BlockQuoteKind::Tip => "Tip",
                            BlockQuoteKind::Important => "Important",
                            BlockQuoteKind::Warning => "Warning",
                            BlockQuoteKind::Caution => "Caution",
                        });
                        self.stop();
                    }
                }
                Event::Start(Tag::Link { .. }) => {
                    self.flush();
                    self.links += 1;
                }
                Event::End(TagEnd::Link) => {
                    self.flush();
                    self.links -= 1;
                }
                // An image shows as a link with its description.
                Event::Start(Tag::Image { .. }) => {
                    self.flush();
                    self.links += 1;
                    images.push(self.text.len());
                }
                Event::End(TagEnd::Image) => {
                    self.flush();
                    self.links -= 1;
                    if images.pop() == Some(self.text.len()) {
                        self.text.push_str("image");
                    }
                }
                Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough)
                | Event::End(TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough) => {
                    self.flush()
                }
                // Raw HTML is not shown, and what is around it runs on.
                Event::Html(_) => {}
                Event::InlineHtml(_) => self.flush(),
                Event::Start(_)
                | Event::End(_)
                | Event::SoftBreak
                | Event::HardBreak
                | Event::DisplayMath(_)
                | Event::FootnoteReference(_)
                | Event::Rule => self.stop(),
                Event::TaskListMarker(_) => {}
            }
        }
        self.stop();
    }
}

/// Whether `$...$` at `start..end` is a formula and not two amounts
/// (`packages/ui/src/markdown/math.ts`).
fn is_formula(source: &str, start: usize, end: usize) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let first = source[start + 1..].chars().next();
    !source[..start]
        .chars()
        .next_back()
        .is_some_and(|c| word(c) || c == '$')
        && !first.is_none_or(|c| c.is_whitespace() || c.is_ascii_digit() || ")],./:;!?".contains(c))
        && !source[start..end].contains('\n')
        && !source[end..].chars().next().is_some_and(word)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The messages Desktop's own test reads too.
    #[test]
    fn a_message_is_read_as_desktop_shows_it() {
        let samples: Value = serde_json::from_str(include_str!(
            "../../../desktop/src/renderer/find/shown-text.json"
        ))
        .unwrap();
        for s in samples.as_array().unwrap() {
            let shown = of_message(
                s["kind"].as_str().unwrap_or("text"),
                s["text"].as_str().unwrap(),
                &s["refs"],
                &s["attachments"],
                &s["flags"],
            );
            for (query, want) in s["counts"].as_object().unwrap() {
                assert_eq!(
                    count(&shown, &fold(query)),
                    want.as_i64().unwrap(),
                    "{query:?} in {}: {shown:?}",
                    s["name"]
                );
            }
        }
    }

    #[test]
    fn letters_fold_one_by_one() {
        assert_eq!(fold("ÀÉ ΟΔΟΣ οδος ДА\u{a0}İ\tß"), "àé οδοσ οδοσ да İ ß");
        assert_eq!(count("aaaa", "aa"), 2);
        assert_eq!(count("aaaa", ""), 0);
    }

    #[test]
    fn only_form_links_are_left_out() {
        for (text, want) in [
            ("a https://x/f#f=ab.cd b", "a  b"),
            ("a https://x/http://y#f=ab.cd-http://z b", "a ://z b"),
            ("a https://x/http://y b http", "a https://x/http://y b http"),
            ("https://é http://#f=a.b", "https://é http://#f=a.b"),
        ] {
            assert_eq!(without_form_links(text), want, "{text}");
        }
        // As long as a message gets, in one run: read once, not once for each address.
        let long = "http://".repeat(crate::messaging::TEXT_CAP / 7);
        let since = std::time::Instant::now();
        for _ in 0..100 {
            assert_eq!(without_form_links(&long).len(), long.len());
        }
        assert!(since.elapsed().as_secs() < 5);
    }

    #[test]
    fn nothing_makes_it_panic() {
        for s in [
            "$",
            "$é$é",
            "http",
            "https://x#f=.",
            ":",
            "é:1",
            "doc:",
            "[",
            "`",
            "> [!NOTE]",
        ] {
            of_message("text", s, &json!(["task:1"]), &Value::Null, &Value::Null);
        }
    }
}
