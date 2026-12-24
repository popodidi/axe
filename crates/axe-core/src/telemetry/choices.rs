//! What the user was told and said about telemetry, and when to ask. One file
//! (`<dir>/choices.json`) for all of Axe on this machine that shares the
//! folder: Axe (macOS) reads and writes the same one
//! (`desktop/src/main/telemetry/choices.ts`, with the same rules).
use std::io::Write as _;
use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::send::allowed;
use super::store::DAY;
use crate::config::{Telemetry, TelemetryLevel};

/// What is said before Basic sends anything.
pub const NOTICE: &str = "Axe checks for new versions and sends anonymous crash reports.";
/// After a question that got neither yes nor no: once more, this much later.
const AGAIN: u64 = 7 * DAY;

/// The question in its two wordings (`wording` 1 and 2). Each install picks
/// one at random, and keeps it.
pub const WORDINGS: [(&str, &str); 2] = [
    (
        "Help make Axe better?",
        "Share which features you use and how fast they run.",
    ),
    (
        "Share how you use Axe?",
        "It shows us which features matter and which are slow.",
    ),
];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Choices {
    /// When the notice about Basic was shown (Unix seconds). Before that
    /// nothing is sent, and nothing from before it ever is.
    pub notice_at: Option<u64>,
    /// The notice only went to the log of a service: Axe (macOS) and the next
    /// command on a terminal still show it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub notice_logged: bool,
    /// `false`: the user turned Basic off, and Usage with it.
    pub basic: Option<bool>,
    pub basic_at: Option<u64>,
    /// The answer about Usage, and when it was given.
    pub usage: Option<bool>,
    pub usage_at: Option<u64>,
    /// Whether agents may send problem reports on their own.
    pub auto_reports: bool,
    /// Which of [`WORDINGS`] this install has, 1 or 2.
    pub wording: Option<u32>,
    /// When the question was shown: at most twice.
    pub asked: Vec<u64>,
    /// What a newer axe wrote, kept.
    #[serde(flatten)]
    pub(super) more: Map<String, Value>,
}

/// One of the switches of `axe telemetry set` and the Privacy page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Switch {
    Basic,
    Usage,
    Reports,
}

impl Choices {
    /// A file that is missing is no answer yet. One that cannot be read may
    /// have been a no: then nothing is sent, said or asked.
    pub fn read(dir: &Path) -> Choices {
        Choices::load(dir).unwrap_or(Choices {
            basic: Some(false),
            ..Choices::default()
        })
    }

    fn load(dir: &Path) -> Result<Choices> {
        let at = dir.join("choices.json");
        match std::fs::read(&at) {
            Ok(b) => serde_json::from_slice(&b).with_context(|| {
                format!("{} cannot be read. Delete it to choose again", at.display())
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Choices::default()),
            Err(e) => Err(e).with_context(|| format!("read {}", at.display())),
        }
    }

    /// Replaces the file in one step: a sender that reads half of it would
    /// take it for "nothing is allowed".
    fn write(&self, dir: &Path) -> Result<()> {
        let at = dir.join("choices.json");
        let write = || {
            private_dir(dir)?;
            let mut f = tempfile(dir)?;
            f.1.write_all(serde_json::to_string(self)?.as_bytes())?;
            f.1.sync_all()?;
            std::fs::rename(&f.0, &at)?;
            anyhow::Ok(())
        };
        write().with_context(|| format!("write {}", at.display()))
    }

    /// Reads, changes and writes the file while no other axe process does.
    pub fn change(dir: &Path, change: impl FnOnce(&mut Choices)) -> Result<Choices> {
        let _lock = Lock::take(dir)?;
        let mut c = Choices::load(dir)?;
        let before = c.clone();
        change(&mut c);
        if c != before {
            c.write(dir)?;
        }
        Ok(c)
    }

    pub fn set(&mut self, switch: Switch, on: bool, now: u64) {
        match switch {
            Switch::Basic => {
                if self.basic.unwrap_or(true) != on {
                    (self.basic, self.basic_at) = (Some(on), Some(now));
                }
                // Turning Basic off is a no to everything Axe sends by itself.
                if !on {
                    self.auto_reports = false;
                    if self.usage == Some(true) {
                        (self.usage, self.usage_at) = (Some(false), Some(now));
                    }
                }
            }
            Switch::Usage => {
                if self.usage != Some(on) {
                    (self.usage, self.usage_at) = (Some(on), Some(now));
                }
            }
            Switch::Reports => self.auto_reports = on,
        }
        // Who changes a switch has seen what it is about.
        self.noticed(now);
    }

    /// The user has seen the notice.
    pub fn noticed(&mut self, now: u64) {
        self.notice_at.get_or_insert(now);
        self.notice_logged = false;
    }

    /// Whether to ask about Usage now, and if so whether for the second time.
    /// Never after a yes or a no, and not a third time.
    pub fn question(&self, now: u64) -> Option<bool> {
        if self.usage.is_some() || self.basic == Some(false) {
            return None;
        }
        match self.asked[..] {
            [] => Some(false),
            [first] if now >= first.saturating_add(AGAIN) => Some(true),
            _ => None,
        }
    }
}

/// `choices.lock`: there while a process changes the file. Axe (macOS) takes
/// the same one.
struct Lock(std::path::PathBuf);

impl Lock {
    fn take(dir: &Path) -> Result<Lock> {
        private_dir(dir)?;
        let at = dir.join("choices.lock");
        let started = std::time::Instant::now();
        loop {
            let new = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&at);
            match new {
                Ok(_) => return Ok(Lock(at)),
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                    return Err(e).with_context(|| format!("write {}", at.display()))
                }
                Err(_) if started.elapsed().as_secs() >= 3 => {
                    anyhow::bail!("{} is in use by another axe process", at.display())
                }
                Err(_) => {}
            }
            let age = std::fs::metadata(&at)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok());
            // Whoever made it is gone.
            if age.is_some_and(|a| a.as_secs() > 10) {
                let _ = std::fs::remove_file(&at);
            } else {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Whether anything is to be said or asked at all: there is somewhere to send
/// to, and neither `DO_NOT_TRACK` nor the settings forbid it.
pub fn asks(cfg: &Telemetry) -> (bool, bool) {
    let max = allowed::most(cfg);
    let notice = allowed::possible(cfg).is_some() && max != TelemetryLevel::Off;
    (notice, notice && max == TelemetryLevel::Usage)
}

/// How the question went, for [`noted`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    /// Neither: a closed dialog, an empty line, nobody there.
    Closed,
}

impl Answer {
    fn name(self) -> &'static str {
        match self {
            Answer::Yes => "yes",
            Answer::No => "no",
            Answer::Closed => "closed",
        }
    }
}

/// Notes that the question is on the command line now. Returns its wording.
pub fn shown(dir: &Path, again: bool, now: u64) -> Result<u32> {
    let c = Choices::change(dir, |c| {
        c.noticed(now);
        c.wording = Some(match c.wording {
            Some(w @ 1..=2) => w,
            _ => 1 + u32::from(uuid::Uuid::new_v4().as_bytes()[0] & 1),
        });
        c.asked.push(now);
    })?;
    let wording = c.wording.unwrap_or(1);
    noted(dir, "shown", wording, again, now);
    Ok(wording)
}

/// Keeps the answer, and tells it once: a no too.
pub fn answered(dir: &Path, answer: Answer, wording: u32, again: bool, now: u64) -> Result<()> {
    if answer != Answer::Closed {
        Choices::change(dir, |c| c.set(Switch::Usage, answer == Answer::Yes, now))?;
    }
    noted(dir, answer.name(), wording, again, now);
    Ok(())
}

/// The questions that are not in a Basic upload yet. Whichever part of Axe
/// makes the next one takes the file (`send.rs`), so each is counted once.
pub const QUESTIONS: &str = "questions.jsonl";

fn noted(dir: &Path, change: &str, wording: u32, again: bool, now: u64) {
    let line = json!({
        "at": now, "event": "usage_question", "change": change,
        "place": "command_line", "wording": wording, "again": again,
    });
    let mut open = super::store::private();
    let file = open.append(true).create(true).open(dir.join(QUESTIONS));
    // Not counted is no reason to fail.
    let _ = file.and_then(|mut f| f.write_all(format!("{line}\n").as_bytes()));
}

pub(super) fn private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt as _;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

fn tempfile(dir: &Path) -> std::io::Result<(std::path::PathBuf, std::fs::File)> {
    let at = dir.join(format!("choices.{}.new", uuid::Uuid::new_v4().simple()));
    let file = super::store::private()
        .write(true)
        .create_new(true)
        .open(&at)?;
    Ok((at, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: u64 = 1_798_000_000;

    fn asked(at: &[u64]) -> Choices {
        Choices {
            asked: at.to_vec(),
            ..Choices::default()
        }
    }

    #[test]
    fn it_asks_twice_at_most_and_never_after_an_answer() {
        assert_eq!(asked(&[]).question(T), Some(false));
        // Closed: not a no, once more after 7 days.
        assert_eq!(asked(&[T]).question(T + AGAIN - 1), None);
        assert_eq!(asked(&[T]).question(T + AGAIN), Some(true));
        assert_eq!(asked(&[T, T + AGAIN]).question(T + 100 * AGAIN), None);
        for on in [true, false] {
            for before in [&[][..], &[T]] {
                let mut c = asked(before);
                c.set(Switch::Usage, on, T);
                assert_eq!(c.question(T + 9 * AGAIN), None);
            }
        }
        // Who turned Basic off wants nothing sent.
        let mut c = asked(&[]);
        c.set(Switch::Basic, false, T);
        assert_eq!(c.question(T), None);
    }

    #[test]
    fn closing_is_kept_apart_from_no() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let wording = shown(d, false, T).unwrap();
        answered(d, Answer::Closed, wording, false, T + 1).unwrap();
        let c = Choices::read(d);
        assert_eq!((c.usage, c.notice_at), (None, Some(T)));
        assert_eq!(c.question(T + AGAIN), Some(true));
        // The same wording again.
        assert_eq!(shown(d, true, T + AGAIN).unwrap(), wording);
        answered(d, Answer::No, wording, true, T + AGAIN + 1).unwrap();
        assert_eq!(Choices::read(d).usage, Some(false));
        let told = std::fs::read_to_string(d.join(QUESTIONS)).unwrap();
        let told: Vec<Value> = told
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let changes: Vec<_> = told.iter().map(|t| t["change"].as_str().unwrap()).collect();
        assert_eq!(changes, ["shown", "closed", "shown", "no"]);
        assert_eq!(told[3]["again"], true);
        assert_eq!(told[3]["wording"], wording);
    }

    #[test]
    fn both_wordings_are_picked() {
        let pick = || {
            let dir = tempfile::tempdir().unwrap();
            shown(dir.path(), false, T).unwrap()
        };
        let picked: std::collections::BTreeSet<u32> = (0..64).map(|_| pick()).collect();
        assert_eq!(picked, [1, 2].into());
    }

    #[test]
    fn turning_basic_off_turns_usage_off_too() {
        let mut c = Choices::default();
        c.set(Switch::Usage, true, T);
        c.set(Switch::Basic, false, T + 1);
        assert_eq!((c.usage, c.usage_at), (Some(false), Some(T + 1)));
        c.set(Switch::Basic, true, T + 2);
        assert_eq!((c.basic_at, c.usage), (Some(T + 2), Some(false)));
    }

    #[test]
    fn a_change_keeps_what_a_newer_axe_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("choices.json");
        std::fs::write(&at, r#"{"notice_at":5,"later":{"a":1}}"#).unwrap();
        Choices::change(dir.path(), |c| c.set(Switch::Reports, true, T)).unwrap();
        let v: Value = serde_json::from_slice(&std::fs::read(&at).unwrap()).unwrap();
        assert_eq!(v["later"]["a"], 1);
        assert_eq!(
            (&v["notice_at"], &v["auto_reports"]),
            (&json!(5), &json!(true))
        );
        // Only the file itself is left.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
