//! The files of the local log: `<process>-<slot>-<day>-<part>.jsonl`, one
//! JSON object per line, in one folder every axe process of the machine
//! shares.
//!
//! A process owns a *slot* by locking `<process>-<slot>.lock`; the kernel
//! frees it when the process ends in any way, so two processes never write
//! one file. The current hour's totals live in `<process>-<slot>.open`,
//! replaced whole every minute. A process that crashed leaves that file, and
//! the next one with its slot moves it into the log. A line cut short by a
//! crash or a full disk is skipped by readers and closed by the next write.
//!
//! Axe Desktop keeps the same files as `desktop` (`desktop/src/main/telemetry`)
//! and some `<process>-<slot>-<start>.recent` beside them: its single events
//! of the last hour, in order.
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use fs2::FileExt;
use serde_json::Value;

pub const DAY: u64 = 86_400;
/// How long a line is kept.
pub const KEEP: u64 = 7 * DAY;
/// The most every process's files together may take.
pub const MAX_BYTES: u64 = 50_000_000;
/// Left free below [`MAX_BYTES`] for what other processes write between two
/// checks.
const MARGIN: u64 = 4 << 20;
/// A file is closed at this size, so the oldest can go a part at a time.
const PART_BYTES: u64 = 4 << 20;
/// Processes of one kind that record at once; a further one does not.
const SLOTS: u32 = 8;
/// How long a line of a `.recent` file is kept.
pub const RECENT: u64 = 3600;

/// The kinds of process that record, the first part of a file name.
pub const PROCESSES: [&str; 4] = ["server", "node", "mono", "desktop"];

pub struct Store {
    dir: PathBuf,
    /// `<process>-<slot>`.
    slot: String,
    max_bytes: u64,
    /// Held while the process lives.
    _lock: File,
}

/// A log file by its name.
struct Entry {
    path: PathBuf,
    day: u64,
    part: u32,
    bytes: u64,
}

impl Store {
    /// Takes a free slot of `process` in `dir`. The flag: the process that
    /// had it before did not stop by itself, and its last hour is now in the
    /// log.
    pub fn open(dir: &Path, process: &str, now: u64, max_bytes: u64) -> Result<(Store, bool)> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .with_context(|| format!("create {}", dir.display()))?;
        for n in 1..=SLOTS {
            let slot = format!("{process}-{n}");
            let lock = private()
                .write(true)
                .create(true)
                .truncate(false)
                .open(dir.join(format!("{slot}.lock")))?;
            if lock.try_lock_exclusive().is_err() {
                continue;
            }
            let store = Store {
                dir: dir.to_path_buf(),
                slot,
                max_bytes,
                _lock: lock,
            };
            let crashed = store.recover(now);
            return Ok((store, crashed));
        }
        anyhow::bail!("{SLOTS} {process} processes record already")
    }

    /// Whether it is the first process of its kind here: the one that sends.
    pub fn first(&self) -> bool {
        self.slot.ends_with("-1")
    }

    /// `<process>-<slot>`, for [`read_slot`].
    pub fn slot(&self) -> &str {
        &self.slot
    }

    fn open_path(&self) -> PathBuf {
        self.dir.join(format!("{}.open", self.slot))
    }

    /// Keeps the current hour's totals, whole: readers and the next process
    /// see the old ones or the new ones.
    pub fn checkpoint(&self, lines: &[String]) -> Result<()> {
        let tmp = self.dir.join(format!("{}.tmp", self.slot));
        let mut f = private()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)?;
        f.write_all(joined(lines).as_bytes())?;
        drop(f);
        Ok(std::fs::rename(&tmp, self.open_path())?)
    }

    /// Ends an hour: its totals go to the log and the open file goes.
    pub fn close(&self, at: u64, lines: &[String], now: u64) {
        // First as the open file: a crash in the middle of the append below
        // loses nothing, since `recover` adds only the lines not there yet.
        let _ = self.checkpoint(lines);
        if self.append(at, lines, now).is_ok() {
            let _ = std::fs::remove_file(self.open_path());
        }
    }

    fn recover(&self, now: u64) -> bool {
        let _ = std::fs::remove_file(self.dir.join(format!("{}.tmp", self.slot)));
        let Ok(text) = read(&self.open_path()) else {
            return false;
        };
        let lines: Vec<(u64, &str)> = text
            .lines()
            .filter_map(|l| {
                let v: Value = serde_json::from_str(l).ok()?;
                Some((v["at"].as_u64()?, l))
            })
            .collect();
        if let Some((at, _)) = lines.first().copied() {
            let kept: Vec<String> = self
                .files()
                .iter()
                .filter(|e| e.day == at / DAY && self.owns(&e.path))
                .filter_map(|e| read(&e.path).ok())
                .collect();
            let there: HashSet<&str> = kept.iter().flat_map(|t| t.lines()).collect();
            let missing: Vec<String> = lines
                .iter()
                .filter(|(_, l)| !there.contains(l))
                .map(|(_, l)| l.to_string())
                .collect();
            let _ = self.append(at, &missing, now);
        }
        let _ = std::fs::remove_file(self.open_path());
        true
    }

    fn owns(&self, path: &Path) -> bool {
        path.file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix(&self.slot))
            .is_some_and(|rest| rest.starts_with('-'))
    }

    fn files(&self) -> Vec<Entry> {
        files(&self.dir)
    }

    /// Adds `lines` to the file of the day `at` falls on.
    pub fn append(&self, at: u64, lines: &[String], now: u64) -> Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let text = joined(lines);
        self.prune(now, text.len() as u64);
        let day = at / DAY;
        let last = self
            .files()
            .into_iter()
            .filter(|e| e.day == day && self.owns(&e.path))
            .max_by_key(|e| e.part);
        let part = match last {
            Some(e) if e.bytes + text.len() as u64 > PART_BYTES => e.part + 1,
            Some(e) => e.part,
            None => 1,
        };
        let name = format!("{}-{}-{part}.jsonl", self.slot, day_name(day));
        let mut f = private()
            .read(true)
            .append(true)
            .create(true)
            .open(self.dir.join(name))?;
        // The last write may have been cut short.
        let mut end = *b"\n";
        if f.seek(SeekFrom::End(-1)).is_ok() {
            f.read_exact(&mut end)?;
        }
        let text = match &end {
            b"\n" => text,
            _ => format!("\n{text}"),
        };
        Ok(f.write_all(text.as_bytes())?)
    }

    /// Deletes what is past [`KEEP`], then the oldest files until `incoming`
    /// more bytes fit.
    pub fn prune(&self, now: u64, incoming: u64) {
        prune_old(&self.dir, now);
        let limit = self
            .max_bytes
            .saturating_sub(MARGIN.min(self.max_bytes / 4));
        let mut total = size(&self.dir) + incoming;
        let mut files = self.files();
        files.sort_by_key(|e| (e.day, e.part));
        for e in files {
            if total <= limit {
                break;
            }
            if std::fs::remove_file(&e.path).is_ok() {
                total = total.saturating_sub(e.bytes);
            }
        }
    }
}

/// The lock on the first slot of `process`, for one that does not record.
/// `None` while another process has it, or if none ever did.
pub fn take_first(dir: &Path, process: &str) -> Option<File> {
    let lock = private()
        .write(true)
        .open(dir.join(format!("{process}-1.lock")))
        .ok()?;
    lock.try_lock_exclusive().is_ok().then_some(lock)
}

/// Deletes the days past [`KEEP`], the open file of a process that never came
/// back, and `.recent` files past [`RECENT`]. A line is thus never older than
/// seven days.
pub fn prune_old(dir: &Path, now: u64) {
    let today = now / DAY;
    for e in files(dir) {
        if e.day + KEEP / DAY <= today {
            let _ = std::fs::remove_file(&e.path);
        }
    }
    super::send::prune(dir, now);
    for (ending, keep) in [(".open", KEEP), (".recent", RECENT)] {
        for path in listed(dir, ending) {
            let old = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|t| t.as_secs() + keep <= now);
            if old {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// The lines of the slot `server-1` from `from` to before `until` (Unix
/// seconds) of the events `wants` names, oldest first. Only the files of
/// those days are read.
pub fn read_slot(
    dir: &Path,
    slot: &str,
    from: u64,
    until: u64,
    wants: impl Fn(&str) -> bool,
) -> Vec<serde_json::Map<String, Value>> {
    let of_slot = |p: &Path| {
        let name = p.file_name().and_then(|n| n.to_str());
        name.and_then(|n| n.strip_prefix(slot))
            .is_some_and(|rest| rest.starts_with(['-', '.']))
    };
    let mut files = files(dir);
    files.retain(|e| of_slot(&e.path) && (from / DAY..=until / DAY).contains(&e.day));
    files.sort_by_key(|e| (e.day, e.part));
    let open = listed(dir, ".open").into_iter().filter(|p| of_slot(p));
    let mut out = Vec::new();
    for path in files.into_iter().map(|e| e.path).chain(open) {
        let Ok(text) = read(&path) else { continue };
        for l in text.lines() {
            // Cheaper than parsing what is not wanted.
            let event = l
                .split_once(r#""event":""#)
                .and_then(|(_, r)| r.split_once('"'));
            if !event.is_some_and(|(e, _)| wants(e)) {
                continue;
            }
            let Ok(Value::Object(l)) = serde_json::from_str(l) else {
                continue;
            };
            let at = l.get("at").and_then(Value::as_u64);
            if at.is_some_and(|at| (from..until).contains(&at)) {
                out.push(l);
            }
        }
    }
    // A crash between two writes can leave a line in both kinds of file.
    out.sort_by_cached_key(|l| (l["at"].as_u64(), Value::Object(l.clone()).to_string()));
    out.dedup();
    out
}

/// Every line kept in `dir`, oldest first, with the process that wrote it.
/// Desktop's lines also say the millisecond (`at_ms`), which orders them.
/// What does not parse (a line cut short) is left out.
pub fn read_all(dir: &Path, now: u64) -> Vec<(&'static str, Value)> {
    let kept = files(dir)
        .into_iter()
        .map(|e| e.path)
        .chain(listed(dir, ".open"))
        .map(|p| (p, KEEP));
    let recent = listed(dir, ".recent").into_iter().map(|p| (p, RECENT));
    let mut out = Vec::new();
    for (path, keep) in kept.chain(recent) {
        let Some(process) = process_of(&path) else {
            continue;
        };
        let Ok(text) = read(&path) else { continue };
        out.extend(text.lines().filter_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            let at = v["at"].as_u64()?;
            (at + keep > now).then_some((process, v))
        }));
    }
    out.sort_by_cached_key(|(p, v)| {
        let ms = v["at_ms"].as_u64().unwrap_or(0);
        (
            v["at"].as_u64(),
            ms,
            *p,
            v["run"].as_u64(),
            v["seq"].as_u64(),
        )
    });
    out
}

/// The bytes the log takes in `dir`.
pub fn size(dir: &Path) -> u64 {
    let open: u64 = [".open", ".tmp", ".recent"]
        .iter()
        .flat_map(|ending| listed(dir, ending))
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum();
    open + files(dir).iter().map(|e| e.bytes).sum::<u64>()
}

pub(super) fn private() -> OpenOptions {
    let mut o = OpenOptions::new();
    o.mode(0o600);
    o
}

/// The file's text, whatever a crash left in it.
fn read(path: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
}

fn joined(lines: &[String]) -> String {
    let mut text = lines.join("\n");
    if !text.is_empty() {
        text.push('\n');
    }
    text
}

fn process_of(path: &Path) -> Option<&'static str> {
    let first = path.file_name()?.to_str()?.split('-').next()?;
    PROCESSES.into_iter().find(|p| *p == first)
}

/// The files in `dir` that a process of ours named with this ending; any
/// other file there is never touched.
fn listed(dir: &Path, ending: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            process_of(p).is_some()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(ending))
        })
        .collect()
}

fn files(dir: &Path) -> Vec<Entry> {
    listed(dir, ".jsonl")
        .into_iter()
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.strip_suffix(".jsonl")?;
            let [_, _, day, part] = name.split('-').collect::<Vec<_>>()[..] else {
                return None;
            };
            let date = chrono::NaiveDate::parse_from_str(day, "%Y%m%d").ok()?;
            let day = date.and_hms_opt(0, 0, 0)?.and_utc().timestamp() as u64 / DAY;
            let part = part.parse().ok()?;
            let bytes = std::fs::metadata(&path).ok()?.len();
            Some(Entry {
                path,
                day,
                part,
                bytes,
            })
        })
        .collect()
}

fn day_name(day: u64) -> String {
    chrono::DateTime::from_timestamp((day * DAY) as i64, 0)
        .unwrap_or_default()
        .format("%Y%m%d")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Before today: an open file is aged by its real modification time.
    const NOW: u64 = 1_700_000_000;

    fn open(dir: &Path) -> (Store, bool) {
        Store::open(dir, "server", NOW, MAX_BYTES).unwrap()
    }

    fn line(at: u64, n: u64) -> String {
        format!(r#"{{"at":{at},"run":1,"event":"db_wait","count":{n}}}"#)
    }

    fn ats(dir: &Path, now: u64) -> Vec<u64> {
        read_all(dir, now)
            .iter()
            .map(|(_, v)| v["at"].as_u64().unwrap())
            .collect()
    }

    #[test]
    fn a_line_goes_after_seven_days() {
        let dir = tempfile::tempdir().unwrap();
        let (s, _) = open(dir.path());
        for d in (0..=20).rev() {
            let at = NOW - d * DAY;
            s.append(at, &[line(at, d)], at).unwrap();
        }
        // Nothing older than seven days is on disk or shown.
        let days: Vec<u64> = files(dir.path()).iter().map(|e| e.day).collect();
        assert_eq!(days.len(), 7, "{days:?}");
        assert!(days.iter().all(|d| d + 7 > NOW / DAY));
        assert_eq!(ats(dir.path(), NOW).len(), 7);
        // A machine that slept two weeks: the next write clears the rest.
        let later = NOW + 14 * DAY;
        s.append(later, &[line(later, 1)], later).unwrap();
        assert_eq!(ats(dir.path(), later), [later]);
        assert_eq!(files(dir.path()).len(), 1);
    }

    #[test]
    fn all_processes_together_stay_under_fifty_megabytes() {
        let dir = tempfile::tempdir().unwrap();
        let (server, _) = open(dir.path());
        let (node, _) = Store::open(dir.path(), "node", NOW, MAX_BYTES).unwrap();
        let filler = "x".repeat(1000);
        let batch: Vec<String> = (0..1000)
            .map(|n| format!(r#"{{"at":{NOW},"n":{n},"pad":"{filler}"}}"#))
            .collect();
        let mut most = 0;
        for i in 0..90 {
            // About 90 MB, over three days, from two processes.
            let at = NOW + i / 30 * DAY;
            let s = if i % 2 == 0 { &server } else { &node };
            s.append(at, &batch, at).unwrap();
            most = most.max(size(dir.path()));
        }
        assert!(most <= MAX_BYTES, "{most}");
        assert!(most > MAX_BYTES / 2, "{most}: the limit was never near");
        // The newest is what is left.
        let days: HashSet<u64> = files(dir.path()).iter().map(|e| e.day).collect();
        assert!(days.contains(&((NOW + 2 * DAY) / DAY)));
        assert!(!days.contains(&(NOW / DAY)));
    }

    #[test]
    fn a_crash_loses_no_line_and_doubles_none() {
        let dir = tempfile::tempdir().unwrap();
        let hour = NOW / 3600 * 3600;
        let totals = [line(hour, 1), line(hour, 2), line(hour, 3)];
        {
            let (s, crashed) = open(dir.path());
            assert!(!crashed);
            s.checkpoint(&totals).unwrap();
            // Killed halfway through moving them into the log.
            s.append(hour, &totals[..1], NOW).unwrap();
            let log = files(dir.path()).remove(0).path;
            let mut f = OpenOptions::new().append(true).open(log).unwrap();
            f.write_all(&totals[1].as_bytes()[..20]).unwrap();
        }
        let (s, crashed) = open(dir.path());
        assert!(crashed);
        let counts = |dir: &Path| -> Vec<u64> {
            let mut n: Vec<u64> = read_all(dir, NOW)
                .iter()
                .map(|(_, v)| v["count"].as_u64().unwrap())
                .collect();
            n.sort();
            n
        };
        assert_eq!(counts(dir.path()), [1, 2, 3]);
        s.close(hour, &[line(hour, 4)], NOW);
        drop(s);
        // A clean stop leaves nothing to recover.
        assert!(!open(dir.path()).1);
        assert_eq!(counts(dir.path()), [1, 2, 3, 4]);
    }

    #[test]
    fn a_torn_open_file_is_read_as_far_as_it_goes() {
        let dir = tempfile::tempdir().unwrap();
        drop(open(dir.path()));
        let whole = line(NOW, 7);
        std::fs::write(
            dir.path().join("server-1.open"),
            [whole.as_bytes(), b"\n{\"at\":17\xff"].concat(),
        )
        .unwrap();
        assert!(open(dir.path()).1);
        assert_eq!(ats(dir.path(), NOW), [NOW]);
    }

    #[test]
    fn two_processes_of_a_kind_write_their_own_files() {
        let dir = tempfile::tempdir().unwrap();
        let (a, _) = open(dir.path());
        let (b, crashed) = open(dir.path());
        assert!(!crashed);
        assert_ne!(a.slot, b.slot);
        a.append(NOW, &[line(NOW, 1)], NOW).unwrap();
        b.append(NOW, &[line(NOW, 2)], NOW).unwrap();
        assert_eq!(files(dir.path()).len(), 2);
    }

    #[test]
    fn files_of_others_are_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes-1-20200101-1.jsonl");
        std::fs::write(&notes, "mine").unwrap();
        let (s, _) = open(dir.path());
        s.append(NOW, &[line(NOW, 1)], NOW).unwrap();
        assert!(notes.exists());
        assert_eq!(read_all(dir.path(), NOW).len(), 1);
    }

    /// What Desktop writes beside its day files.
    #[test]
    fn recent_events_are_read_in_order_for_an_hour() {
        let dir = tempfile::tempdir().unwrap();
        let (s, _) = open(dir.path());
        let line = |at: u64, ms: u64, seq: u64| {
            format!(r#"{{"at":{at},"at_ms":{ms},"seq":{seq},"run":1,"event":"press_single"}}"#)
        };
        // Written with the wall clock's modification time: read at that time.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let file = dir.path().join("desktop-1-1.recent");
        let text = [
            line(now - RECENT, 0, 1),
            line(now - 1, 700, 4),
            line(now - 1, 700, 3),
            line(now - 1, 20, 2),
        ];
        std::fs::write(&file, text.join("\n")).unwrap();
        let seen: Vec<_> = read_all(dir.path(), now)
            .iter()
            .map(|(p, v)| (*p, v["seq"].as_u64().unwrap()))
            .collect();
        assert_eq!(seen, [("desktop", 2), ("desktop", 3), ("desktop", 4)]);
        assert_eq!(size(dir.path()), std::fs::metadata(&file).unwrap().len());
        // Any axe process clears it an hour after its last line.
        s.prune(now, 0);
        assert!(file.exists());
        s.prune(now + RECENT + 60, 0);
        assert!(!file.exists());
    }

    #[test]
    fn only_the_user_can_read_it() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("telemetry");
        let (s, _) = open(&dir);
        s.append(NOW, &[line(NOW, 1)], NOW).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&files(&dir)[0].path), 0o600);
    }
}
