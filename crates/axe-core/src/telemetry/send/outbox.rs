//! What waits to be sent, on disk: `<dir>/send/<process>/`, one file for each
//! batch, named `<made at>.<place>-<kind>-<events>-<batch id>.batch`. A file is
//! there whole or not at all, and goes only once its batch is stored elsewhere.
//!
//! The place in the queue says which came first: the time cannot, with two
//! batches in one second or a clock that was set back.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use super::super::store::{DAY, KEEP};

/// The most all waiting batches of a process may take.
pub const MAX_BYTES: u64 = 10_000_000;
/// The most of that for the batches of others.
pub const MAX_RELAYED: u64 = MAX_BYTES / 10 * 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Basic,
    /// This process's own.
    Usage,
    /// Usage of an Axe (macOS) or a node that sends through this server.
    Relayed,
}

impl Kind {
    const ALL: [(Kind, &'static str); 3] = [
        (Kind::Basic, "basic"),
        (Kind::Usage, "usage"),
        (Kind::Relayed, "relayed"),
    ];

    fn name(self) -> &'static str {
        Kind::ALL
            .iter()
            .find(|(k, _)| *k == self)
            .expect("in ALL")
            .1
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Waiting {
    pub made: u64,
    /// Higher than that of every batch that waited when it was added.
    place: u64,
    pub kind: Kind,
    pub events: u32,
    pub id: [u8; 16],
    pub bytes: u64,
    path: PathBuf,
}

impl Waiting {
    fn of(path: PathBuf) -> Option<Waiting> {
        let name = path.file_name()?.to_str()?.strip_suffix(".batch")?;
        let [made, kind, events, id] = name.split('-').collect::<Vec<_>>()[..] else {
            return None;
        };
        // Without a place it is from before there were any.
        let (made, place) = made.split_once('.').unwrap_or((made, "0"));
        Some(Waiting {
            made: made.parse().ok()?,
            place: place.parse().ok()?,
            kind: Kind::ALL.iter().find(|(_, n)| *n == kind)?.0,
            events: events.parse().ok()?,
            id: unhex(id)?,
            bytes: std::fs::metadata(&path).ok()?.len(),
            path,
        })
    }

    pub fn read(&self) -> std::io::Result<Vec<u8>> {
        std::fs::read(&self.path)
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(text: &str) -> Option<[u8; 16]> {
    if text.len() != 32 || !text.is_ascii() {
        return None;
    }
    let mut out = [0; 16];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

#[derive(Debug, Clone)]
pub struct Outbox {
    pub dir: PathBuf,
}

/// Batches given up, and the events in them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Lost {
    pub batches: u32,
    pub events: u32,
}

impl Lost {
    pub fn add(&mut self, w: &Waiting) {
        self.batches = self.batches.saturating_add(1);
        self.events = self.events.saturating_add(w.events);
    }
}

impl Outbox {
    pub fn new(telemetry_dir: &Path, process: &str) -> Outbox {
        Outbox {
            dir: telemetry_dir.join("send").join(process),
        }
    }

    /// Writes `bytes` as `name`: whole, or not at all.
    pub fn write(&self, name: &str, bytes: &[u8]) -> Result<()> {
        use std::io::Write as _;
        use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.dir)
            .with_context(|| format!("create {}", self.dir.display()))?;
        // One of its own: the relay writes while the sender does.
        let tmp = self
            .dir
            .join(format!("{name}.{}.tmp", uuid::Uuid::new_v4()));
        let written = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            // On the disk before it has its name, or a power cut leaves half.
            .and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all()))
            .and_then(|()| std::fs::rename(&tmp, self.dir.join(name)));
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        Ok(written?)
    }

    /// Adds a batch. The same one again changes nothing.
    pub fn put(&self, made: u64, kind: Kind, events: usize, id: &[u8; 16], b: &[u8]) -> Result<()> {
        let waiting = self.waiting();
        if waiting.iter().any(|w| w.id == *id) {
            return Ok(());
        }
        let place = waiting.last().map_or(0, |w| w.place).saturating_add(1);
        let name = format!("{made}.{place}-{}-{events}-{}.batch", kind.name(), hex(id));
        self.write(&name, b)
    }

    /// Every batch, the one added first at the front.
    pub fn waiting(&self) -> Vec<Waiting> {
        let Ok(files) = std::fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut out: Vec<_> = files
            .flatten()
            .filter_map(|f| Waiting::of(f.path()))
            .collect();
        out.sort_by_key(|w| (w.place, w.made, w.id));
        out
    }

    /// Whether it is gone.
    pub fn remove(&self, w: &Waiting) -> bool {
        std::fs::remove_file(&w.path)
            .map_or_else(|e| e.kind() == std::io::ErrorKind::NotFound, |()| true)
    }

    /// Gives up what waited for more than seven days, then the oldest until
    /// the rest fits.
    pub fn trim(&self, now: u64, max_bytes: u64) -> Lost {
        let mut lost = Lost::default();
        let mut all = self.waiting();
        let mut total: u64 = all.iter().map(|w| w.bytes).sum();
        all.retain(|w| {
            // Made in the future: the clock was set back since.
            let old = w.made + KEEP <= now || w.made > now + DAY;
            if (old || total > max_bytes) && self.remove(w) {
                total -= w.bytes;
                lost.add(w);
                return false;
            }
            true
        });
        lost
    }

    /// Deletes the batches of these kinds: the user turned them off.
    pub fn clear(&self, kinds: &[Kind]) {
        for w in self.waiting() {
            if kinds.contains(&w.kind) {
                self.remove(&w);
            }
        }
    }

    /// What a killed process left half written.
    pub fn sweep(&self) {
        for f in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if f.path().extension().is_some_and(|e| e == "tmp") {
                let _ = std::fs::remove_file(f.path());
            }
        }
    }
}
