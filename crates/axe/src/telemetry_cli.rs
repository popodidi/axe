//! The command line's side of telemetry: the notice and the question about
//! Usage (`axe telemetry ask`, and once in `init`, `setup` and `mono`), the
//! switches (`status`, `set`), and problem reports (`axe report`). All of it
//! is about this machine and in files on it, so none of it asks the server.
use std::io::{BufRead as _, IsTerminal as _, Write as _};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axe_telemetry::report::{self as format, Sent};
use clap::builder::PossibleValuesParser;
use clap::{Subcommand, ValueEnum};
use serde_json::{json, Value};

use crate::client::{Client, ClientError};
use crate::config::{self, Config, Telemetry, TelemetryLevel};
use axe_core::telemetry::choices::{self, Answer, Choices, Switch};
use axe_core::telemetry::report::{self, Kept};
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
    /// Which features are used and how fast they run
    Usage,
    /// Agents may send problem reports without text on their own
    Reports,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum OnOff {
    On,
    Off,
}

#[derive(Debug, Clone, Subcommand)]
pub enum ReportCmd {
    /// Write a report yourself. It is a draft on this machine until you send it
    New {
        /// What happened, in your words. It is sent as you write it
        #[arg(long)]
        text: String,
        #[arg(long, value_parser = PossibleValuesParser::new(format::problems()), default_value = "other", hide_possible_values = true)]
        problem: String,
        #[arg(long, value_parser = PossibleValuesParser::new(format::areas()), default_value = "other", hide_possible_values = true)]
        area: String,
        /// Leave out the last hour of the local activity log
        #[arg(long)]
        no_activity: bool,
        /// Leave out the version and the system
        #[arg(long)]
        no_system: bool,
    },
    /// Prepare a report for the user, who looks at it in Axe (macOS) and sends it (for agents)
    ///
    /// Posts it in the chat, where it has a Review button. Outside a chat it
    /// is kept as a draft on this machine. Nothing is sent
    Draft {
        /// What kind of problem it is
        #[arg(long, value_parser = PossibleValuesParser::new(format::problems()))]
        problem: String,
        /// Which part of Axe it is about
        #[arg(long, value_parser = PossibleValuesParser::new(format::areas()))]
        area: String,
        /// What happened. The user reads and can change it
        #[arg(long)]
        text: String,
        /// The chat (default: the run's)
        #[arg(long)]
        chat: Option<String>,
    },
    /// Send a report without any text, if the user allowed it (for agents)
    ///
    /// It has the two names, the version, the system and the last hour of
    /// the activity log. Each problem once a day, and five in all
    Auto {
        /// What kind of problem it is
        #[arg(long, value_parser = PossibleValuesParser::new(format::problems()))]
        problem: String,
        /// Which part of Axe it is about
        #[arg(long, value_parser = PossibleValuesParser::new(format::areas()))]
        area: String,
    },
    /// The reports on this machine, newest first: drafts and what was sent
    List {
        #[arg(long)]
        json: bool,
    },
    /// Everything that is in a report
    Show { code: String },
    /// Send a draft, or try again
    Send { code: String },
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
            "basic": basic, "usage": usage, "reports": c.auto_reports,
            "answered": c.usage.is_some(), "recording": off_because(&cfg).is_none(),
            "maximum": cfg.send, "last_sent": last, "sending": send::describe(&cfg),
            "dir": dir(&cfg), "spec": telemetry_url(),
        });
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    let on = |b: bool| if b { "on" } else { "off" };
    println!("basic    {:<4} version check and crash reports", on(basic));
    println!(
        "usage    {:<4} features used and how fast they run",
        on(usage)
    );
    println!(
        "reports  {:<4} agents may send problem reports without text",
        on(c.auto_reports)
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
        SwitchName::Reports => Switch::Reports,
    };
    Choices::change(&d, |c| c.set(switch, on, now()))?;
    status(false)
}

/// `axe report`.
pub fn report(client: &dyn Fn() -> Client, actor: &str, command: &ReportCmd) -> Result<()> {
    let cfg = load()?;
    let kept = report::dir(&cfg);
    let agent = by_agent(actor);
    let who = || {
        let bot = std::env::var("AXE_BOT").ok().filter(|b| !b.is_empty());
        let task = std::env::var("AXE_TASK").ok().filter(|t| !t.is_empty());
        bot.or_else(|| task.map(|t| format!("task {t}")))
    };
    match command {
        ReportCmd::New {
            text,
            problem,
            area,
            no_activity,
            no_system,
        } => {
            if agent {
                bail!("a report in the user's name is theirs to write; `axe report draft` prepares one for them");
            }
            let mut r = report::new(&cfg, Sent::Person, problem, area);
            r.text = given(text)?;
            if *no_activity {
                r.activity.clear();
            }
            if *no_system {
                r.system = None;
            }
            let k = Kept {
                report: r.json(),
                by: None,
                sent_at: None,
                failed: None,
            };
            r.write()?;
            report::keep(&kept, &k)?;
            println!("Draft {}. Look at all of it: axe report show {0}", k.code());
            match send::allowed::destination(&cfg) {
                Some(_) => println!("Send it: axe report send {}", k.code()),
                None => println!("It stays here: this version of axe has no address to send to"),
            }
        }
        ReportCmd::Draft {
            problem,
            area,
            text,
            chat,
        } => {
            let text = given(text)?;
            let chat = match chat {
                Some(c) => Some(crate::cli::chat_id(c)?),
                None => crate::cli::context_chat(),
            };
            if let Some(chat) = chat {
                let id = post_draft(&client(), chat, problem, area, &text)?;
                println!("The user can review it in chat {chat} (#{id}). Nothing was sent");
                return Ok(());
            }
            let mut r = report::new(&cfg, Sent::Agent, problem, area);
            r.text = text;
            r.write()?;
            let k = Kept {
                report: r.json(),
                by: who(),
                sent_at: None,
                failed: None,
            };
            report::keep(&kept, &k)?;
            println!(
                "Draft {}. The user can review and send it in Axe (macOS) on this machine, under \
                 Settings, Privacy. Nothing was sent",
                k.code()
            );
        }
        ReportCmd::Auto { problem, area } => {
            server_allows(&cfg, &client())?;
            let k = report::automatic(&cfg, problem, area, who())?;
            sent(&k)?;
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
            for k in all {
                let at = k.report["at"].as_u64().unwrap_or(0);
                let state = match (k.sent_at, &k.failed) {
                    (Some(at), _) => format!("sent {}", time(at)),
                    (None, Some(why)) => format!("not sent: {why}"),
                    (None, None) => "draft".into(),
                };
                let by = k.by.as_ref().map_or(String::new(), |b| format!("  by {b}"));
                println!("{}  {}  {}  ({state}){by}", k.code(), time(at), k.title());
            }
        }
        ReportCmd::Show { code } => {
            let k = report::show(&kept, code)?;
            println!("{}", serde_json::to_string_pretty(&k)?);
        }
        ReportCmd::Send { code } => {
            let mut k = report::show(&kept, code)?;
            match k.report()?.sent {
                Sent::Automatic => {
                    if agent {
                        if let Some(why) = report::automatic_off(&cfg) {
                            bail!("not sent: {why}");
                        }
                        server_allows(&cfg, &client())?;
                    }
                }
                _ if agent => bail!("the user sends this one, not an agent"),
                // The app hides names and paths in what an agent wrote, and
                // shows the result first.
                Sent::Agent => bail!(
                    "an agent wrote {code}: review and send it in Axe (macOS), under Settings, Privacy"
                ),
                Sent::Person => {}
            }
            report::send(&cfg, &mut k)?;
            sent(&k)?;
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

/// The admin of the axe server this agent works for may allow less than its
/// user does. A server that does not answer has allowed nothing.
fn server_allows(cfg: &Telemetry, c: &Client) -> Result<()> {
    if report::automatic_off(cfg).is_some() {
        // That is the reason to give.
        return Ok(());
    }
    let r = c.get_timeout::<Value>("/api/telemetry", &[], Some(Duration::from_secs(5)));
    let code = |e: &anyhow::Error| e.downcast_ref::<ClientError>().and_then(|e| e.code);
    let draft = "`axe report draft` prepares one for the user to look at and send";
    match r {
        Ok(v) if v["max"] == "usage" => Ok(()),
        Ok(_) => bail!("not sent: {}. {draft}", report::SERVER_LESS),
        // An older server has no maximum.
        Err(e) if matches!(code(&e), Some(404 | 405)) => Ok(()),
        Err(e) => bail!(
            "not sent: the axe server did not say whether its admin allows it ({e:#}). {draft}"
        ),
    }
}

fn given(text: &str) -> Result<String> {
    let text = text.trim();
    if text.is_empty() {
        bail!("say what happened");
    }
    if text.len() > format::MAX_TEXT {
        bail!("the text is over {} bytes", format::MAX_TEXT);
    }
    Ok(text.to_string())
}

fn sent(k: &Kept) -> Result<()> {
    match &k.failed {
        None => println!("Sent. Its code is {}", k.code()),
        Some(why) => bail!(
            "{} was not sent: {why}. It is kept as a draft; try again: axe report send {0}",
            k.code()
        ),
    }
    Ok(())
}

/// The draft as a message with a file that Axe (macOS) shows as a card.
fn post_draft(c: &Client, chat: i64, problem: &str, area: &str, text: &str) -> Result<Value> {
    let draft = json!({"v": 1, "problem": problem, "area": area, "text": text}).to_string();
    let part = std::env::temp_dir().join(format!("axe-report-{}.json", uuid::Uuid::new_v4()));
    std::fs::write(&part, &draft).with_context(|| format!("write {}", part.display()))?;
    let blob = c.put_blob(&part, DRAFT_TYPE);
    let _ = std::fs::remove_file(&part);
    let v: Value = c.send(
        "POST",
        &format!("/api/chats/{chat}/messages"),
        json!({
            "text": "I prepared a problem report about Axe. Nothing is sent until you review it and press Send.",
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
