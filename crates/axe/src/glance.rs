//! A widget's glance doc: what its tile on a phone's home screen shows.
//!
//! The phone leaves out what it cannot show and says nothing
//! (`readGlance`, `packages/client-core/src/glance.ts`), so `axe widget`
//! tells the bot instead. Both are tested on `glance-rules.json`.
use std::collections::BTreeMap;

use chrono::DateTime;
use serde_json::Value;

/// Largest glance doc a tile reads (`MAX_GLANCE_BYTES`).
const MAX_BYTES: usize = 16 * 1024;
/// Blocks it takes per block list; the rest are left out.
const MAX_BLOCKS: usize = 8;
/// Valid grid size labels in `manifest.tileSizes` and `glance.sizes`.
pub const TILE_SIZES: [&str; 5] = ["1x1", "2x1", "2x2", "3x1", "3x2"];

/// Outcome of validating a glance doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckResult {
    /// Problems with individual blocks or size entries that are left out:
    /// `(location, reason)`, e.g. `("blocks[1]", ...)` or `("sizes.2x1[0]", ...)`.
    pub problems: Vec<(String, String)>,
    /// Block types kept from top-level `blocks` (empty when absent or none valid).
    pub blocks: Vec<String>,
    /// Block types kept for each valid `TileSize` key present in `sizes`.
    pub sizes: BTreeMap<String, Vec<String>>,
}

impl CheckResult {
    /// True when the glance doc has renderable content for `tile_size` (`1x1`..`3x2`).
    pub fn has_content(&self, tile_size: &str) -> bool {
        let types = self
            .sizes
            .get(tile_size)
            .map(Vec::as_slice)
            .unwrap_or(&self.blocks);
        if tile_size == "1x1" {
            types.iter().any(|t| t != "picture")
        } else {
            !types.is_empty()
        }
    }
}

fn check_blocks(
    blocks: &[Value],
    prefix: &str,
    problems: &mut Vec<(String, String)>,
) -> Vec<String> {
    let mut kept = Vec::new();
    for (i, b) in blocks.iter().enumerate() {
        match block(b) {
            Err(e) => problems.push((format!("{prefix}[{i}]"), e)),
            Ok(()) if kept.len() == MAX_BLOCKS => {
                problems.push((
                    format!("{prefix}[{i}]"),
                    format!("a tile takes {MAX_BLOCKS} blocks"),
                ));
            }
            Ok(()) => {
                if let Some(kind) = b["type"].as_str() {
                    kept.push(kind.to_string());
                }
            }
        }
    }
    kept
}

/// What is wrong with a glance doc. `Err`: the tile shows only the widget's
/// icon and name. `Ok`: the blocks kept and any entries left out.
pub fn check(content: &str) -> Result<CheckResult, String> {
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
    let raw_blocks = doc.get("blocks");
    let raw_sizes = doc.get("sizes");
    if raw_blocks.is_none() && raw_sizes.is_none() {
        return Err("blocks or sizes is required".into());
    }
    let mut problems = Vec::new();
    let blocks = match raw_blocks {
        None => Vec::new(),
        Some(v) => {
            let list = v.as_array().ok_or("blocks must be a list")?;
            check_blocks(list, "blocks", &mut problems)
        }
    };
    let mut sizes = BTreeMap::new();
    if let Some(v) = raw_sizes {
        let map = v.as_object().ok_or("sizes must be an object")?;
        for (k, entry) in map {
            if !TILE_SIZES.contains(&k.as_str()) {
                problems.push((
                    format!("sizes.{k}"),
                    "not a tile size this version knows (1x1, 2x1, 2x2, 3x1, 3x2)".into(),
                ));
                continue;
            }
            let list = entry
                .as_array()
                .ok_or_else(|| format!("sizes.{k} must be a list"))?;
            let kept = check_blocks(list, &format!("sizes.{k}"), &mut problems);
            sizes.insert(k.clone(), kept);
        }
    }
    Ok(CheckResult {
        problems,
        blocks,
        sizes,
    })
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
            let taken_blocks = got
                .as_ref()
                .ok()
                .map(|r| Value::Array(r.blocks.iter().cloned().map(Value::String).collect()));
            assert_eq!(
                taken_blocks.unwrap_or(Value::Null),
                case["blocks"],
                "{}: {got:?}",
                case["name"]
            );
            if let Some(expected_sizes) = case.get("sizes") {
                let got_sizes = got.as_ref().ok().map(|r| {
                    let obj = r
                        .sizes
                        .iter()
                        .map(|(k, v)| {
                            (
                                k.clone(),
                                Value::Array(v.iter().cloned().map(Value::String).collect()),
                            )
                        })
                        .collect();
                    Value::Object(obj)
                });
                assert_eq!(
                    got_sizes.unwrap_or(Value::Null),
                    *expected_sizes,
                    "{} (sizes): {got:?}",
                    case["name"]
                );
            }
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
            check(doc).unwrap().problems,
            [
                (
                    "blocks[0]".to_string(),
                    "items[1]: value must be a number or words".to_string()
                ),
                (
                    "blocks[1]".to_string(),
                    "\"map\" is no type this version knows".to_string()
                ),
                (
                    "blocks[2]".to_string(),
                    "light.image must be a stored one, blob:<sha256> (axe blob add)".to_string()
                ),
            ]
        );
        let sized = r#"{"updated_at": "2026-12-28T09:00:00Z", "sizes": {
            "2x1": [{"type": "map"}, {"type": "text", "text": "ok"}],
            "4x1": [{"type": "text", "text": "ignored"}]
        }}"#;
        let res = check(sized).unwrap();
        assert_eq!(res.blocks, Vec::<String>::new());
        assert_eq!(res.sizes.get("2x1").unwrap(), &["text"]);
        assert!(!res.sizes.contains_key("4x1"));
        assert!(res.has_content("2x1"));
        assert!(!res.has_content("2x2"));
        assert_eq!(res.problems.len(), 2);
        assert!(check(&" ".repeat(MAX_BYTES + 1))
            .unwrap_err()
            .contains("over 16384"));
        assert!(check("{").unwrap_err().starts_with("not JSON"));
    }
}
