//! Axe's telemetry as bytes: [`write`] and [`read`] a [`Batch`] of
//! [`Event`]s, each checked against the public event list (`events.proto`
//! beside this crate; `README.md` is for the people it is about).
//!
//! A batch is one protobuf message (`Batch`), compressed with zstd and one of
//! the shared [`DICTIONARIES`]. The frame names the dictionary, so a reader
//! that has them all reads every batch ever written. What a newer axe added
//! is skipped and counted ([`Batch::not_known`]), never an error.
//!
//! An event cannot hold text. [`Event::from_log`] takes a line of the local
//! activity log and keeps only the fields the list has: a number, a yes or
//! no, or a name that is on its list (any other is `other`).
//!
//! Upload: `POST <destination>` + [`PATH`] with [`CONTENT_TYPE`] and the bytes
//! of [`write`]. It is stored once the answer is a 200 whose body is a
//! [`Reply`] with the batch's id; anything else and the client keeps the
//! batch. 400, 413, 415 and 422 say the batch itself is bad: it is dropped.
//! `Retry-After` (seconds) says when to come back.
pub mod spec;
mod wire;

use serde_json::{json, Map, Value as Json};

use spec::{message, Field, Message, Type};
use wire::{put_bytes, put_float, put_number, Fields, Raw};

/// Where a batch goes at the destination.
pub const PATH: &str = "/v1/batches";
pub const CONTENT_TYPE: &str = "application/vnd.axe.telemetry";

/// The largest batch, compressed and not, and the most events in it.
pub const MAX_BYTES: usize = 256 << 10;
pub const MAX_PLAIN_BYTES: usize = 4 << 20;
pub const MAX_EVENTS: usize = 10_000;

/// Every dictionary there ever was, by the id in the frame. Never remove or
/// change one. A new one goes last, and is written with only once every
/// reader has it ([`WRITE_WITH`]).
pub static DICTIONARIES: &[(u32, &[u8])] = &[(32_769, include_bytes!("../dictionaries/1.zdict"))];
/// The one [`write`] uses, by its place in [`DICTIONARIES`].
const WRITE_WITH: usize = 0;

/// Batches as each version wrote them, for tests: what they are and the bytes.
pub static SAMPLES: &[(&str, &[u8])] = &[
    (
        "v0.18-basic",
        include_bytes!("../samples/v0.18-basic.batch"),
    ),
    (
        "v0.18-usage",
        include_bytes!("../samples/v0.18-usage.batch"),
    ),
    // Written by Axe Desktop's own encoder.
    (
        "v0.18-desktop-usage",
        include_bytes!("../samples/v0.18-desktop-usage.batch"),
    ),
];

/// `report.json`: what a line of the local log can hold, for problem reports.
/// Here and not in axe-core, whose published package cannot read outside
/// its own folder.
pub const REPORT_LISTS: &str = include_str!("../report.json");

const HOUR: u64 = 3600;
const DAY: u64 = 86_400;

/// A field of an event. One that is 0, false or not set is not in the event.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value {
    Count(u64),
    /// Rounded ([`rounded`]).
    Number(f32),
    Flag(bool),
    /// A name of `names.proto`.
    Name(&'static str),
    /// A name a newer axe added, by its number.
    NewName(u32),
}

impl Value {
    fn json(self) -> Json {
        match self {
            Value::Count(n) => json!(n),
            // Through its shortest text: 0.12, not 0.11999999731779099.
            Value::Number(n) => json!(n.to_string().parse::<f64>().unwrap_or(0.0)),
            Value::Flag(b) => json!(b),
            Value::Name(n) => json!(n),
            Value::NewName(n) => json!(format!("new:{n}")),
        }
    }
}

/// `v` with four binary digits after the first: at most about 3% off.
pub fn rounded(v: f64) -> f32 {
    let v = v as f32;
    if !v.is_finite() || v < f32::MIN_POSITIVE {
        return 0.0;
    }
    const DROPPED: u32 = f32::MANTISSA_DIGITS - 1 - 4;
    // Carrying into the exponent is right: 1.99 becomes 2.
    let bits = (v.to_bits() + (1 << (DROPPED - 1))) >> DROPPED << DROPPED;
    let out = f32::from_bits(bits);
    if out.is_finite() {
        out
    } else {
        f32::from_bits(v.to_bits() >> DROPPED << DROPPED)
    }
}

/// One event of a batch.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    /// Unix seconds, to the minute in Usage and to the day in Basic.
    pub at: u64,
    /// The run of axe it belongs to (Usage): one of the day's random numbers.
    pub session: Option<u64>,
    pub name: &'static str,
    pub fields: Vec<(&'static str, Value)>,
}

/// Which level a batch is of, and what only that level has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    /// The day it is about, since 1970. There is no id.
    Basic { day: u32 },
    /// The week's random id, and the first hour since 1970.
    Usage { install_id: [u8; 16], hour: u32 },
}

impl Level {
    fn event_message(self) -> &'static Message {
        match self {
            Level::Basic { .. } => message("BasicEvent"),
            Level::Usage { .. } => message("UsageEvent"),
        }
    }

    fn start(self) -> u64 {
        match self {
            Level::Basic { day } => u64::from(day) * DAY,
            Level::Usage { hour, .. } => u64::from(hour) * HOUR,
        }
    }
}

/// What sent a batch: names of the lists `App`, `Release`, `Os` and `Arch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sender {
    pub app: &'static str,
    pub version: [u32; 3],
    pub release: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
}

/// One upload.
#[derive(Debug, Clone, PartialEq)]
pub struct Batch {
    /// Random and used once. The same id twice is the same batch.
    pub id: [u8; 16],
    pub level: Level,
    pub sender: Sender,
    /// Batches given up since the last one, and the events in them.
    pub lost_batches: u32,
    pub lost_events: u32,
    pub events: Vec<Event>,
    /// Events a newer axe added, left out of `events`.
    pub not_known: u32,
}

/// Why a batch cannot be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadBatch {
    TooLarge,
    /// A dictionary this build does not have yet, by its id.
    NoDictionary(u32),
    /// Not zstd, or not protobuf.
    Corrupt,
    /// It breaks a rule of the event list.
    Invalid(&'static str),
}

impl std::fmt::Display for BadBatch {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            BadBatch::TooLarge => write!(f, "the batch is too large"),
            BadBatch::NoDictionary(id) => write!(f, "no dictionary {id} in this version"),
            BadBatch::Corrupt => write!(f, "not a batch"),
            BadBatch::Invalid(why) => write!(f, "not a valid batch: {why}"),
        }
    }
}

impl std::error::Error for BadBatch {}

impl Event {
    /// The event `name` of `level` with the values `line` has for its fields,
    /// or `None` when that level has no such event. Fields of the line that
    /// are not on the list are left out, and so is a value of the wrong kind.
    pub fn from_log(
        level: Level,
        name: &str,
        at: u64,
        session: Option<u64>,
        line: &Map<String, Json>,
    ) -> Option<Event> {
        let field = event_field(level.event_message(), name)?;
        let Type::Message(kind) = field.kind else {
            return None;
        };
        let fields = message(kind).fields.iter().filter_map(|f| {
            let v = line.get(f.name)?;
            let v = match f.kind {
                Type::Count => Value::Count(v.as_u64().filter(|n| *n > 0)?),
                Type::Number => Value::Number(rounded(v.as_f64()?)).filled()?,
                Type::Flag => Value::Flag(v.as_bool().filter(|b| *b)?),
                Type::Name(list) => Value::Name(list.listed(v.as_str()?)?),
                Type::Bytes | Type::Fixed | Type::Message(_) => return None,
            };
            Some((f.name, v))
        });
        Some(Event {
            at,
            session,
            name: field.name,
            fields: fields.collect(),
        })
    }

    pub fn get(&self, field: &str) -> Option<Value> {
        let found = self.fields.iter().find(|(f, _)| *f == field);
        found.map(|(_, v)| *v)
    }
}

impl Value {
    fn filled(self) -> Option<Value> {
        (self != Value::Number(0.0)).then_some(self)
    }
}

/// The field of an event message that holds the event `name`.
fn event_field(m: &'static Message, name: &str) -> Option<&'static Field> {
    m.field(name).filter(|f| matches!(f.kind, Type::Message(_)))
}

/// `name` in the list a field of `Basic` has, for a [`Sender`].
fn name_number(m: &Message, field: &str, name: &str) -> u64 {
    match m.field(field).map(|f| f.kind) {
        Some(Type::Name(list)) => list.number(name).into(),
        _ => 0,
    }
}

fn number_of(m: &Message, field: &str) -> u32 {
    m.field(field).expect("a field of events.proto").number
}

/// The bytes to upload.
pub fn write(b: &Batch) -> Result<Vec<u8>, BadBatch> {
    let plain = plain(b)?;
    let (_, dictionary) = DICTIONARIES[WRITE_WITH];
    let out = zstd::bulk::Compressor::with_dictionary(9, dictionary)
        .and_then(|mut z| z.compress(&plain))
        .map_err(|_| BadBatch::Corrupt)?;
    if out.len() > MAX_BYTES {
        return Err(BadBatch::TooLarge);
    }
    Ok(out)
}

/// The protobuf message, before compression.
pub fn plain(b: &Batch) -> Result<Vec<u8>, BadBatch> {
    if b.events.len() > MAX_EVENTS {
        return Err(BadBatch::TooLarge);
    }
    let (top, kind) = match b.level {
        Level::Basic { .. } => ("basic", message("Basic")),
        Level::Usage { .. } => ("usage", message("Usage")),
    };
    let mut body = Vec::new();
    put_bytes(&mut body, number_of(kind, "batch_id"), &b.id);
    if let Level::Usage { install_id, .. } = &b.level {
        put_bytes(&mut body, number_of(kind, "install_id"), install_id);
    }
    let s = &b.sender;
    for (field, name) in [
        ("app", s.app),
        ("release", s.release),
        ("os", s.os),
        ("arch", s.arch),
    ] {
        put_number(
            &mut body,
            number_of(kind, field),
            name_number(kind, field, name),
        );
    }
    let (start, when) = match b.level {
        Level::Basic { day } => ("day", day),
        Level::Usage { hour, .. } => ("hour", hour),
    };
    for (field, n) in [
        ("major", s.version[0]),
        ("minor", s.version[1]),
        ("patch", s.version[2]),
        (start, when),
        ("lost_batches", b.lost_batches),
        ("lost_events", b.lost_events),
    ] {
        put_number(&mut body, number_of(kind, field), n.into());
    }
    let mut sessions: Vec<u64> = Vec::new();
    let mut events = Vec::new();
    let mut event = Vec::new();
    for e in &b.events {
        event.clear();
        let holder = b.level.event_message();
        if matches!(b.level, Level::Usage { .. }) {
            let minutes = e.at.saturating_sub(b.level.start()) / 60;
            put_number(&mut event, number_of(holder, "minutes"), minutes);
            let session = e.session.unwrap_or(0);
            let i = sessions
                .iter()
                .position(|s| *s == session)
                .unwrap_or_else(|| {
                    sessions.push(session);
                    sessions.len() - 1
                });
            put_number(&mut event, number_of(holder, "session"), i as u64);
        }
        let field = event_field(holder, e.name).ok_or(BadBatch::Invalid("no such event"))?;
        put_bytes(&mut event, field.number, &fields_of(field, &e.fields)?);
        put_bytes(&mut events, number_of(kind, "events"), &event);
    }
    if !sessions.is_empty() {
        let packed: Vec<u8> = sessions.iter().flat_map(|s| s.to_le_bytes()).collect();
        put_bytes(&mut body, number_of(kind, "sessions"), &packed);
    }
    body.extend(events);
    let mut out = Vec::with_capacity(body.len() + 8);
    put_bytes(&mut out, number_of(message("Batch"), top), &body);
    if out.len() > MAX_PLAIN_BYTES {
        return Err(BadBatch::TooLarge);
    }
    Ok(out)
}

/// The fields of one event, each checked against the list.
fn fields_of(event: &Field, fields: &[(&'static str, Value)]) -> Result<Vec<u8>, BadBatch> {
    const WRONG: BadBatch = BadBatch::Invalid("a value of the wrong kind");
    let Type::Message(kind) = event.kind else {
        return Err(WRONG);
    };
    let kind = message(kind);
    let mut out = Vec::new();
    for (name, v) in fields {
        let f = kind.field(name).ok_or(BadBatch::Invalid("no such field"))?;
        match (f.kind, *v) {
            (Type::Count, Value::Count(n)) => put_number(&mut out, f.number, n),
            (Type::Number, Value::Number(n)) if n.is_finite() && n >= 0.0 => {
                put_float(&mut out, f.number, rounded(n.into()))
            }
            (Type::Flag, Value::Flag(b)) => put_number(&mut out, f.number, b.into()),
            (Type::Name(list), Value::Name(n)) => {
                put_number(&mut out, f.number, list.number(n).into())
            }
            (Type::Name(_), Value::NewName(n)) => put_number(&mut out, f.number, n.into()),
            _ => return Err(WRONG),
        }
    }
    Ok(out)
}

/// Reads and checks an upload.
pub fn read(bytes: &[u8]) -> Result<Batch, BadBatch> {
    if bytes.len() > MAX_BYTES {
        return Err(BadBatch::TooLarge);
    }
    let dictionary: &[u8] = match zstd::zstd_safe::get_dict_id_from_frame(bytes) {
        None => &[],
        Some(id) => DICTIONARIES
            .iter()
            .find(|(have, _)| *have == id.get())
            .map(|(_, d)| *d)
            .ok_or(BadBatch::NoDictionary(id.get()))?,
    };
    // The size a frame claims is refused before anything is unpacked, and
    // what it unpacks to never grows past the limit.
    match zstd::zstd_safe::get_frame_content_size(bytes) {
        Ok(Some(n)) if n > MAX_PLAIN_BYTES as u64 => return Err(BadBatch::TooLarge),
        Err(_) => return Err(BadBatch::Corrupt),
        Ok(_) => {}
    }
    let plain = zstd::bulk::Decompressor::with_dictionary(dictionary)
        .and_then(|mut z| z.decompress(bytes, MAX_PLAIN_BYTES))
        .map_err(|_| BadBatch::Corrupt)?;
    read_plain(&plain)
}

/// The named fields of a message, unknown numbers left out.
fn known<'a>(
    kind: &'static Message,
    bytes: &'a [u8],
) -> impl Iterator<Item = Result<(&'static Field, Raw<'a>), BadBatch>> {
    Fields(bytes).filter_map(move |f| match f {
        None => Some(Err(BadBatch::Corrupt)),
        Some((n, raw)) => kind.numbered(n).map(|f| Ok((f, raw))),
    })
}

/// [`read`] without the compression.
pub fn read_plain(bytes: &[u8]) -> Result<Batch, BadBatch> {
    let mut found = None;
    for f in known(message("Batch"), bytes) {
        if let (f, Raw::Bytes(b)) = f? {
            if found.replace((f.name, b)).is_some() {
                return Err(BadBatch::Invalid("two levels"));
            }
        }
    }
    let (level, body) = found.ok_or(BadBatch::Invalid("no level"))?;
    let basic = level == "basic";
    let kind = message(if basic { "Basic" } else { "Usage" });
    let id = |raw| match raw {
        Raw::Bytes(b) => <[u8; 16]>::try_from(b).map_err(|_| BadBatch::Invalid("an id's length")),
        _ => Err(BadBatch::Corrupt),
    };
    let (mut batch_id, mut install_id) = (None, None);
    let mut sender = Sender {
        app: "other",
        version: [0; 3],
        release: "other",
        os: "other",
        arch: "other",
    };
    let (mut start, mut lost_batches, mut lost_events) = (0, 0, 0);
    let mut sessions = Vec::new();
    let mut events = Vec::new();
    for f in known(kind, body) {
        let (f, raw) = f?;
        let number = || match raw {
            Raw::Number(n) => u32::try_from(n).map_err(|_| BadBatch::Invalid("a number's size")),
            _ => Err(BadBatch::Corrupt),
        };
        let name = || match f.kind {
            Type::Name(list) => Ok(list.name(number()?).unwrap_or("other")),
            _ => Err(BadBatch::Corrupt),
        };
        match f.name {
            "batch_id" => batch_id = Some(id(raw)?),
            "install_id" => install_id = Some(id(raw)?),
            "app" => sender.app = name()?,
            "release" => sender.release = name()?,
            "os" => sender.os = name()?,
            "arch" => sender.arch = name()?,
            "major" => sender.version[0] = number()?,
            "minor" => sender.version[1] = number()?,
            "patch" => sender.version[2] = number()?,
            "day" | "hour" => start = number()?,
            "lost_batches" => lost_batches = number()?,
            "lost_events" => lost_events = number()?,
            "sessions" => match raw {
                Raw::Fixed(s) => sessions.push(s),
                Raw::Bytes(b) if b.len() % 8 == 0 => {
                    sessions.extend(b.as_chunks().0.iter().map(|c| u64::from_le_bytes(*c)))
                }
                _ => return Err(BadBatch::Corrupt),
            },
            "events" => match raw {
                Raw::Bytes(b) if events.len() < MAX_EVENTS => events.push(b),
                Raw::Bytes(_) => return Err(BadBatch::TooLarge),
                _ => return Err(BadBatch::Corrupt),
            },
            _ => {}
        }
    }
    let level = match (basic, install_id) {
        (true, _) => Level::Basic { day: start },
        (false, Some(install_id)) => Level::Usage {
            install_id,
            hour: start,
        },
        (false, None) => return Err(BadBatch::Invalid("no install id")),
    };
    let mut batch = Batch {
        id: batch_id.ok_or(BadBatch::Invalid("no batch id"))?,
        level,
        sender,
        lost_batches,
        lost_events,
        events: Vec::with_capacity(events.len()),
        not_known: 0,
    };
    for e in events {
        match read_event(level, &sessions, e)? {
            Some(e) => batch.events.push(e),
            None => batch.not_known += 1,
        }
    }
    Ok(batch)
}

/// `None`: an event this version does not know.
fn read_event(level: Level, sessions: &[u64], bytes: &[u8]) -> Result<Option<Event>, BadBatch> {
    let (mut minutes, mut session, mut found) = (0, 0, None);
    for f in known(level.event_message(), bytes) {
        match f? {
            (f, Raw::Number(n)) if f.name == "minutes" => minutes = n,
            (f, Raw::Number(n)) if f.name == "session" => session = n,
            (f, Raw::Bytes(b)) => found = Some((f, b)),
            _ => return Err(BadBatch::Corrupt),
        }
    }
    let usage = matches!(level, Level::Usage { .. });
    // A batch waits a week at most, so nothing in it is further from its start.
    if minutes > 14 * DAY / 60 {
        return Err(BadBatch::Invalid("a time"));
    }
    let session = match usage {
        true => Some(
            *usize::try_from(session)
                .ok()
                .and_then(|i| sessions.get(i))
                .ok_or(BadBatch::Invalid("no such session"))?,
        ),
        false => None,
    };
    let Some((event, body)) = found else {
        return Ok(None);
    };
    let Type::Message(kind) = event.kind else {
        return Err(BadBatch::Corrupt);
    };
    let mut fields = Vec::new();
    for f in known(message(kind), body) {
        let (f, raw) = f?;
        let v = match (f.kind, raw) {
            (Type::Count, Raw::Number(n)) => Value::Count(n),
            (Type::Number, Raw::Float(n)) if n.is_finite() && n >= 0.0 => Value::Number(n),
            (Type::Number, Raw::Float(_)) => return Err(BadBatch::Invalid("a number")),
            (Type::Flag, Raw::Number(n)) => Value::Flag(n != 0),
            (Type::Name(list), Raw::Number(n)) => {
                let n = u32::try_from(n).map_err(|_| BadBatch::Invalid("a name"))?;
                list.name(n).map_or(Value::NewName(n), Value::Name)
            }
            _ => return Err(BadBatch::Corrupt),
        };
        fields.push((f.name, v));
    }
    Ok(Some(Event {
        at: level.start() + minutes * 60,
        session,
        name: event.name,
        fields,
    }))
}

impl Batch {
    /// The whole batch as JSON, to look at.
    pub fn json(&self) -> Json {
        let hex = |b: &[u8]| b.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let s = &self.sender;
        let mut out = json!({
            "batch_id": hex(&self.id),
            "app": s.app,
            "version": s.version.map(|n| n.to_string()).join("."),
            "release": s.release,
            "os": s.os,
            "arch": s.arch,
            "lost_batches": self.lost_batches,
            "lost_events": self.lost_events,
        });
        match &self.level {
            Level::Basic { day } => {
                out["level"] = json!("basic");
                out["day"] = json!(day);
            }
            Level::Usage { install_id, hour } => {
                out["level"] = json!("usage");
                out["install_id"] = json!(hex(install_id));
                out["hour"] = json!(hour);
            }
        }
        let events = self.events.iter().map(|e| {
            let mut m = Map::new();
            m.insert("event".into(), json!(e.name));
            if let Some(s) = e.session {
                m.insert("at".into(), json!(e.at));
                m.insert("session".into(), json!(format!("{s:016x}")));
            }
            m.extend(e.fields.iter().map(|(f, v)| (f.to_string(), v.json())));
            Json::Object(m)
        });
        out["events"] = events.collect();
        out
    }
}

/// The answer that a batch is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Reply {
    pub batch_id: [u8; 16],
    /// The newest version, to a version check.
    pub latest: Option<[u32; 3]>,
}

const LATEST: [&str; 3] = ["latest_major", "latest_minor", "latest_patch"];

impl Reply {
    pub fn write(&self) -> Vec<u8> {
        let kind = message("Reply");
        let mut out = Vec::new();
        put_bytes(&mut out, number_of(kind, "batch_id"), &self.batch_id);
        for (field, n) in LATEST.iter().zip(self.latest.unwrap_or_default()) {
            put_number(&mut out, number_of(kind, field), n.into());
        }
        out
    }

    /// `None` when it is anything else, such as the page of a proxy.
    pub fn read(bytes: &[u8]) -> Option<Reply> {
        let (mut id, mut latest) = (None, [0; 3]);
        for f in known(message("Reply"), bytes) {
            match f.ok()? {
                (f, Raw::Bytes(b)) if f.name == "batch_id" => id = b.try_into().ok(),
                (f, Raw::Number(n)) => {
                    let i = LATEST.iter().position(|l| *l == f.name)?;
                    latest[i] = u32::try_from(n).ok()?;
                }
                _ => return None,
            }
        }
        Some(Reply {
            batch_id: id?,
            latest: (latest != [0; 3]).then_some(latest),
        })
    }
}

/// The dictionary's id in a trained one, as zstd reads it from the frame.
#[doc(hidden)]
pub fn with_dictionary_id(mut dictionary: Vec<u8>, id: u32) -> Vec<u8> {
    dictionary[4..8].copy_from_slice(&id.to_le_bytes());
    dictionary
}
