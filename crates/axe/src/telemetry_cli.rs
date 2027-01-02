//! The command line's side of telemetry: the notice and the question about
//! Usage (`axe telemetry ask`, and once in `init`, `setup` and `mono`), the
//! switches (`status`, `set`), and problem reports (`axe report`). All of it
//! is about this machine and in files on it, so none of it asks the server.
use std::io::{BufRead as _, IsTerminal as _, Write as _};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use clap::{Subcommand, ValueEnum};
use serde_json::{json, Value};

use crate::client::Client;
use crate::config::{self, Config, Telemetry, TelemetryLevel};
use axe_core::telemetry::child::Start as _;
use axe_core::telemetry::choices::{self, Answer, Choices, Switch};
use axe_core::telemetry::names::Program;
use axe_core::telemetry::report::{self, Report};
use axe_core::telemetry::{now, off_because, send};
use axe_core::version::telemetry_url;

/// How long `axe mono` waits for an answer before it starts.
const MONO_WAITS: Duration = Duration::from_secs(60);
/// What an agent's draft is in a chat: Axe (macOS) shows it with a Review
/// button (`desktop/src/shared/privacy.ts`).
pub const DRAFT_TYPE: &str = "application/vnd.axe.problem-report+json";

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum SwitchName {
    /// Version check and crash reports. Off turns `usage` off too
    Basic,
    /// Which features and models are used, how much is set up (such as bots and
    /// routines), how fast it runs and how much text goes in and out
    Usage,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum OnOff {
    On,
    Off,
}

#[derive(Debug, Clone, Subcommand)]
pub enum ReportCmd {
    /// Write a report yourself. It stays on this machine until you open it
    New {
        /// What happened, in your words. The first line is the issue's title
        #[arg(long)]
        text: String,
        /// Add the last hour of the local activity log
        #[arg(long)]
        activity: bool,
        /// Leave out the version and the system
        #[arg(long)]
        no_system: bool,
    },
    /// Open a report as a filled-in GitHub issue, which is public once you submit it there
    ///
    /// Without a browser on this machine it prints the link. What is too long
    /// for a link is saved to a folder, for you to drag into the issue
    Open { code: String },
    /// Prepare a report for the user, who looks at it in Axe (macOS) and opens the issue (for agents)
    ///
    /// Posts it in the chat, where it has a Review button. Outside a chat it
    /// is kept as a draft on this machine. Nothing is posted on GitHub
    Draft {
        /// What happened. The user reads and can change it
        #[arg(long)]
        text: String,
        /// The chat (default: the run's)
        #[arg(long)]
        chat: Option<String>,
    },
    /// The reports on this machine, newest first
    List {
        #[arg(long)]
        json: bool,
    },
    /// Everything that is in a report
    Show { code: String },
    /// Delete a report from this machine
    Rm { code: String },
}

fn load() -> Result<Telemetry> {
    Ok(Config::load(&config::default_path()?)?.telemetry)
}

fn dir(cfg: &Telemetry) -> PathBuf {
    config::expand_tilde(&cfg.dir)
}

/// Whether this is a run of an agent. What only a person may say yes to is
/// not for it.
fn by_agent(actor: &str) -> bool {
    let set = |k: &str| std::env::var_os(k).is_some_and(|v| !v.is_empty());
    actor.starts_with("agent")
        || actor.starts_with("bot:")
        || ["AXE_TASK", "AXE_BOT", "AXE_SESSION"].into_iter().any(set)
}

/// Axe (macOS) started this process, and shows the notice and the question.
fn under_desktop() -> bool {
    std::env::var_os("AXE_DESKTOP_PROFILE").is_some_and(|v| !v.is_empty())
}

/// Who asks, and so how.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum At {
    /// `axe init` and `axe setup`: when it is due, and with time to answer.
    Setup,
    /// `axe mono`: the same, but it starts without an answer too.
    Mono,
    /// `axe server` and `axe node`: the notice only.
    Daemon,
    /// `axe telemetry ask`: also before the 7 days are over.
    Asked,
}

/// Says what is sent, once, and asks about Usage when that is due. It never
/// fails the command it is part of.
pub fn notice_and_question(cfg: &Telemetry, actor: &str, at: At) {
    if under_desktop() || by_agent(actor) {
        return;
    }
    if let Err(e) = say_and_ask(cfg, at) {
        axe_core::warn!("axe telemetry: {e:#}");
    }
}

/// `axe setup`, which works without a config on this machine too.
pub fn after_setup(actor: &str) {
    if let Ok(cfg) = load() {
        notice_and_question(&cfg, actor, At::Setup);
    }
}

/// Whether a person can answer: a terminal, with axe in its foreground (one
/// started with `&` would be stopped for reading from it).
fn somebody() -> bool {
    std::io::stdin().is_terminal()
        && std::io::stderr().is_terminal()
        // SAFETY: both only read this process's own state.
        && unsafe { libc::tcgetpgrp(libc::STDIN_FILENO) == libc::getpgrp() }
}

fn say_and_ask(cfg: &Telemetry, at: At) -> Result<()> {
    let (notice, usage) = choices::asks(cfg);
    let dir = dir(cfg);
    let c = Choices::read(&dir);
    // A log is not read by everyone: on a terminal it is said again.
    let logged = c.notice_logged && at != At::Daemon && somebody();
    if notice && c.basic != Some(false) && (c.notice_at.is_none() || logged) {
        let text = format!(
            "{}\nChange: axe telemetry set basic off. What is sent: {}",
            choices::NOTICE,
            telemetry_url()
        );
        match at {
            At::Daemon => {
                for l in text.lines() {
                    axe_core::info!("axe: {l}");
                }
                if usage {
                    axe_core::info!("axe: to answer the question about Usage: axe telemetry ask");
                }
            }
            _ => eprintln!("\n{text}"),
        }
        Choices::change(&dir, |c| {
            c.noticed(now());
            c.notice_logged = at == At::Daemon || !somebody();
        })?;
    }
    let again = match at {
        At::Asked if c.usage.is_none() && c.basic != Some(false) => Some(!c.asked.is_empty()),
        _ => c.question(now()),
    };
    match again {
        Some(again) if usage && at != At::Daemon && somebody() => {
            ask(&dir, again, (at == At::Mono).then_some(MONO_WAITS))
        }
        _ => Ok(()),
    }
}

fn ask(dir: &std::path::Path, again: bool, wait: Option<Duration>) -> Result<()> {
    let wording = choices::shown(dir, again, now())?;
    let (title, text) = choices::WORDINGS[usize::from(wording == 2)];
    eprintln!("\n{title}\n{text}");
    eprintln!("Never sent: messages, code, file paths and names.");
    eprintln!("The full list: {}", telemetry_url());
    let mut answer = Answer::Closed;
    for _ in 0..3 {
        eprint!("Share usage? (yes/no) ");
        let _ = std::io::stderr().flush();
        let Some(line) = read_line(wait) else {
            eprintln!();
            break;
        };
        answer = read_answer(&line);
        if answer != Answer::Closed || line.trim().is_empty() {
            break;
        }
    }
    choices::answered(dir, answer, wording, again, now())?;
    eprintln!(
        "{} Change it any time: axe telemetry set usage on|off\n",
        match answer {
            Answer::Yes => "Usage is on. Thank you.",
            Answer::No => "Usage stays off.",
            Answer::Closed => "No answer: Usage stays off.",
        }
    );
    Ok(())
}

/// Only a clear word is an answer. An empty line is none.
fn read_answer(line: &str) -> Answer {
    match line.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" => Answer::Yes,
        "n" | "no" => Answer::No,
        _ => Answer::Closed,
    }
}

/// A line of the terminal, or `None` when it ends or nobody writes one in
/// time.
fn read_line(wait: Option<Duration>) -> Option<String> {
    if let Some(wait) = wait {
        let mut fd = libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one pollfd, alive for the call.
        if unsafe { libc::poll(&mut fd, 1, wait.as_millis() as libc::c_int) } <= 0 {
            return None;
        }
    }
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(n) if n > 0 => Some(line),
        _ => None,
    }
}

/// `axe telemetry ask`.
pub fn ask_now(actor: &str) -> Result<()> {
    if by_agent(actor) {
        bail!("the user answers this, not an agent");
    }
    let cfg = load()?;
    let (_, usage) = choices::asks(&cfg);
    if !usage {
        println!("There is nothing to ask. {}", why_not(&cfg));
        return Ok(());
    }
    let c = Choices::read(&dir(&cfg));
    if c.usage.is_some() || c.basic == Some(false) {
        return status(false);
    }
    if !somebody() {
        bail!("nobody is there to answer. In a script: axe telemetry set usage on|off");
    }
    say_and_ask(&cfg, At::Asked)
}

/// Why nothing, or no Usage, leaves this machine whatever the switches say.
fn why_not(cfg: &Telemetry) -> String {
    let why = match (off_because(cfg), cfg.send) {
        (Some(why), _) => why,
        (None, TelemetryLevel::Off) => "[telemetry] send = \"off\"",
        (None, _) if send::allowed::destination(cfg).is_none() => {
            "this version of axe has no address to send to"
        }
        (None, TelemetryLevel::Basic) => {
            return "[telemetry] send = \"basic\" allows no Usage.".into()
        }
        (None, TelemetryLevel::Usage) => return String::new(),
    };
    format!("Nothing is sent: {why}.")
}

/// `axe telemetry status`.
pub fn status(as_json: bool) -> Result<()> {
    let cfg = load()?;
    let c = Choices::read(&dir(&cfg));
    let basic = c.basic != Some(false);
    let usage = basic && c.usage == Some(true);
    let last = send::last_sent(&cfg);
    let why = why_not(&cfg);
    if as_json {
        let v = json!({
            "basic": basic, "usage": usage, "answered": c.usage.is_some(), "recording": off_because(&cfg).is_none(),
            "maximum": cfg.send, "last_sent": last, "sending": send::describe(&cfg),
            "dir": dir(&cfg), "spec": telemetry_url(),
        });
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    let on = |b: bool| if b { "on" } else { "off" };
    println!("basic    {:<4} version check and crash reports", on(basic));
    println!(
        "usage    {:<4} features and models used, number of bots, routines and the like, speed, amount of text and run results",
        on(usage)
    );
    if !why.is_empty() {
        println!("{why}");
    }
    println!("Last sent: {}", last.map_or("never".into(), time));
    println!("Recorded on this machine: axe telemetry inspect");
    println!("What is sent: {}", telemetry_url());
    Ok(())
}

fn time(at: u64) -> String {
    chrono::DateTime::from_timestamp(at as i64, 0)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_default()
}

/// `axe telemetry set`.
pub fn set(actor: &str, switch: SwitchName, to: OnOff) -> Result<()> {
    if by_agent(actor) {
        bail!("the user decides this, not an agent");
    }
    let cfg = load()?;
    let on = matches!(to, OnOff::On);
    let d = dir(&cfg);
    if on && !matches!(switch, SwitchName::Basic) && Choices::read(&d).basic == Some(false) {
        bail!("it needs Basic: axe telemetry set basic on");
    }
    let switch = match switch {
        SwitchName::Basic => Switch::Basic,
        SwitchName::Usage => Switch::Usage,
    };
    Choices::change(&d, |c| c.set(switch, on, now()))?;
    status(false)
}

/// `axe report`.
pub fn report(client: &dyn Fn() -> Client, actor: &str, command: &ReportCmd) -> Result<()> {
    let cfg = load()?;
    let kept = report::dir(&cfg);
    let agent = by_agent(actor);
    match command {
        ReportCmd::New {
            text,
            activity,
            no_system,
        } => {
            if agent {
                bail!("a report in the user's name is theirs to write; `axe report draft` prepares one for them");
            }
            let mut r = report::new(&cfg, given(text)?);
            if *activity {
                r.activity = report::activity(&dir(&cfg), now());
            }
            if *no_system {
                r.system = None;
            }
            report::keep(&kept, &r)?;
            println!("Draft {0}. All of it: axe report show {0}", r.code);
            println!("Open it as a GitHub issue: axe report open {}", r.code);
        }
        ReportCmd::Open { code } => {
            if agent {
                bail!("the user opens the issue, not an agent");
            }
            open(&kept, report::show(&kept, code)?)?;
        }
        ReportCmd::Draft { text, chat } => {
            let text = given(text)?;
            let chat = match chat {
                Some(c) => Some(crate::cli::chat_id(c)?),
                None => crate::cli::context_chat(),
            };
            if let Some(chat) = chat {
                let id = post_draft(&client(), chat, text)?;
                println!("The user can review it in chat {chat} (#{id}). Nothing is on GitHub yet");
                return Ok(());
            }
            let set = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
            let r = Report {
                agent: true,
                by: set("AXE_BOT").or_else(|| set("AXE_TASK").map(|t| format!("task {t}"))),
                ..report::new(&cfg, text)
            };
            report::keep(&kept, &r)?;
            println!(
                "Draft {}. The user can review it and open the issue in Axe (macOS) on this \
                 machine, under Settings, Privacy. Nothing is on GitHub yet",
                r.code
            );
        }
        ReportCmd::List { json: as_json } => {
            let all = report::list(&kept);
            if *as_json {
                println!("{}", serde_json::to_string_pretty(&all)?);
                return Ok(());
            }
            if all.is_empty() {
                println!("no reports");
            }
            for r in all {
                let state = match r.opened_at {
                    Some(at) => format!("opened on GitHub {}", time(at)),
                    None => "draft".into(),
                };
                let by = r.by.as_ref().map_or(String::new(), |b| format!("  by {b}"));
                println!("{}  {}  {}  ({state}){by}", r.code, time(r.at), r.title());
            }
        }
        ReportCmd::Show { code } => {
            let r = report::show(&kept, code)?;
            println!("{}", serde_json::to_string_pretty(&r)?);
        }
        ReportCmd::Rm { code } => {
            if agent {
                bail!("the user deletes reports, not an agent");
            }
            report::remove(&kept, code)?;
            println!("deleted {code} from this machine");
        }
    }
    Ok(())
}

/// `axe report open`.
fn open(kept: &std::path::Path, mut r: Report) -> Result<()> {
    if r.agent {
        // The app hides names and paths in what an agent wrote, and shows the
        // result first.
        bail!(
            "an agent wrote {}: review it in Axe (macOS), under Settings, Privacy",
            r.code
        );
    }
    let issue = r.issue();
    let files = report::attach(kept, &r.code, &issue.files)?;
    r.opened_at = Some(now());
    report::keep(kept, &r)?;
    if browse(&issue.url) {
        println!("A new GitHub issue is open in your browser.");
    } else {
        println!("Open this link for a new GitHub issue:\n\n{}\n", issue.url);
    }
    println!("The issue is public once you submit it there.");
    if let Some(folder) = files {
        println!("\nThese files are not in the link. Drag them into the issue:");
        for (name, _) in &issue.files {
            println!("  {}", folder.join(name).display());
        }
    }
    println!(
        "\nFor a security problem, use the private form instead: {}",
        report::SECURITY
    );
    Ok(())
}

/// Opens `url` in the user's browser. False: there is none here.
fn browse(url: &str) -> bool {
    let set = |k: &str| std::env::var_os(k).is_some_and(|v| !v.is_empty());
    let program = match std::env::consts::OS {
        "macos" if !set("SSH_CONNECTION") => "/usr/bin/open",
        "linux" if set("DISPLAY") || set("WAYLAND_DISPLAY") => "xdg-open",
        _ => return false,
    };
    let mut c = std::process::Command::new(program);
    c.arg(url).stdin(std::process::Stdio::null());
    c.stdout(std::process::Stdio::null());
    c.stderr(std::process::Stdio::null());
    let Ok(mut child) = c.spawn_as(Program::Tool) else {
        return false;
    };
    // One that still runs after this is the browser itself.
    for _ in 0..30 {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => return false,
        }
    }
    true
}

fn given(text: &str) -> Result<&str> {
    let text = text.trim();
    if text.is_empty() {
        bail!("say what happened");
    }
    if text.len() > report::MAX_TEXT {
        bail!("the text is over {} bytes", report::MAX_TEXT);
    }
    Ok(text)
}

/// The draft as a message with a file that Axe (macOS) shows as a card.
fn post_draft(c: &Client, chat: i64, text: &str) -> Result<Value> {
    let draft = json!({"v": 1, "text": text}).to_string();
    let part = std::env::temp_dir().join(format!("axe-report-{}.json", uuid::Uuid::new_v4()));
    std::fs::write(&part, &draft).with_context(|| format!("write {}", part.display()))?;
    let blob = c.put_blob(&part, DRAFT_TYPE);
    let _ = std::fs::remove_file(&part);
    let v: Value = c.send(
        "POST",
        &format!("/api/chats/{chat}/messages"),
        json!({
            "text": "I prepared a problem report about Axe. Review it, then open it as a GitHub issue. Nothing is public until you submit it there.",
            "attachments": [{"sha256": blob?["sha256"], "name": "problem-report.json",
                "mime": DRAFT_TYPE, "size": draft.len()}],
            "idempotency_key": format!("report-{}", uuid::Uuid::new_v4()),
            "client": crate::cli::HEADLESS_CLI,
            "client_version": axe_core::version::VERSION,
        }),
    )?;
    Ok(v["id"].clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_clear_word_is_an_answer() {
        for (line, want) in [
            ("y\n", Answer::Yes),
            (" YES \n", Answer::Yes),
            ("n\n", Answer::No),
            ("No\n", Answer::No),
            ("\n", Answer::Closed),
            ("sure\n", Answer::Closed),
        ] {
            assert_eq!(read_answer(line), want, "{line:?}");
        }
    }
}
