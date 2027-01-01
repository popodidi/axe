//! What an event is: every type, its fields and what each field may hold.
//! `events.json` beside this file is the same list for readers outside Rust;
//! a test keeps them equal. Axe Desktop's events are in
//! `desktop/src/shared/telemetry-events.json`, in the same form and with the
//! same `limits`.
use serde::ser::{Serialize, SerializeMap, Serializer};

use super::names::{self, Code, Name};

/// What a field may hold. There is no kind for free text, on purpose: a
/// prompt, a path or an error message has nowhere to go. The test
/// `no_field_holds_free_text` lists the kinds, so a new one fails it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A whole number, 0 or more.
    Count,
    Number,
    Bool,
    /// A name of the fixed list called this ([`LISTS`]).
    Name(&'static str),
    /// A source file of axe ([`Code`]).
    Code,
}

/// A field's value, one variant per [`Kind`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value {
    Count(u64),
    Number(f64),
    Bool(bool),
    Name(Name),
    Code(Code),
}

impl Serialize for Value {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Value::Count(n) => s.serialize_u64(*n),
            // Three digits are enough, and keep a line short.
            Value::Number(n) => s.serialize_f64((n * 1000.0).round() / 1000.0),
            Value::Bool(b) => s.serialize_bool(*b),
            Value::Name(n) => s.serialize_str(n.text()),
            Value::Code(c) => s.serialize_str(c.text()),
        }
    }
}

/// One line of the log.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    /// Unix seconds: the hour's start for totals, else when it happened.
    pub at: u64,
    /// When the process that wrote it started, in Unix seconds: lines of one
    /// process and version go together.
    pub run: u64,
    pub event: &'static str,
    pub fields: Vec<(&'static str, Value)>,
}

impl Row {
    pub fn line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

impl Serialize for Row {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(None)?;
        m.serialize_entry("at", &self.at)?;
        m.serialize_entry("run", &self.run)?;
        m.serialize_entry("event", self.event)?;
        for (k, v) in &self.fields {
            m.serialize_entry(k, v)?;
        }
        m.end()
    }
}

/// The fixed lists by the name [`Kind::Name`] gives them.
pub static LISTS: &[(&str, &[&str])] = &[
    ("operation", names::OPS.items),
    ("route", names::ROUTES.items),
    ("node_operation", names::NODE_OPS.items),
    ("method", names::Method::ALL),
    ("outcome", names::Outcome::ALL),
    ("caller", names::CallerKind::ALL),
    ("connection", names::DbConn::ALL),
    ("stream", names::StreamKind::ALL),
    ("job", names::Job::ALL),
    ("program", names::Program::ALL),
    ("level", names::LogLevel::ALL),
    ("problem", names::Problem::ALL),
    ("harness", names::HARNESSES.items),
    ("model", names::MODELS.items),
    ("trigger", names::Trigger::ALL),
    ("session_kind", names::SessionKind::ALL),
    ("item", names::Item::ALL),
    ("amount", names::Amount::ALL),
];

/// What the recorder counts by key. Each has one line per key and hour, and
/// some also one line per error or slow call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Event {
    Op,
    Http,
    DbWait,
    Job,
    Call,
    ChildStart,
    ChildExit,
    Log,
    Panic,
    Critical,
    AgentRun,
    Scale,
}

/// Counts by range: each range's upper bound and the field that counts it.
/// The number itself is not kept. A run that is in no range of a kind is one
/// whose number axe does not know.
pub type Ranges = &'static [(u64, &'static str)];

/// Seconds a run took.
pub const RAN: Ranges = &[
    (10, "ran_under_10s"),
    (30, "ran_under_30s"),
    (60, "ran_under_1m"),
    (120, "ran_under_2m"),
    (300, "ran_under_5m"),
    (900, "ran_under_15m"),
    (3600, "ran_under_1h"),
    (u64::MAX, "ran_over_1h"),
];
/// Milliseconds from a person's message to the first message in answer to it.
pub const FIRST_REPLY: Ranges = &[
    (5_000, "first_reply_under_5s"),
    (10_000, "first_reply_under_10s"),
    (15_000, "first_reply_under_15s"),
    (20_000, "first_reply_under_20s"),
    (30_000, "first_reply_under_30s"),
    (45_000, "first_reply_under_45s"),
    (60_000, "first_reply_under_1m"),
    (120_000, "first_reply_under_2m"),
    (300_000, "first_reply_under_5m"),
    (u64::MAX, "first_reply_over_5m"),
];
/// The same to the last one.
pub const LAST_REPLY: Ranges = &[
    (5_000, "last_reply_under_5s"),
    (10_000, "last_reply_under_10s"),
    (15_000, "last_reply_under_15s"),
    (20_000, "last_reply_under_20s"),
    (30_000, "last_reply_under_30s"),
    (45_000, "last_reply_under_45s"),
    (60_000, "last_reply_under_1m"),
    (120_000, "last_reply_under_2m"),
    (300_000, "last_reply_under_5m"),
    (u64::MAX, "last_reply_over_5m"),
];
/// Characters of one message in answer to a person.
pub const REPLY_LENGTH: Ranges = &[
    (100, "reply_under_100_chars"),
    (200, "reply_under_200_chars"),
    (300, "reply_under_300_chars"),
    (400, "reply_under_400_chars"),
    (600, "reply_under_600_chars"),
    (800, "reply_under_800_chars"),
    (1500, "reply_under_1500_chars"),
    (u64::MAX, "reply_over_1500_chars"),
];
/// Bytes of a bot's system prompt.
pub const PROMPT: Ranges = &[
    (10_000, "prompt_under_10kb"),
    (20_000, "prompt_under_20kb"),
    (30_000, "prompt_under_30kb"),
    (40_000, "prompt_under_40kb"),
    (50_000, "prompt_under_50kb"),
    (60_000, "prompt_under_60kb"),
    (80_000, "prompt_under_80kb"),
    (u64::MAX, "prompt_over_80kb"),
];
/// Tokens the model read, over all of a run's calls, cached ones too.
pub const INPUT: Ranges = &[
    (50_000, "input_under_50k"),
    (100_000, "input_under_100k"),
    (200_000, "input_under_200k"),
    (500_000, "input_under_500k"),
    (1_000_000, "input_under_1m"),
    (3_000_000, "input_under_3m"),
    (10_000_000, "input_under_10m"),
    (u64::MAX, "input_over_10m"),
];
/// Tokens the model wrote, over all of a run's calls.
pub const OUTPUT: Ranges = &[
    (500, "output_under_500"),
    (1_000, "output_under_1k"),
    (2_000, "output_under_2k"),
    (5_000, "output_under_5k"),
    (10_000, "output_under_10k"),
    (30_000, "output_under_30k"),
    (100_000, "output_under_100k"),
    (u64::MAX, "output_over_100k"),
];
/// A person's message that got no answer in the run that took it.
pub const NO_REPLY: &str = "no_reply";

/// The field of `ranges` that counts `value`: the first bound it is not over.
pub fn range(ranges: Ranges, value: u64) -> &'static str {
    let found = ranges.iter().find(|(most, _)| value <= *most);
    found.expect("the last range has no bound").1
}

/// How an [`Event`] is written: its key's fields, then its measures.
pub struct Shape {
    pub name: &'static str,
    pub doc: &'static str,
    /// The key's names: field and list.
    pub names: &'static [(&'static str, &'static str)],
    /// The key's number, if it has one.
    pub number: Option<&'static str>,
    /// Whether the key has a source file (`code`).
    pub code: bool,
    /// Whether it has durations, and CPU time.
    pub timed: bool,
    pub cpu: bool,
    /// The type of its one-by-one lines, and their extra number.
    pub single: Option<(&'static str, Option<&'static str>)>,
    /// What is counted by range beside `count`, and its other counts.
    pub ranges: &'static [Ranges],
    pub counts: &'static [&'static str],
}

impl Event {
    pub const ALL: [Event; 12] = [
        Event::Op,
        Event::Http,
        Event::DbWait,
        Event::Job,
        Event::Call,
        Event::ChildStart,
        Event::ChildExit,
        Event::Log,
        Event::Panic,
        Event::Critical,
        Event::AgentRun,
        Event::Scale,
    ];

    pub const fn shape(self) -> &'static Shape {
        match self {
            Event::Op => &Shape {
                name: "op",
                doc: "Service operations the server ran.",
                names: &[
                    ("op", "operation"),
                    ("caller", "caller"),
                    ("outcome", "outcome"),
                ],
                number: None,
                code: false,
                timed: true,
                cpu: true,
                single: Some(("op_single", Some("status"))),
                ranges: &[],
                counts: &[],
            },
            Event::Http => &Shape {
                name: "http",
                doc: "HTTP requests the server answered; a stream counts when it opens.",
                names: &[("method", "method"), ("route", "route")],
                number: Some("status"),
                code: false,
                timed: true,
                cpu: true,
                single: Some(("http_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::DbWait => &Shape {
                name: "db_wait",
                doc: "Waits for a database connection.",
                names: &[("connection", "connection")],
                number: None,
                code: false,
                timed: true,
                cpu: false,
                single: Some(("db_wait_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::Job => &Shape {
                name: "job",
                doc: "Passes of a background job; failed: it logged a warning or an error.",
                names: &[("job", "job"), ("outcome", "outcome")],
                number: None,
                code: false,
                timed: true,
                cpu: true,
                single: Some(("job_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::Call => &Shape {
                name: "call",
                doc: "Calls the node made to its server, each attempt.",
                names: &[
                    ("method", "method"),
                    ("route", "route"),
                    ("node_op", "node_operation"),
                    ("outcome", "outcome"),
                ],
                number: None,
                code: false,
                timed: true,
                cpu: false,
                single: Some(("call_single", Some("status"))),
                ranges: &[],
                counts: &[],
            },
            Event::ChildStart => &Shape {
                name: "child_start",
                doc: "Child processes started.",
                names: &[("program", "program")],
                number: None,
                code: false,
                timed: false,
                cpu: false,
                single: None,
                ranges: &[],
                counts: &[],
            },
            Event::ChildExit => &Shape {
                name: "child_exit",
                doc: "Child processes that ended, and how long they ran.",
                names: &[("program", "program"), ("outcome", "outcome")],
                number: None,
                code: false,
                timed: true,
                cpu: false,
                // The exit code, or the signal when it was killed.
                single: Some(("child_exit_single", Some("exit"))),
                ranges: &[],
                counts: &[],
            },
            Event::Log => &Shape {
                name: "log",
                doc: "Warnings and errors logged, by the line of code that did.",
                names: &[("level", "level")],
                number: Some("line"),
                code: true,
                timed: false,
                cpu: false,
                single: Some(("log_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::Panic => &Shape {
                name: "panic",
                doc: "Panics, by the line of code that did.",
                names: &[],
                number: Some("line"),
                code: true,
                timed: false,
                cpu: false,
                single: Some(("panic_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::Critical => &Shape {
                name: "critical",
                doc: "Serious problems that stopped axe from working.",
                names: &[("problem", "problem")],
                // The version an upgrade was to, else 0.
                number: Some("to_version"),
                code: false,
                timed: false,
                cpu: false,
                single: Some(("critical_single", None)),
                ranges: &[],
                counts: &[],
            },
            Event::AgentRun => &Shape {
                name: "agent_run",
                doc: "Agent runs that ended, for bots and tasks: how long they took, how long a \
                      person waited for an answer, and the sizes, all as ranges. An answer is \
                      what the bot sends in the chat after a person's message and before their \
                      next one, while the run that took the message goes on; messages sent \
                      together, with no answer between them, are one, timed from the last of \
                      them. The last reply is the last message of the answer within 30 minutes \
                      of the person's (the first one if even that came later). What a later run \
                      sends does not count.",
                names: &[
                    ("harness", "harness"),
                    ("model", "model"),
                    ("trigger", "trigger"),
                    ("session_kind", "session_kind"),
                    ("outcome", "outcome"),
                ],
                number: None,
                code: false,
                timed: false,
                cpu: false,
                single: None,
                ranges: &[
                    RAN,
                    FIRST_REPLY,
                    LAST_REPLY,
                    REPLY_LENGTH,
                    PROMPT,
                    INPUT,
                    OUTPUT,
                ],
                counts: &[NO_REPLY],
            },
            Event::Scale => &Shape {
                name: "scale",
                doc: "Once a day, what a server has: one line for each kind of thing, with how \
                      many there are and how many were active in the 24 hours before, as ranges. \
                      Active is a bot that ran; a routine, or a schedule of a bot, that fired; a \
                      service that was up or ran; a task an agent ran on. Archived bots and \
                      routines and removed nodes do not count, paused ones and finished tasks do. \
                      Nodes have no `active`.",
                names: &[("item", "item"), ("total", "amount"), ("active", "amount")],
                number: None,
                code: false,
                timed: false,
                cpu: false,
                single: None,
                ranges: &[],
                counts: &[],
            },
        }
    }
}

/// Upper bounds of the duration counts, in milliseconds; the last field
/// counts what took longer.
pub const BOUNDS_MS: [u64; 4] = [1, 10, 100, 500];
pub const BUCKETS: [&str; 5] = [
    "under_1ms",
    "under_10ms",
    "under_100ms",
    "under_500ms",
    "over_500ms",
];

/// A type's name, whether it is an hour's total, what it is, and its fields.
pub struct Def {
    pub name: &'static str,
    pub hourly: bool,
    pub doc: &'static str,
    pub fields: Vec<(&'static str, Kind)>,
}

const STREAM: &[(&str, Kind)] = &[
    ("stream", Kind::Name("stream")),
    ("opened", Kind::Count),
    ("closed", Kind::Count),
    ("peak_open", Kind::Count),
    ("ms", Kind::Number),
    ("max_ms", Kind::Number),
];
const MACHINE: &[(&str, Kind)] = &[
    ("samples", Kind::Count),
    ("cpu_percent", Kind::Number),
    ("cpu_percent_peak", Kind::Number),
    ("memory_percent", Kind::Number),
    ("memory_percent_peak", Kind::Number),
    ("disk_percent", Kind::Number),
    ("disk_percent_peak", Kind::Number),
    ("load", Kind::Number),
    ("load_peak", Kind::Number),
    ("received_bytes_per_second", Kind::Number),
    ("received_bytes_per_second_peak", Kind::Number),
    ("sent_bytes_per_second", Kind::Number),
    ("sent_bytes_per_second_peak", Kind::Number),
];
const PROCESS: &[(&str, Kind)] = &[
    ("major", Kind::Count),
    ("minor", Kind::Count),
    ("patch", Kind::Count),
    ("build", Kind::Count),
    ("after_crash", Kind::Bool),
    ("uptime_seconds", Kind::Count),
    ("cpu_ms", Kind::Number),
    ("memory_bytes_peak", Kind::Count),
    ("singles_left_out", Kind::Count),
];

/// Every event type there is.
pub fn defs() -> Vec<Def> {
    let mut out = Vec::new();
    for e in Event::ALL {
        let s = e.shape();
        let mut key: Vec<(&'static str, Kind)> =
            s.names.iter().map(|(f, l)| (*f, Kind::Name(l))).collect();
        if s.code {
            key.push(("code", Kind::Code));
        }
        key.extend(s.number.map(|n| (n, Kind::Count)));
        let mut hour = key.clone();
        hour.push(("count", Kind::Count));
        if s.timed {
            hour.extend([("ms", Kind::Number), ("max_ms", Kind::Number)]);
        }
        if s.cpu {
            hour.push(("cpu_ms", Kind::Number));
        }
        if s.timed {
            hour.extend(BUCKETS.map(|b| (b, Kind::Count)));
        }
        let ranges = s.ranges.iter().flat_map(|r| r.iter().map(|(_, f)| *f));
        let counts = ranges.chain(s.counts.iter().copied());
        hour.extend(counts.map(|f| (f, Kind::Count)));
        out.push(Def {
            name: s.name,
            hourly: true,
            doc: s.doc,
            fields: hour,
        });
        if let Some((name, extra)) = s.single {
            key.extend(extra.map(|x| (x, Kind::Count)));
            if s.timed {
                key.push(("ms", Kind::Number));
            }
            if s.cpu {
                key.push(("cpu_ms", Kind::Number));
            }
            out.push(Def {
                name,
                hourly: false,
                doc: "One error, or one call slower than 500 ms.",
                fields: key,
            });
        }
    }
    for (name, doc, fields) in [
        (
            "stream",
            "Long-lived connections opened and closed, and the most open at once.",
            STREAM,
        ),
        (
            "machine",
            "The node's machine: averages and peaks of its samples.",
            MACHINE,
        ),
        (
            "process",
            "This axe process: version, commit (its first 48 bits as a number), time and memory.",
            PROCESS,
        ),
    ] {
        out.push(Def {
            name,
            hourly: true,
            doc,
            fields: fields.to_vec(),
        });
    }
    out
}

/// The list as JSON (`events.json`).
pub fn json() -> serde_json::Value {
    use serde_json::{json, Map};
    let kind = |k: &Kind| match k {
        Kind::Count => "count".to_string(),
        Kind::Number => "number".into(),
        Kind::Bool => "bool".into(),
        Kind::Name(list) => format!("name:{list}"),
        Kind::Code => "code".into(),
    };
    let events: Map<_, _> = defs()
        .iter()
        .map(|d| {
            let fields: Map<_, _> = d
                .fields
                .iter()
                .map(|(f, k)| (f.to_string(), json!(kind(k))))
                .collect();
            (
                d.name.to_string(),
                json!({"hourly": d.hourly, "doc": d.doc, "fields": fields}),
            )
        })
        .collect();
    let lists: Map<_, _> = LISTS
        .iter()
        .map(|(n, l)| (n.to_string(), json!(l)))
        .collect();
    json!({
        "limits": {
            "keep_seconds": super::store::KEEP,
            "max_bytes": super::store::MAX_BYTES,
            "recent_seconds": super::store::RECENT,
        },
        "every_event": {"at": "count", "run": "count", "event": "the event's type"},
        "events": events,
        "names": lists,
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// Whether `v` is what a field of `kind` may hold.
    pub fn fits(kind: Kind, v: &serde_json::Value) -> bool {
        match kind {
            Kind::Count => v.is_u64(),
            Kind::Number => v.is_number(),
            Kind::Bool => v.is_boolean(),
            Kind::Name(list) => {
                let list = LISTS.iter().find(|(n, _)| *n == list).unwrap().1;
                v.as_str()
                    .is_some_and(|s| s == "other" || s == "none" || list.contains(&s))
            }
            Kind::Code => v
                .as_str()
                .is_some_and(|s| s == "other" || (s.starts_with("axe") && s.ends_with(".rs"))),
        }
    }

    /// Checks a logged line against the definitions.
    pub fn check(line: &str) -> serde_json::Value {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        let o = v.as_object().unwrap();
        let def = defs()
            .into_iter()
            .find(|d| v["event"] == d.name)
            .unwrap_or_else(|| panic!("not a listed event: {line}"));
        for (k, got) in o {
            if ["at", "run"].contains(&k.as_str()) {
                assert!(got.is_u64(), "{line}");
            } else if k != "event" {
                let field = def.fields.iter().find(|(f, _)| f == k);
                let (_, kind) = field.unwrap_or_else(|| panic!("{k} is not listed: {line}"));
                assert!(fits(*kind, got), "{k} is not a {kind:?}: {line}");
            }
        }
        v
    }

    /// The rule the whole log rests on: a field holds a number, a yes or no,
    /// a name from a fixed list or a place in axe's source, never text. Do
    /// not add a kind here to make a new text field pass.
    #[test]
    fn no_field_holds_free_text() {
        for d in defs() {
            for (f, k) in &d.fields {
                match k {
                    Kind::Count | Kind::Number | Kind::Bool | Kind::Code => {}
                    Kind::Name(list) => assert!(
                        LISTS.iter().any(|(n, l)| n == list && !l.is_empty()),
                        "{}.{f}: no list {list}",
                        d.name
                    ),
                }
            }
        }
        for v in [
            Value::Count(1),
            Value::Number(1.0),
            Value::Bool(true),
            Value::Name(names::OTHER),
            Value::Code(Code::OTHER),
        ] {
            // Exhaustive: a new variant does not compile until it is judged.
            match v {
                Value::Count(_) | Value::Number(_) | Value::Bool(_) => {}
                Value::Name(n) => assert_eq!(n.text(), "other"),
                Value::Code(c) => assert_eq!(c.text(), "other"),
            }
        }
    }

    /// The change these ranges were made to show: a last reply from 18 to 39
    /// seconds, a message from 211 to 417 characters, a prompt from 32 to 65 KB.
    #[test]
    fn ranges_rise_and_tell_a_doubling_apart() {
        for r in Event::AgentRun.shape().ranges {
            assert!(r.windows(2).all(|w| w[0].0 < w[1].0), "{r:?}");
            assert_eq!(r.last().unwrap().0, u64::MAX);
        }
        for (r, before, after) in [
            (LAST_REPLY, 18_000, 39_000),
            (REPLY_LENGTH, 211, 417),
            (PROMPT, 32_000, 65_000),
        ] {
            let at = |v| r.iter().position(|(_, f)| *f == range(r, v)).unwrap();
            assert!(at(after) >= at(before) + 2, "{r:?}");
        }
        assert_eq!(range(FIRST_REPLY, 5_000), "first_reply_under_5s");
        assert_eq!(range(FIRST_REPLY, 5_001), "first_reply_under_10s");
    }

    /// Refresh with `AXE_BLESS=1 cargo test -p axe-core telemetry`.
    #[test]
    fn events_json_is_the_same_list() {
        let at = concat!(env!("CARGO_MANIFEST_DIR"), "/src/telemetry/events.json");
        let now = format!("{}\n", serde_json::to_string_pretty(&json()).unwrap());
        if std::env::var("AXE_BLESS").is_ok_and(|v| v == "1") {
            std::fs::write(at, &now).unwrap();
        }
        let kept = std::fs::read_to_string(at).unwrap_or_default();
        assert_eq!(
            kept, now,
            "events.json differs: refresh it with AXE_BLESS=1"
        );
        // The same rule on the file itself, for what else reads it.
        let v: serde_json::Value = serde_json::from_str(&kept).unwrap();
        for (event, d) in v["events"].as_object().unwrap() {
            for (field, kind) in d["fields"].as_object().unwrap() {
                let kind = kind.as_str().unwrap();
                let ok = ["count", "number", "bool", "code"].contains(&kind)
                    || kind
                        .strip_prefix("name:")
                        .is_some_and(|l| v["names"][l].is_array());
                assert!(ok, "{event}.{field}: {kind} could hold text");
            }
        }
    }
}
