//! The owner's pins: the widgets and docs a phone or tablet shows above the
//! chats, in the owner's order, each in one of five sizes. One list per
//! server, the same on every device.
//!
//! A change names one pin and what happens to it, never the whole list, and
//! runs in one write transaction: two devices that change the list at the
//! same time both keep their change. An item is a ref ([`crate::refs`]) and
//! is not looked up: a pin of something that is gone stays until the owner
//! removes it.
use anyhow::{bail, Result};
use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ValueRef};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::refs;

/// The most pins the list holds.
pub const MAX: usize = 50;

/// How much room a pin takes on the 3-column tile grid:
/// 1x1 (`small`), 2x1, 2x2, 3x1 (`wide`), or 3x2 (`large`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "PinSize"))]
#[serde(rename_all = "lowercase")]
pub enum Size {
    #[default]
    Small,
    #[serde(rename = "2x1")]
    TwoByOne,
    #[serde(rename = "2x2")]
    TwoByTwo,
    Wide,
    Large,
}

impl Size {
    pub const ALL: [Size; 5] = [
        Size::Small,
        Size::TwoByOne,
        Size::TwoByTwo,
        Size::Wide,
        Size::Large,
    ];

    /// Accepted values for `axe pin add/set --size`: both canonical names and grid labels.
    pub const CLI_VALUES: [&'static str; 8] =
        ["small", "1x1", "2x1", "2x2", "wide", "3x1", "large", "3x2"];

    pub fn as_str(self) -> &'static str {
        match self {
            Size::Small => "small",
            Size::TwoByOne => "2x1",
            Size::TwoByTwo => "2x2",
            Size::Wide => "wide",
            Size::Large => "large",
        }
    }

    /// Grid label used in widget manifests (`tileSizes`) and glance `sizes`.
    pub fn grid_label(self) -> &'static str {
        match self {
            Size::Small => "1x1",
            Size::TwoByOne => "2x1",
            Size::TwoByTwo => "2x2",
            Size::Wide => "3x1",
            Size::Large => "3x2",
        }
    }

    /// Parses either a canonical pin size (`small`, `2x1`, `2x2`, `wide`, `large`)
    /// or a grid label (`1x1`, `2x1`, `2x2`, `3x1`, `3x2`).
    pub fn parse_cli(s: &str) -> Option<Size> {
        match s {
            "small" | "1x1" => Some(Size::Small),
            "2x1" => Some(Size::TwoByOne),
            "2x2" => Some(Size::TwoByTwo),
            "wide" | "3x1" => Some(Size::Wide),
            "large" | "3x2" => Some(Size::Large),
            _ => None,
        }
    }
}

impl FromSql for Size {
    fn column_result(v: ValueRef<'_>) -> FromSqlResult<Size> {
        let s = v.as_str()?;
        Size::ALL
            .into_iter()
            .find(|z| z.as_str() == s)
            .ok_or(FromSqlError::InvalidType)
    }
}

/// One pin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Pin {
    /// `widget:axe.<name>` (built in), `widget:<id>` (from the store) or
    /// `doc:<path>`.
    pub item: String,
    pub size: Size,
}

/// The whole list, in order: what every read and change answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PinList {
    pub pins: Vec<Pin>,
}

/// Where a change puts a pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// Before this pin.
    Before(String),
    Last,
}

/// A change the list as it is now does not allow: the item is pinned
/// already, the list is full, or the pin to go before is gone.
#[derive(Debug)]
pub struct Conflict(String);

impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Conflict {}

/// Creates the list with Pulse in it. Only when the table is new: an owner
/// who unpinned Pulse does not get it back.
pub(crate) fn migrate(tx: &Transaction) -> Result<()> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='pins')",
        [],
        |r| r.get(0),
    )?;
    if !exists {
        tx.execute_batch(
            "CREATE TABLE pins (
              item TEXT PRIMARY KEY, size TEXT NOT NULL, pos INTEGER NOT NULL
             );
             INSERT INTO pins (item, size, pos) VALUES ('widget:axe.pulse', 'wide', 0);",
        )?;
    }
    Ok(())
}

/// The item as the list stores it, so that one thing has one spelling.
pub fn item(s: &str) -> Result<String> {
    let s = s.trim();
    let builtin = s
        .split_once(':')
        .filter(|(kind, id)| kind.eq_ignore_ascii_case("widget") && id.len() <= 64)
        .and_then(|(_, id)| Some((id, id.strip_prefix("axe.")?)));
    if let Some((id, name)) = builtin {
        if refs::widget_id(name).is_some() {
            return Ok(format!("widget:{id}"));
        }
    } else if let Ok(r) = refs::parse(s) {
        if matches!(r.kind.as_str(), "widget" | "doc") {
            return Ok(r.to_string());
        }
    }
    bail!("invalid pin {s:?}: want widget:ID or doc:PATH")
}

pub fn list(conn: &Connection) -> Result<PinList> {
    let pins = conn
        .prepare("SELECT item, size FROM pins ORDER BY pos")?
        .query_map([], |r| {
            Ok(Pin {
                item: r.get(0)?,
                size: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(PinList { pins })
}

/// Pins `item`, which is not pinned yet.
pub fn add(conn: &mut Connection, item: &str, size: Size, place: &Place) -> Result<PinList> {
    let item = self::item(item)?;
    change(conn, |pins| {
        if pins.iter().any(|p| p.item == item) {
            bail!(Conflict(format!("{item} is already pinned")));
        }
        if pins.len() >= MAX {
            bail!(Conflict(format!("the list is full: at most {MAX} pins")));
        }
        insert(pins, Pin { item, size }, place)
    })
}

/// Changes a pin's size, its place, or both.
pub fn set(
    conn: &mut Connection,
    item: &str,
    size: Option<Size>,
    place: Option<&Place>,
) -> Result<PinList> {
    let item = self::item(item)?;
    change(conn, |pins| {
        let at = position(pins, &item)?;
        if let Some(size) = size {
            pins[at].size = size;
        }
        match place {
            Some(Place::Before(b)) if self::item(b)? == item => Ok(()),
            Some(place) => {
                let pin = pins.remove(at);
                insert(pins, pin, place)
            }
            None => Ok(()),
        }
    })
}

/// Unpins `item`.
pub fn remove(conn: &mut Connection, item: &str) -> Result<PinList> {
    let item = self::item(item)?;
    change(conn, |pins| {
        let at = position(pins, &item)?;
        pins.remove(at);
        Ok(())
    })
}

fn position(pins: &[Pin], item: &str) -> Result<usize> {
    match pins.iter().position(|p| p.item == item) {
        Some(at) => Ok(at),
        None => bail!("pin {item} not found"),
    }
}

fn insert(pins: &mut Vec<Pin>, pin: Pin, place: &Place) -> Result<()> {
    let at = match place {
        Place::Last => pins.len(),
        Place::Before(b) => {
            let b = item(b)?;
            match pins.iter().position(|p| p.item == b) {
                Some(at) => at,
                None => bail!(Conflict(format!(
                    "{b} is not pinned, so nothing goes before it"
                ))),
            }
        }
    };
    pins.insert(at, pin);
    Ok(())
}

/// Applies `f` to the list as it is now and stores the result.
fn change(conn: &mut Connection, f: impl FnOnce(&mut Vec<Pin>) -> Result<()>) -> Result<PinList> {
    // The write lock comes before the read, or a change made between the two
    // would be lost.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut list = list(&tx)?;
    f(&mut list.pins)?;
    tx.execute("DELETE FROM pins", [])?;
    for (pos, p) in list.pins.iter().enumerate() {
        tx.execute(
            "INSERT INTO pins (item, size, pos) VALUES (?1, ?2, ?3)",
            params![p.item, p.size.as_str(), pos as i64],
        )?;
    }
    tx.commit()?;
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_item_has_one_spelling() {
        for (given, want) in [
            ("widget:axe.pulse", "widget:axe.pulse"),
            ("widget:sales", "widget:sales"),
            ("Widget:sales", "widget:sales"),
            ("Widget:axe.pulse", "widget:axe.pulse"),
            ("doc:/notes/plan.md", "doc:notes/plan.md"),
            ("doc:notes/plan.md#goals", "doc:notes/plan.md"),
        ] {
            assert_eq!(item(given).unwrap(), want);
        }
        let long = format!("widget:axe.{}", "a".repeat(61));
        for bad in [
            "",
            "pulse",
            "widget:",
            "widget:axe.",
            "widget:axe.Pulse",
            "widget:Sales",
            "widget:a b",
            "doc:",
            "doc:../x",
            "doc:a b",
            "task:12",
            "chat:3",
            &long,
        ] {
            assert!(item(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn size_ordering_and_cli_parsing() {
        assert_eq!(
            Size::ALL.map(Size::as_str),
            ["small", "2x1", "2x2", "wide", "large"]
        );
        assert_eq!(
            Size::ALL.map(Size::grid_label),
            ["1x1", "2x1", "2x2", "3x1", "3x2"]
        );
        for (input, want) in [
            ("small", Some(Size::Small)),
            ("1x1", Some(Size::Small)),
            ("2x1", Some(Size::TwoByOne)),
            ("2x2", Some(Size::TwoByTwo)),
            ("wide", Some(Size::Wide)),
            ("3x1", Some(Size::Wide)),
            ("large", Some(Size::Large)),
            ("3x2", Some(Size::Large)),
            ("4x1", None),
            ("huge", None),
        ] {
            assert_eq!(Size::parse_cli(input), want, "{input:?}");
        }
    }
}
