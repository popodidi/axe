//! Per-run token usage and estimated cost, read from a run's log by its
//! harness's parser (`log_format::LogFormat::usage`): `claude -p` stream-json
//! ([`parse_claude`]), `codex exec --json` ([`parse_codex`]),
//! `opencode run --format json` ([`parse_opencode`]), `pi --mode json`
//! ([`parse_pi`]) or `agy -p --output-format stream-json`
//! ([`parse_antigravity`]).
//!
//! `modelUsage` in a `result` event is a running total for the whole session, across
//! resumes; the top-level `usage` covers only that one result and is not used. Each
//! run keeps its totals, and its delta from the session's previous known run is
//! recomputed on every insert, so ingest order does not matter.
//!
//! A run with no usable result event is `unknown`, never zero. A total that goes
//! down (observed when a resume rewinds to an earlier snapshot) makes that run's own
//! spend unrecoverable: it is `reset`, excluded from cost, and rebases the session.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use chrono::{Datelike, LocalResult, Offset, TimeZone};
use chrono_tz::Tz;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// v14: additive. Only these tables are written by ingest and backfill.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS run_usage (
 kind TEXT NOT NULL CHECK (kind IN ('task','bot')), run_id INTEGER NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('known','unknown','reset')), reason TEXT,
 session_id TEXT, turns INTEGER, context_tokens INTEGER,
 cache_start TEXT CHECK (cache_start IN ('cold','warm')),
 source TEXT NOT NULL, recorded_at TEXT NOT NULL,
 PRIMARY KEY (kind, run_id)
);
CREATE INDEX IF NOT EXISTS run_usage_session ON run_usage(session_id);
CREATE TABLE IF NOT EXISTS run_usage_models (
 kind TEXT NOT NULL, run_id INTEGER NOT NULL, model TEXT NOT NULL,
 total_input INTEGER NOT NULL, total_output INTEGER NOT NULL, total_thinking INTEGER NOT NULL,
 total_cache_read INTEGER NOT NULL, total_cache_write INTEGER NOT NULL, total_cost REAL NOT NULL,
 input INTEGER, output INTEGER, thinking INTEGER, cache_read INTEGER, cache_write INTEGER,
 cost REAL,
 PRIMARY KEY (kind, run_id, model),
 FOREIGN KEY (kind, run_id) REFERENCES run_usage(kind, run_id)
);
";

/// Cost totals can differ by float noise between reports of the same spend.
const COST_EPSILON: f64 = 1e-6;
pub const NO_RESULT: &str = "no_result";
pub const NO_MODEL_USAGE: &str = "no_model_usage";
pub const LOG_MISSING: &str = "log_missing";
pub const LOG_REUSED: &str = "log_reused";
pub const UNREADABLE: &str = "unreadable";
/// Reported, not stored: an ended run with no `run_usage` row yet.
pub const NOT_RECORDED: &str = "not_recorded";
pub const COUNTER_RESET: &str = "counter_reset";

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Totals {
    pub input: i64,
    pub output: i64,
    /// Included in `output`; never add the two.
    pub thinking: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Parsed {
    /// Set when the log held no usable result; `models` is then empty.
    pub unknown: Option<String>,
    pub session_id: Option<String>,
    pub models: BTreeMap<String, Totals>,
    pub turns: Option<i64>,
    pub context_tokens: Option<i64>,
    pub cache_start: Option<String>,
    /// How the CLI priced each model's cost, when it says: Claude Code's
    /// `costBasis` (`list` for a model it knows the price of, `unknown` for
    /// one it priced like its default). Only a `list` cost is kept in
    /// `models` ([`tool_cost_trusted`]). Sent to the server, not stored.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub cost_basis: BTreeMap<String, String>,
    /// `models` holds this run's own usage, not the session's running total
    /// (OpenCode logs each model call, and a resumed run only its own):
    /// [`record`] adds the session's previous run before storing. Sent to
    /// the server, not stored.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub per_run: bool,
}

impl Parsed {
    pub fn unknown(reason: &str) -> Parsed {
        Parsed {
            unknown: Some(reason.into()),
            ..Default::default()
        }
    }
}

fn count(v: &Value, key: &str) -> i64 {
    v[key].as_i64().unwrap_or(0)
}

/// Calls `on` with each JSON line of the log at `path` that holds one of
/// `needles` (most lines hold none; they skip the JSON parse). `on` returns
/// whether the log holds usage so far: a read error after that ends the
/// scan, before it the log is [`UNREADABLE`]. `Err` is the unknown reason.
fn scan(
    path: &Path,
    needles: &[&str],
    mut on: impl FnMut(Value) -> bool,
) -> Result<(), &'static str> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return Err(LOG_MISSING),
        Err(_) => return Err(UNREADABLE),
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut found = false;
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => return Ok(()),
            Ok(_) => {}
            Err(_) if found => return Ok(()),
            Err(_) => return Err(UNREADABLE),
        }
        let text = String::from_utf8_lossy(&line);
        if !needles.iter().any(|n| text.contains(n)) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        found |= on(v);
    }
}

/// Reads one finished `claude -p` stream-json log. Never fails: an
/// unreadable log is an `unknown` result.
pub fn parse_claude(path: &Path) -> Parsed {
    let mut parsed = Parsed::default();
    let mut results = 0;
    let mut turns = 0;
    let mut first: Option<Value> = None;
    let mut last: Option<Value> = None;
    let scanned = scan(path, &["\"result\"", "\"assistant\""], |v| {
        match v["type"].as_str() {
            Some("assistant") if v["parent_tool_use_id"].is_null() => {
                let usage = &v["message"]["usage"];
                if usage.is_object() {
                    if first.is_none() {
                        first = Some(usage.clone());
                    }
                    last = Some(usage.clone());
                }
            }
            Some("result") => {
                results += 1;
                turns += count(&v, "num_turns");
                if let Some(models) = v["modelUsage"].as_object().filter(|m| !m.is_empty()) {
                    parsed.session_id = v["session_id"].as_str().map(str::to_owned);
                    parsed.models = models
                        .iter()
                        .map(|(name, m)| {
                            let totals = Totals {
                                input: count(m, "inputTokens"),
                                output: count(m, "outputTokens"),
                                thinking: count(m, "thinkingTokens"),
                                cache_read: count(m, "cacheReadInputTokens"),
                                cache_write: count(m, "cacheCreationInputTokens"),
                                // A figure Claude Code made up for a model it
                                // does not know is no cost: axe's table prices it.
                                cost: if tool_cost_trusted(m["costBasis"].as_str()) {
                                    m["costUSD"].as_f64().unwrap_or(0.0)
                                } else {
                                    0.0
                                },
                            };
                            (name.clone(), totals)
                        })
                        .collect();
                    parsed.cost_basis = models
                        .iter()
                        .filter_map(|(name, m)| {
                            Some((name.clone(), m["costBasis"].as_str()?.to_owned()))
                        })
                        .collect();
                }
            }
            _ => {}
        }
        results > 0
    });
    if let Err(reason) = scanned {
        return Parsed::unknown(reason);
    }
    if parsed.models.is_empty() || parsed.session_id.is_none() {
        return Parsed::unknown(if results == 0 {
            NO_RESULT
        } else {
            NO_MODEL_USAGE
        });
    }
    parsed.turns = Some(turns);
    parsed.context_tokens = last.map(|u| {
        count(&u, "input_tokens")
            + count(&u, "cache_read_input_tokens")
            + count(&u, "cache_creation_input_tokens")
    });
    parsed.cache_start = first.map(|u| {
        if count(&u, "cache_read_input_tokens") < count(&u, "cache_creation_input_tokens") {
            "cold".to_owned()
        } else {
            "warm".to_owned()
        }
    });
    parsed
}

/// A Codex model whose transcript is gone (or never named it): its tokens are
/// kept, its cost is not known.
pub const CODEX_UNKNOWN_MODEL: &str = "codex";

/// Reads one finished `codex exec --json` log. Each `turn.completed` carries the thread's running
/// total (codex-rs `exec/src/event_processor_with_jsonl_output.rs` fills it from
/// `ThreadTokenUsage.total`), across resumes, like Claude's `modelUsage`: the
/// last one is the run's total and the thread id is the session. Its
/// `input_tokens` include the cached and cache-write tokens, and
/// `output_tokens` include the reasoning tokens (`codex-api/src/common.rs`).
/// The stream does not name the model; the thread's transcript does.
pub fn parse_codex(path: &Path, logins: &[PathBuf]) -> Parsed {
    let mut thread = None;
    let mut turns = 0;
    let mut usage = None;
    let scanned = scan(path, &["\"thread.started\"", "\"turn.completed\""], |v| {
        match v["type"].as_str() {
            Some("thread.started") => thread = v["thread_id"].as_str().map(str::to_owned),
            Some("turn.completed") => {
                turns += 1;
                if v["usage"].is_object() {
                    usage = Some(v["usage"].clone());
                }
            }
            _ => {}
        }
        usage.is_some()
    });
    if let Err(reason) = scanned {
        return Parsed::unknown(reason);
    }
    let (Some(thread), Some(u)) = (thread, usage) else {
        return Parsed::unknown(NO_RESULT);
    };
    let cached = count(&u, "cached_input_tokens");
    let write = count(&u, "cache_write_input_tokens");
    let output = count(&u, "output_tokens");
    let model = codex_model(&thread, logins);
    let mut totals = Totals {
        input: (count(&u, "input_tokens") - cached - write).max(0),
        output,
        thinking: count(&u, "reasoning_output_tokens").min(output),
        cache_read: cached,
        cache_write: write,
        cost: 0.0,
    };
    totals.cost = model
        .as_deref()
        .and_then(openai_price)
        .map_or(0.0, |p| p.cost(&totals));
    Parsed {
        unknown: None,
        session_id: Some(thread),
        models: BTreeMap::from([(
            model.unwrap_or_else(|| CODEX_UNKNOWN_MODEL.to_owned()),
            totals,
        )]),
        turns: Some(turns),
        ..Default::default()
    }
}

/// The model of the last turn in thread `thread`'s transcript,
/// `<login>/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl` (a
/// `turn_context` record names it). Compressed transcripts are not read.
fn codex_model(thread: &str, logins: &[PathBuf]) -> Option<String> {
    let suffix = format!("-{thread}.jsonl");
    for login in logins {
        let mut stack = vec![(login.join("sessions"), 0)];
        while let Some((dir, depth)) = stack.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let Ok(t) = entry.file_type() else { continue };
                let name = entry.file_name().to_string_lossy().to_string();
                if t.is_dir() && depth < 4 {
                    stack.push((entry.path(), depth + 1));
                } else if t.is_file() && name.starts_with("rollout-") && name.ends_with(&suffix) {
                    if let Some(m) = rollout_model(&entry.path()) {
                        return Some(m);
                    }
                }
            }
        }
    }
    None
}

fn rollout_model(path: &Path) -> Option<String> {
    let reader = BufReader::new(File::open(path).ok()?);
    let mut model = None;
    for line in reader.split(b'\n').map_while(Result::ok) {
        let text = String::from_utf8_lossy(&line);
        if !text.contains("\"turn_context\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if v["type"] == "turn_context" {
            if let Some(m) = v["payload"]["model"].as_str().filter(|m| !m.is_empty()) {
                model = Some(m.to_owned());
            }
        }
    }
    model
}

/// The model of an OpenCode run before the node names it
/// ([`Parsed::with_model`]): its log does not say which model ran.
pub const OPENCODE_UNKNOWN_MODEL: &str = "opencode";

/// The Gemini API model an Antigravity run whose log names no model (no
/// `--model`) ran: the CLI's default on a paid Google AI plan, "the default
/// model for new conversations" (https://antigravity.google/docs/models;
/// Free and AI Plus default to Gemini 4 Hydrogen), and what hlab's signed-in
/// `agy` 1.5.22 picked ("Gemini 4 Neon (High)" in its log).
pub const ANTIGRAVITY_DEFAULT_MODEL: &str = "gemini-4-neon";

/// The `google/<model>` key of the model an `agy` slug or label runs, as
/// [`PRICES`] keys it. A slug is the Gemini API model id plus its effort
/// (`gemini-4-neon-high`, `gemini-3.8-flash-medium`; `low`, `medium`,
/// `high`, `xhigh`, `max`: https://antigravity.google/docs/cli/commands/effort/),
/// and `agy` 1.5.21 called `gemini-3.8-flash-low` as `models/gemini-3.8-flash`
/// (store doc harvis/research/20261202-antigravity-harness.md, section 8).
/// A label (`Gemini 4 Neon (High)`, https://antigravity.google/docs/models)
/// becomes its slug first.
pub fn antigravity_model(slug: &str) -> String {
    let id = crate::antigravity::slugify(slug);
    let id = id.as_str();
    let id = ["-low", "-medium", "-high", "-xhigh", "-max"]
        .iter()
        .find_map(|e| id.strip_suffix(e))
        .unwrap_or(id);
    format!("google/{id}")
}

/// Reads one finished `opencode run --format json` log (OpenCode 2.x).
/// Each `step_finish` is one model call: its `tokens` (`input` without the
/// cached tokens, `output` without `reasoning`, `cache.read`,
/// `cache.write`) and the `cost` OpenCode priced from its model catalog.
/// The run's usage is their sum, its own only ([`Parsed::per_run`]); the
/// session is the lines' `sessionID`. The log does not name the model.
pub fn parse_opencode(path: &Path) -> Parsed {
    let mut session = None;
    let mut steps: Vec<Value> = Vec::new();
    let scanned = scan(path, &["\"step_finish\""], |v| {
        if v["type"] == "step_finish" && v["part"]["tokens"].is_object() {
            if session.is_none() {
                session = v["sessionID"].as_str().map(str::to_owned);
            }
            steps.push(v["part"].clone());
        }
        !steps.is_empty()
    });
    if let Err(reason) = scanned {
        return Parsed::unknown(reason);
    }
    if steps.is_empty() {
        return Parsed::unknown(NO_RESULT);
    }
    let tokens = |p: &Value| {
        let t = &p["tokens"];
        let reasoning = count(t, "reasoning");
        Totals {
            input: count(t, "input"),
            output: count(t, "output") + reasoning,
            thinking: reasoning,
            cache_read: count(&t["cache"], "read"),
            cache_write: count(&t["cache"], "write"),
            cost: p["cost"].as_f64().unwrap_or(0.0),
        }
    };
    let mut total = Totals::default();
    for t in steps.iter().map(tokens) {
        total.input += t.input;
        total.output += t.output;
        total.thinking += t.thinking;
        total.cache_read += t.cache_read;
        total.cache_write += t.cache_write;
        total.cost += t.cost;
    }
    let context = |t: Totals| t.input + t.cache_read + t.cache_write;
    let first = tokens(&steps[0]);
    Parsed {
        unknown: None,
        session_id: session,
        models: BTreeMap::from([(OPENCODE_UNKNOWN_MODEL.to_owned(), total)]),
        turns: Some(steps.len() as i64),
        context_tokens: steps.last().map(|p| context(tokens(p))),
        cache_start: Some(
            match first.cache_read < first.cache_write {
                true => "cold",
                false => "warm",
            }
            .into(),
        ),
        per_run: true,
        ..Default::default()
    }
}

/// Reads one finished `pi --mode json -p` log (Pi 1.x). Each assistant
/// `message_end` is one model call, naming its `provider` and `model`, with
/// `usage` (`input` without the cached tokens, `output` with `reasoning`,
/// `cacheRead`, `cacheWrite`) and the `cost.total` Pi priced from its model
/// catalog. The run's usage is their sum per `provider/model`, its own only
/// ([`Parsed::per_run`]: a resumed run logs only its own calls); the session
/// is the `session` line's `id`. A failed call (`stopReason: "error"`)
/// with no tokens is not a call: a run of only those is unknown.
pub fn parse_pi(path: &Path) -> Parsed {
    let mut session = None;
    let mut calls: Vec<(String, Totals)> = Vec::new();
    let scanned = scan(path, &["\"type\":\"session\"", "\"message_end\""], |v| {
        match v["type"].as_str() {
            Some("session") if session.is_none() => {
                session = v["id"].as_str().map(str::to_owned);
            }
            Some("message_end") if v["message"]["role"] == "assistant" => {
                let m = &v["message"];
                let u = &m["usage"];
                let failed = m["stopReason"] == "error" && count(u, "totalTokens") == 0;
                if u.is_object() && !failed {
                    let model = match (m["provider"].as_str(), m["model"].as_str()) {
                        (Some(p), Some(id)) => format!("{p}/{id}"),
                        (None, Some(id)) => id.to_owned(),
                        _ => "pi".to_owned(),
                    };
                    calls.push((
                        model,
                        Totals {
                            input: count(u, "input"),
                            output: count(u, "output"),
                            thinking: count(u, "reasoning"),
                            cache_read: count(u, "cacheRead"),
                            cache_write: count(u, "cacheWrite"),
                            cost: u["cost"]["total"].as_f64().unwrap_or(0.0),
                        },
                    ));
                }
            }
            _ => {}
        }
        !calls.is_empty()
    });
    if let Err(reason) = scanned {
        return Parsed::unknown(reason);
    }
    if calls.is_empty() {
        return Parsed::unknown(NO_RESULT);
    }
    let mut models: BTreeMap<String, Totals> = BTreeMap::new();
    for (model, t) in &calls {
        let m = models.entry(model.clone()).or_default();
        m.input += t.input;
        m.output += t.output;
        m.thinking += t.thinking;
        m.cache_read += t.cache_read;
        m.cache_write += t.cache_write;
        m.cost += t.cost;
    }
    let context = |t: &Totals| t.input + t.cache_read + t.cache_write;
    let first = &calls[0].1;
    Parsed {
        unknown: None,
        session_id: session,
        models,
        turns: Some(calls.len() as i64),
        context_tokens: calls.last().map(|(_, t)| context(t)),
        cache_start: Some(
            match first.cache_read < first.cache_write {
                true => "cold",
                false => "warm",
            }
            .into(),
        ),
        per_run: true,
        ..Default::default()
    }
}

/// Reads one finished `agy -p --output-format stream-json` log (Antigravity
/// CLI 1.5, https://antigravity.google/docs/cli/headless/). Each
/// `agent_response` step is one model call with its `usage`
/// (`input_tokens` without the cached ones, `output_tokens` with
/// `thinking_tokens`, `cache_read_tokens`); the `result`'s `usage` is the
/// conversation's running total across resumes, so the run's usage is the
/// sum of its own steps ([`Parsed::per_run`]). The model is `init.model`
/// when the run named one, else [`ANTIGRAVITY_DEFAULT_MODEL`], as
/// `google/<model>` ([`antigravity_model`]) so [`PRICES`] prices it; the session
/// is `init`'s `conversation_id` (empty when the run failed before one,
/// e.g. an unknown model). No cost: axe prices the tokens.
pub fn parse_antigravity(path: &Path) -> Parsed {
    let mut session = None;
    let mut model = None;
    let mut calls: Vec<Totals> = Vec::new();
    let scanned = scan(path, &["\"event\":\"init\"", "\"agent_response\""], |v| {
        match v["event"].as_str() {
            Some("init") if session.is_none() => {
                session = v["conversation_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
                model = v["init"]["model"]
                    .as_str()
                    .filter(|m| !m.is_empty())
                    .map(str::to_owned);
            }
            Some("step_update") => {
                let step = &v["step_update"];
                let u = &step["usage"];
                if step["step_type"] == "agent_response" && u.is_object() {
                    calls.push(Totals {
                        input: count(u, "input_tokens"),
                        output: count(u, "output_tokens"),
                        thinking: count(u, "thinking_tokens"),
                        cache_read: count(u, "cache_read_tokens"),
                        cache_write: 0,
                        cost: 0.0,
                    });
                }
            }
            _ => {}
        }
        !calls.is_empty()
    });
    if let Err(reason) = scanned {
        return Parsed::unknown(reason);
    }
    if calls.is_empty() {
        return Parsed::unknown(NO_RESULT);
    }
    let mut total = Totals::default();
    for t in &calls {
        total.input += t.input;
        total.output += t.output;
        total.thinking += t.thinking;
        total.cache_read += t.cache_read;
    }
    let model = antigravity_model(model.as_deref().unwrap_or(ANTIGRAVITY_DEFAULT_MODEL));
    Parsed {
        unknown: None,
        session_id: session,
        models: BTreeMap::from([(model, total)]),
        turns: Some(calls.len() as i64),
        context_tokens: calls.last().map(|t| t.input + t.cache_read),
        cache_start: Some(
            match calls[0].cache_read == 0 {
                true => "cold",
                false => "warm",
            }
            .into(),
        ),
        per_run: true,
        ..Default::default()
    }
}

/// USD per million tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Price {
    pub input: f64,
    pub cached: f64,
    /// Cache writes; models without a listed write price bill them as input.
    pub cache_write: f64,
    pub output: f64,
}

impl Price {
    pub fn cost(&self, t: &Totals) -> f64 {
        (t.input as f64 * self.input
            + t.cache_read as f64 * self.cached
            + t.cache_write as f64 * self.cache_write
            + t.output as f64 * self.output)
            / 1e6
    }
}

/// A UTC time range on some weekdays in which a provider bills another price.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Window {
    pub days: &'static [chrono::Weekday],
    /// Start and end, minutes after 00:00 UTC; the end is exclusive.
    pub utc: (u32, u32),
}

impl Window {
    fn holds(&self, at: chrono::DateTime<chrono::Utc>) -> bool {
        use chrono::Timelike;
        let minute = at.hour() * 60 + at.minute();
        self.days.contains(&at.weekday()) && self.utc.0 <= minute && minute < self.utc.1
    }
}

/// One row of axe's price table: a model at a provider.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PriceRow {
    /// `provider/model`, as the run's usage records it.
    pub key: &'static str,
    /// The price outside every window.
    pub price: Price,
    /// Other prices by time, first match wins (DeepSeek's peak hours).
    pub windows: &'static [(Window, Price)],
    /// A price change already announced: from this unix time on, the price
    /// outside every window (Gemini 3.8 Flash from 2027-01-01).
    pub from: Option<(i64, Price)>,
}

const fn flat(input: f64, cached: f64, cache_write: f64, output: f64) -> Price {
    Price {
        input,
        cached,
        cache_write,
        output,
    }
}

const WEEKDAYS: &[chrono::Weekday] = &[
    chrono::Weekday::Mon,
    chrono::Weekday::Tue,
    chrono::Weekday::Wed,
    chrono::Weekday::Thu,
    chrono::Weekday::Fri,
];

/// DeepSeek's peak hours: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday.
const fn deepseek_peak(price: Price) -> [(Window, Price); 2] {
    [
        (
            Window {
                days: WEEKDAYS,
                utc: (60, 240),
            },
            price,
        ),
        (
            Window {
                days: WEEKDAYS,
                utc: (360, 600),
            },
            price,
        ),
    ]
}

/// USD per million tokens, keyed `provider/model`. A model a tool prices
/// itself (Claude Code's `costBasis: "list"`) needs no row; a row is for a
/// model whose tool reports no price, or one axe does not trust.
///
/// - `openai/*`: OpenAI API Standard-tier prices (short context, the
///   30-minute cache write), from <https://developers.openai.com/api/docs/pricing>
///   on 2026-11-30 (gpt-6.3-astra on 2026-12-21). Codex's context window (258,400 tokens on gpt-6-astra)
///   stays inside the short tier. Like Claude's `costUSD`, an API-price
///   estimate, not what a ChatGPT plan bills; Fast mode
///   (`service_tier = "priority"`) bills more and is not reflected.
/// - `deepseek/*`: <https://api-docs.deepseek.com/quick_start/pricing> on
///   2026-12-01: cache hit, cache miss and output, off-peak and peak.
///   DeepSeek reports no cache writes (`cache_creation_input_tokens` "is
///   currently 0"); any are billed as a cache miss.
/// - `google/*`: Gemini API Paid tier, Standard, from
///   <https://aistudio.google.com/docs/pricing> (was
///   ai.google.dev/gemini-api/docs/pricing) on 2026-12-02: input, context
///   caching (Gemini 4: implicit only) and output, which includes thinking
///   tokens. Gemini bills no cache write; any are billed as input. Gemini
///   3.8 and 3.6 Flash double from 2027-01-01, as that page announces.
///   Antigravity on a Google sign-in bills plan quota, not these prices:
///   like Claude's `costUSD` on a plan, an API-price estimate.
/// - `google/claude-*`: a Claude model Antigravity runs, at Anthropic's
///   Claude API prices (base input, cache hits, 5-minute cache writes,
///   output) from <https://platform.claude.com/docs/en/about-claude/pricing>
///   on 2026-12-21; the same API-price estimate.
pub const PRICES: &[PriceRow] = &[
    // model, input, cached input, cache write, output
    fixed("openai/gpt-6.3-astra", 8.00, 0.40, 10.00, 40.00),
    fixed("openai/gpt-6.2-astra", 8.00, 0.40, 10.00, 40.00),
    fixed("openai/gpt-6.2-sol", 2.00, 0.10, 2.50, 10.00),
    fixed("openai/gpt-6-astra", 10.00, 1.00, 12.50, 50.00),
    fixed("openai/gpt-6.1-sol", 2.00, 0.10, 2.50, 10.00),
    fixed("openai/gpt-6.1-terra", 1.00, 0.05, 1.25, 5.00),
    fixed("openai/gpt-6-luna", 0.10, 0.01, 0.125, 0.50),
    fixed("openai/gpt-6-sol", 2.00, 0.20, 2.50, 10.00),
    fixed("openai/gpt-5.6-sol", 4.00, 0.40, 5.00, 20.00),
    fixed("openai/gpt-5.6-terra", 2.00, 0.20, 2.50, 12.00),
    fixed("openai/gpt-5.6-luna", 0.20, 0.02, 0.25, 1.20),
    fixed("openai/gpt-5.5", 5.00, 0.50, 5.00, 30.00),
    fixed("openai/gpt-5.4", 2.50, 0.25, 2.50, 15.00),
    fixed("openai/gpt-5.4-mini", 0.75, 0.075, 0.75, 4.50),
    fixed("openai/gpt-5.4-nano", 0.20, 0.02, 0.20, 1.25),
    fixed("openai/gpt-5.3-codex", 1.75, 0.175, 1.75, 14.00),
    fixed("openai/gpt-5.2", 1.75, 0.175, 1.75, 14.00),
    fixed("openai/gpt-5.1", 1.25, 0.125, 1.25, 10.00),
    fixed("openai/gpt-5", 1.25, 0.125, 1.25, 10.00),
    fixed("openai/gpt-5-mini", 0.25, 0.025, 0.25, 2.00),
    fixed("openai/gpt-5-nano", 0.05, 0.005, 0.05, 0.40),
    PriceRow {
        key: "deepseek/deepseek-flash",
        price: flat(0.15, 0.003, 0.15, 0.60),
        windows: &deepseek_peak(flat(0.30, 0.006, 0.30, 1.20)),
        from: None,
    },
    PriceRow {
        key: "deepseek/deepseek-v4-pro",
        price: flat(0.66, 0.022, 0.66, 1.98),
        windows: &deepseek_peak(flat(1.32, 0.044, 1.32, 3.96)),
        from: None,
    },
    fixed("google/gemini-4-carbon", 4.00, 0.20, 4.00, 20.00),
    fixed("google/gemini-4-neon", 3.00, 0.15, 3.00, 15.00),
    fixed("google/gemini-4-hydrogen", 1.50, 0.075, 1.50, 7.50),
    fixed("google/gemini-4-argon", 4.00, 0.20, 4.00, 20.00),
    gemini_2027("google/gemini-3.8-flash"),
    gemini_2027("google/gemini-3.6-flash"),
    fixed("google/gemini-3.5-flash-lite", 0.30, 0.03, 0.30, 2.50),
    fixed("google/claude-sonnet-5-5", 2.00, 0.10, 2.50, 10.00),
];

/// Gemini 3.8 and 3.6 Flash: $0.75 input, $0.075 cached, $3.75 output
/// through 2026-12-31, then $1.50, $0.15 and $7.50.
const fn gemini_2027(key: &'static str) -> PriceRow {
    PriceRow {
        key,
        price: flat(0.75, 0.075, 0.75, 3.75),
        windows: &[],
        // 2027-01-01T00:00:00Z
        from: Some((1_798_761_600, flat(1.50, 0.15, 1.50, 7.50))),
    }
}

/// A row with one flat price, whatever the time.
const fn fixed(key: &'static str, input: f64, cached: f64, write: f64, output: f64) -> PriceRow {
    PriceRow {
        key,
        price: flat(input, cached, write, output),
        windows: &[],
        from: None,
    }
}

/// The price of `provider/model` key `key` at unix time `at`; `None` for a
/// key not in [`PRICES`]. Claude Code's `[1m]` context suffix is not part
/// of the model.
pub fn price_at(key: &str, at: i64) -> Option<Price> {
    let key = key.strip_suffix("[1m]").unwrap_or(key);
    let row = PRICES.iter().find(|r| r.key == key)?;
    let when = chrono::DateTime::from_timestamp(at, 0)?;
    Some(row.windows.iter().find(|(w, _)| w.holds(when)).map_or(
        match row.from {
            Some((since, p)) if at >= since => p,
            _ => row.price,
        },
        |(_, p)| *p,
    ))
}

/// The price of OpenAI model `model`; `None` for a model not in the table,
/// whose cost then stays 0. OpenAI bills by no time window.
pub fn openai_price(model: &str) -> Option<Price> {
    price_at(&format!("openai/{model}"), 0)
}

/// A provider catalog's price (OpenRouter `data.pricing`: USD per token as
/// strings), per million tokens: `prompt` and `completion`, cache reads and
/// writes at `input_cache_read` and `input_cache_write` (the 5-minute write
/// Claude Code asks for), else the prompt price. `None` without a prompt
/// and completion price, or with a negative one. Conditional `overrides`
/// (long prompts, time windows) are per request and not applied: the
/// default-conditions price, an estimate like Claude's own `costUSD`.
pub fn catalog_price(pricing: &Value) -> Option<Price> {
    let per_m = |k: &str| -> Option<f64> {
        let v = &pricing[k];
        let n = v.as_str().map_or(v.as_f64(), |s| s.parse().ok())?;
        (n >= 0.0).then_some(n * 1e6)
    };
    let input = per_m("prompt")?;
    Some(Price {
        input,
        cached: per_m("input_cache_read").unwrap_or(input),
        cache_write: per_m("input_cache_write").unwrap_or(input),
        output: per_m("completion")?,
    })
}

/// Whether the tool's own cost for a model stands: Claude Code's `costUSD`
/// only when it priced the model from its list (`costBasis: "list"`); a log
/// that names no basis (every other tool, older Claude Code) is taken as is.
fn tool_cost_trusted(basis: Option<&str>) -> bool {
    basis.is_none_or(|b| b == "list")
}

impl Parsed {
    /// The usage of a run whose log does not name its model
    /// ([`OPENCODE_UNKNOWN_MODEL`]), under `model`: the model the node ran
    /// it with (`deepseek/deepseek-flash`). Other runs keep their models.
    pub fn with_model(mut self, model: Option<&str>) -> Parsed {
        let Some(model) = model else {
            return self;
        };
        if let Some(t) = self.models.remove(OPENCODE_UNKNOWN_MODEL) {
            self.models.insert(model.to_owned(), t);
        }
        self
    }

    /// Each `provider/model` of a run on a provider's login
    /// ([`Parsed::on_provider`]) that its tool gave no trusted cost and
    /// [`PRICES`] has no row for, priced at `price(model)`: its provider's
    /// own price now (`provider::ModelPrices`, Claude Code on OpenRouter).
    /// Its cost is then known, not $0. Runs that report their own cost
    /// (OpenCode) and models the table prices keep theirs.
    pub fn priced_by(
        mut self,
        provider: Option<&str>,
        mut price: impl FnMut(&str) -> Option<Price>,
    ) -> Parsed {
        let Some(provider) = provider else {
            return self;
        };
        let prefix = format!("{provider}/");
        for (model, t) in self.models.iter_mut() {
            if !model.starts_with(&prefix) || t.cost >= COST_EPSILON || price_at(model, 0).is_some()
            {
                continue;
            }
            if let Some(p) = price(model) {
                t.cost = p.cost(t);
            }
        }
        self
    }

    /// The usage of a run on provider `provider`'s login (Claude Code on
    /// DeepSeek): each model becomes `provider/model`, without Claude Code's
    /// `[1m]` suffix, so the server prices it from [`PRICES`] when its tool
    /// reported no trusted cost. Other runs keep their models.
    pub fn on_provider(mut self, provider: Option<&str>) -> Parsed {
        let Some(provider) = provider else {
            return self;
        };
        let prefix = format!("{provider}/");
        let mut models: BTreeMap<String, Totals> = BTreeMap::new();
        let mut basis = BTreeMap::new();
        for (name, t) in std::mem::take(&mut self.models) {
            let bare = name.strip_suffix("[1m]").unwrap_or(&name);
            let key = if bare.starts_with(&prefix) {
                bare.to_owned()
            } else {
                format!("{prefix}{bare}")
            };
            if let Some(b) = self.cost_basis.get(&name) {
                basis.insert(key.clone(), b.clone());
            }
            let m = models.entry(key).or_default();
            m.input += t.input;
            m.output += t.output;
            m.thinking += t.thinking;
            m.cache_read += t.cache_read;
            m.cache_write += t.cache_write;
            m.cost += t.cost;
        }
        self.models = models;
        self.cost_basis = basis;
        self
    }
}

/// The login directories of the node's runtimes whose harness names a run's
/// model in its transcripts (`LogFormat::model_in_transcript`), for
/// `LogFormat::usage`.
pub fn transcript_logins(runtimes: &[crate::runtime::Runtime]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for rt in runtimes {
        if !crate::harness::get(&rt.harness).is_some_and(|h| h.log.model_in_transcript()) {
            continue;
        }
        if let Some(dir) = rt.login_root() {
            if !out.contains(&dir) {
                out.push(dir);
            }
        }
    }
    out
}

/// Stores one run's usage; returns whether anything changed. Known data is never
/// replaced or downgraded, so repeating an ingest or backfill is a no-op.
pub fn record(
    conn: &Connection,
    kind: &str,
    run: i64,
    parsed: &Parsed,
    source: &str,
) -> Result<bool> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT status FROM run_usage WHERE kind=?1 AND run_id=?2",
            params![kind, run],
            |r| r.get(0),
        )
        .optional()?;
    match (existing.as_deref(), &parsed.unknown) {
        (Some("known" | "reset"), _) | (Some("unknown"), Some(_)) => return Ok(false),
        _ => {}
    }
    let running;
    let parsed = match (parsed.per_run, parsed.session_id.as_deref()) {
        (true, Some(session)) => {
            running = running_totals(conn, kind, run, session, parsed)?;
            &running
        }
        _ => parsed,
    };
    conn.execute(
        "INSERT INTO run_usage (kind, run_id, status, reason, session_id, turns, context_tokens,
           cache_start, source, recorded_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT (kind, run_id) DO UPDATE SET status=excluded.status, reason=excluded.reason,
           session_id=excluded.session_id, turns=excluded.turns,
           context_tokens=excluded.context_tokens, cache_start=excluded.cache_start,
           source=excluded.source, recorded_at=excluded.recorded_at",
        params![
            kind,
            run,
            if parsed.unknown.is_some() {
                "unknown"
            } else {
                "known"
            },
            parsed.unknown,
            parsed.session_id,
            parsed.turns,
            parsed.context_tokens,
            parsed.cache_start,
            source,
            crate::db::now(),
        ],
    )?;
    for (model, t) in &parsed.models {
        conn.execute(
            "INSERT INTO run_usage_models (kind, run_id, model, total_input, total_output,
               total_thinking, total_cache_read, total_cache_write, total_cost)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                kind,
                run,
                model,
                t.input,
                t.output,
                t.thinking,
                t.cache_read,
                t.cache_write,
                t.cost
            ],
        )?;
    }
    if let Some(session) = parsed.session_id.as_deref() {
        recompute_session(conn, session)?;
    }
    Ok(true)
}

/// Stores usage from a node finish. A bad payload or a storage error must not
/// fail the finish itself, so it is contained in a savepoint and only logged.
pub fn record_best_effort(conn: &Connection, kind: &str, run: i64, usage: &Value) {
    if usage.is_null() {
        return;
    }
    let result = (|| -> Result<()> {
        let parsed: Parsed = serde_json::from_value(usage.clone())?;
        conn.execute_batch("SAVEPOINT run_usage")?;
        if let Err(e) = record(conn, kind, run, &parsed, "finish") {
            conn.execute_batch("ROLLBACK TO run_usage; RELEASE run_usage")?;
            return Err(e);
        }
        conn.execute_batch("RELEASE run_usage")?;
        Ok(())
    })();
    if let Err(e) = result {
        crate::warn!("axe: run usage not recorded for {kind} run {run}: {e:#}");
    }
}

/// A per-run usage ([`Parsed::per_run`]) as the session's running total:
/// the run's own usage plus the totals of the session's run that started
/// last before it. A run ingested after a later run of its session (a
/// backfill out of order) makes that later run's totals go down: it is
/// then [`COUNTER_RESET`], like any other.
fn running_totals(
    conn: &Connection,
    kind: &str,
    run: i64,
    session: &str,
    parsed: &Parsed,
) -> Result<Parsed> {
    let table = match kind {
        "bot" => "bot_runs",
        _ => "runs",
    };
    let started: Option<i64> = conn
        .query_row(
            &format!("SELECT started_at FROM {table} WHERE id=?1"),
            [run],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .and_then(|s| epoch(&s).ok());
    let before = session_runs(conn, session)?
        .into_iter()
        .rfind(|(k, id, at, _)| {
            let other = !(k == kind && *id == run);
            other
                && match (at, started) {
                    (Some(at), Some(s)) => *at < s || (*at == s && *id < run),
                    _ => *id < run,
                }
        });
    let mut out = parsed.clone();
    out.per_run = false;
    if let Some((.., prev)) = before {
        for (model, p) in prev {
            let m = out.models.entry(model).or_default();
            m.input += p.input;
            m.output += p.output;
            m.thinking += p.thinking;
            m.cache_read += p.cache_read;
            m.cache_write += p.cache_write;
            m.cost += p.cost;
        }
    }
    Ok(out)
}

fn went_down(cur: &Totals, prev: &Totals) -> bool {
    cur.input < prev.input
        || cur.output < prev.output
        || cur.thinking < prev.thinking
        || cur.cache_read < prev.cache_read
        || cur.cache_write < prev.cache_write
        || cur.cost < prev.cost - COST_EPSILON
}

/// A session's run: kind, id, unix start (when known) and running totals.
type SessionRun = (String, i64, Option<i64>, BTreeMap<String, Totals>);

fn session_runs(conn: &Connection, session: &str) -> Result<Vec<SessionRun>> {
    let mut stmt = conn.prepare(
        "SELECT u.kind, u.run_id, COALESCE(t.started_at, b.started_at) FROM run_usage u
         LEFT JOIN runs t ON u.kind='task' AND t.id=u.run_id
         LEFT JOIN bot_runs b ON u.kind='bot' AND b.id=u.run_id
         WHERE u.session_id=?1 AND u.status IN ('known','reset')
         ORDER BY COALESCE(t.started_at, b.started_at), u.run_id",
    )?;
    let ids = stmt
        .query_map([session], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<(String, i64, Option<String>)>>>()?;
    let mut models = conn.prepare(
        "SELECT model, total_input, total_output, total_thinking, total_cache_read,
           total_cache_write, total_cost FROM run_usage_models WHERE kind=?1 AND run_id=?2",
    )?;
    let mut out = Vec::with_capacity(ids.len());
    for (kind, run, started) in ids {
        let started = started.and_then(|s| epoch(&s).ok());
        let totals = models
            .query_map(params![kind, run], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    Totals {
                        input: r.get(1)?,
                        output: r.get(2)?,
                        thinking: r.get(3)?,
                        cache_read: r.get(4)?,
                        cache_write: r.get(5)?,
                        cost: r.get(6)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        out.push((kind, run, started, totals));
    }
    Ok(out)
}

/// Rederives every delta in a session from its stored running totals. A
/// model whose tool reported no cost all session is priced from [`PRICES`]
/// at the run's start: each run's new tokens at the price of its own time
/// window, so a session that crosses peak hours keeps both prices.
fn recompute_session(conn: &Connection, session: &str) -> Result<()> {
    let mut prev: BTreeMap<String, Totals> = BTreeMap::new();
    for (kind, run, started, cur) in session_runs(conn, session)? {
        let zero = Totals::default();
        let reset = prev
            .iter()
            .any(|(m, p)| went_down(cur.get(m).unwrap_or(&zero), p));
        conn.execute(
            "UPDATE run_usage SET status=?3, reason=?4 WHERE kind=?1 AND run_id=?2",
            params![
                kind,
                run,
                if reset { "reset" } else { "known" },
                reset.then_some(COUNTER_RESET),
            ],
        )?;
        for (model, t) in &cur {
            let p = prev.get(model).unwrap_or(&zero);
            let delta = (!reset).then(|| {
                let mut d = Totals {
                    input: t.input - p.input,
                    output: t.output - p.output,
                    thinking: t.thinking - p.thinking,
                    cache_read: t.cache_read - p.cache_read,
                    cache_write: t.cache_write - p.cache_write,
                    cost: (t.cost - p.cost).max(0.0),
                };
                if t.cost < COST_EPSILON {
                    if let Some(price) = started.and_then(|at| price_at(model, at)) {
                        d.cost = price.cost(&d);
                    }
                }
                d
            });
            conn.execute(
                "UPDATE run_usage_models SET input=?4, output=?5, thinking=?6, cache_read=?7,
                   cache_write=?8, cost=?9 WHERE kind=?1 AND run_id=?2 AND model=?3",
                params![
                    kind,
                    run,
                    model,
                    delta.map(|d| d.input),
                    delta.map(|d| d.output),
                    delta.map(|d| d.thinking),
                    delta.map(|d| d.cache_read),
                    delta.map(|d| d.cache_write),
                    delta.map(|d| d.cost),
                ],
            )?;
        }
        prev = cur;
    }
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CatalogRun {
    pub kind: String,
    pub run: i64,
    pub log_path: String,
    /// A later run wrote to the same file, so it no longer describes this run.
    pub reused: bool,
}

/// Ended runs that have no known usage yet: what a backfill still has to read.
pub fn catalog(conn: &Connection) -> Result<Vec<CatalogRun>> {
    let mut stmt = conn.prepare(
        "SELECT 'task', r.id, r.log_path,
           EXISTS(SELECT 1 FROM runs n WHERE n.log_path=r.log_path AND n.id>r.id)
         FROM runs r LEFT JOIN run_usage u ON u.kind='task' AND u.run_id=r.id
         WHERE r.ended_at IS NOT NULL AND (u.status IS NULL OR u.status='unknown')
         UNION ALL
         SELECT 'bot', r.id, r.log_path, 0
         FROM bot_runs r LEFT JOIN run_usage u ON u.kind='bot' AND u.run_id=r.id
         WHERE r.ended_at IS NOT NULL AND (u.status IS NULL OR u.status='unknown')
         ORDER BY 1, 2",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(CatalogRun {
            kind: r.get(0)?,
            run: r.get(1)?,
            log_path: r.get(2)?,
            reused: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct IngestItem {
    pub kind: String,
    pub run: i64,
    pub usage: Parsed,
}

/// Applies a backfill batch atomically; returns how many runs changed.
pub fn ingest(conn: &mut Connection, items: &[IngestItem]) -> Result<usize> {
    let tx = conn.transaction()?;
    let mut changed = 0;
    for item in items {
        let table = match item.kind.as_str() {
            "task" => "runs",
            "bot" => "bot_runs",
            other => bail!("unknown run kind {other:?}"),
        };
        let ended: Option<Option<String>> = tx
            .query_row(
                &format!("SELECT ended_at FROM {table} WHERE id=?1"),
                [item.run],
                |r| r.get(0),
            )
            .optional()?;
        match ended {
            None => bail!("no {} run {}", item.kind, item.run),
            Some(None) => bail!("{} run {} has not ended", item.kind, item.run),
            Some(Some(_)) => {}
        }
        if record(&tx, &item.kind, item.run, &item.usage, "backfill")? {
            changed += 1;
        }
    }
    tx.commit()?;
    Ok(changed)
}

pub(crate) fn epoch(s: &str) -> Result<i64> {
    Ok(OffsetDateTime::parse(s, &Rfc3339)
        .with_context(|| format!("bad timestamp {s:?}"))?
        .unix_timestamp())
}

#[derive(Default, Clone, Serialize)]
struct Bucket {
    runs: i64,
    known_runs: i64,
    unknown_runs: i64,
    /// A `model` row only: runs that also used this model but count under
    /// a costlier one (`runs` partitions them), such as a harness's Haiku
    /// sub-calls. Its cost is real, so the row is never "no runs".
    #[serde(skip_serializing_if = "is_zero")]
    sub_runs: i64,
    /// Runs with known usage that spent tokens on a model with no price
    /// ([`unpriced`]): `cost` leaves them out, so it is a lower bound and a
    /// zero is "unpriced", not $0. On a `model` row, the runs (and sub-runs)
    /// that used that model unpriced.
    #[serde(skip_serializing_if = "is_zero")]
    unpriced_runs: i64,
    cost: f64,
    input: i64,
    output: i64,
    thinking: i64,
    cache_read: i64,
    cache_write: i64,
}

fn is_zero(n: &i64) -> bool {
    *n == 0
}

/// Spend on a model with no price: tokens but no cost, because its tool
/// reported none and neither [`PRICES`] nor its provider had one (a Codex
/// run whose transcript is gone, a model newer than the table). Shown as
/// "unpriced", never as $0.
pub fn unpriced(d: &Totals) -> bool {
    d.cost <= 0.0 && d.input + d.output + d.cache_read + d.cache_write > 0
}

impl Bucket {
    fn count(&mut self, known: bool) {
        self.runs += 1;
        if known {
            self.known_runs += 1;
        } else {
            self.unknown_runs += 1;
        }
    }
    fn spend(&mut self, d: &Totals) {
        self.cost += d.cost;
        self.input += d.input;
        self.output += d.output;
        self.thinking += d.thinking;
        self.cache_read += d.cache_read;
        self.cache_write += d.cache_write;
    }
}

/// One period of the Cost view's time series; `splits` holds cost per key.
#[derive(Default, Serialize)]
struct SeriesBucket {
    start: i64,
    end: i64,
    #[serde(flatten)]
    totals: Bucket,
    splits: BTreeMap<&'static str, BTreeMap<String, f64>>,
    /// Runs with known usage and their cost, by [`RATIO_SPLITS`]: a run counts
    /// under the model that cost the most in it.
    per_run: BTreeMap<&'static str, BTreeMap<String, Ratio>>,
    per_task: TaskBucket,
}

/// A cost and how many runs or tasks it covers; the UI divides.
#[derive(Default, Clone, Copy, Serialize)]
struct Ratio {
    cost: f64,
    n: i64,
}

/// Tasks finished (last moved to `done`) in the period, with the known cost of
/// all their runs, whenever those ended. `tasks` counts tasks with a known run;
/// unknown runs are left out of `cost` and counted in `unknown_runs`, and a task
/// whose runs are all unknown counts only in `unknown_tasks`. A task counts in
/// `splits` under the model or runtime that cost the most across its runs.
#[derive(Default, Serialize)]
struct TaskBucket {
    tasks: i64,
    cost: f64,
    unknown_runs: i64,
    unknown_tasks: i64,
    splits: BTreeMap<&'static str, BTreeMap<String, Ratio>>,
}

/// One finished task's runs, summed while scanning them.
#[derive(Default)]
struct TaskSpend {
    known_runs: i64,
    unknown_runs: i64,
    cost: f64,
    by: BTreeMap<(&'static str, String), f64>,
}

/// Dimensions the cost-per-run and cost-per-task series split by.
const RATIO_SPLITS: [&str; 2] = ["model", "agent"];

/// The tasks now `done` whose last move to `done` is in `[since, until)`,
/// and when.
fn finished_at(conn: &Connection, since: i64, until: i64) -> Result<HashMap<i64, i64>> {
    let mut stmt = conn.prepare(
        "SELECT e.task_id, e.at FROM events e JOIN tasks t ON t.id=e.task_id
         WHERE t.state='done' AND e.kind='state' AND e.to_value='done'
           AND (?1 IS NULL OR e.at >= ?1)",
    )?;
    let mut rows = stmt.query([day_text(since, -1)])?;
    let mut out: HashMap<i64, i64> = HashMap::new();
    while let Some(r) = rows.next()? {
        let at = epoch(&r.get::<_, String>(1)?)?;
        let t = out.entry(r.get(0)?).or_insert(at);
        *t = (*t).max(at);
    }
    out.retain(|_, at| *at >= since && *at < until);
    Ok(out)
}

/// The day of `t` moved by `days`, as text: a coarse bound for RFC 3339
/// columns (they sort as time), to be followed by the exact comparison.
/// `None`: `t` is beyond any date, so there is no bound.
fn day_text(t: i64, days: i64) -> Option<String> {
    OffsetDateTime::from_unix_timestamp(t.checked_add(days * 86_400)?)
        .ok()
        .filter(|d| (0..=9999).contains(&d.year()))
        .map(|d| d.date().to_string())
}

/// Longest allowed series, so a bad `step_days` cannot build a huge reply.
pub const MAX_SERIES_BUCKETS: i64 = 400;

/// Buckets of `step_days` calendar days in `tz` from `since` up to `until` (the
/// last may be shorter). A day is local midnight to local midnight, so across a
/// daylight-saving change a bucket is an hour shorter or longer.
fn series_buckets(since: i64, until: i64, step_days: i64, tz: Tz) -> Vec<SeriesBucket> {
    let mut out = Vec::new();
    let mut start = since;
    for i in 1.. {
        if start >= until {
            break;
        }
        let end = add_local_days(since, i * step_days, tz).min(until);
        out.push(SeriesBucket {
            start,
            end,
            ..Default::default()
        });
        start = end;
    }
    out
}

/// `t` moved by `days` calendar days at the same local clock time in `tz`.
/// A clock time a daylight-saving change skips keeps `t`'s offset.
pub fn add_local_days(t: i64, days: i64, tz: Tz) -> i64 {
    let Some(at) = chrono::DateTime::from_timestamp(t, 0).map(|d| d.with_timezone(&tz)) else {
        return t + days * 86_400;
    };
    let local = at.naive_local() + chrono::Duration::days(days);
    match tz.from_local_datetime(&local) {
        LocalResult::Single(d) | LocalResult::Ambiguous(d, _) => d.timestamp(),
        LocalResult::None => {
            local.and_utc().timestamp() - i64::from(at.offset().fix().local_minus_utc())
        }
    }
}

struct RunFacts {
    node: Option<String>,
    kind: &'static str,
    id: i64,
    /// The labels the run's spend counts under ([`run_labels`]).
    labels: Vec<String>,
    agent: String,
    mode: String,
    ended: i64,
    task: Option<i64>,
    bot: Option<String>,
    /// The bot the run's spend is attributed to ([`owner_bot`]).
    owner: String,
}

/// The `owner` key of a run with no bot to attribute it to.
pub const NO_BOT: &str = "no bot";

/// The bot a run's spend belongs to, so each run counts once: a bot run is its
/// bot's, a task run is the bot that owns the task (`bot:<name>`), anything
/// else is [`NO_BOT`].
pub fn owner_bot(bot: Option<&str>, task_owner: Option<&str>) -> String {
    match (bot, task_owner.and_then(|o| o.strip_prefix("bot:"))) {
        (Some(b), _) => b.to_owned(),
        (None, Some(b)) if !b.is_empty() => b.to_owned(),
        _ => NO_BOT.to_owned(),
    }
}

/// The `label` key of a bot run whose bot has more than one label: its
/// session mixes them, so its spend belongs to none (as [`MIXED_GOALS`]).
pub const MULTI_LABEL: &str = "multi-label";
/// The `label` key of a run with no label.
pub const UNLABELED: &str = "unlabeled";

/// The labels a run's spend counts under: a task run's are its task's
/// (a task with two labels counts in both, tokens not split), a bot run's its bot's single label, else [`MULTI_LABEL`]; none
/// is [`UNLABELED`].
fn run_labels(bot: bool, mut labels: Vec<String>) -> Vec<String> {
    labels.retain(|l| !l.is_empty());
    let mut seen = HashSet::new();
    labels.retain(|l| seen.insert(l.clone()));
    match labels.len() {
        0 => vec![UNLABELED.to_owned()],
        n if bot && n > 1 => vec![MULTI_LABEL.to_owned()],
        _ => labels,
    }
}

fn json_list(s: Option<String>) -> Vec<String> {
    s.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

const TASK_RUNS: &str = "SELECT r.id, r.agent, r.mode, r.ended_at, r.task_id, t.owner, t.labels, d.dispatcher
 FROM runs r LEFT JOIN dispatch_runs d ON d.run_id=r.id LEFT JOIN tasks t ON t.id=r.task_id WHERE r.ended_at IS NOT NULL";

fn task_run(r: &rusqlite::Row) -> Result<RunFacts> {
    Ok(RunFacts {
        kind: "task",
        node: r.get(7)?,
        id: r.get(0)?,
        labels: run_labels(false, json_list(r.get(6)?)),
        agent: r.get(1)?,
        mode: r.get(2)?,
        ended: epoch(&r.get::<_, String>(3)?)?,
        task: Some(r.get(4)?),
        bot: None,
        owner: owner_bot(None, r.get::<_, Option<String>>(5)?.as_deref()),
    })
}

/// The runs that ended in `[since, until)`, task runs first, each by id.
fn load_runs(conn: &Connection, since: i64, until: i64) -> Result<Vec<RunFacts>> {
    const IN_DAYS: &str =
        "AND (?1 IS NULL OR r.ended_at >= ?1) AND (?2 IS NULL OR r.ended_at < ?2) ORDER BY r.id";
    let days = params![day_text(since, -1), day_text(until, 2)];
    let within = |run: &RunFacts| run.ended >= since && run.ended < until;
    let mut out = Vec::new();
    let mut tasks = conn.prepare(&format!("{TASK_RUNS} {IN_DAYS}"))?;
    let mut rows = tasks.query(days)?;
    while let Some(r) = rows.next()? {
        out.push(task_run(r)?);
    }
    let mut bots = conn.prepare(&format!(
        "SELECT r.id, b.labels, r.agent, r.mode, r.ended_at, b.name, r.dispatcher
         FROM bot_runs r JOIN bots b ON b.id=r.bot_id WHERE r.ended_at IS NOT NULL {IN_DAYS}"
    ))?;
    let mut rows = bots.query(days)?;
    while let Some(r) = rows.next()? {
        let bot: String = r.get(5)?;
        out.push(RunFacts {
            kind: "bot",
            node: r.get(6)?,
            id: r.get(0)?,
            labels: run_labels(true, json_list(r.get(1)?)),
            agent: r.get(2)?,
            mode: r.get(3)?,
            ended: epoch(&r.get::<_, String>(4)?)?,
            task: None,
            owner: owner_bot(Some(&bot), None),
            bot: Some(bot),
        });
    }
    out.retain(within);
    Ok(out)
}

/// Adds every ended run of `tasks` that `runs` lacks (it ended outside the
/// window), keeping [`load_runs`]' order.
fn add_task_runs(
    conn: &Connection,
    runs: &mut Vec<RunFacts>,
    tasks: impl Iterator<Item = i64>,
) -> Result<()> {
    let have: HashSet<i64> = runs
        .iter()
        .filter(|r| r.kind == "task")
        .map(|r| r.id)
        .collect();
    let mut stmt = conn.prepare(&format!("{TASK_RUNS} AND r.task_id=?1"))?;
    for task in tasks {
        let mut rows = stmt.query([task])?;
        while let Some(r) = rows.next()? {
            if !have.contains(&r.get(0)?) {
                runs.push(task_run(r)?);
            }
        }
    }
    runs.sort_by_key(|r| (r.kind == "bot", r.id));
    Ok(())
}

/// When the first run with known usage ended.
fn first_known(conn: &Connection) -> Result<Option<i64>> {
    let mut first: Option<i64> = None;
    for (kind, table, join) in [
        ("task", "runs", ""),
        ("bot", "bot_runs", "JOIN bots b ON b.id=r.bot_id"),
    ] {
        let at: Option<String> = conn.query_row(
            &format!(
                "SELECT MIN(r.ended_at) FROM {table} r {join}
                 JOIN run_usage u ON u.kind=?1 AND u.run_id=r.id AND u.status='known'"
            ),
            [kind],
            |r| r.get(0),
        )?;
        if let Some(at) = at {
            let at = epoch(&at)?;
            first = Some(first.map_or(at, |t| t.min(at)));
        }
    }
    Ok(first)
}

/// The lowest and highest bot run id in `runs`: a bound for reading their
/// wakes. An empty range when there is none.
fn bot_run_ids(runs: &[RunFacts]) -> (i64, i64) {
    let ids = || runs.iter().filter(|r| r.kind == "bot").map(|r| r.id);
    (ids().min().unwrap_or(1), ids().max().unwrap_or(0))
}

fn context_bucket(tokens: Option<i64>) -> &'static str {
    match tokens {
        None => "unknown",
        Some(n) if n < 50_000 => "under 50k",
        Some(n) if n < 100_000 => "50k-100k",
        Some(n) if n < 200_000 => "100k-200k",
        Some(n) if n < 500_000 => "200k-500k",
        Some(_) => "500k and over",
    }
}

fn day_key(t: i64, tz: Tz) -> Result<(String, String)> {
    let date = tz
        .timestamp_opt(t, 0)
        .single()
        .context("run end time")?
        .date_naive();
    let monday = date - chrono::Days::new(u64::from(date.weekday().num_days_from_monday()));
    debug_assert_eq!(monday.weekday(), chrono::Weekday::Mon);
    Ok((date.to_string(), monday.to_string()))
}

/// The strongest reason a bot run was woken: what the owner did outranks automation.
fn wake_reasons(conn: &Connection, runs: &[RunFacts]) -> Result<HashMap<i64, String>> {
    let rank = |r: &str| match r {
        "owner message" => 3,
        "button" => 2,
        "event" => 1,
        _ => 0,
    };
    let mut out: HashMap<i64, String> = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT run_id, kind, key, actor FROM bot_wakes WHERE run_id BETWEEN ?1 AND ?2")?;
    let mut rows = stmt.query(bot_run_ids(runs))?;
    while let Some(r) = rows.next()? {
        let run: i64 = r.get(0)?;
        let kind: String = r.get(1)?;
        let key: String = r.get(2)?;
        let actor: String = r.get(3)?;
        // A ride-along digest is attached to a run; it never caused one.
        let reason = match kind.as_str() {
            "message" => "owner message".to_owned(),
            "button" => "button".to_owned(),
            _ if key.starts_with(crate::subscription::RIDE_PREFIX) => continue,
            _ if key.starts_with(crate::subscription::BATCH_PREFIX) => "event".to_owned(),
            _ if key.starts_with(crate::schedule::KEY_PREFIX) => format!(
                "schedule: {}",
                actor
                    .strip_prefix(crate::schedule::ACTOR_PREFIX)
                    .unwrap_or("?")
            ),
            _ => "scheduled".to_owned(),
        };
        let slot = out.entry(run).or_insert_with(|| reason.clone());
        if rank(&reason) > rank(slot) {
            *slot = reason;
        }
    }
    Ok(out)
}

/// A run's `run_usage` row: status, reason, context tokens, cache start.
type UsageRow = (String, Option<String>, Option<i64>, Option<String>);
type UsageRows = HashMap<(&'static str, i64), UsageRow>;

/// The ids of `runs` as spans to read at once: ids follow time, so a
/// window's runs lie close together. Gaps up to this many ids are read too.
const SPAN_GAP: i64 = 64;

fn id_spans(runs: &[RunFacts]) -> Vec<(&'static str, i64, i64)> {
    let mut ids: Vec<(&'static str, i64)> = runs.iter().map(|r| (r.kind, r.id)).collect();
    ids.sort_unstable();
    let mut out: Vec<(&'static str, i64, i64)> = Vec::new();
    for (kind, id) in ids {
        match out.last_mut() {
            Some((k, _, hi)) if *k == kind && id - *hi <= SPAN_GAP => *hi = id,
            _ => out.push((kind, id, id)),
        }
    }
    out
}

fn load_usage(conn: &Connection, runs: &[RunFacts]) -> Result<UsageRows> {
    let mut stmt = conn.prepare(
        "SELECT run_id, status, reason, context_tokens, cache_start FROM run_usage
         WHERE kind=?1 AND run_id BETWEEN ?2 AND ?3",
    )?;
    let mut out = HashMap::with_capacity(runs.len());
    for (kind, lo, hi) in id_spans(runs) {
        let mut rows = stmt.query(params![kind, lo, hi])?;
        while let Some(r) = rows.next()? {
            out.insert(
                (kind, r.get(0)?),
                (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?),
            );
        }
    }
    Ok(out)
}

type ModelRows = HashMap<(&'static str, i64), Vec<(String, Totals)>>;

/// Each run's spend per model, in the order it was recorded.
fn load_models(conn: &Connection, runs: &[RunFacts]) -> Result<ModelRows> {
    let mut stmt = conn.prepare(
        "SELECT run_id, model, input, output, thinking, cache_read, cache_write, cost
         FROM run_usage_models WHERE kind=?1 AND run_id BETWEEN ?2 AND ?3 AND cost IS NOT NULL
         ORDER BY run_id, rowid",
    )?;
    let mut out: ModelRows = HashMap::with_capacity(runs.len());
    for (kind, lo, hi) in id_spans(runs) {
        let mut rows = stmt.query(params![kind, lo, hi])?;
        while let Some(r) = rows.next()? {
            out.entry((kind, r.get(0)?)).or_default().push((
                r.get(1)?,
                Totals {
                    input: r.get(2)?,
                    output: r.get(3)?,
                    thinking: r.get(4)?,
                    cache_read: r.get(5)?,
                    cache_write: r.get(6)?,
                    cost: r.get(7)?,
                },
            ));
        }
    }
    Ok(out)
}

fn id_labels(conn: &Connection, sql: &str) -> Result<HashMap<i64, String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn routine_names(conn: &Connection) -> Result<HashMap<i64, String>> {
    let names: HashMap<i64, String> = id_labels(conn, "SELECT id, config FROM routines")?
        .into_iter()
        .map(|(id, config)| {
            let name = serde_json::from_str::<Value>(&config)
                .ok()
                .and_then(|c| c["name"].as_str().map(str::to_owned))
                .unwrap_or_else(|| "unnamed routine".into());
            (id, name)
        })
        .collect();
    let mut stmt = conn
        .prepare("SELECT task_id, routine_id FROM routine_occurrences WHERE task_id IS NOT NULL")?;
    let mut rows = stmt.query([])?;
    let mut out = HashMap::new();
    while let Some(r) = rows.next()? {
        if let Some(name) = names.get(&r.get(1)?) {
            out.insert(r.get(0)?, name.clone());
        }
    }
    Ok(out)
}

/// The goal a run's spend belongs to.
#[derive(Debug, Clone, PartialEq)]
enum RunGoal {
    None,
    One(String),
    /// A bot run whose wakes name several goals, or a goal and untagged work:
    /// its spend cannot be split, so it belongs to no goal.
    Mixed(BTreeSet<String>),
}

/// Goal links, read once: each task's `goal` events (latest wins at run time)
/// and the goal tags of the wakes each bot run delivered.
struct GoalLinks {
    tasks: HashMap<i64, Vec<(i64, Option<String>)>>,
    bot_runs: HashMap<i64, RunGoal>,
}

impl GoalLinks {
    fn load(conn: &Connection, runs: &[RunFacts]) -> Result<GoalLinks> {
        let mut tasks: HashMap<i64, Vec<(i64, Option<String>)>> = HashMap::new();
        let mut stmt =
            conn.prepare("SELECT task_id, at, to_value FROM events WHERE kind='goal' ORDER BY id")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            tasks
                .entry(r.get(0)?)
                .or_default()
                .push((epoch(&r.get::<_, String>(1)?)?, r.get(2)?));
        }
        let mut wakes: HashMap<i64, Vec<Option<String>>> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT run_id, key, body FROM bot_wakes WHERE run_id BETWEEN ?1 AND ?2 ORDER BY id",
        )?;
        let mut rows = stmt.query(bot_run_ids(runs))?;
        while let Some(r) = rows.next()? {
            let key: String = r.get(1)?;
            // A ride-along digest never caused a run, so it does not split one.
            if key.starts_with(crate::subscription::RIDE_PREFIX) {
                continue;
            }
            let body: String = r.get(2)?;
            wakes
                .entry(r.get(0)?)
                .or_default()
                .push(crate::goal::wake_goal(&body).map(str::to_owned));
        }
        let bot_runs = wakes
            .into_iter()
            .map(|(run, tags)| {
                let named: BTreeSet<String> = tags.iter().flatten().cloned().collect();
                let goal = match named.len() {
                    0 => RunGoal::None,
                    1 if tags.iter().all(Option::is_some) => {
                        RunGoal::One(named.into_iter().next().unwrap_or_default())
                    }
                    _ => RunGoal::Mixed(named),
                };
                (run, goal)
            })
            .collect();
        Ok(GoalLinks { tasks, bot_runs })
    }

    /// A task's goal at `at`: its latest `goal` event at or before then.
    fn task_goal(&self, task: i64, at: i64) -> Option<&str> {
        self.tasks
            .get(&task)?
            .iter()
            .rev()
            .find(|(t, _)| *t <= at)?
            .1
            .as_deref()
    }

    fn of(&self, run: &RunFacts) -> RunGoal {
        match (run.kind, run.task) {
            ("task", Some(t)) => self
                .task_goal(t, run.ended)
                .map_or(RunGoal::None, |g| RunGoal::One(g.to_owned())),
            _ => self.bot_runs.get(&run.id).cloned().unwrap_or(RunGoal::None),
        }
    }
}

/// One goal's spend over a window: the runs attributed to it, and the runs
/// that touched it but cannot be attributed (mixed wakes).
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct GoalCost {
    /// Estimated USD of attributed runs with known usage.
    pub cost: f64,
    /// Attributed runs, known or not.
    pub runs: i64,
    /// Attributed runs whose usage is unknown (not in `cost`).
    pub unknown_runs: i64,
    /// Bot runs whose wakes mix this goal with other goals or untagged work.
    pub unattributed_runs: i64,
    /// Cost of task runs.
    pub tasks: f64,
    /// Cost of bot runs, per bot.
    pub bots: BTreeMap<String, f64>,
}

/// Each runtime's spend (USD) over its runs that ended at or after `since`
/// (Unix seconds), task and bot runs alike, by the runtime the run ran on
/// (`runs.agent`): the `$ this week` meter of a runtime billed per use.
/// Runs with unknown usage add nothing.
pub fn runtime_spend(conn: &Connection, since: i64) -> Result<HashMap<String, f64>> {
    // A day early as text (RFC 3339 sorts as time, give or take its
    // fraction), then exact.
    let day = OffsetDateTime::from_unix_timestamp(since - 86_400)
        .context("spend window")?
        .date()
        .to_string();
    let mut out: HashMap<String, f64> = HashMap::new();
    for (kind, table) in [("task", "runs"), ("bot", "bot_runs")] {
        let mut stmt = conn.prepare(&format!(
            "SELECT r.agent, r.ended_at, SUM(m.cost) FROM {table} r
             JOIN run_usage u ON u.kind=?1 AND u.run_id=r.id AND u.status='known'
             JOIN run_usage_models m ON m.kind=?1 AND m.run_id=r.id AND m.cost IS NOT NULL
             WHERE r.ended_at >= ?2 GROUP BY r.id"
        ))?;
        let mut rows = stmt.query(rusqlite::params![kind, day])?;
        while let Some(row) = rows.next()? {
            if epoch(&row.get::<_, String>(1)?)? < since {
                continue;
            }
            let cost: f64 = row.get::<_, Option<f64>>(2)?.unwrap_or(0.0);
            *out.entry(row.get(0)?).or_default() += cost;
        }
    }
    Ok(out)
}

/// Every goal's spend over ended runs in `[since, until)`. A task run belongs to
/// the goal its task was linked to when the run ended; a bot run belongs to a
/// goal only when every wake it delivered is tagged with that goal.
pub fn goal_costs(conn: &Connection, since: i64, until: i64) -> Result<HashMap<String, GoalCost>> {
    let runs = load_runs(conn, since, until)?;
    let usage = load_usage(conn, &runs)?;
    let models = load_models(conn, &runs)?;
    let links = GoalLinks::load(conn, &runs)?;
    let mut out: HashMap<String, GoalCost> = HashMap::new();
    for run in runs {
        match links.of(&run) {
            RunGoal::None => {}
            RunGoal::Mixed(goals) => {
                for g in goals {
                    out.entry(g).or_default().unattributed_runs += 1;
                }
            }
            RunGoal::One(g) => {
                let key = (run.kind, run.id);
                let known = usage.get(&key).is_some_and(|r| r.0 == "known");
                let cost: f64 = if known {
                    models
                        .get(&key)
                        .map_or(0.0, |m| m.iter().map(|(_, t)| t.cost).sum())
                } else {
                    0.0
                };
                let c = out.entry(g).or_default();
                c.runs += 1;
                if !known {
                    c.unknown_runs += 1;
                }
                c.cost += cost;
                match &run.bot {
                    Some(b) => *c.bots.entry(b.clone()).or_default() += cost,
                    None => c.tasks += cost,
                }
            }
        }
    }
    Ok(out)
}

/// Every dimension the Cost view breaks down by; each is a valid `breakdown`.
/// `owner` is [`owner_bot`]: each run counted once, under one bot or [`NO_BOT`].
/// Every one partitions the runs (its rows sum to the total) but `label`
/// ([`NON_ADDITIVE`]).
pub const BREAKDOWNS: [&str; 17] = [
    "owner", "label", "source", "bot", "routine", "workload", "wake", "agent", "model", "mode",
    "cache", "context", "outcome", "day", "week", "kind", "goal",
];

/// Breakdowns whose rows do not sum to the total: a task with two labels
/// counts in both ([`run_labels`]). The report's `additive` says so per
/// breakdown, so no view adds them up.
pub const NON_ADDITIVE: [&str; 1] = ["label"];

/// Splits every series bucket always carries; `breakdown` adds one more.
const SERIES_SPLITS: [&str; 3] = ["owner", "source", "model"];
const NOT_A_BOT: &str = "not a bot";
const NOT_A_ROUTINE: &str = "not a routine";
const NO_GOAL: &str = "no goal";
/// A bot run whose wakes mix goals: its spend belongs to no goal.
const MIXED_GOALS: &str = "mixed goals";

/// Whether `value` is one of `want`'s comma-separated values: every
/// [`CostQuery`] filter takes several, and keeps a run that matches any
/// (the portal's multi-select filters, owner #8801).
fn any_of(want: &str, value: &str) -> bool {
    want.split(',').any(|w| w == value)
}

/// Narrows and shapes a Cost report. The default is the unfiltered report.
/// Each filter is one value or several, comma-separated: a run passes a
/// filter when it matches any of them.
#[derive(Debug, Default, Clone, Copy)]
pub struct CostQuery<'a> {
    /// Keeps only runs counted under this label ([`run_labels`]).
    pub label: Option<&'a str>,
    /// Keeps only runs attributed to this [`owner_bot`] key.
    pub owner: Option<&'a str>,
    pub source: Option<&'a str>,
    pub bot: Option<&'a str>,
    pub routine: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub workload: Option<&'a str>,
    /// Keeps only runs attributed to this goal.
    pub goal: Option<&'a str>,
    /// Keeps only this model's spend. A run with unknown usage stays, as unknown:
    /// nothing says it did not use this model.
    pub model: Option<&'a str>,
    /// One of `BREAKDOWNS`: adds that split to every series bucket.
    pub breakdown: Option<&'a str>,
    /// Adds `filter_options`: every value in the period, ignoring the filters.
    pub options: bool,
    /// The zone whose calendar days bound the series buckets and the `day` and
    /// `week` keys; `None` is UTC.
    pub tz: Option<Tz>,
}

impl<'a> CostQuery<'a> {
    /// The filters that compare against one dimension of a run.
    fn dimensions(&self) -> [(&'static str, Option<&'a str>); 7] {
        [
            ("owner", self.owner),
            ("source", self.source),
            ("bot", self.bot),
            ("routine", self.routine),
            ("agent", self.agent),
            ("workload", self.workload),
            ("goal", self.goal),
        ]
    }
}

/// What the stored data behind every Cost report looks like: while it is
/// equal, a report over the same range has the same numbers. It moves when a
/// run ends, a run's usage is recorded, a task finishes or is relabelled,
/// and when a bot or routine is renamed.
#[derive(Debug, Clone, Default, PartialEq)]
struct CostMark {
    /// Ended task runs and bot runs: how many, and the last end.
    runs: [(i64, Option<String>); 2],
    /// The last rows of `run_usage` and `run_usage_models`: recording a
    /// run's usage adds to one of them.
    usage: (i64, i64),
    /// Names and labels the breakdowns read from bots and routines.
    names: String,
    /// The last task event that moves a report ([`CostCache::mark`]).
    event: Option<(i64, String)>,
}

impl CostMark {
    /// Whether everything it saw happened before second `t`: a report up to
    /// `t` then leaves none of it out.
    fn before(&self, t: i64) -> bool {
        self.runs
            .iter()
            .filter_map(|(_, at)| at.as_deref())
            .chain(self.event.as_ref().map(|(_, at)| at.as_str()))
            .all(|at| epoch(at).is_ok_and(|at| at < t))
    }
}

/// The last Cost reports, each reused until a run ends or a task finishes
/// ([`CostMark`]): open apps ask for the same few ranges again and again.
#[derive(Debug, Default)]
pub struct CostCache(std::sync::Mutex<Cached>);

#[derive(Debug, Default)]
struct Cached {
    mark: CostMark,
    /// The runs and bot runs looked at so far.
    seen: [Seen; 2],
    /// The highest event id already looked at for [`CostMark::event`].
    scanned: i64,
    reports: HashMap<String, (std::time::Instant, Value)>,
}

/// The runs of one table looked at so far: a look reads the new ones and
/// those still open, never the history.
#[derive(Debug, Default)]
struct Seen {
    /// The highest run id.
    top: i64,
    open: Vec<i64>,
    /// How many ended, and the last end.
    ended: (i64, Option<String>),
}

impl Seen {
    fn look(&mut self, conn: &Connection, table: &str) -> Result<()> {
        let open = std::mem::take(&mut self.open);
        let mut stmt = conn.prepare(&format!(
            "SELECT id, ended_at FROM {table} WHERE id IN (SELECT value FROM json_each(?1))
             UNION ALL SELECT id, ended_at FROM {table} WHERE id > ?2"
        ))?;
        let mut rows = stmt.query(params![serde_json::to_string(&open)?, self.top])?;
        while let Some(r) = rows.next()? {
            let (id, end): (i64, Option<String>) = (r.get(0)?, r.get(1)?);
            self.top = self.top.max(id);
            match end {
                None => self.open.push(id),
                Some(_) => {
                    self.ended.0 += 1;
                    self.ended.1 = self.ended.1.take().max(end);
                }
            }
        }
        Ok(())
    }
}

/// How long a report is reused at most: a range that ends now (`since=7d`)
/// moves with the clock, and old runs leave it.
const COST_REUSE: std::time::Duration = std::time::Duration::from_secs(300);
/// Reports kept at once.
const COST_REPORTS: usize = 64;

impl CostCache {
    /// The report `key` names, or `build`'s. `key` is the request as asked
    /// (`since=7d`, not the second it stands for); `until` is the second its
    /// range ends.
    pub fn report(
        &self,
        conn: &Connection,
        key: String,
        until: i64,
        build: impl FnOnce() -> Result<Value>,
    ) -> Result<Value> {
        let mark = {
            let mut c = self.lock();
            // Read before the report is built: a change during the build
            // makes the next request build again.
            let mark = c.mark(conn)?;
            if mark != c.mark {
                c.reports.clear();
                c.mark = mark.clone();
            }
            if let Some((at, v)) = c.reports.get(&key) {
                if at.elapsed() < COST_REUSE {
                    return Ok(v.clone());
                }
            }
            mark
        };
        let v = build()?;
        // A range ending in the second of the last change may lack it; one
        // that ended in the past always has the same runs.
        let settled = mark.before(until) || until < crate::remote::epoch() - 1;
        let mut c = self.lock();
        if settled && c.mark == mark {
            if c.reports.len() >= COST_REPORTS {
                c.reports.clear();
            }
            c.reports
                .insert(key, (std::time::Instant::now(), v.clone()));
        }
        Ok(v)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Cached> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Cached {
    fn mark(&mut self, conn: &Connection) -> Result<CostMark> {
        for (seen, table) in self.seen.iter_mut().zip(["runs", "bot_runs"]) {
            seen.look(conn, table)?;
        }
        let usage = conn.query_row(
            "SELECT COALESCE((SELECT MAX(rowid) FROM run_usage), 0),
               COALESCE((SELECT MAX(rowid) FROM run_usage_models), 0)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let names = conn.query_row(
            "SELECT json_array(
               (SELECT json_group_array(json_array(id, name, labels)) FROM bots),
               (SELECT json_group_array(json_array(id, json_extract(config, '$.name')))
                FROM routines))",
            [],
            |r| r.get(0),
        )?;
        // Only the events since the last look: they are append-only. `+kind`
        // keeps SQLite on the id range, not an index of every event by kind.
        let last: i64 =
            conn.query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))?;
        let event = conn
            .query_row(
                "SELECT id, at FROM events WHERE id > ?1 AND id <= ?2
                   AND (+kind IN ('goal', 'workload', 'labels', 'owner')
                     OR (+kind='state' AND (to_value IN ('done', 'escalated')
                       OR from_value IN ('done', 'escalated'))))
                 ORDER BY id DESC LIMIT 1",
                [self.scanned, last],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .or_else(|| self.mark.event.clone());
        self.scanned = last;
        Ok(CostMark {
            runs: [self.seen[0].ended.clone(), self.seen[1].ended.clone()],
            usage,
            names,
            event,
        })
    }
}

/// Current labels by node and runtime id. Resolve after the cost cache so
/// edits update earlier runs without changing history or aggregation keys.
pub type RuntimeNames = BTreeMap<String, BTreeMap<String, String>>;

pub fn label_cost(stats: &mut Value, names: &RuntimeNames) {
    let nodes = stats
        .as_object_mut()
        .and_then(|s| s.remove("runtime_nodes"))
        .unwrap_or_default();
    if names.is_empty() {
        return;
    }
    for path in ["/breakdowns/agent", "/coverage/by_agent"] {
        for row in stats
            .pointer_mut(path)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let Some(id) = row["key"].as_str() else {
                continue;
            };
            let Some(group) = nodes[id].as_array() else {
                continue;
            };
            let label = |node: &str| names.get(node).and_then(|r| r.get(id));
            if !group.iter().any(|n| n.as_str().and_then(label).is_some()) {
                continue;
            }
            let parts: Vec<_> = group
                .iter()
                .filter_map(Value::as_str)
                .map(|node| {
                    let text = label(node).map_or(id, String::as_str);
                    if group.len() > 1 && !node.is_empty() {
                        format!("{text} ({node})")
                    } else {
                        text.to_owned()
                    }
                })
                .collect();
            row["display_name"] = json!(parts.join(" · "));
        }
    }
}

/// One JSON document with every Cost view breakdown over ended runs in
/// `[since, until)` that `query` keeps. Every group covers every kept run, so all
/// totals agree. `step_days` adds a time series of that bucket width in calendar
/// days of `query.tz`, anchored on `since` (the last bucket ends at `until` and
/// may be shorter).
pub fn cost_stats(
    conn: &Connection,
    since: i64,
    until: i64,
    step_days: Option<i64>,
    query: &CostQuery,
) -> Result<Value> {
    let mut report = cost_stats_with_nodes(conn, since, until, step_days, query)?;
    label_cost(&mut report, &RuntimeNames::new());
    Ok(report)
}

/// For the cost cache and named views. Call [`label_cost`] before serving
/// the result to strip node membership and apply the current display names.
pub fn cost_stats_with_nodes(
    conn: &Connection,
    since: i64,
    until: i64,
    step_days: Option<i64>,
    query: &CostQuery,
) -> Result<Value> {
    // Only the runs the report is about: those that ended in the window and,
    // for a series, every run of a task finished inside it.
    let mut runs = load_runs(conn, since, until)?;
    let (finished_at, first_known) = match step_days {
        Some(_) => (finished_at(conn, since, until)?, first_known(conn)?),
        None => (HashMap::new(), None),
    };
    add_task_runs(conn, &mut runs, finished_at.keys().copied())?;
    let usage = load_usage(conn, &runs)?;
    let models = load_models(conn, &runs)?;
    let wakes = wake_reasons(conn, &runs)?;
    let routines = routine_names(conn)?;
    let links = GoalLinks::load(conn, &runs)?;
    let states = id_labels(conn, "SELECT id, state FROM tasks")?;
    let workloads = id_labels(
        conn,
        "SELECT task_id, to_value FROM events
         WHERE kind='workload' AND to_value IS NOT NULL ORDER BY id",
    )?;
    let mut total = Bucket::default();
    let mut groups: BTreeMap<&'static str, BTreeMap<String, Bucket>> = BTreeMap::new();
    let mut reasons: BTreeMap<String, i64> = BTreeMap::new();
    let mut runtime_nodes: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut coverage_by_agent: BTreeMap<String, Bucket> = BTreeMap::new();
    let mut finished: HashSet<i64> = HashSet::new();
    let mut finished_cost = 0.0;
    let tz = query.tz.unwrap_or(Tz::UTC);
    let mut series = step_days.map_or_else(Vec::new, |d| series_buckets(since, until, d, tz));
    let mut options: BTreeMap<&'static str, BTreeSet<String>> = BTreeMap::new();
    let mut task_spend: BTreeMap<i64, TaskSpend> = BTreeMap::new();
    for run in runs {
        let key = (run.kind, run.id);
        let row = usage.get(&key);
        let known = row.is_some_and(|r| r.0 == "known");
        let in_window = run.ended >= since && run.ended < until;
        let done_in_window = run.task.is_some_and(|t| finished_at.contains_key(&t));
        let all_spend: &[(String, Totals)] = if known {
            models.get(&key).map_or(&[], Vec::as_slice)
        } else {
            &[]
        };
        let (day, week) = day_key(run.ended, tz)?;
        let routine = run.task.and_then(|t| routines.get(&t).cloned());
        let state = run.task.and_then(|t| states.get(&t).cloned());
        let source = match (&run.bot, &routine) {
            (Some(_), _) => "bot",
            (None, Some(_)) => "routine",
            (None, None) => "one-off task",
        };
        let outcome = match (run.kind, state.as_deref()) {
            ("bot", _) => "bot",
            (_, Some("done")) => "done",
            (_, Some("escalated")) => "escalated",
            _ => "other",
        };
        let wake = match &run.bot {
            None => "task run",
            Some(_) => wakes.get(&run.id).map_or("heartbeat", String::as_str),
        };
        let workload = match run.task {
            None => "bot".to_owned(),
            Some(t) => workloads
                .get(&t)
                .cloned()
                .unwrap_or_else(|| crate::flow::UNSET.to_owned()),
        };
        let cache = row
            .filter(|_| known)
            .and_then(|r| r.3.clone())
            .unwrap_or_else(|| "unknown".to_owned());
        let context = context_bucket(row.filter(|_| known).and_then(|r| r.2));
        let goal = match links.of(&run) {
            RunGoal::None => NO_GOAL.to_owned(),
            RunGoal::One(g) => g,
            RunGoal::Mixed(_) => MIXED_GOALS.to_owned(),
        };
        let dims: [(&'static str, String); 15] = [
            ("owner", run.owner.clone()),
            ("source", source.to_owned()),
            (
                "bot",
                run.bot.clone().unwrap_or_else(|| NOT_A_BOT.to_owned()),
            ),
            (
                "routine",
                routine.unwrap_or_else(|| NOT_A_ROUTINE.to_owned()),
            ),
            ("workload", workload),
            ("wake", wake.to_owned()),
            ("agent", run.agent.clone()),
            ("mode", run.mode.clone()),
            ("cache", cache),
            ("context", context.to_owned()),
            ("outcome", outcome.to_owned()),
            ("day", day),
            ("week", week),
            ("kind", run.kind.to_owned()),
            ("goal", goal),
        ];
        let dim = |name: &str| {
            dims.iter()
                .find(|(group, _)| *group == name)
                .map(|(_, value)| value.as_str())
        };
        if query.options && in_window {
            for (name, _) in query.dimensions() {
                if let Some(value) = dim(name)
                    .filter(|v| ![NOT_A_BOT, NOT_A_ROUTINE, NO_GOAL, MIXED_GOALS].contains(v))
                {
                    options.entry(name).or_default().insert(value.to_owned());
                }
            }
            options.entry("label").or_default().extend(
                run.labels
                    .iter()
                    .filter(|l| ![MULTI_LABEL, UNLABELED].contains(&l.as_str()))
                    .cloned(),
            );
            let names = options.entry("model").or_default();
            names.extend(all_spend.iter().map(|(m, _)| m.clone()));
            if all_spend.is_empty() {
                names.insert("unknown".to_owned());
            }
        }
        if query
            .dimensions()
            .iter()
            .any(|(name, want)| want.is_some_and(|w| !dim(name).is_some_and(|v| any_of(w, v))))
            || query
                .label
                .is_some_and(|l| !run.labels.iter().any(|x| any_of(l, x)))
        {
            continue;
        }
        let spend: Vec<&(String, Totals)> = all_spend
            .iter()
            .filter(|(m, _)| query.model.is_none_or(|want| any_of(want, m)))
            .collect();
        // Known usage says whether the run used the model; unknown usage cannot.
        let on_unknown_row =
            all_spend.is_empty() && query.model.is_some_and(|w| any_of(w, "unknown"));
        if known && query.model.is_some() && spend.is_empty() && !on_unknown_row {
            continue;
        }
        // The run itself counts once, for the model that cost the most.
        let main = spend
            .iter()
            .enumerate()
            .max_by(|a, b| a.1 .1.cost.total_cmp(&b.1 .1.cost))
            .map(|(i, _)| i);
        let run_cost: f64 = spend.iter().map(|(_, d)| d.cost).sum();
        let run_unpriced = i64::from(spend.iter().any(|(_, d)| unpriced(d)));
        if done_in_window {
            let t = task_spend.entry(run.task.unwrap_or_default()).or_default();
            if known {
                t.known_runs += 1;
                t.cost += run_cost;
                for (model, d) in &spend {
                    *t.by.entry(("model", model.clone())).or_default() += d.cost;
                }
                *t.by.entry(("agent", run.agent.clone())).or_default() += run_cost;
            } else {
                t.unknown_runs += 1;
            }
        }
        if !in_window {
            continue;
        }
        if !known {
            let reason = row
                .and_then(|r| r.1.clone())
                .unwrap_or_else(|| NOT_RECORDED.to_owned());
            *reasons.entry(reason).or_default() += 1;
        }
        let mut sum = Bucket::default();
        sum.count(known);
        for (_, d) in &spend {
            sum.spend(d);
        }
        if known && outcome == "done" {
            finished.insert(run.task.unwrap_or_default());
            finished_cost += sum.cost;
        }
        let labels = run.labels.iter().map(|l| ("label", l));
        for (group, value) in dims.iter().map(|(g, v)| (*g, v)).chain(labels) {
            let b = groups
                .entry(group)
                .or_default()
                .entry(value.clone())
                .or_default();
            b.count(known);
            b.unpriced_runs += run_unpriced;
            for (_, d) in &spend {
                b.spend(d);
            }
        }
        // A run spans one row per model; an unknown run still has to appear once.
        let by_model = groups.entry("model").or_default();
        if spend.is_empty() {
            by_model
                .entry("unknown".to_owned())
                .or_default()
                .count(known);
        }
        for (i, (model, d)) in spend.iter().map(|m| (&m.0, &m.1)).enumerate() {
            let b = by_model.entry(model.clone()).or_default();
            if Some(i) == main {
                b.count(known);
            } else {
                b.sub_runs += 1;
            }
            b.unpriced_runs += i64::from(unpriced(d));
            b.spend(d);
        }
        if step_days.is_some() {
            let i = series.partition_point(|b| b.end <= run.ended);
            let bucket = &mut series[i];
            bucket.totals.count(known);
            bucket.totals.unpriced_runs += run_unpriced;
            if let Some(m) = main.filter(|_| known) {
                for (dim, key) in [("model", &spend[m].0), ("agent", &run.agent)] {
                    let r = bucket
                        .per_run
                        .entry(dim)
                        .or_default()
                        .entry(key.clone())
                        .or_default();
                    r.cost += run_cost;
                    r.n += 1;
                }
            }
            // Fixed splits come first, so a repeated choice cannot count twice.
            let chosen: Vec<(&str, &str)> = match query.breakdown {
                Some(b) if SERIES_SPLITS.contains(&b) => Vec::new(),
                Some("label") => run.labels.iter().map(|l| ("label", l.as_str())).collect(),
                Some(b) => dims
                    .iter()
                    .filter(|(group, _)| *group == b)
                    .map(|(group, value)| (*group, value.as_str()))
                    .collect(),
                None => Vec::new(),
            };
            for (model, d) in &spend {
                bucket.totals.spend(d);
                for (dim, key) in [
                    ("owner", run.owner.as_str()),
                    ("source", source),
                    ("model", model.as_str()),
                ]
                .into_iter()
                .chain(chosen.iter().copied())
                {
                    *bucket
                        .splits
                        .entry(dim)
                        .or_default()
                        .entry(key.to_owned())
                        .or_default() += d.cost;
                }
            }
        }
        runtime_nodes
            .entry(run.agent.clone())
            .or_default()
            .insert(run.node.unwrap_or_default());
        let agent = coverage_by_agent.entry(run.agent).or_default();
        agent.count(known);
        agent.unpriced_runs += run_unpriced;
        total.count(known);
        total.unpriced_runs += run_unpriced;
        for (_, d) in &spend {
            total.spend(d);
        }
    }
    let token_types = json!([
        {"key": "input", "tokens": total.input},
        {"key": "output (excluding thinking)", "tokens": total.output - total.thinking},
        {"key": "thinking", "tokens": total.thinking},
        {"key": "cache read", "tokens": total.cache_read},
        {"key": "cache write", "tokens": total.cache_write},
    ]);
    let list = |m: &BTreeMap<String, Bucket>| -> Vec<Value> {
        m.iter()
            .map(|(key, b)| {
                let mut v = serde_json::to_value(b).unwrap_or(Value::Null);
                v["key"] = json!(key);
                v
            })
            .collect()
    };
    let breakdowns: BTreeMap<&str, Vec<Value>> =
        groups.iter().map(|(k, m)| (*k, list(m))).collect();
    let finished_tasks = finished.len() as i64;
    for (task, spend) in task_spend {
        let at = finished_at[&task];
        let i = series.partition_point(|b| b.end <= at);
        let b = &mut series[i].per_task;
        b.unknown_runs += spend.unknown_runs;
        if spend.known_runs == 0 {
            b.unknown_tasks += 1;
            continue;
        }
        b.tasks += 1;
        b.cost += spend.cost;
        for dim in RATIO_SPLITS {
            let top = spend
                .by
                .iter()
                .filter(|((d, _), _)| *d == dim)
                .max_by(|a, b| a.1.total_cmp(b.1).then_with(|| b.0 .1.cmp(&a.0 .1)));
            if let Some(((_, key), _)) = top {
                let r = b
                    .splits
                    .entry(dim)
                    .or_default()
                    .entry(key.clone())
                    .or_default();
                r.cost += spend.cost;
                r.n += 1;
            }
        }
    }
    let additive: BTreeMap<&str, bool> = BREAKDOWNS
        .iter()
        .map(|b| (*b, !NON_ADDITIVE.contains(b)))
        .collect();
    let mut out = json!({
        "since": since,
        "until": until,
        "total": total,
        "token_types": token_types,
        "runtime_nodes": runtime_nodes,
        "breakdowns": breakdowns,
        "additive": additive,
        "coverage": {
            "runs": total.runs,
            "known": total.known_runs,
            "unknown": total.unknown_runs,
            "unpriced": total.unpriced_runs,
            "unknown_reasons": reasons,
            "by_agent": list(&coverage_by_agent),
        },
        "finished": {
            "tasks": finished_tasks,
            "cost": finished_cost,
            "cost_per_task": (finished_tasks > 0).then_some(finished_cost / finished_tasks as f64),
        },
    });
    if query.options {
        out["filter_options"] = json!(options);
    }
    if let Some(days) = step_days {
        out["series"] = json!({
            "step_days": days,
            // Filters do not move it: a project's quiet early days are not
            // missing data.
            "first_known": first_known,
            "buckets": series,
        });
    }
    Ok(out)
}
