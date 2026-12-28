//! Problem reports made on this machine: what is in one, where it is kept,
//! and the GitHub issue it becomes (`axe report`, and Axe (macOS) with the
//! same files, `desktop/src/main/telemetry/reports.ts`). Axe posts nothing:
//! it makes a link that opens a filled-in issue, and a person submits it.
//!
//! Every report is a file, `<dir>/reports/<code>.json`, for 90 days. What does
//! not fit into the link is in the folder `<dir>/reports/<code>/`.
use std::collections::{BTreeMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::child::Start as _;
use super::names::Program;
use super::store::{self, DAY};
use super::{expand_tilde, now};
use crate::config::Telemetry;

const HOUR: u64 = 3600;
const KEEP: u64 = 90 * DAY;
pub const MAX_TEXT: usize = 10_000;
/// The last hour in one report.
const MAX_ACTIVITY: usize = 5000;
const ACTIVITY_BYTES: usize = 1 << 20;
/// The letters and digits of a code: none that look alike.
const CODE: &[u8] = b"23456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Where a report goes: a new, filled-in issue. `desktop/src/shared/issue.ts`
/// makes the same link (`issue-cases.json`).
const NEW_ISSUE: &str = "https://github.com/popodidi/axe/issues/new";
/// For security problems: private, on GitHub.
pub const SECURITY: &str = "https://github.com/popodidi/axe/security/advisories/new";
/// Somebody who is not signed in is sent through this, with the link encoded
/// once more.
const LOGIN: &str = "https://github.com/login?return_to=";
/// The longest such address. GitHub fails on more than about 5800 characters
/// (a signed-out Chromium, December 2026), less when the browser has more
/// cookies. Signed in, the link itself may be about 7000.
const MAX_LINK: usize = 4800;

/// A report as it is kept.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Report {
    /// What the user knows it by: `AX-7K2M`.
    pub code: String,
    /// When it was made, in Unix seconds.
    pub at: u64,
    /// An agent prepared it, and the user has not looked at it yet.
    pub agent: bool,
    /// Who prepared it, for the user: a bot's name. Never in the issue.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    pub text: String,
    /// `Axe 0.18.0 · macOS 26.2 · Apple silicon`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    /// Lines of the local log of the last hour, each through [`line`].
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub activity: Vec<Value>,
    /// Error messages, with paths, names, addresses and keys hidden.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
    /// A PNG or JPEG, in base64.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
    /// When its issue was last opened in the browser. Whether it was
    /// submitted there, Axe does not know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_at: Option<u64>,
}

/// The issue of a report: its link, and the files the person adds to it.
#[derive(Debug, PartialEq)]
pub struct Issue {
    pub url: String,
    pub files: Vec<(&'static str, Vec<u8>)>,
}

impl Report {
    /// The first line of what somebody wrote: also the title of the issue.
    pub fn title(&self) -> String {
        let mut lines = self.text.lines().map(str::trim);
        let l = lines.find(|l| !l.is_empty()).unwrap_or_default();
        match l.char_indices().nth(80) {
            Some((i, _)) => format!("{}…", &l[..i]),
            None => l.to_string(),
        }
    }

    pub fn issue(&self) -> Issue {
        let lines: Vec<String> = self.activity.iter().map(line_text).collect();
        let (url, files) = link(&Parts {
            title: &self.title(),
            text: &self.text,
            system: self.system.as_deref(),
            errors: &self.errors.join("\n\n"),
            log: &lines.join("\n"),
        });
        let mut files: Vec<_> = files.into_iter().map(|(n, t)| (n, t.into())).collect();
        let shot = self
            .screenshot
            .as_ref()
            .and_then(|s| STANDARD.decode(s).ok());
        if let Some(shot) = shot {
            let jpeg = shot.starts_with(&[0xff, 0xd8]);
            files.push((
                if jpeg {
                    "screenshot.jpg"
                } else {
                    "screenshot.png"
                },
                shot,
            ));
        }
        Issue { url, files }
    }
}

struct Parts<'a> {
    title: &'a str,
    text: &'a str,
    system: Option<&'a str>,
    errors: &'a str,
    log: &'a str,
}

/// The link, and as files what is too long for it. Nothing is cut without
/// saying so in the issue.
fn link(p: &Parts) -> (String, Vec<(&'static str, String)>) {
    const TEXT: &str = "what-happened.txt";
    let long = [("error-messages.txt", p.errors), ("last-hour.log", p.log)];
    let attach = |name: &str| format!("Too long for this text: attached as {name}.");
    let url = |text: &str, inline: [bool; 2]| {
        let mut body = vec![format!("### What happened?\n\n{text}")];
        body.extend(p.system.map(|s| format!("### Version and system\n\n{s}")));
        let heads = ["Error messages", "Last hour of the log"];
        for (i, (file, part)) in long.iter().enumerate() {
            if !part.is_empty() {
                let shown = if inline[i] {
                    fenced(part)
                } else {
                    attach(file)
                };
                body.push(format!("### {}\n\n{shown}", heads[i]));
            }
        }
        let (title, body) = (encoded(p.title), encoded(&body.join("\n\n")));
        format!("{NEW_ISSUE}?title={title}&body={body}")
    };
    let fits = |url: &str| LOGIN.len() + encoded(url).len() <= MAX_LINK;
    let mut inline = [false; 2];
    let mut files = Vec::new();
    let mut text = p.text.to_string();
    if !fits(&url(&text, inline)) {
        // As much of the beginning as there is room for.
        let ends: Vec<usize> = p.text.char_indices().map(|(i, _)| i).collect();
        let start = |n: usize| {
            let start = p.text[..ends[n]].trim_end();
            // A block of code that is cut ends here, not with the issue.
            let open = start.split('\n').filter(|l| l.starts_with("```")).count() % 2 == 1;
            let end = if open { "\n```" } else { "" };
            format!("{start}…{end}\n\n{}", attach(TEXT))
        };
        let (mut n, mut most) = (0, ends.len() - 1);
        while n < most {
            let half = (n + most).div_ceil(2);
            match fits(&url(&start(half), inline)) {
                true => n = half,
                false => most = half - 1,
            }
        }
        text = start(n);
        files.push((TEXT, p.text.to_string()));
    }
    for (i, (file, part)) in long.iter().enumerate() {
        inline[i] = true;
        inline[i] = fits(&url(&text, inline));
        if !inline[i] && !part.is_empty() {
            files.push((*file, part.to_string()));
        }
    }
    (url(&text, inline), files)
}

/// As a block of code, in which GitHub reads no names, links or numbers.
fn fenced(text: &str) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    format!("{fence}text\n{text}\n{fence}")
}

/// `application/x-www-form-urlencoded`, as a browser's `URLSearchParams`.
fn encoded(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        match b {
            b' ' => out.push('+'),
            b if b.is_ascii_alphanumeric() || b"*-._".contains(&b) => out.push(b.into()),
            b => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// `report.json`: what a line of the local log can hold.
struct Lists {
    /// The fields of every event, and what each holds.
    events: BTreeMap<String, BTreeMap<String, String>>,
    names: BTreeMap<String, HashSet<String>>,
}

fn lists() -> &'static Lists {
    #[derive(Deserialize)]
    struct File {
        events: BTreeMap<String, BTreeMap<String, String>>,
        names: BTreeMap<String, HashSet<String>>,
    }
    static LISTS: OnceLock<Lists> = OnceLock::new();
    LISTS.get_or_init(|| {
        let text = include_str!("../../../../telemetry/report.json");
        let File { events, names } = serde_json::from_str(text).expect("report.json");
        Lists { events, names }
    })
}

/// A line of the local log as a report may hold it: an event and fields the
/// lists have, with a number, a yes or no, or a listed name in each. A name
/// that is not on its list is `other`; anything else is left out. `None` when
/// it is not an event at all.
pub fn line(v: &Value) -> Option<Value> {
    let v = v.as_object()?;
    let event = v.get("event")?.as_str()?;
    let fields = lists().events.get(event)?;
    let mut out = Map::new();
    for (k, v) in v {
        let kept = match k.as_str() {
            "event" => Some(json!(event)),
            "at" | "at_ms" | "seq" | "run" => v.as_u64().map(|n| json!(n)),
            "process" => {
                let known = v.as_str().filter(|p| store::PROCESSES.contains(p));
                known.map(|p| json!(p))
            }
            _ => match fields.get(k).map(String::as_str) {
                None => None,
                Some("count") => v.as_u64().map(|n| json!(n)),
                Some("number") => v.as_f64().map(|n| json!(n)),
                Some("bool") => v.as_bool().map(|b| json!(b)),
                Some(name) => {
                    let list = name
                        .strip_prefix("name:")
                        .and_then(|l| lists().names.get(l));
                    let ok = |t: &str| t == "none" || list.is_some_and(|l| l.contains(t));
                    v.as_str().map(|t| json!(if ok(t) { t } else { "other" }))
                }
            },
        };
        if let Some(v) = kept {
            out.insert(k.clone(), v);
        }
    }
    out.contains_key("at").then_some(Value::Object(out))
}

/// `2026-12-24T05:00:00Z server op op=task.add ... count=3`: a line for a
/// person.
pub fn line_text(row: &Value) -> String {
    let digits = match row["at_ms"].is_null() {
        true => chrono::SecondsFormat::Secs,
        false => chrono::SecondsFormat::Millis,
    };
    let of = |k: &str| row[k].as_i64().unwrap_or(0);
    let at = chrono::DateTime::from_timestamp_millis(of("at") * 1000 + of("at_ms"))
        .map(|t| t.to_rfc3339_opts(digits, true))
        .unwrap_or_default();
    let name = |k: &str| row[k].as_str().unwrap_or("?").to_string();
    let mut line = format!("{at} {} {}", name("process"), name("event"));
    for (k, v) in row.as_object().into_iter().flatten() {
        if !matches!(
            k.as_str(),
            "at" | "at_ms" | "run" | "seq" | "event" | "process"
        ) {
            let v = v.as_str().map_or_else(|| v.to_string(), String::from);
            line.push_str(&format!(" {k}={v}"));
        }
    }
    line
}

pub fn dir(cfg: &Telemetry) -> PathBuf {
    expand_tilde(&cfg.dir).join("reports")
}

fn code() -> String {
    let random = uuid::Uuid::new_v4().as_u128();
    let letter = |i: u32| char::from(CODE[(random >> (8 * i)) as u8 as usize % CODE.len()]);
    format!("AX-{}", (0..4).map(letter).collect::<String>())
}

/// Whether `text` could be a code: also a file name it is safe to look up.
fn is_code(text: &str) -> bool {
    text.strip_prefix("AX-")
        .is_some_and(|c| c.len() == 4 && c.bytes().all(|b| CODE.contains(&b)))
}

/// A new report: what somebody wrote, the version and the system.
pub fn new(cfg: &Telemetry, text: &str) -> Report {
    let folder = dir(cfg);
    let free = |c: &String| !folder.join(format!("{c}.json")).exists();
    let code = std::iter::repeat_with(code).take(100).find(free);
    Report {
        code: code.unwrap_or_else(self::code),
        at: now(),
        text: text.to_string(),
        system: Some(system()),
        ..Report::default()
    }
}

/// The last hour of every axe process that shares the folder, oldest first:
/// single lines of that time, and the totals of the hours that touch it.
pub fn activity(dir: &Path, now: u64) -> Vec<Value> {
    let mut left = ACTIVITY_BYTES;
    let mut out: Vec<Value> = store::read_all(dir, now)
        .into_iter()
        .rev()
        .filter(|(_, l)| {
            let single = l["event"].as_str().is_some_and(|e| e.ends_with("_single"));
            let lasts = if single { HOUR } else { 2 * HOUR };
            l["at"].as_u64().is_some_and(|at| at + lasts > now)
        })
        .filter_map(|(process, mut l)| {
            l["process"] = process.into();
            line(&l)
        })
        .take_while(|l| {
            let bytes = l.to_string().len() + 1;
            let fits = bytes <= left;
            left = left.saturating_sub(bytes);
            fits
        })
        .take(MAX_ACTIVITY)
        .collect();
    out.reverse();
    out
}

/// As Axe (macOS) has it, `systemText` in `privacy.ts`.
fn system() -> String {
    let f = super::send::from("other");
    let version = match std::env::consts::OS {
        "macos" => std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output_as(Program::Tool)
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok()),
        _ => std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|t| {
                let v = t.lines().find_map(|l| l.strip_prefix("VERSION_ID="))?;
                Some(v.trim_matches('"').to_string())
            }),
    };
    let digits = |v: &String| v.len() <= 20 && v.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    let version = version.map(|v| v.trim().to_string()).filter(digits);
    let os = match f.os {
        "macos" => "macOS",
        "linux" => "Linux",
        other => other,
    };
    let chip = match (f.os, f.arch) {
        ("macos", "arm64") => "Apple silicon",
        ("macos", _) => "Intel",
        (_, arch) => arch,
    };
    let [a, b, c] = f.version;
    let edge = if f.release == "edge" { " Edge" } else { "" };
    let os = format!("{os} {}", version.unwrap_or_default());
    format!("Axe {a}.{b}.{c}{edge} · {} · {chip}", os.trim())
}

/// Keeps `r`, new or changed, whole.
pub fn keep(dir: &Path, r: &Report) -> Result<()> {
    if !is_code(&r.code) {
        bail!("{:?} is not a report's code", r.code);
    }
    super::choices::private_dir(dir)?;
    write(
        &dir.join(format!("{}.json", r.code)),
        serde_json::to_string(r)?.as_bytes(),
    )
}

/// Writes `at`: whole, or not at all.
fn write(at: &Path, bytes: &[u8]) -> Result<()> {
    let part = at.with_extension(format!("{}.new", uuid::Uuid::new_v4().simple()));
    let write = || {
        let mut f = store::private().write(true).create_new(true).open(&part)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&part, at)?;
        anyhow::Ok(())
    };
    write()
        .inspect_err(|_| drop(std::fs::remove_file(&part)))
        .with_context(|| format!("write {}", at.display()))
}

/// Writes the files of an issue, in place of those of an earlier look at the
/// same report. The folder they are in; `None`: there are none.
pub fn attach(dir: &Path, code: &str, files: &[(&str, Vec<u8>)]) -> Result<Option<PathBuf>> {
    if !is_code(code) {
        bail!("{code:?} is not a report's code");
    }
    let folder = dir.join(code);
    if folder.exists() {
        let gone = std::fs::remove_dir_all(&folder);
        gone.with_context(|| format!("empty {}", folder.display()))?;
    }
    if files.is_empty() {
        return Ok(None);
    }
    super::choices::private_dir(&folder)?;
    for (name, bytes) in files {
        write(&folder.join(name), bytes)?;
    }
    Ok(Some(folder))
}

/// The report with that code, if there is one.
pub fn show(dir: &Path, code: &str) -> Result<Report> {
    if !is_code(code) {
        bail!("{code:?} is not a report's code (AX-7K2M)");
    }
    let at = dir.join(format!("{code}.json"));
    let text = std::fs::read(&at).with_context(|| format!("there is no report {code}"))?;
    let mut r: Report = serde_json::from_slice(&text).with_context(|| format!("read {code}"))?;
    if r.code != code {
        bail!("{} is not the report {code}", at.display());
    }
    // Whoever changed the file: an issue has listed names and numbers only.
    r.activity = r.activity.iter().filter_map(line).collect();
    Ok(r)
}

/// Every report that is kept, newest first. Those past 90 days are deleted.
pub fn list(dir: &Path) -> Vec<Report> {
    let files = std::fs::read_dir(dir).into_iter().flatten().flatten();
    let codes = files.filter_map(|f| {
        let name = f.file_name().into_string().ok()?;
        Some(name.strip_suffix(".json")?.to_string())
    });
    let mut all: Vec<Report> = codes.filter_map(|c| show(dir, &c).ok()).collect();
    let old = now().saturating_sub(KEEP);
    all.retain(|r| {
        if r.at < old {
            let _ = remove(dir, &r.code);
        }
        r.at >= old
    });
    all.sort_by_key(|r| std::cmp::Reverse(r.at));
    all
}

pub fn remove(dir: &Path, code: &str) -> Result<()> {
    show(dir, code)?;
    attach(dir, code, &[])?;
    std::fs::remove_file(dir.join(format!("{code}.json"))).with_context(|| format!("delete {code}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Text an agent, or a page it read, may try to get out.
    const MARK: &str = "ghp_SECRET \n/Users/ann/plan.md";

    fn cfg(dir: &Path) -> Telemetry {
        Telemetry {
            dir: dir.display().to_string(),
            ..Telemetry::default()
        }
    }

    /// What a server makes of a query.
    fn query(url: &str) -> BTreeMap<String, String> {
        let decoded = |t: &str| {
            let (mut out, mut rest) = (Vec::new(), t.bytes());
            while let Some(b) = rest.next() {
                out.push(match b {
                    b'+' => b' ',
                    b'%' => {
                        let hex = [rest.next().unwrap(), rest.next().unwrap()];
                        u8::from_str_radix(std::str::from_utf8(&hex).unwrap(), 16).unwrap()
                    }
                    b => b,
                });
            }
            String::from_utf8(out).unwrap()
        };
        let (to, query) = url.split_once('?').unwrap();
        assert_eq!(to, NEW_ISSUE);
        let pairs = query.split('&').map(|p| p.split_once('=').unwrap());
        pairs.map(|(k, v)| (k.into(), decoded(v))).collect()
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        title: String,
        text: [Value; 2],
        system: Option<String>,
        errors: [Value; 2],
        log: [Value; 2],
        url: String,
        files: Vec<String>,
    }

    /// `[text, times]`: written out, the long ones would fill the file.
    fn times(v: &[Value; 2]) -> String {
        let n = v[1].as_u64().unwrap() as usize;
        v[0].as_str().unwrap().repeat(n)
    }

    /// Axe (macOS) makes the same links (`desktop/src/shared/issue.test.ts`).
    #[test]
    fn a_link_opens_the_whole_issue_and_is_never_too_long() {
        let at = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/telemetry/issue-cases.json"
        );
        let mut all: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(at).unwrap()).unwrap();
        for v in &mut all {
            let c: Case = serde_json::from_value(v.clone()).unwrap();
            let [text, errors, log] = [&c.text, &c.errors, &c.log].map(times);
            let (url, files) = link(&Parts {
                title: &c.title,
                text: &text,
                system: c.system.as_deref(),
                errors: &errors,
                log: &log,
            });
            assert!(LOGIN.len() + encoded(&url).len() <= MAX_LINK, "{}", c.name);
            let q = query(&url);
            assert_eq!(q["title"], c.title);
            // Every part is in the link or in a file, whole.
            let names: Vec<&str> = files.iter().map(|(n, _)| *n).collect();
            for (part, file) in [
                (&text, "what-happened.txt"),
                (&errors, "error-messages.txt"),
                (&log, "last-hour.log"),
            ] {
                match files.iter().find(|(n, _)| *n == file) {
                    Some((_, t)) => assert!(t == part && q["body"].contains(file), "{}", c.name),
                    None => assert!(q["body"].contains(part.as_str()), "{}: {file}", c.name),
                }
            }
            if std::env::var("AXE_BLESS").is_ok_and(|v| v == "1") {
                (v["url"], v["files"]) = (json!(url), json!(names));
            } else {
                assert_eq!(
                    (url, names),
                    (c.url, c.files.iter().map(|f| &**f).collect())
                );
            }
        }
        if std::env::var("AXE_BLESS").is_ok_and(|v| v == "1") {
            let text = serde_json::to_string_pretty(&all).unwrap();
            std::fs::write(at, format!("{text}\n")).unwrap();
        }
    }

    #[test]
    fn what_is_not_in_the_report_is_not_in_the_issue() {
        let r = Report {
            text: "It hangs".into(),
            by: Some("cos".into()),
            code: "AX-2222".into(),
            ..Report::default()
        };
        let i = r.issue();
        assert_eq!(query(&i.url)["body"], "### What happened?\n\nIt hangs");
        assert!(i.files.is_empty());
        let r = Report {
            screenshot: Some("iVBORw0KGgo=".into()),
            ..r
        };
        assert_eq!(r.issue().url, i.url);
        assert_eq!(r.issue().files[0].0, "screenshot.png");
    }

    #[test]
    fn a_block_of_code_ends_where_it_should() {
        assert_eq!(fenced("a"), "```text\na\n```");
        assert_eq!(fenced("a ```` b"), "`````text\na ```` b\n`````");
    }

    #[test]
    fn hostile_lines_leave_no_text_in_the_log_of_a_report() {
        let dir = tempfile::tempdir().unwrap();
        let at = now();
        let day = chrono::DateTime::from_timestamp(at as i64, 0).unwrap();
        // An agent can write the log's files as well as axe can.
        let lines = [
            json!({"at": at, "run": at, "event": "log_single", "level": MARK, "code": MARK, "line": MARK}),
            json!({"at": at, "run": at, "event": MARK, "text": MARK}),
            json!({"at": at, "run": at, "event": "op_single", "op": "task.add", MARK: MARK, "ms": 7}),
        ];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let name = format!("server-1-{}-1.jsonl", day.format("%Y%m%d"));
        std::fs::write(dir.path().join(name), text).unwrap();
        let mut r = new(&cfg(dir.path()), "It hangs");
        r.activity = activity(dir.path(), at);
        assert_eq!(r.activity.len(), 2, "{:?}", r.activity);
        assert_eq!(r.activity[1]["op"], "task.add");
        // Nor when it is written into the report itself.
        let folder = super::dir(&cfg(dir.path()));
        r.activity.extend(lines);
        keep(&folder, &r).unwrap();
        let r = show(&folder, &r.code).unwrap();
        assert_eq!(r.activity.len(), 4);
        let body = &query(&r.issue().url)["body"];
        assert!(body.contains(" server op_single ms=7"), "{body}");
        for part in ["SECRET", "ann", "plan"] {
            assert!(!body.contains(part), "{body}");
        }
    }

    #[test]
    fn a_line_keeps_only_listed_names_and_numbers() {
        let got = line(&json!({
            "at": 5, "event": "log_single", "level": MARK, "code": MARK, "line": MARK,
            "process": MARK, "run": -1, "extra": 5, "build": 5,
        }));
        let want = json!({"at": 5, "event": "log_single", "level": "other", "code": "other"});
        assert_eq!(got, Some(want));
        assert_eq!(line(&json!({"at": 5, "event": MARK})), None);
        assert_eq!(line(&json!({"event": "log_single"})), None);
        assert_eq!(line(&json!(MARK)), None);
    }

    #[test]
    fn reports_are_kept_listed_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let c = cfg(dir.path());
        let folder = super::dir(&c);
        assert!(list(&folder).is_empty());
        let r = new(&c, "\n  It is slow.\nMore");
        keep(&folder, &r).unwrap();
        let files = attach(&folder, &r.code, &[("a.txt", b"x".to_vec())]);
        let files = files.unwrap().unwrap();
        assert!(files.join("a.txt").is_file());
        let old = Report {
            at: now() - 91 * DAY,
            ..new(&c, "Old")
        };
        keep(&folder, &old).unwrap();
        let all = list(&folder);
        assert_eq!(all, std::slice::from_ref(&r));
        assert_eq!(all[0].title(), "It is slow.");
        assert!(show(&folder, &old.code).is_err());
        assert!(show(&folder, "../../choices").is_err());
        remove(&folder, &r.code).unwrap();
        assert!(list(&folder).is_empty() && !files.exists());
    }

    #[test]
    fn codes_can_be_read_aloud() {
        for _ in 0..100 {
            assert!(is_code(&code()));
        }
        for bad in [
            "AX-7K2", "AX-7K2MM", "ax-7K2M", "AX-7K2O", "AX-7K2U", "AX-....", "",
        ] {
            assert!(!is_code(bad), "{bad}");
        }
    }
}
