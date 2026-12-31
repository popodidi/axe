//! JSON, as far as the server and its clients use it for chats: whole
//! numbers only. The crate depends on no other, so it has its own.
use std::collections::BTreeMap;
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Json {
    #[default]
    Null,
    Bool(bool),
    Num(i64),
    Str(String),
    List(Vec<Json>),
    Map(BTreeMap<String, Json>),
}

static NULL: Json = Json::Null;

/// `{"a": 1}`: `map([("a", 1.into())])`.
pub fn map<const N: usize>(fields: [(&str, Json); N]) -> Json {
    Json::Map(fields.map(|(k, v)| (k.to_string(), v)).into())
}

pub fn list<T: Into<Json>>(all: impl IntoIterator<Item = T>) -> Json {
    Json::List(all.into_iter().map(Into::into).collect())
}

impl From<bool> for Json {
    fn from(v: bool) -> Json {
        Json::Bool(v)
    }
}
impl From<i64> for Json {
    fn from(v: i64) -> Json {
        Json::Num(v)
    }
}
impl From<usize> for Json {
    fn from(v: usize) -> Json {
        Json::Num(v as i64)
    }
}
impl From<&str> for Json {
    fn from(v: &str) -> Json {
        Json::Str(v.into())
    }
}
impl From<String> for Json {
    fn from(v: String) -> Json {
        Json::Str(v)
    }
}
impl<T: Into<Json>> From<Option<T>> for Json {
    fn from(v: Option<T>) -> Json {
        v.map_or(Json::Null, Into::into)
    }
}

impl std::ops::Index<&str> for Json {
    type Output = Json;
    /// What is not there is null.
    fn index(&self, key: &str) -> &Json {
        match self {
            Json::Map(m) => m.get(key).unwrap_or(&NULL),
            _ => &NULL,
        }
    }
}

impl Json {
    /// Sets a field of a map.
    pub fn put(&mut self, key: &str, v: impl Into<Json>) {
        match self {
            Json::Map(m) => _ = m.insert(key.into(), v.into()),
            _ => panic!("{key} of what is no map"),
        }
    }

    pub fn with(mut self, key: &str, v: impl Into<Json>) -> Json {
        self.put(key, v);
        self
    }

    pub fn without(mut self, key: &str) -> Json {
        if let Json::Map(m) = &mut self {
            m.remove(key);
        }
        self
    }

    pub fn num(&self) -> Option<i64> {
        match self {
            Json::Num(n) => Some(*n),
            _ => None,
        }
    }

    pub fn str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn list(&self) -> &[Json] {
        match self {
            Json::List(l) => l,
            _ => &[],
        }
    }

    pub fn is_null(&self) -> bool {
        *self == Json::Null
    }

    pub fn parse(text: &str) -> Result<Json, String> {
        let mut p = Parser {
            text: text.as_bytes(),
            at: 0,
        };
        let v = p.value()?;
        p.space();
        match p.at == text.len() {
            true => Ok(v),
            false => p.fail("more after the end"),
        }
    }
}

impl fmt::Display for Json {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Json::Null => f.write_str("null"),
            Json::Bool(b) => write!(f, "{b}"),
            Json::Num(n) => write!(f, "{n}"),
            Json::Str(s) => quoted(f, s),
            Json::List(l) => {
                f.write_str("[")?;
                for (i, v) in l.iter().enumerate() {
                    f.write_str(if i > 0 { "," } else { "" })?;
                    write!(f, "{v}")?;
                }
                f.write_str("]")
            }
            Json::Map(m) => {
                f.write_str("{")?;
                for (i, (k, v)) in m.iter().enumerate() {
                    f.write_str(if i > 0 { "," } else { "" })?;
                    quoted(f, k)?;
                    write!(f, ":{v}")?;
                }
                f.write_str("}")
            }
        }
    }
}

fn quoted(f: &mut fmt::Formatter<'_>, s: &str) -> fmt::Result {
    f.write_str("\"")?;
    for c in s.chars() {
        match c {
            '"' | '\\' => write!(f, "\\{c}")?,
            c if c < ' ' => write!(f, "\\u{:04x}", c as u32)?,
            c => write!(f, "{c}")?,
        }
    }
    f.write_str("\"")
}

struct Parser<'a> {
    text: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn fail<T>(&self, why: &str) -> Result<T, String> {
        Err(format!("not the JSON expected, at {}: {why}", self.at))
    }

    fn space(&mut self) {
        while self
            .text
            .get(self.at)
            .is_some_and(|c| c.is_ascii_whitespace())
        {
            self.at += 1;
        }
    }

    fn eat(&mut self, word: &str) -> bool {
        let there = self.text[self.at..].starts_with(word.as_bytes());
        self.at += if there { word.len() } else { 0 };
        there
    }

    /// What stands between `end` and commas.
    fn items(
        &mut self,
        end: &str,
        mut one: impl FnMut(&mut Self) -> Result<(), String>,
    ) -> Result<(), String> {
        self.space();
        if self.eat(end) {
            return Ok(());
        }
        loop {
            one(self)?;
            self.space();
            if self.eat(end) {
                return Ok(());
            }
            if !self.eat(",") {
                return self.fail("no comma");
            }
        }
    }

    fn value(&mut self) -> Result<Json, String> {
        self.space();
        for (word, v) in [
            ("null", Json::Null),
            ("true", Json::Bool(true)),
            ("false", Json::Bool(false)),
        ] {
            if self.eat(word) {
                return Ok(v);
            }
        }
        if self.eat("[") {
            let mut all = vec![];
            self.items("]", |p| {
                all.push(p.value()?);
                Ok(())
            })?;
            return Ok(Json::List(all));
        }
        if self.eat("{") {
            let mut all = BTreeMap::new();
            self.items("}", |p| {
                p.space();
                let key = p.string()?;
                p.space();
                if !p.eat(":") {
                    return p.fail("no colon");
                }
                all.insert(key, p.value()?);
                Ok(())
            })?;
            return Ok(Json::Map(all));
        }
        if self.text.get(self.at) == Some(&b'"') {
            return self.string().map(Json::Str);
        }
        let start = self.at;
        while self
            .text
            .get(self.at)
            .is_some_and(|c| c.is_ascii_digit() || b"-+.eE".contains(c))
        {
            self.at += 1;
        }
        let word = std::str::from_utf8(&self.text[start..self.at]).unwrap();
        match word.parse() {
            Ok(n) => Ok(Json::Num(n)),
            Err(_) => self.fail("no value, or no whole number"),
        }
    }

    fn code(&mut self) -> Result<u32, String> {
        let hex = self.text.get(self.at..self.at + 4);
        let hex = hex.and_then(|h| std::str::from_utf8(h).ok());
        self.at += 4;
        match hex.and_then(|h| u32::from_str_radix(h, 16).ok()) {
            Some(c) => Ok(c),
            None => self.fail("no character code"),
        }
    }

    fn string(&mut self) -> Result<String, String> {
        if !self.eat("\"") {
            return self.fail("no string");
        }
        let mut out = vec![];
        loop {
            let Some(c) = self.text.get(self.at).copied() else {
                return self.fail("a string without an end");
            };
            self.at += 1;
            match c {
                b'"' => return String::from_utf8(out).map_err(|e| e.to_string()),
                b'\\' => {
                    let Some(c) = self.text.get(self.at).copied() else {
                        return self.fail("a string without an end");
                    };
                    self.at += 1;
                    let c = match c {
                        b'n' => '\n',
                        b't' => '\t',
                        b'r' => '\r',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'u' => {
                            let mut c = self.code()?;
                            if (0xd800..0xdc00).contains(&c) && self.eat("\\u") {
                                c = 0x10000 + ((c - 0xd800) << 10) + (self.code()? & 0x3ff);
                            }
                            char::from_u32(c).unwrap_or('\u{fffd}')
                        }
                        c => c as char,
                    };
                    out.extend(c.encode_utf8(&mut [0; 4]).as_bytes());
                }
                c => out.push(c),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_written_reads_the_same() {
        let v = map([
            ("a", list([1i64, -2])),
            ("b", "é \"x\"\\\n\u{1}".into()),
            ("c", Json::Null),
            ("d", map([("e", true.into())])),
            ("f", Json::List(vec![])),
        ]);
        assert_eq!(Json::parse(&v.to_string()), Ok(v));
        let v = Json::parse(r#" { "a" : "\u00e9\ud83d\ude00\t" , "b":[ ] } "#).unwrap();
        assert_eq!(v["a"].str(), Some("é😀\t"));
        for bad in ["", "{", "[1,]", "1.5", "nul", "\"a", "{\"a\"}", "1 2"] {
            assert!(Json::parse(bad).is_err(), "{bad}");
        }
    }
}
