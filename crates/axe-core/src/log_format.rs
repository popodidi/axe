//! How a harness's CLI logs a run: one parser per harness row
//! ([`crate::harness::Harness::log`]) for a run's usage ([`crate::usage`]),
//! failure class ([`crate::failure`]), activity ([`crate::activity`]) and
//! the session transcripts retention prunes ([`crate::retention`]).
//!
//! A run whose agent drives no known harness (a custom `[agents.*]` command)
//! has its format read from the log itself ([`LogFormat::detect`]).
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    /// `claude -p --output-format stream-json`; transcripts
    /// `<login>/projects/<cwd>/<session>.jsonl`.
    Claude,
    /// `codex exec --json`; transcripts
    /// `<login>/sessions/YYYY/MM/DD/rollout-<time>-<session>.jsonl`, which
    /// also name a run's model.
    Codex,
    /// `opencode run --format json` (OpenCode 2.x): `step_start`, `text`,
    /// `tool_use`, `step_finish` (tokens and cost of one model call),
    /// `retry` and `error` lines, each with the `sessionID`. Sessions live
    /// in the CLI's own database (`<data>/opencode/opencode.db`), not in
    /// transcript files.
    OpenCode,
    /// `pi --mode json -p` (Pi 1.x): `session`, `agent_start`, `turn_*`,
    /// `message_*` (an assistant `message_end` carries one model call's
    /// provider, model, usage and cost, or its `errorMessage`),
    /// `tool_execution_*`, `auto_retry_*`, and `agent_settled` last.
    /// Transcripts `<agent>/sessions/<cwd>/<time>_<session>.jsonl`.
    Pi,
    /// `agy -p --output-format stream-json` (Antigravity CLI 1.5): one
    /// `init` (with the `conversation_id`), `step_update`s (a model call's
    /// `usage` on `agent_response`, tools on `tool`) and one `result`, each
    /// `{"event":"<type>","<type>":{...}}`; failures also as an
    /// `AGY_ERROR: {json}` line on stderr. Conversations are
    /// `<home>/.gemini/antigravity-cli/conversations/<id>.db`.
    Antigravity,
}

/// Top-level event types only one format writes.
const CLAUDE_EVENTS: &[&str] = &[
    "system",
    "assistant",
    "user",
    "result",
    "rate_limit_event",
    "stream_event",
];
const CODEX_EVENTS: &[&str] = &[
    "thread.started",
    "turn.started",
    "turn.completed",
    "turn.failed",
    "item.started",
    "item.updated",
    "item.completed",
];
const OPENCODE_EVENTS: &[&str] = &["step_start", "step_finish", "tool_use", "retry"];
/// Antigravity's lines carry `event`, not `type`.
const ANTIGRAVITY_EVENTS: &[&str] = &["init", "step_update", "result"];
const PI_EVENTS: &[&str] = &[
    "agent_start",
    "turn_start",
    "message_start",
    "message_end",
    "tool_execution_start",
    "agent_settled",
];

impl LogFormat {
    /// The format of harness `harness`'s logs, else of the log at `path`.
    pub fn of(harness: &str, path: &Path) -> LogFormat {
        crate::harness::get(harness).map_or_else(|| LogFormat::detect(path), |h| h.log)
    }

    /// The format of the log at `path`, from its first event only one format
    /// writes. A log with none is Claude's, unless it holds a top-level
    /// `error` event (Codex's, e.g. a failure before the thread started).
    pub fn detect(path: &Path) -> LogFormat {
        let Ok(file) = File::open(path) else {
            return LogFormat::Claude;
        };
        let mut error = false;
        for line in BufReader::new(file).split(b'\n') {
            let Ok(line) = line else { break };
            let text = String::from_utf8_lossy(&line);
            if !text.contains("\"type\"") && !text.contains("\"event\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(text.trim()) else {
                continue;
            };
            if v["event"]
                .as_str()
                .is_some_and(|e| ANTIGRAVITY_EVENTS.contains(&e) && v[e].is_object())
            {
                return LogFormat::Antigravity;
            }
            match v["type"].as_str() {
                Some(t) if CODEX_EVENTS.contains(&t) => return LogFormat::Codex,
                Some(t) if CLAUDE_EVENTS.contains(&t) => return LogFormat::Claude,
                Some(t) if OPENCODE_EVENTS.contains(&t) => return LogFormat::OpenCode,
                Some(t) if PI_EVENTS.contains(&t) => return LogFormat::Pi,
                Some("error") => error = true,
                _ => {}
            }
        }
        if error {
            LogFormat::Codex
        } else {
            LogFormat::Claude
        }
    }

    /// The run's token usage and cost. `transcript_logins` are the login
    /// directories whose transcripts may name the run's model
    /// ([`LogFormat::model_in_transcript`]).
    pub fn usage(self, path: &Path, transcript_logins: &[PathBuf]) -> crate::usage::Parsed {
        match self {
            LogFormat::Claude => crate::usage::parse_claude(path),
            LogFormat::Codex => crate::usage::parse_codex(path, transcript_logins),
            LogFormat::OpenCode => crate::usage::parse_opencode(path),
            LogFormat::Pi => crate::usage::parse_pi(path),
            LogFormat::Antigravity => crate::usage::parse_antigravity(path),
        }
    }

    /// The failure that ended the run, if not the task's own.
    pub fn failure(self, path: &Path) -> Option<crate::failure::Failure> {
        match self {
            LogFormat::Claude => crate::failure::claude(path),
            LogFormat::Codex => crate::failure::codex(path),
            LogFormat::OpenCode => crate::failure::opencode(path),
            LogFormat::Pi => crate::failure::pi(path),
            LogFormat::Antigravity => crate::failure::antigravity(path),
        }
    }

    /// The failure of a run that exited with `code`: a non-zero exit's,
    /// or a zero exit's when the CLI exits 0 after a failed model call
    /// (Pi prints the error and still exits 0).
    pub fn exit_failure(self, path: &Path, code: Option<i32>) -> Option<crate::failure::Failure> {
        match code {
            Some(0) if self != LogFormat::Pi => None,
            Some(_) => self.failure(path),
            None => None,
        }
    }

    /// Whether the log's last event is the harness's final result: the
    /// session finished its turn (a Claude `result`, a Codex
    /// `turn.completed`, Pi's `agent_settled`, Antigravity's `result`). A
    /// process still alive after it only waits on children it left behind.
    /// OpenCode writes no final event: never. Lines that are not JSON
    /// objects (stderr) are skipped. Reads the last 1 MiB only.
    pub fn settled(self, path: &Path) -> bool {
        use std::io::{Read, Seek, SeekFrom};
        const TAIL: u64 = 1 << 20;
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        let len = file.metadata().map_or(0, |m| m.len());
        if file
            .seek(SeekFrom::Start(len.saturating_sub(TAIL)))
            .is_err()
        {
            return false;
        }
        let mut tail = Vec::new();
        if file.read_to_end(&mut tail).is_err() {
            return false;
        }
        // The last JSON event: stderr lines between events are not events.
        let text = String::from_utf8_lossy(&tail);
        let Some(v) = text.lines().rev().find_map(|l| {
            serde_json::from_str::<Value>(l.trim())
                .ok()
                .filter(Value::is_object)
        }) else {
            return false;
        };
        match self {
            LogFormat::Claude => v["type"] == "result",
            LogFormat::Codex => v["type"] == "turn.completed",
            LogFormat::Pi => v["type"] == "agent_settled",
            LogFormat::Antigravity => v["event"] == "result",
            LogFormat::OpenCode => false,
        }
    }

    /// The activity of one log line, if it is an item this format reports.
    pub fn activity(self, v: &Value) -> Option<String> {
        match self {
            LogFormat::Claude => crate::activity::claude(v),
            LogFormat::Codex => crate::activity::codex(v),
            LogFormat::OpenCode => crate::activity::opencode(v),
            LogFormat::Pi => crate::activity::pi(v),
            LogFormat::Antigravity => crate::activity::antigravity(v),
        }
    }

    /// The session transcripts under login directory `dir`.
    pub fn sessions(self, dir: &Path) -> Vec<crate::retention::Item> {
        match self {
            LogFormat::Claude => crate::retention::scan_claude(dir),
            LogFormat::Codex => crate::retention::scan_codex(dir),
            // In the CLI's database: nothing for retention to prune as files.
            LogFormat::OpenCode => vec![],
            LogFormat::Pi => crate::retention::scan_pi(dir),
            LogFormat::Antigravity => crate::retention::scan_antigravity(dir),
        }
    }

    /// The log does not name the run's model; the login's transcript does.
    pub fn model_in_transcript(self) -> bool {
        self == LogFormat::Codex
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pi exits 0 after a failed model call, so its failure is read on a
    /// zero exit too; every other CLI's only on a non-zero one.
    #[test]
    fn a_zero_exit_fails_only_for_pi() {
        let d = tempfile::tempdir().unwrap();
        let pi = d.path().join("pi.jsonl");
        std::fs::write(
            &pi,
            concat!(
                r#"{"type":"agent_start"}"#,
                "\n",
                r#"{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"402: {\"message\":\"Insufficient Balance\"}"}}"#,
                "\n"
            ),
        )
        .unwrap();
        let f = LogFormat::Pi.exit_failure(&pi, Some(0)).unwrap();
        assert_eq!(
            (f.class, f.status),
            (crate::failure::OUT_OF_CREDIT, Some(402))
        );
        assert!(LogFormat::Pi.exit_failure(&pi, Some(1)).is_some());
        assert!(LogFormat::Pi.exit_failure(&pi, None).is_none(), "a signal");
        let oc = d.path().join("oc.jsonl");
        std::fs::write(
            &oc,
            r#"{"type":"error","error":{"type":"provider.quota","status":402,"message":"x"}}"#,
        )
        .unwrap();
        assert!(LogFormat::OpenCode.exit_failure(&oc, Some(0)).is_none());
        assert!(LogFormat::OpenCode.exit_failure(&oc, Some(1)).is_some());

        // A later call that worked clears the failure (a retry went on).
        std::fs::write(
            &pi,
            concat!(
                r#"{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"429: busy"}}"#,
                "\n",
                r#"{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[]}}"#,
                "\n"
            ),
        )
        .unwrap();
        assert!(LogFormat::Pi.exit_failure(&pi, Some(0)).is_none());
    }

    /// Only a final event that is the log's last line settles a run: more
    /// output after it (a new turn) does not.
    #[test]
    fn settled_reads_the_last_event() {
        let d = tempfile::tempdir().unwrap();
        let log = d.path().join("run.log");
        let cases: &[(LogFormat, &str, bool)] = &[
            (
                LogFormat::Claude,
                "{\"type\":\"assistant\"}\n{\"type\":\"result\",\"result\":\"ok\"}\n",
                true,
            ),
            (
                LogFormat::Claude,
                "{\"type\":\"result\"}\n{\"type\":\"assistant\"}\n",
                false,
            ),
            (
                LogFormat::Claude,
                "{\"type\":\"result\"}\nstray stderr line\n",
                true,
            ),
            (LogFormat::Claude, "", false),
            (LogFormat::Codex, "{\"type\":\"turn.completed\"}\n", true),
            (LogFormat::Pi, "{\"type\":\"agent_settled\"}\n", true),
            (
                LogFormat::Antigravity,
                "{\"event\":\"result\",\"result\":{}}\n",
                true,
            ),
            (LogFormat::OpenCode, "{\"type\":\"step_finish\"}\n", false),
        ];
        for (format, text, want) in cases {
            std::fs::write(&log, text).unwrap();
            assert_eq!(format.settled(&log), *want, "{format:?} {text:?}");
        }
        assert!(!LogFormat::Claude.settled(&d.path().join("missing")));
    }
}
