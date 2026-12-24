//! The process log of `axe server`, `axe node` and `axe mono` (`[log]`,
//! [`crate::config::Log`]): every line the long-running processes print
//! about themselves goes through [`info!`](crate::info),
//! [`warn!`](crate::warn) or [`error!`](crate::error).
//!
//! The database keeps business data; process logs belong to whatever
//! collects this output (journald, a container runtime, Loki, Cloud
//! Logging), or to the rotated files of `output = "file"`, which this module
//! keeps under `max_size`, `keep` and `max_files`. Run logs and agent
//! transcripts are not process logs: they stay under `log_dir` and
//! `[housekeeping.logs]` (`retention.rs`).
//!
//! Until [`init`] runs (the CLI, tests) a line goes to stderr as the bare
//! message, as `eprintln!` would.
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result};
use serde_json::json;

use crate::config::{expand_tilde, Log, LogOutput, LogStyle};

/// How often the file output deletes rotated files past `keep`, besides at
/// each rotation.
const PRUNE_EVERY: Duration = Duration::from_secs(3600);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn text(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }

    /// Cloud Logging's `LogSeverity` names, which Loki reads as well.
    fn severity(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARNING",
            Level::Error => "ERROR",
        }
    }
}

static SINK: Mutex<Option<Sink>> = Mutex::new(None);

/// Sends this process's log where `[log]` says. `process` names the file
/// (`server`, `node`, `mono`). Fails when the file output cannot open its
/// file, so a bad `dir` stops the process at start.
pub fn init(cfg: &Log, process: &str) -> Result<()> {
    let sink = Sink::new(cfg, process)?;
    *SINK.lock().unwrap_or_else(|e| e.into_inner()) = Some(sink);
    Ok(())
}

/// Lines [`recent`] keeps.
pub const RECENT_LINES: usize = 2000;

/// The newest lines this process logged, oldest first, whatever `[log]`
/// says: a node relays them to the server (`GET /api/nodes/<name>/logs`).
static RECENT: Mutex<std::collections::VecDeque<String>> =
    Mutex::new(std::collections::VecDeque::new());

/// The last `n` (at most [`RECENT_LINES`]) lines this process logged,
/// oldest first, each `<time> <LEVEL> <message>`.
pub fn recent(n: usize) -> Vec<String> {
    let r = RECENT.lock().unwrap_or_else(|e| e.into_inner());
    let skip = r.len().saturating_sub(n);
    r.iter().skip(skip).cloned().collect()
}

fn remember(level: Level, msg: &str) {
    let at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    // A line is capped, so the ring is bounded in bytes too.
    let mut line = format!("{at} {} {msg}", level.text());
    if line.len() > 2000 {
        let cut = (0..=2000)
            .rev()
            .find(|i| line.is_char_boundary(*i))
            .unwrap_or(0);
        line.truncate(cut);
    }
    let mut r = RECENT.lock().unwrap_or_else(|e| e.into_inner());
    if r.len() >= RECENT_LINES {
        r.pop_front();
    }
    r.push_back(line);
}

/// Writes one line; the macros call it. A file that cannot be written
/// sends the line to stderr instead.
pub fn write(level: Level, target: &str, args: fmt::Arguments) {
    // Format before locking: a `Display` impl may log too.
    let msg = args.to_string();
    remember(level, &msg);
    let mut guard = SINK.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_mut() {
        Some(sink) => sink.write(level, target, &msg),
        None => {
            drop(guard);
            let _ = writeln!(std::io::stderr().lock(), "{msg}");
        }
    }
}

/// An info line, `format!` arguments.
#[macro_export]
macro_rules! info {
    ($($arg:tt)*) => {
        $crate::log::write($crate::log::Level::Info, module_path!(), format_args!($($arg)*))
    };
}

/// A warning: something failed and the process carries on (it retries,
/// skips or falls back).
#[macro_export]
macro_rules! warn {
    ($($arg:tt)*) => {{
        $crate::telemetry::logged($crate::telemetry::names::LogLevel::Warn, file!(), line!());
        $crate::log::write($crate::log::Level::Warn, module_path!(), format_args!($($arg)*))
    }};
}

/// An error: something failed that the process does not recover from by
/// itself (a crash, an exit, a step given up for good).
#[macro_export]
macro_rules! error {
    ($($arg:tt)*) => {{
        $crate::telemetry::logged($crate::telemetry::names::LogLevel::Error, file!(), line!());
        $crate::log::write($crate::log::Level::Error, module_path!(), format_args!($($arg)*))
    }};
}

struct Sink {
    output: LogOutput,
    style: LogStyle,
    process: String,
    file: Option<Rotating>,
}

impl Sink {
    fn new(cfg: &Log, process: &str) -> Result<Sink> {
        let file = match cfg.output {
            LogOutput::File => {
                let (max_size, keep) = cfg.limits()?;
                Some(Rotating::open(
                    &expand_tilde(&cfg.dir),
                    process,
                    max_size,
                    Duration::from_secs(keep),
                    cfg.max_files,
                )?)
            }
            _ => None,
        };
        Ok(Sink {
            output: cfg.output,
            style: cfg.format,
            process: process.into(),
            file,
        })
    }

    fn line(&self, level: Level, target: &str, msg: &str) -> String {
        let now = || chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        match (self.style, self.output) {
            (LogStyle::Json, _) => json!({
                "time": now(),
                "severity": level.severity(),
                "process": self.process,
                "target": target,
                "message": msg,
            })
            .to_string(),
            // A collector stamps stream lines itself.
            (LogStyle::Text, LogOutput::Stderr | LogOutput::Stdout) => msg.to_string(),
            (LogStyle::Text, LogOutput::File) => {
                format!("{} {} {target}: {msg}", now(), level.text())
            }
        }
    }

    fn write(&mut self, level: Level, target: &str, msg: &str) {
        let mut line = self.line(level, target, msg);
        line.push('\n');
        match (&mut self.file, self.output) {
            (Some(f), _) => {
                if let Err(e) = f.write(line.as_bytes()) {
                    let _ = write!(
                        std::io::stderr().lock(),
                        "axe log: cannot write {} ({e:#}): {line}",
                        f.path.display()
                    );
                }
            }
            (None, LogOutput::Stdout) => {
                let _ = std::io::stdout().lock().write_all(line.as_bytes());
            }
            (None, _) => {
                let _ = std::io::stderr().lock().write_all(line.as_bytes());
            }
        }
    }
}

/// `<dir>/<process>.log`, renamed to `.1`, `.2`, ... at `max_size`; rotated
/// files past `keep` or `max_files` are deleted.
struct Rotating {
    path: PathBuf,
    file: File,
    size: u64,
    max_size: u64,
    keep: Duration,
    max_files: u32,
    last_prune: Instant,
}

impl Rotating {
    fn open(
        dir: &Path,
        process: &str,
        max_size: u64,
        keep: Duration,
        max_files: u32,
    ) -> Result<Rotating> {
        std::fs::create_dir_all(dir).with_context(|| format!("log: create {}", dir.display()))?;
        let path = dir.join(format!("{process}.log"));
        let file = append(&path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        let r = Rotating {
            path,
            file,
            size,
            max_size,
            keep,
            max_files,
            last_prune: Instant::now(),
        };
        r.prune();
        Ok(r)
    }

    fn write(&mut self, line: &[u8]) -> Result<()> {
        if self.size > 0 && self.size + line.len() as u64 > self.max_size {
            self.rotate()?;
        } else if self.last_prune.elapsed() >= PRUNE_EVERY {
            self.prune();
            self.last_prune = Instant::now();
        }
        self.file.write_all(line)?;
        self.size += line.len() as u64;
        Ok(())
    }

    fn rotated(&self, n: u32) -> PathBuf {
        let mut s = self.path.clone().into_os_string();
        s.push(format!(".{n}"));
        PathBuf::from(s)
    }

    fn rotate(&mut self) -> Result<()> {
        for n in (1..self.max_files).rev() {
            let from = self.rotated(n);
            if from.exists() {
                std::fs::rename(&from, self.rotated(n + 1))?;
            }
        }
        std::fs::rename(&self.path, self.rotated(1))?;
        self.file = append(&self.path)?;
        self.size = 0;
        self.prune();
        self.last_prune = Instant::now();
        Ok(())
    }

    /// Deletes rotated files numbered past `max_files` or older than `keep`.
    fn prune(&self) {
        let (Some(dir), Some(name)) = (self.path.parent(), self.path.file_name()) else {
            return;
        };
        let prefix = format!("{}.", name.to_string_lossy());
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let now = SystemTime::now();
        for e in entries.flatten() {
            let fname = e.file_name().to_string_lossy().into_owned();
            let Some(n) = fname
                .strip_prefix(&prefix)
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age > self.keep);
            if n > self.max_files || old {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

fn append(path: &Path) -> Result<File> {
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .with_context(|| format!("log: open {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file_cfg(dir: &Path, max_size: &str, max_files: u32) -> Log {
        Log {
            output: LogOutput::File,
            dir: dir.display().to_string(),
            max_size: max_size.into(),
            max_files,
            ..Log::default()
        }
    }

    fn rotated(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn a_file_rotates_at_max_size_and_keeps_max_files() {
        let tmp = tempfile::tempdir().unwrap();
        let mut sink = Sink::new(&file_cfg(tmp.path(), "1K", 2), "node").unwrap();
        let msg = "x".repeat(200);
        for _ in 0..30 {
            sink.write(Level::Info, "axe_node::dispatch", &msg);
        }
        assert_eq!(
            rotated(tmp.path()),
            ["node.log", "node.log.1", "node.log.2"]
        );
        for f in ["node.log", "node.log.1", "node.log.2"] {
            let len = std::fs::metadata(tmp.path().join(f)).unwrap().len();
            assert!(len <= 1024, "{f} is {len} bytes");
        }
        let text = std::fs::read_to_string(tmp.path().join("node.log")).unwrap();
        let first = text.lines().next().unwrap();
        assert!(first.contains(" INFO axe_node::dispatch: xxx"), "{first}");
    }

    #[test]
    fn rotated_files_past_keep_and_past_max_files_go_at_start() {
        let tmp = tempfile::tempdir().unwrap();
        let old = tmp.path().join("server.log.1");
        std::fs::write(&old, "old\n").unwrap();
        let past = SystemTime::now() - Duration::from_secs(15 * 86400);
        File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(past)
            .unwrap();
        std::fs::write(tmp.path().join("server.log.2"), "fresh\n").unwrap();
        std::fs::write(tmp.path().join("server.log.9"), "too many\n").unwrap();
        std::fs::write(tmp.path().join("node.log.1"), "another process\n").unwrap();
        Sink::new(&file_cfg(tmp.path(), "50M", 3), "server").unwrap();
        assert_eq!(
            rotated(tmp.path()),
            ["node.log.1", "server.log", "server.log.2"]
        );
    }

    #[test]
    fn json_lines_carry_cloud_logging_fields() {
        let cfg = Log {
            format: LogStyle::Json,
            ..Log::default()
        };
        let sink = Sink::new(&cfg, "server").unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&sink.line(Level::Warn, "axe_server::server", "a \"b\"")).unwrap();
        assert_eq!(v["severity"], "WARNING");
        assert_eq!(v["message"], "a \"b\"");
        assert_eq!(v["target"], "axe_server::server");
        assert_eq!(v["process"], "server");
        assert!(v["time"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn text_on_a_stream_is_the_bare_message() {
        let sink = Sink::new(&Log::default(), "node").unwrap();
        assert_eq!(sink.line(Level::Error, "t", "boom"), "boom");
    }

    #[test]
    fn config_checks_limits() {
        assert!(crate::config::Config::parse("[log]\nmax_size = \"0\"\n").is_err());
        assert!(crate::config::Config::parse("[log]\nkeep = \"soon\"\n").is_err());
        assert!(crate::config::Config::parse("[log]\nmax_files = 0\n").is_err());
        assert!(crate::config::Config::parse("[log]\noutput = \"syslog\"\n").is_err());
        let c = crate::config::Config::parse(
            "[log]\noutput = \"file\"\nformat = \"json\"\ndir = \"/tmp/x\"\nkeep = \"7d\"\n",
        )
        .unwrap();
        assert_eq!(c.log.output, LogOutput::File);
        assert_eq!(c.log.limits().unwrap(), (50 << 20, 7 * 86400));
    }
}
