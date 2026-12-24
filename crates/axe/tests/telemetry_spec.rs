//! The public telemetry list (`telemetry/events.proto`, `names.proto`) is the
//! one source: it can hold no text, its numbers never change, `events.json`
//! (what the Rust library and Axe Desktop use) is the same list, and so are
//! the names the local activity logs record.
//!
//! `AXE_BLESS=1 cargo test -p axe-os --test telemetry_spec` adds new names of
//! the logs and source files to `names.proto`, and rewrites `events.json` and
//! `numbers.lock`. A new event or field is written by hand, with a comment
//! that tells a user what it is.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use prost_reflect::{DescriptorPool, EnumDescriptor, FieldDescriptor, Kind, MessageDescriptor};
use serde_json::{json, Value};

const PACKAGE: &str = "axe.telemetry.v1.";
const SERVER_EVENTS: &str = "crates/axe-core/src/telemetry/events.json";
const DESKTOP_EVENTS: &str = "desktop/src/shared/telemetry-events.json";

/// The only fields that hold bytes, all of them random ids. An event never
/// does. Adding one here needs a reason a user would accept.
const BYTES: [&str; 4] = [
    "Basic.batch_id",
    "Usage.batch_id",
    "Usage.install_id",
    "Reply.batch_id",
];

/// Events of the logs that stay on the machine.
const LOCAL_EVENTS: [&str; 8] = [
    // Sent in Basic, as `usage_question`.
    "question",
    "question_single",
    // Counted in Basic (`critical_error`), and by the hour in Usage.
    "critical_single",
    // Kept for an hour, to look into what just happened.
    "press_single",
    "shortcut_single",
    "window_single",
    "remote_control_single",
    "pane_single",
];

/// Fields of the logs that stay on the machine.
const LOCAL_FIELDS: [&str; 5] = [
    // The commit: one built at home could point to a person.
    "process.build",
    // At the top of the batch, as `release`.
    "process.edge",
    // Only lines of `press_single` have it.
    "press.press",
    // Always "no answer": the others are not sent (`send/batches.rs`).
    "call_single.outcome",
    "call_single.status",
];

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn text(path: &str) -> String {
    std::fs::read_to_string(root().join(path)).unwrap_or_else(|e| panic!("{path}: {e}"))
}

fn bless() -> bool {
    std::env::var("AXE_BLESS").is_ok_and(|v| v == "1")
}

/// Compares a generated file with what it should be, or writes it.
fn generated(path: &str, want: &str) {
    if bless() {
        std::fs::write(root().join(path), want).unwrap();
    }
    let kept = std::fs::read_to_string(root().join(path)).unwrap_or_default();
    assert!(
        kept == want,
        "{path} is not current: run AXE_BLESS=1 cargo test -p axe-os --test telemetry_spec"
    );
}

struct Spec {
    pool: DescriptorPool,
}

impl Spec {
    fn load() -> Spec {
        let dir = root().join("telemetry");
        // `compile` resolves imports from the folder, as `protoc -I` does.
        let files = protox::Compiler::new([&dir])
            .and_then(|mut c| {
                c.include_source_info(true).include_imports(true);
                c.open_files([dir.join("events.proto")])?;
                Ok(c.descriptor_pool())
            })
            .unwrap_or_else(|e| panic!("{e:?}"));
        Spec { pool: files }
    }

    fn messages(&self) -> Vec<MessageDescriptor> {
        let ours = |m: &MessageDescriptor| m.full_name().starts_with(PACKAGE);
        self.pool.all_messages().filter(ours).collect()
    }

    fn enums(&self) -> Vec<EnumDescriptor> {
        let ours = |e: &EnumDescriptor| e.full_name().starts_with(PACKAGE);
        self.pool.all_enums().filter(ours).collect()
    }

    fn message(&self, name: &str) -> MessageDescriptor {
        self.pool
            .get_message_by_name(&format!("{PACKAGE}{name}"))
            .unwrap_or_else(|| panic!("no message {name}"))
    }

    /// The names of a list by number, as the logs write them.
    fn names(&self, e: &EnumDescriptor) -> BTreeMap<String, i32> {
        let option = self
            .pool
            .get_extension_by_name(&format!("{PACKAGE}name"))
            .unwrap();
        let prefix = format!("{}_", screaming(e.name()));
        e.values()
            .filter(|v| v.number() != 0)
            .map(|v| {
                let plain = v.name().strip_prefix(&prefix);
                let plain =
                    plain.unwrap_or_else(|| panic!("{} does not start with {prefix}", v.name()));
                let options = v.options();
                let name = match options.has_extension(&option) {
                    true => options.get_extension(&option).as_str().unwrap().to_string(),
                    false => plain.to_ascii_lowercase(),
                };
                (name, v.number())
            })
            .collect()
    }

    /// Whether there is a comment before `path` of `events.proto`.
    fn commented(&self, path: &[i32]) -> bool {
        let file = self.pool.get_file_by_name("events.proto").unwrap();
        let info = file.file_descriptor_proto().source_code_info.as_ref();
        info.unwrap().location.iter().any(|l| {
            l.path == path
                && l.leading_comments
                    .as_ref()
                    .is_some_and(|c| c.trim().len() > 5)
        })
    }
}

/// `StreamKind` as `STREAM_KIND`.
fn screaming(name: &str) -> String {
    let mut out = String::new();
    for (i, c) in name.chars().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(c.to_ascii_uppercase());
    }
    out
}

fn type_name(f: &FieldDescriptor) -> String {
    match f.kind() {
        Kind::Uint32 => "uint32".into(),
        Kind::Uint64 => "uint64".into(),
        Kind::Float => "float".into(),
        Kind::Bool => "bool".into(),
        Kind::Bytes => "bytes".into(),
        Kind::Fixed64 => "fixed64".into(),
        Kind::Message(m) => m.name().into(),
        Kind::Enum(e) => e.name().into(),
        k => panic!(
            "{}: {k:?} is not a type the list may use; text above all",
            f.full_name()
        ),
    }
}

#[test]
fn no_event_can_hold_text_and_every_field_is_explained() {
    let spec = Spec::load();
    let mut bytes = BTreeSet::new();
    for (i, m) in spec.messages().iter().enumerate() {
        let at = [4, i as i32];
        assert!(spec.commented(&at), "{}: say what it is", m.name());
        assert_eq!(m.child_messages().count(), 0, "{}", m.name());
        for (j, f) in m.fields().enumerate() {
            let name = format!("{}.{}", m.name(), f.name());
            assert!(!f.is_map(), "{name}: a map's keys could hold text");
            if type_name(&f) == "bytes" {
                bytes.insert(name.clone());
            }
            // The field of a oneof only names an event, which has its own.
            let chooses = f.containing_oneof().is_some();
            // Fields are numbered in the file's order, not by number.
            let j = m
                .descriptor_proto()
                .field
                .iter()
                .position(|p| p.name() == f.name())
                .unwrap_or(j);
            assert!(
                chooses || spec.commented(&[4, i as i32, 2, j as i32]),
                "{name}: say what it is"
            );
        }
    }
    assert_eq!(bytes, BYTES.iter().map(|b| b.to_string()).collect());
    // Not even the ids are within an event.
    for level in ["BasicEvent", "UsageEvent"] {
        for f in spec.message(level).fields() {
            if let Kind::Message(event) = f.kind() {
                for f in event.fields() {
                    let ok = matches!(
                        f.kind(),
                        Kind::Uint32 | Kind::Uint64 | Kind::Float | Kind::Bool | Kind::Enum(_)
                    );
                    assert!(ok && !f.is_list(), "{}: {:?}", f.full_name(), f.kind());
                }
            }
        }
    }
}

/// `events.json`: every message's fields and every list's names, by number.
fn list(spec: &Spec) -> Value {
    let mut messages = serde_json::Map::new();
    for m in spec.messages() {
        let fields: serde_json::Map<_, _> = m
            .fields()
            .map(|f| {
                let mut d = json!({"number": f.number(), "type": type_name(&f)});
                if f.is_list() {
                    d["repeated"] = json!(true);
                }
                (f.name().to_string(), d)
            })
            .collect();
        messages.insert(m.name().into(), fields.into());
    }
    let names: serde_json::Map<_, _> = spec
        .enums()
        .iter()
        .map(|e| (e.name().to_string(), json!(spec.names(e))))
        .collect();
    json!({"messages": messages, "names": names})
}

/// One line for each number in use: `OpTotals.op = 1 Operation`.
fn numbers(spec: &Spec) -> BTreeSet<String> {
    let fields = spec.messages().into_iter().flat_map(|m| {
        let of = |f: FieldDescriptor| {
            let list = if f.is_list() { "repeated " } else { "" };
            format!(
                "{}.{} = {} {list}{}",
                m.name(),
                f.name(),
                f.number(),
                type_name(&f)
            )
        };
        m.fields().map(of).collect::<Vec<_>>()
    });
    let names = spec.enums().into_iter().flat_map(|e| {
        let names = spec.names(&e).into_iter();
        names
            .map(|(name, n)| format!("{}.{name} = {n}", e.name()))
            .collect::<Vec<_>>()
    });
    fields.chain(names).collect()
}

/// What a line of the lock takes: `OpTotals`, `op`, 1.
fn parts(line: &str) -> (&str, &str, i32) {
    let (left, right) = line.rsplit_once(" = ").expect("a line of numbers.lock");
    let (of, name) = left.split_once('.').expect("a line of numbers.lock");
    let n = right.split(' ').next().unwrap().parse();
    (of, name, n.expect("a line of numbers.lock"))
}

/// Why `now` is not `lock` with something added: a number that changed its
/// meaning, or went without being reserved. `reserved(of, number)`.
fn broken(
    lock: &BTreeSet<String>,
    now: &BTreeSet<String>,
    reserved: impl Fn(&str, i32) -> bool,
) -> Vec<String> {
    let mut out = Vec::new();
    for line in lock.difference(now) {
        let (of, _, n) = parts(line);
        match now.iter().find(|l| (parts(l).0, parts(l).2) == (of, n)) {
            Some(other) => out.push(format!("`{line}` became `{other}`")),
            None if !reserved(of, n) => {
                out.push(format!("`{line}` is gone: write `reserved {n};`"))
            }
            None => {}
        }
    }
    out
}

/// `numbers.lock` keeps every number there ever was, and only grows. CI also
/// compares it with the base branch's (`scripts/check_telemetry.py`).
#[test]
fn a_number_never_changes_its_meaning() {
    let spec = Spec::load();
    let path = "telemetry/numbers.lock";
    let lock = std::fs::read_to_string(root().join(path)).unwrap_or_default();
    let lock: BTreeSet<String> = lock.lines().map(String::from).collect();
    let now = numbers(&spec);
    let reserved = |of: &str, n: i32| {
        let of = format!("{PACKAGE}{of}");
        let m = spec.pool.get_message_by_name(&of);
        let e = spec.pool.get_enum_by_name(&of);
        m.is_some_and(|m| m.reserved_ranges().any(|r| r.contains(&(n as u32))))
            || e.is_some_and(|e| e.reserved_ranges().any(|r| r.contains(&n)))
    };
    let broken = broken(&lock, &now, reserved);
    assert!(broken.is_empty(), "{}", broken.join("\n"));
    let all: Vec<&String> = lock.union(&now).collect();
    let all: String = all.iter().map(|l| format!("{l}\n")).collect();
    generated(path, &all);
}

#[test]
fn the_number_check_sees_each_kind_of_change() {
    let set = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
    let lock = set(&["Op.op = 1 Operation", "Op.ms = 2 float", "Job.git = 3"]);
    let check = |now: &[&str]| broken(&lock, &set(now), |of, n| (of, n) == ("Op", 2)).len();
    let same = ["Op.op = 1 Operation", "Op.ms = 2 float", "Job.git = 3"];
    assert_eq!(check(&same), 0);
    assert_eq!(check(&[&same[..], &["Op.new = 3 bool"]].concat()), 0);
    // Reserved, changed type, renamed, renumbered, gone, reused.
    assert_eq!(check(&["Op.op = 1 Operation", "Job.git = 3"]), 0);
    assert_eq!(check(&["Op.op = 1 uint32", same[1], same[2]]), 1);
    assert_eq!(check(&["Op.operation = 1 Operation", same[1], same[2]]), 1);
    assert_eq!(check(&["Op.op = 4 Operation", same[1], same[2]]), 1);
    assert_eq!(check(&[same[0], same[1]]), 1);
    assert_eq!(check(&[same[0], "Op.other = 2 float", same[2]]), 1);
}

/// The logs' own list, and the field kinds it uses.
struct Log(Value);

impl Log {
    fn load(path: &str) -> Log {
        Log(serde_json::from_str(&text(path)).unwrap())
    }

    /// `(event, field, kind)` of every field that may be sent.
    fn fields(&self) -> Vec<(String, String, String)> {
        let mut out = Vec::new();
        for (event, d) in self.0["events"].as_object().unwrap() {
            if LOCAL_EVENTS.contains(&event.as_str()) {
                continue;
            }
            for (field, kind) in d["fields"].as_object().unwrap() {
                if !LOCAL_FIELDS.contains(&format!("{event}.{field}").as_str()) {
                    let kind = kind.as_str().unwrap().to_string();
                    out.push((event.clone(), field.clone(), kind));
                }
            }
        }
        out
    }

    fn names(&self, list: &str) -> Vec<String> {
        let names = self.0["names"][list].as_array().unwrap();
        names
            .iter()
            .map(|n| n.as_str().unwrap().to_string())
            .collect()
    }
}

/// Every source file `Code::of` can name.
fn source_files() -> Vec<String> {
    fn walk(dir: &Path, name: &str, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let file = format!("{name}/{}", e.file_name().to_str().unwrap());
            match e.path().is_dir() {
                true => walk(&e.path(), &file, out),
                false if file.ends_with(".rs") => out.push(file),
                false => {}
            }
        }
    }
    let mut out = Vec::new();
    for c in std::fs::read_dir(root().join("crates")).unwrap().flatten() {
        let name = c.file_name().into_string().unwrap();
        let src = c.path().join("src");
        if src.is_dir() {
            walk(&src, &name, &mut out);
        }
    }
    out.sort();
    out
}

/// Every name a log records, by the list of `names.proto` it belongs to.
fn wanted(spec: &Spec) -> BTreeMap<String, Vec<String>> {
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let usage = spec.message("UsageEvent");
    for path in [SERVER_EVENTS, DESKTOP_EVENTS] {
        let log = Log::load(path);
        for (event, field, kind) in log.fields() {
            let holder = usage.get_field_by_name(&event);
            let holder = holder.unwrap_or_else(|| {
                panic!("{path}: {event} is not in telemetry/events.proto (UsageEvent)")
            });
            let Kind::Message(m) = holder.kind() else {
                panic!("{event} is not an event");
            };
            let sent = m.get_field_by_name(&field).unwrap_or_else(|| {
                panic!(
                    "{path}: {event}.{field} is not in telemetry/events.proto ({})",
                    m.name()
                )
            });
            let names = match (kind.as_str(), sent.kind()) {
                ("count", Kind::Uint32 | Kind::Uint64 | Kind::Float) => continue,
                ("number", Kind::Float) | ("bool", Kind::Bool) => continue,
                ("code", Kind::Enum(e)) if e.name() == "SourceFile" => (e, source_files()),
                (k, Kind::Enum(e)) if k.starts_with("name:") => (e, log.names(&k[5..])),
                (k, sent) => panic!("{event}.{field}: a {k} in the log, sent as {sent:?}"),
            };
            out.entry(names.0.name().into())
                .or_default()
                .extend(names.1);
        }
    }
    out
}

/// Adds the names a list lacks at its end, with the next numbers.
fn add_names(spec: &Spec, missing: &BTreeMap<String, Vec<String>>) {
    let path = root().join("telemetry/names.proto");
    let mut proto = std::fs::read_to_string(&path).unwrap();
    for (list, names) in missing {
        let e = spec
            .pool
            .get_enum_by_name(&format!("{PACKAGE}{list}"))
            .unwrap();
        let reserved = e.reserved_ranges().map(|r| *r.end());
        let last = e.values().map(|v| v.number()).chain(reserved).max();
        let start = proto.find(&format!("\nenum {list} {{")).unwrap();
        let end = start + proto[start..].find("\n}").unwrap();
        let mut lines = String::new();
        for (next, name) in (last.unwrap() + 1..).zip(names) {
            let mut id = String::new();
            for c in name.chars() {
                match c.is_ascii_alphanumeric() {
                    true => id.push(c.to_ascii_uppercase()),
                    false if id.ends_with('_') || id.is_empty() => {}
                    false => id.push('_'),
                }
            }
            let option = match id.to_ascii_lowercase() == *name {
                true => String::new(),
                false => format!(" [(name) = \"{name}\"]"),
            };
            lines += &format!("\n  {}_{id} = {next}{option};", screaming(list));
        }
        proto.insert_str(end, &lines);
    }
    std::fs::write(path, proto).unwrap();
}

#[test]
fn the_logs_record_only_what_the_list_has() {
    let mut spec = Spec::load();
    let missing = |spec: &Spec| {
        let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (list, names) in wanted(spec) {
            let e = spec.pool.get_enum_by_name(&format!("{PACKAGE}{list}"));
            let have = spec.names(&e.unwrap());
            for n in names {
                let of = out.entry(list.clone()).or_default();
                if n != "none" && !have.contains_key(&n) && !of.contains(&n) {
                    of.push(n);
                }
            }
        }
        out.retain(|_, names| !names.is_empty());
        out
    };
    let new = missing(&spec);
    if bless() && !new.is_empty() {
        add_names(&spec, &new);
        spec = Spec::load();
    }
    let new = missing(&spec);
    assert!(
        new.is_empty(),
        "names.proto lacks {new:?}: run AXE_BLESS=1 cargo test -p axe-os --test telemetry_spec"
    );
    let list = serde_json::to_string_pretty(&list(&spec)).unwrap();
    generated("telemetry/events.json", &format!("{list}\n"));
}

/// What a problem report may have: `report.json`, the last hour of every
/// local log with what each field may hold. The kinds of problem and the
/// areas in it are written by hand.
#[test]
fn a_report_holds_what_the_logs_do() {
    let path = "telemetry/report.json";
    let mut report: Value = serde_json::from_str(&text(path)).unwrap();
    let mut events: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut names: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for path in [SERVER_EVENTS, DESKTOP_EVENTS] {
        let log = Log::load(path);
        for (event, d) in log.0["events"].as_object().unwrap() {
            for (field, kind) in d["fields"].as_object().unwrap() {
                if format!("{event}.{field}") == "process.build" {
                    continue;
                }
                let kind = match kind.as_str().unwrap() {
                    "code" => "name:source_file",
                    k => k,
                };
                assert!(
                    ["count", "number", "bool"].contains(&kind) || kind.starts_with("name:"),
                    "{event}.{field}: {kind} could hold text"
                );
                let fields = events.entry(event.clone()).or_default();
                let before = fields.insert(field.clone(), kind.into());
                assert!(
                    before.is_none_or(|b| b == kind),
                    "{event}.{field}: two kinds"
                );
            }
        }
        for list in log.0["names"].as_object().unwrap().keys() {
            names
                .entry(list.clone())
                .or_default()
                .extend(log.names(list));
        }
    }
    names.insert("source_file".into(), source_files().into_iter().collect());
    report["events"] = json!(events);
    report["names"] = json!(names);
    for list in ["problems", "areas"] {
        let names = report[list].as_array().unwrap();
        assert!(names.contains(&json!("other")), "{list}");
    }
    let report = serde_json::to_string_pretty(&report).unwrap();
    generated(path, &format!("{report}\n"));
}

/// The library's own bytes are what any protobuf reader makes of them.
#[test]
fn another_protobuf_reader_agrees() {
    let spec = Spec::load();
    for (name, bytes) in axe_telemetry::SAMPLES {
        let batch = axe_telemetry::read(bytes).unwrap_or_else(|e| panic!("{name}: {e}"));
        let plain = axe_telemetry::plain(&batch).unwrap();
        let m = prost_reflect::DynamicMessage::decode(spec.message("Batch"), &plain[..]).unwrap();
        assert_eq!(m.unknown_fields().count(), 0, "{name}");
        let level = batch.json()["level"].as_str().unwrap().to_string();
        let body = m.get_field_by_name(&level).unwrap();
        let body = body.as_message().unwrap();
        let events = body.get_field_by_name("events").unwrap();
        assert_eq!(
            events.as_list().unwrap().len(),
            batch.events.len(),
            "{name}"
        );
        // Written again by the other side, it reads the same.
        use prost_reflect::prost::Message as _;
        let again = axe_telemetry::read_plain(&m.encode_to_vec()).unwrap();
        assert_eq!(again, batch, "{name}");
    }
}
