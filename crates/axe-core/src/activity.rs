//! Short "what is the agent doing" text from agent JSONL output, read by the
//! run's harness's parser (`LogFormat::activity`): claude
//! `--output-format stream-json`, codex `exec --json`, opencode
//! `run --format json`, pi `--mode json` or agy `-p --output-format
//! stream-json`.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

use crate::log_format::LogFormat;

/// Longest activity text stored on a run.
pub const MAX_ACTIVITY: usize = 120;
/// Bytes read from the end of a run log per tick.
const TAIL_BYTES: u64 = 64 * 1024;

/// Activity of the latest item of `format` in `text`. Partial or non-JSON
/// lines (a line still being written, stderr noise) are skipped.
pub fn from_text(format: LogFormat, text: &str) -> Option<String> {
    text.lines().rev().find_map(|l| line_activity(format, l))
}

/// Reads the tail of a log file and returns its latest activity.
pub fn from_log(format: LogFormat, path: &Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES)))
        .ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    from_text(format, &String::from_utf8_lossy(&buf))
}

/// Activity for one JSONL line, if it is an item of `format`.
pub fn line_activity(format: LogFormat, line: &str) -> Option<String> {
    let line = line.trim();
    if !line.starts_with('{') {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    format.activity(&v).map(|t| clip(&t))
}

/// claude stream-json
pub(crate) fn claude(v: &Value) -> Option<String> {
    Some(match v.get("type")?.as_str()? {
        "assistant" => claude_message(&v["message"])?,
        "result" => match v["result"].as_str().filter(|r| !r.trim().is_empty()) {
            Some(r) => format!("result: {r}"),
            None => format!("result: {}", v["subtype"].as_str().unwrap_or("done")),
        },
        "system" if v["subtype"] == "init" => "session started".into(),
        _ => return None,
    })
}

/// codex exec --json
pub(crate) fn codex(v: &Value) -> Option<String> {
    Some(match v.get("type")?.as_str()? {
        "item.started" | "item.updated" | "item.completed" => codex_item(&v["item"])?,
        "turn.failed" => format!(
            "turn failed: {}",
            v["error"]["message"].as_str().unwrap_or("")
        ),
        "error" => format!("error: {}", v["message"].as_str().unwrap_or("")),
        _ => return None,
    })
}

/// opencode run --format json
pub(crate) fn opencode(v: &Value) -> Option<String> {
    let part = &v["part"];
    Some(match v.get("type")?.as_str()? {
        "tool_use" => tool_text(part["tool"].as_str()?, &part["state"]["input"]),
        "text" => format!("says: {}", nonempty(&part["text"])?),
        "reasoning" => format!("thinking: {}", nonempty(&part["text"])?),
        "retry" => format!("retrying: {}", v["error"]["message"].as_str().unwrap_or("")),
        "error" => format!("error: {}", v["error"]["message"].as_str().unwrap_or("")),
        _ => return None,
    })
}

/// pi --mode json
pub(crate) fn pi(v: &Value) -> Option<String> {
    Some(match v.get("type")?.as_str()? {
        "tool_execution_start" => tool_text(v["toolName"].as_str()?, &v["args"]),
        "message_end" if v["message"]["role"] == "assistant" => {
            let m = &v["message"];
            if m["stopReason"] == "error" {
                return Some(format!(
                    "error: {}",
                    m["errorMessage"].as_str().unwrap_or("")
                ));
            }
            m["content"]
                .as_array()?
                .iter()
                .rev()
                .find_map(|c| match c["type"].as_str()? {
                    "text" => Some(format!("says: {}", nonempty(&c["text"])?)),
                    "thinking" => Some(format!("thinking: {}", nonempty(&c["thinking"])?)),
                    _ => None,
                })?
        }
        "auto_retry_start" => format!("retrying: {}", v["errorMessage"].as_str().unwrap_or("")),
        _ => return None,
    })
}

/// agy -p --output-format stream-json (Antigravity): a tool step as it
/// starts, a model reply's text, a failed result.
pub(crate) fn antigravity(v: &Value) -> Option<String> {
    Some(match v.get("event")?.as_str()? {
        "step_update" => {
            let step = &v["step_update"];
            match step["step_type"].as_str()? {
                "tool" if step["state"] == "ACTIVE" => {
                    let info = &step["tool_info"];
                    let name = info["name"].as_str().or(step["tool_name"].as_str())?;
                    tool_text(name, &info["parameters"])
                }
                "agent_response" => format!("says: {}", nonempty(&step["text_delta"])?),
                _ => return None,
            }
        }
        "result" if v["result"]["status"] == "ERROR" => {
            format!("error: {}", v["result"]["error"].as_str().unwrap_or(""))
        }
        _ => return None,
    })
}

/// The last tool call or non-empty text block of a claude assistant message.
fn claude_message(msg: &Value) -> Option<String> {
    msg["content"]
        .as_array()?
        .iter()
        .rev()
        .find_map(|c| match c["type"].as_str()? {
            "tool_use" => Some(tool_text(c["name"].as_str()?, &c["input"])),
            "text" => nonempty(&c["text"]).map(|t| format!("says: {t}")),
            "thinking" => nonempty(&c["thinking"]).map(|t| format!("thinking: {t}")),
            _ => None,
        })
}

/// A tool call in words: the description its agent gave it, else its name
/// and its most telling argument (a shell step's raw command).
fn tool_text(name: &str, input: &Value) -> String {
    const NAMED: [&str; 6] = ["file_path", "path", "pattern", "url", "query", "skill"];
    let first = |keys: &[&str]| keys.iter().find_map(|k| nonempty(&input[*k]));
    let command = first(&["command"]);
    let named = first(&NAMED).filter(|_| command.is_none());
    if let (None, Some(description)) = (&named, first(&["description"])) {
        return description;
    }
    match command
        .or(named)
        .or_else(|| first(&["prompt"]))
        .or_else(|| input.as_object()?.values().find_map(nonempty))
    {
        Some(arg) => format!("{name}: {arg}"),
        None => name.to_string(),
    }
}

/// Whether a Codex `item.type == "error"` message is only an advisory about
/// the user's config or flags. Codex reports those like a failed hook or an
/// unreachable model, and the `severity: "warning"` it adds from 0.178 on does
/// not tell them apart either, so go by Codex's own wording; any other text
/// stays an error. `NOTICES` in packages/client-core/src/transcript-codex.ts
/// is the same rule.
fn is_codex_notice(msg: &str) -> bool {
    let msg = msg.trim();
    let deprecated = msg
        .strip_prefix('`')
        .and_then(|m| m.split_once('`'))
        .is_some_and(|(name, rest)| !name.is_empty() && rest.starts_with(" is deprecated"));
    deprecated
        || msg.starts_with("Under-development features enabled: ")
        || msg.starts_with("Ignored unsupported project-local config keys in ")
        || msg == "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation."
}

fn codex_item(item: &Value) -> Option<String> {
    Some(match item["type"].as_str()? {
        "command_execution" => format!("exec: {}", strip_shell(item["command"].as_str()?)),
        "agent_message" => format!("says: {}", nonempty(&item["text"])?),
        "reasoning" => format!("thinking: {}", nonempty(&item["text"])?),
        "file_change" => {
            let changes = item["changes"].as_array()?;
            let first = changes.first()?["path"].as_str()?;
            match changes.len() {
                1 => format!("edit: {first}"),
                n => format!("edit: {first} (+{} more)", n - 1),
            }
        }
        "mcp_tool_call" => format!(
            "mcp: {}.{}",
            item["server"].as_str().unwrap_or("?"),
            item["tool"].as_str().unwrap_or("?")
        ),
        "web_search" => format!("search: {}", item["query"].as_str().unwrap_or("")),
        "todo_list" => format!(
            "todo: {} items",
            item["items"].as_array().map_or(0, Vec::len)
        ),
        "error" => {
            let msg = item["message"].as_str().unwrap_or("");
            if is_codex_notice(msg) {
                return None;
            }
            format!("error: {msg}")
        }
        _ => return None,
    })
}

/// `/bin/bash -lc 'cat x'` -> `cat x`.
fn strip_shell(cmd: &str) -> String {
    for prefix in ["/bin/bash -lc ", "bash -lc ", "/bin/sh -c ", "sh -c "] {
        if let Some(rest) = cmd.strip_prefix(prefix) {
            let unquoted = rest
                .strip_prefix('\'')
                .and_then(|r| r.strip_suffix('\''))
                .or_else(|| rest.strip_prefix('"').and_then(|r| r.strip_suffix('"')));
            return unquoted.unwrap_or(rest).to_string();
        }
    }
    cmd.to_string()
}

fn nonempty(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Collapses whitespace to single spaces and cuts to [`MAX_ACTIVITY`] chars.
pub fn clip(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match flat.char_indices().nth(MAX_ACTIVITY) {
        Some((i, _)) => format!("{}…", &flat[..i]),
        None => flat,
    }
}
