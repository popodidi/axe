//! Problem reports made on this machine: what is in one, where it is kept,
//! and how it is sent (`axe report`, and Axe (macOS) with the same files,
//! `desktop/src/main/telemetry/reports.ts`). The format and its rules are the
//! public `axe_telemetry::report`.
//!
//! Every report is a file, `<dir>/reports/<code>.json`, for 90 days: a draft
//! until it is sent, and what was sent after.
use std::io::Write as _;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use axe_telemetry::report::{self, Report, Sent, System};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::child::Start as _;
use super::choices::Choices;
use super::names::Program;
use super::send::allowed;
use super::send::carrier::{answered, Answer};
use super::store::{self, DAY};
use super::{expand_tilde, now};
use crate::config::{Telemetry, TelemetryLevel};
use crate::proxy;

const HOUR: u64 = 3600;
const KEEP: u64 = 90 * DAY;
/// What an agent may send on its own in a day (UTC).
pub const A_DAY: u32 = 5;
/// The last hour in one report.
const ACTIVITY_BYTES: usize = 1 << 20;

/// A report as it is kept.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Kept {
    /// `Report::json`.
    pub report: Value,
    /// Who prepared it, for the user: a bot's name. Never sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// Not set: it is a draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<u64>,
    /// Why the last try did not send it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
}

impl Kept {
    pub fn code(&self) -> &str {
        self.report["code"].as_str().unwrap_or_default()
    }

    pub fn report(&self) -> Result<Report> {
        Ok(Report::read(self.report.to_string().as_bytes())?)
    }

    /// `Not updating, tasks`, or the first line of what a person wrote.
    pub fn title(&self) -> String {
        let text = self.report["text"].as_str().unwrap_or_default();
        if let Some(l) = text.lines().find(|l| !l.trim().is_empty()) {
            let l = l.trim();
            return match l.char_indices().nth(80) {
                Some((i, _)) => format!("{}…", &l[..i]),
                None => l.to_string(),
            };
        }
        let of = |k: &str| self.report[k].as_str().unwrap_or("other").replace('_', " ");
        let title = format!("{}, {}", of("problem"), of("area"));
        title[..1].to_uppercase() + &title[1..]
    }
}

pub fn dir(cfg: &Telemetry) -> PathBuf {
    expand_tilde(&cfg.dir).join("reports")
}

fn id() -> [u8; 16] {
    *uuid::Uuid::new_v4().as_bytes()
}

/// A new report without any text: the version, the system and the last hour.
pub fn new(cfg: &Telemetry, sent: Sent, problem: &str, area: &str) -> Report {
    let listed = |list: &'static [&'static str], name: &str| {
        let found = list.iter().find(|n| **n == name);
        found.copied().unwrap_or("other")
    };
    let folder = dir(cfg);
    let free = |i: &[u8; 16]| !folder.join(format!("{}.json", report::code(i))).exists();
    let id = std::iter::repeat_with(id).take(100).find(free);
    let activity = activity(&expand_tilde(&cfg.dir), now());
    let app = |v: &Value| store::PROCESSES.into_iter().find(|p| v["process"] == *p);
    Report {
        id: id.unwrap_or_else(self::id),
        at: now(),
        sent,
        problem: listed(report::problems(), problem),
        area: listed(report::areas(), area),
        text: String::new(),
        system: Some(system(activity.iter().rev().find_map(app))),
        activity,
        errors: Vec::new(),
        screenshot: None,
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
            report::line(&l)
        })
        .take_while(|l| {
            let bytes = l.to_string().len() + 1;
            let fits = bytes <= left;
            left = left.saturating_sub(bytes);
            fits
        })
        .take(report::MAX_ACTIVITY)
        .collect();
    out.reverse();
    out
}

fn system(app: Option<&'static str>) -> System {
    let f = super::send::from(app.unwrap_or("other"));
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
    System {
        app: f.app,
        version: f.version,
        release: f.release,
        os: f.os,
        os_version: version
            .map(|v| v.trim().to_string())
            .filter(digits)
            .unwrap_or_default(),
        arch: f.arch,
    }
}

/// Keeps `k`, new or changed, whole.
pub fn keep(dir: &Path, k: &Kept) -> Result<()> {
    let code = k.code();
    if !report::is_code(code) {
        bail!("{code:?} is not a report's code");
    }
    let at = dir.join(format!("{code}.json"));
    let part = dir.join(format!("{code}.{}.new", uuid::Uuid::new_v4().simple()));
    let write = || {
        super::choices::private_dir(dir)?;
        let mut f = store::private().write(true).create_new(true).open(&part)?;
        f.write_all(serde_json::to_string(k)?.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&part, &at)?;
        anyhow::Ok(())
    };
    write()
        .inspect_err(|_| drop(std::fs::remove_file(&part)))
        .with_context(|| format!("write {}", at.display()))
}

/// The report with that code, if there is one.
pub fn show(dir: &Path, code: &str) -> Result<Kept> {
    if !report::is_code(code) {
        bail!("{code:?} is not a report's code (AX-7K2M)");
    }
    let at = dir.join(format!("{code}.json"));
    let text = std::fs::read(&at).with_context(|| format!("there is no report {code}"))?;
    let k: Kept = serde_json::from_slice(&text).with_context(|| format!("read {code}"))?;
    Ok(k)
}

/// Every report that is kept, newest first. Those past 90 days are deleted.
pub fn list(dir: &Path) -> Vec<Kept> {
    let files = std::fs::read_dir(dir).into_iter().flatten().flatten();
    let codes = files.filter_map(|f| {
        let name = f.file_name().into_string().ok()?;
        Some(name.strip_suffix(".json")?.to_string())
    });
    let mut all: Vec<Kept> = codes.filter_map(|c| show(dir, &c).ok()).collect();
    let old = now().saturating_sub(KEEP);
    all.retain(|k| {
        let fresh = k.report["at"].as_u64().unwrap_or(0) >= old;
        if !fresh {
            let _ = remove(dir, k.code());
        }
        fresh
    });
    all.sort_by_key(|k| std::cmp::Reverse(k.report["at"].as_u64()));
    all
}

pub fn remove(dir: &Path, code: &str) -> Result<()> {
    show(dir, code)?;
    std::fs::remove_file(dir.join(format!("{code}.json"))).with_context(|| format!("delete {code}"))
}

/// Sends `k` and keeps it: as sent, or as a draft that says why not. `Err`
/// only when it could not be tried or not be kept.
pub fn send(cfg: &Telemetry, k: &mut Kept) -> Result<()> {
    let Some(to) = allowed::destination(cfg) else {
        bail!("this version of axe has no address to send to");
    };
    if k.sent_at.is_some() {
        bail!("{} was sent already", k.code());
    }
    let report = k.report()?;
    let bytes = report.write()?;
    // Before it goes out: whatever happens then, it is still there.
    keep(&dir(cfg), k)?;
    let url = format!("{to}{}", report::PATH);
    let agent = proxy::own_agent_builder(&url, &proxy::Roots::Web, false)
        .timeout_connect(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(60))
        .redirects(0)
        .user_agent("axe")
        .build();
    let req = agent.post(&url).set("Content-Type", report::CONTENT_TYPE);
    k.failed = match answered(req.send_bytes(&bytes)) {
        Answer::Stored(r) if r.batch_id == report.id => {
            k.sent_at = Some(now());
            None
        }
        Answer::Stored(_) => Some("the answer is about something else".into()),
        Answer::Refused => Some("the server does not accept it".into()),
        Answer::NotYet => Some(NO_ANSWER.into()),
        Answer::Later { why, .. } => Some(of_server(why)),
    };
    keep(&dir(cfg), k)
}

const NO_ANSWER: &str = "Axe could not reach the server";

/// A reason of the sender's, which says "it" for the destination, in a
/// sentence that did not name one.
fn of_server(why: &str) -> String {
    if why == "it could not be reached" {
        return NO_ANSWER.into();
    }
    if let Some(rest) = why.strip_prefix("it ") {
        return format!("the server {rest}");
    }
    why.strip_prefix("its ")
        .map_or_else(|| why.into(), |rest| format!("the server's {rest}"))
}

/// Why an agent may not send a report on its own, if so. A person's yes, and
/// everything that turns telemetry off, count here.
pub fn automatic_off(cfg: &Telemetry) -> Option<&'static str> {
    if let Some(why) = super::off_because(cfg) {
        return Some(why);
    }
    if cfg.send != TelemetryLevel::Usage {
        return Some("[telemetry] send does not allow it");
    }
    let choices = Choices::read(&expand_tilde(&cfg.dir));
    if !choices.auto_reports || choices.basic == Some(false) {
        return Some("the user did not allow it");
    }
    if allowed::most(cfg) != TelemetryLevel::Usage {
        return Some(SERVER_LESS);
    }
    match allowed::destination(cfg) {
        None => Some("this version of axe has no address to send to"),
        Some(_) => None,
    }
}

/// Why, when an axe server's admin allows less than Usage.
pub const SERVER_LESS: &str = "the admin of an axe server you use turned it off";

/// Takes one of the day's places for an automatic report about this problem.
/// The empty files that mark them are made in one step, so agents that report
/// at the same time cannot take more.
fn take_place(dir: &Path, problem: &str, area: &str, now: u64) -> Result<()> {
    let today = now / DAY;
    let all = dir.join("automatic");
    for old in std::fs::read_dir(&all).into_iter().flatten().flatten() {
        let day = old.file_name().to_str().and_then(|n| n.parse::<u64>().ok());
        if day.is_some_and(|d| d + 1 < today) {
            let _ = std::fs::remove_dir_all(old.path());
        }
    }
    let day = all.join(today.to_string());
    super::choices::private_dir(&day)?;
    let take = |name: String| -> Result<bool> {
        let made = store::private()
            .write(true)
            .create_new(true)
            .open(day.join(name));
        match made {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e).context("note the report"),
        }
    };
    let about = format!("{problem}-{area}");
    if !take(about.clone())? {
        bail!("this problem was reported today already ({problem}, {area})");
    }
    for n in 1..=A_DAY {
        if take(format!("{n}"))? {
            return Ok(());
        }
    }
    let _ = std::fs::remove_file(day.join(about));
    bail!("{A_DAY} automatic reports were sent today, which is the most")
}

/// An agent's own report. What it says about the problem are two names of
/// the public lists: there is no way to hand over text.
pub fn automatic(cfg: &Telemetry, problem: &str, area: &str, by: Option<String>) -> Result<Kept> {
    if let Some(why) = automatic_off(cfg) {
        bail!("not sent: {why}. `axe report draft` prepares one for the user to look at and send");
    }
    let report = new(cfg, Sent::Automatic, problem, area);
    take_place(&dir(cfg), report.problem, report.area, now())?;
    let mut k = Kept {
        report: report.json(),
        by,
        sent_at: None,
        failed: None,
    };
    send(cfg, &mut k)?;
    Ok(k)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Text an agent, or a page it read, may try to get out.
    const MARK: &str = "ghp_SECRET \n/Users/ann/plan.md";

    fn cfg(dir: &Path) -> Telemetry {
        Telemetry {
            dir: dir.display().to_string(),
            ..Telemetry::default()
        }
    }

    #[test]
    fn hostile_input_leaves_no_text_in_an_automatic_report() {
        let dir = tempfile::tempdir().unwrap();
        let at = now();
        let day = chrono::DateTime::from_timestamp(at as i64, 0).unwrap();
        // The agent can write the log's files as well as axe can.
        let lines = [
            json!({"at": at, "run": at, "event": "log_single", "level": MARK, "code": MARK, "line": MARK}),
            json!({"at": at, "run": at, "event": MARK, "text": MARK}),
            json!({"at": at, "run": at, "event": "op_single", "op": "task.add", MARK: MARK, "ms": 7}),
        ];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let name = format!("server-1-{}-1.jsonl", day.format("%Y%m%d"));
        std::fs::write(dir.path().join(name), text).unwrap();
        let r = new(&cfg(dir.path()), Sent::Automatic, MARK, MARK);
        assert_eq!((r.problem, r.area), ("other", "other"));
        assert_eq!(r.activity.len(), 2, "{:?}", r.activity);
        assert_eq!(r.activity[1]["op"], "task.add");
        let sent = String::from_utf8(r.write().unwrap()).unwrap();
        for part in ["SECRET", "ann", "plan"] {
            assert!(!sent.contains(part), "{sent}");
        }
    }

    #[test]
    fn a_server_that_allows_less_is_respected() {
        use TelemetryLevel::{Basic, Off, Usage};
        let dir = tempfile::tempdir().unwrap();
        let mut c = cfg(dir.path());
        assert_eq!(allowed::most(&c), Usage);
        let at = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        for (text, most) in [
            ("{}", Usage),
            (r#"{"a":"usage"}"#, Usage),
            (r#"{"a":"usage","b":"basic"}"#, Basic),
            (r#"{"a":"basic","b":"off"}"#, Off),
            (r#"{"a":"some"}"#, Off),
            ("", Off),
        ] {
            at("servers-axe.json", text);
            assert_eq!(allowed::most(&c), most, "{text}");
        }
        at("servers-axe.json", r#"{"a":"usage"}"#);
        at("servers-edge.json", r#"{"b":"basic"}"#);
        let yes = Choices {
            notice_at: Some(5),
            usage: Some(true),
            usage_at: Some(6),
            ..Choices::default()
        };
        let a = allowed::allowed(&c, &yes);
        assert_eq!((a.basic_since, a.usage_since), (Some(5), None));
        at("servers-edge.json", r#"{"b":"off"}"#);
        assert_eq!(allowed::allowed(&c, &yes).basic_since, None);
        std::fs::remove_file(dir.path().join("servers-edge.json")).unwrap();
        c.send = Basic;
        assert_eq!(allowed::most(&c), Basic);
    }

    #[test]
    fn one_a_day_for_a_problem_and_five_in_all() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let t = 1000 * DAY;
        take_place(d, "slow", "chat", t).unwrap();
        assert!(take_place(d, "slow", "chat", t + 5).is_err());
        for area in ["tasks", "docs", "runs", "bots"] {
            take_place(d, "slow", area, t).unwrap();
        }
        let e = take_place(d, "crash", "chat", t).unwrap_err().to_string();
        assert!(e.contains("5 automatic reports"), "{e}");
        // Tomorrow is a new day, also for the one that found no place.
        take_place(d, "crash", "chat", t + DAY).unwrap();
        take_place(d, "slow", "chat", t + DAY).unwrap();
        take_place(d, "slow", "chat", t + 3 * DAY).unwrap();
        let days = std::fs::read_dir(d.join("automatic")).unwrap().count();
        assert_eq!(days, 1);
    }

    #[test]
    fn at_the_same_time_no_more_are_sent() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let taken = std::sync::atomic::AtomicU32::new(0);
        std::thread::scope(|s| {
            for area in report::areas() {
                let taken = &taken;
                s.spawn(move || {
                    if take_place(d, "slow", area, DAY).is_ok() {
                        taken.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    }
                });
            }
        });
        assert_eq!(taken.into_inner(), A_DAY);
    }

    #[test]
    fn reports_are_kept_listed_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let c = cfg(dir.path());
        let folder = super::dir(&c);
        assert!(list(&folder).is_empty());
        let mut r = new(&c, Sent::Person, "slow", "chat");
        r.text = "\n  It is slow.\nMore".into();
        let k = |r: &Report| Kept {
            report: r.json(),
            by: None,
            sent_at: None,
            failed: None,
        };
        keep(&folder, &k(&r)).unwrap();
        let mut old = new(&c, Sent::Automatic, "slow", "remote_control");
        old.at = now() - 91 * DAY;
        assert_eq!(k(&old).title(), "Slow, remote control");
        keep(&folder, &k(&old)).unwrap();
        let all = list(&folder);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].title(), "It is slow.");
        assert_eq!(all[0].report().unwrap(), r);
        assert!(show(&folder, &old.code()).is_err());
        assert!(show(&folder, "../../choices").is_err());
        remove(&folder, &r.code()).unwrap();
        assert!(list(&folder).is_empty());
    }

    #[test]
    fn a_report_that_cannot_be_sent_stays_a_draft() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = cfg(dir.path());
        let mut k = Kept {
            report: new(&c, Sent::Person, "slow", "chat").json(),
            by: None,
            sent_at: None,
            failed: None,
        };
        let e = send(&c, &mut k).unwrap_err().to_string();
        assert!(e.contains("no address"), "{e}");
        // A port nobody listens on.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        c.endpoint = format!("http://{}", free.local_addr().unwrap());
        drop(free);
        send(&c, &mut k).unwrap();
        let kept = show(&super::dir(&c), k.code()).unwrap();
        assert_eq!(kept.sent_at, None);
        assert_eq!(
            kept.failed.as_deref(),
            Some("Axe could not reach the server")
        );
    }

    #[test]
    fn a_reason_names_who_it_is_about() {
        for (why, says) in [
            ("it asked to wait", "the server asked to wait"),
            (
                "its address was not found",
                "the server's address was not found",
            ),
            ("no answer in time", "no answer in time"),
        ] {
            assert_eq!(of_server(why), says);
        }
    }
}
