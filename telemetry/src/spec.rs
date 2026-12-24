//! `events.proto` and `names.proto` as tables, from `events.json`: the same
//! list, which `crates/axe/tests/telemetry_spec.rs` keeps equal to them.
use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::Value as Json;

/// A list of names: an enum of `names.proto`.
pub struct Names {
    by_name: HashMap<&'static str, u32>,
    by_number: HashMap<u32, &'static str>,
}

/// The number of a name that is on no list, and that name.
const OTHER: (&str, u32) = ("other", 1);

impl Names {
    /// The listed name equal to `text`, else `other`; `None` for `none`.
    pub(crate) fn listed(&self, text: &str) -> Option<&'static str> {
        match self.by_name.get_key_value(text) {
            Some((name, _)) => Some(name),
            None if text == "none" => None,
            None => Some(OTHER.0),
        }
    }

    pub(crate) fn number(&self, name: &str) -> u32 {
        self.by_name.get(name).copied().unwrap_or(OTHER.1)
    }

    pub(crate) fn name(&self, number: u32) -> Option<&'static str> {
        self.by_number.get(&number).copied()
    }
}

/// What a field holds.
#[derive(Clone, Copy)]
pub enum Type {
    /// `uint32` and `uint64`.
    Count,
    /// `float`: a time, a share or a size, rounded.
    Number,
    Flag,
    Name(&'static Names),
    /// Only at the top of a batch, never in an event.
    Bytes,
    Fixed,
    Message(&'static str),
}

pub struct Field {
    pub name: &'static str,
    pub number: u32,
    pub kind: Type,
    pub repeated: bool,
}

pub struct Message {
    /// By their numbers.
    pub fields: Vec<Field>,
}

impl Message {
    pub fn field(&self, name: &str) -> Option<&Field> {
        self.fields.iter().find(|f| f.name == name)
    }

    pub(crate) fn numbered(&self, number: u32) -> Option<&Field> {
        // Nearly always in its place.
        match self.fields.get((number as usize).wrapping_sub(1)) {
            Some(f) if f.number == number => Some(f),
            _ => self.fields.iter().find(|f| f.number == number),
        }
    }
}

/// The message called `name`; it must be one of `events.proto`.
pub fn message(name: &str) -> &'static Message {
    static ALL: OnceLock<HashMap<&'static str, Message>> = OnceLock::new();
    ALL.get_or_init(load)
        .get(name)
        .expect("a message of events.proto")
}

fn leak(text: &str) -> &'static str {
    Box::leak(text.to_string().into_boxed_str())
}

fn load() -> HashMap<&'static str, Message> {
    let all: Json = serde_json::from_str(include_str!("../events.json")).expect("events.json");
    let entries = |v: &Json| -> Vec<(String, Json)> {
        let map = v.as_object().expect("events.json: a map");
        map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    };
    let number = |v: &Json| v.as_u64().expect("events.json: a number") as u32;
    let names: HashMap<String, &'static Names> = entries(&all["names"])
        .into_iter()
        .map(|(list, items)| {
            let items: Vec<(&'static str, u32)> = entries(&items)
                .iter()
                .map(|(n, v)| (leak(n), number(v)))
                .collect();
            let names = Names {
                by_name: items.iter().copied().collect(),
                by_number: items.iter().map(|(n, v)| (*v, *n)).collect(),
            };
            (list, &*Box::leak(Box::new(names)))
        })
        .collect();
    let messages = entries(&all["messages"]);
    messages
        .iter()
        .map(|(name, fields)| {
            let mut fields: Vec<Field> = entries(fields)
                .iter()
                .map(|(field, d)| {
                    let kind = d["type"].as_str().expect("events.json: a type");
                    Field {
                        name: leak(field),
                        number: number(&d["number"]),
                        kind: match kind {
                            "uint32" | "uint64" => Type::Count,
                            "float" => Type::Number,
                            "bool" => Type::Flag,
                            "bytes" => Type::Bytes,
                            "fixed64" => Type::Fixed,
                            _ => match names.get(kind) {
                                Some(n) => Type::Name(n),
                                None => Type::Message(leak(kind)),
                            },
                        },
                        repeated: d["repeated"] == true,
                    }
                })
                .collect();
            fields.sort_by_key(|f| f.number);
            (leak(name), Message { fields })
        })
        .collect()
}
