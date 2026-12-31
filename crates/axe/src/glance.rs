//! A widget's glance doc: what its tile on a phone's home screen shows.
//!
//! The phone leaves out what it cannot show and says nothing
//! (`readGlance`, `packages/client-core/src/glance.ts`), so `axe widget`
//! tells the bot instead. Both are tested on `glance-rules.json`.
use chrono::DateTime;
use serde_json::Value;

/// Largest glance doc a tile reads (`MAX_GLANCE_BYTES`).
const MAX_BYTES: usize = 16 * 1024;
/// Blocks it takes; the rest are left out.
const MAX_BLOCKS: usize = 8;

/// What is wrong with a glance doc. `Err`: the tile shows only the widget's
/// icon and name. `Ok`: it leaves out the blocks named, by their index.
pub fn check(content: &str) -> Result<Vec<(usize, String)>, String> {
    if content.len() > MAX_BYTES {
        return Err(format!("{} bytes, over {MAX_BYTES}", content.len()));
    }
    let doc: Value = serde_json::from_str(content).map_err(|e| format!("not JSON: {e}"))?;
    let doc = doc.as_object().ok_or("not a JSON object")?;
    let at = doc.get("updated_at").and_then(Value::as_str);
    if !at.is_some_and(is_time) {
        return Err("updated_at must be a time such as \"2026-12-28T09:00:00Z\"".into());
    }
    if doc
        .get("stale_after")
        .is_some_and(|v| !v.as_str().is_some_and(is_span))
    {
        return Err("stale_after must be a time span such as \"90m\", \"2h\" or \"7d\"".into());
    }
    let blocks = doc
        .get("blocks")
        .and_then(Value::as_array)
        .ok_or("blocks must be a list")?;
    let mut wrong = Vec::new();
    let mut taken = 0;
    for (i, b) in blocks.iter().enumerate() {
        match block(b) {
            Err(e) => wrong.push((i, e)),
            Ok(()) if taken == MAX_BLOCKS => {
                wrong.push((i, format!("a tile takes {MAX_BLOCKS} blocks")))
            }
            Ok(()) => taken += 1,
        }
    }
    Ok(wrong)
}

fn is_time(s: &str) -> bool {
    s.as_bytes().get(10) == Some(&b'T') && DateTime::parse_from_rfc3339(s).is_ok()
}

fn is_span(s: &str) -> bool {
    let Some(n) = s.strip_suffix(['m', 'h', 'd']) else {
        return false;
    };
    (1..=4).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()) && !n.starts_with('0')
}

/// A character that is not seen: it does not make a word.
fn unseen(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn is_words(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.chars().all(unseen))
}

fn words(b: &Value, key: &str) -> Result<(), String> {
    if is_words(&b[key]) {
        return Ok(());
    }
    Err(format!("{key} must be words"))
}

fn tone(b: &Value) -> Result<(), String> {
    match b.get("tone") {
        None => Ok(()),
        Some(t) if matches!(t.as_str(), Some("ok" | "warn" | "failed" | "idle")) => Ok(()),
        Some(_) => Err("tone must be ok, warn, failed or idle".into()),
    }
}

/// Checks the first `most` items of the list `key`: more are not read.
fn each(
    b: &Value,
    key: &str,
    most: usize,
    check: impl Fn(&Value) -> Result<(), String>,
) -> Result<(), String> {
    let items = b[key].as_array().filter(|l| !l.is_empty());
    let items = items.ok_or_else(|| format!("{key} must be a list with something in it"))?;
    for (i, item) in items.iter().take(most).enumerate() {
        if !item.is_object() {
            return Err(format!("{key}[{i}] must be an object"));
        }
        check(item).map_err(|e| format!("{key}[{i}]: {e}"))?;
    }
    Ok(())
}

fn block(b: &Value) -> Result<(), String> {
    let kind = b["type"].as_str().ok_or("no type")?;
    match kind {
        "stats" => each(b, "items", 4, |i| {
            if !i["value"].is_number() && !is_words(&i["value"]) {
                return Err("value must be a number or words".into());
            }
            words(i, "label")?;
            tone(i)?;
            let numbers = |t: &Value| {
                t.as_array()
                    .is_some_and(|l| l.len() > 1 && l.iter().all(Value::is_number))
            };
            match i.get("trend") {
                Some(t) if !numbers(t) => Err("trend must be two numbers or more".into()),
                _ => Ok(()),
            }
        }),
        "bars" => each(b, "items", 6, |i| {
            words(i, "label")?;
            if !i["percent"].is_number() {
                return Err("percent must be a number".into());
            }
            if i.get("text").is_some() {
                words(i, "text")?;
            }
            match i.get("high") {
                Some(h) if !h.is_boolean() => Err("high must be true or false".into()),
                _ => Ok(()),
            }
        }),
        "list" => each(b, "rows", 10, |r| {
            words(r, "title")?;
            if r.get("state").is_some() {
                words(r, "state")?;
            }
            tone(r)
        }),
        "text" | "log" => words(b, "text"),
        "notice" => words(b, "text").and_then(|()| tone(b)),
        "picture" => ["light", "dark"].iter().try_for_each(|theme| {
            let p = &b[*theme];
            let stored = p["image"].as_str().and_then(|i| i.strip_prefix("blob:"));
            if !stored.is_some_and(is_sha) {
                return Err(format!(
                    "{theme}.image must be a stored one, blob:<sha256> (axe blob add)"
                ));
            }
            words(p, "alt").map_err(|e| format!("{theme}.{e}"))
        }),
        other => Err(format!("{other:?} is no type this version knows")),
    }
}

fn is_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cases `readGlance` is tested with too, so the two agree.
    #[test]
    fn the_same_rules_as_the_phone() {
        let rules: Value = serde_json::from_str(include_str!(
            "../../../packages/client-core/src/glance-rules.json"
        ))
        .unwrap();
        assert_eq!(rules["maxBytes"], MAX_BYTES);
        assert_eq!(rules["maxBlocks"], MAX_BLOCKS);
        for case in rules["cases"].as_array().unwrap() {
            let got = check(&case["doc"].to_string());
            let taken = got.as_ref().ok().map(|wrong| {
                let blocks = case["doc"]["blocks"].as_array().unwrap();
                let left_out = |i: &usize| wrong.iter().any(|(w, _)| w == i);
                let taken = (0..blocks.len()).filter(|i| !left_out(i));
                Value::Array(taken.map(|i| blocks[i]["type"].clone()).collect())
            });
            assert_eq!(
                taken.unwrap_or(Value::Null),
                case["blocks"],
                "{}: {got:?}",
                case["name"]
            );
        }
    }

    #[test]
    fn says_what_is_wrong_and_where() {
        let doc = r#"{"updated_at": "2026-12-28T09:00:00Z", "blocks": [
            {"type": "stats", "items": [{"label": "a", "value": 1}, {"label": "b"}]},
            {"type": "map"},
            {"type": "picture", "light": {"image": "https://example.com/a.png"}}
        ]}"#;
        assert_eq!(
            check(doc).unwrap(),
            [
                (0, "items[1]: value must be a number or words".to_string()),
                (1, "\"map\" is no type this version knows".to_string()),
                (
                    2,
                    "light.image must be a stored one, blob:<sha256> (axe blob add)".to_string()
                ),
            ]
        );
        assert!(check(&" ".repeat(MAX_BYTES + 1))
            .unwrap_err()
            .contains("over 16384"));
        assert!(check("{").unwrap_err().starts_with("not JSON"));
    }
}
