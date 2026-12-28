//! Progressive setup (store doc
//! harvis/docs/decisions/axe-channels-and-cloud-login.md §3.6, task 2996):
//! the readiness of the steps that unlock more of axe (a node, a runtime, a
//! bot, a channel), derived on each call from state that exists anyway. The
//! only thing stored is what the owner dismissed (the start panel), in
//! `setup.json` next to the database.
//!
//! A step is `done`, `todo`, `blocked` (a step it needs is not done) or
//! `attention` (it was done and broke: a runtime that needs a login again, a
//! channel in error, a node that stopped reporting).
//!
//! Work (tasks, goals, routines, services, tunnels) is owned by a bot (store
//! doc harvis/docs/decisions/axe-bot-owned-primitives.md), so the bot step
//! needs nothing before it and suggests `cos`; after an upgrade, open work
//! no bot owns is an `owners` step with the command that gives each item a
//! bot.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const DONE: &str = "done";
pub const TODO: &str = "todo";
pub const BLOCKED: &str = "blocked";
pub const ATTENTION: &str = "attention";

/// What the owner may dismiss: the portal's start panel.
pub const DISMISSIBLE: &[&str] = &["start_panel"];

/// One step of the checklist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Step {
    pub id: String,
    pub state: String,
    /// The steps it waits on when `blocked`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<String>,
    /// What it unlocks, when it is not done yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unlocks: Vec<String>,
    /// One line on its current state.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

/// `GET /api/setup`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Setup {
    pub steps: Vec<Step>,
    pub dismissed: Vec<String>,
}

/// The node as the server sees it.
#[derive(Debug, Clone, Default)]
pub struct NodeSeen {
    /// Connected now, or reported within the staleness window.
    pub online: bool,
    /// A node has registered with this server (its lease row exists).
    pub ever: bool,
    /// Seconds since its last report, when one came since the server started.
    pub report_age: Option<u64>,
    /// Linked to the server and not reported yet: starting.
    pub starting: bool,
}

/// The state readiness is derived from.
#[derive(Debug, Clone, Default)]
pub struct Inputs {
    pub node: NodeSeen,
    /// The runtimes of the node's last report (`runtime::view`'s `runtimes`).
    pub runtimes: Vec<Value>,
    /// Bot names.
    pub bots: Vec<String>,
    /// Channels as `(bot, state, username, last_error)`.
    pub channels: Vec<(String, String, Option<String>, Option<String>)>,
    /// Open work no bot owns (from before task 3390), each as the command
    /// that gives it one ([`unowned_work`]).
    pub unowned: Vec<String>,
}

/// Open work no active bot can act on, from before every work item was
/// bot-owned: each as the exact command that gives it a bot (`bot:<name>`
/// left for the owner to fill in).
pub fn unowned_work(conn: &rusqlite::Connection) -> anyhow::Result<Vec<String>> {
    let rows = |sql: &str| -> anyhow::Result<Vec<String>> {
        Ok(conn
            .prepare(sql)?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?)
    };
    let mut out = rows(
        "SELECT 'axe task set ' || id || ' --owner bot:<name>' FROM tasks
         WHERE state != 'done' AND (owner IS NULL OR owner NOT LIKE 'bot:%') ORDER BY id",
    )?;
    out.extend(rows(
        "SELECT 'axe service set ' || name || ' --owner bot:<name> --command ...' FROM services
         WHERE owner IS NULL OR owner NOT LIKE 'bot:%' ORDER BY name",
    )?);
    for r in crate::routine::list(conn)? {
        if !r.archived && !crate::routine::owner(conn, &r)?.starts_with("bot:") {
            out.push(format!(
                "axe routine set {} --file <template.json> --owner bot:<name>",
                r.id
            ));
        }
    }
    Ok(out)
}

fn step(id: &str, state: &str, detail: String) -> Step {
    Step {
        id: id.into(),
        state: state.into(),
        needs: vec![],
        unlocks: vec![],
        detail,
    }
}

fn strs(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// A runtime that can take a run now.
fn ready(r: &Value) -> bool {
    r["pending"] != true && (r["healthy"] == true || (r["healthy"].is_null() && r["state"] == "ok"))
}

/// Why a runtime that is not ready cannot run, in a few words.
fn why_not(r: &Value) -> String {
    let name = crate::runtime::identified(r);
    let what = match r["state"].as_str().unwrap_or_default() {
        "needs_login" if r["never_logged_in"] == true => "not logged in",
        "needs_login" => "needs login",
        "limited" => "out of quota",
        "degraded" => "failing",
        "disabled" => "turned off",
        "not_installed" => "CLI not installed",
        "installing" => "installing CLI",
        s => s,
    };
    format!("{name} {what}")
}

/// A runtime that worked once and stopped: it needs the owner again.
fn broke(r: &Value) -> bool {
    match r["state"].as_str().unwrap_or_default() {
        "needs_login" => r["never_logged_in"] != true,
        "limited" | "degraded" | "disabled" => true,
        _ => false,
    }
}

/// The checklist for `inputs`, with `dismissed` passed through.
pub fn readiness(inputs: &Inputs, dismissed: Vec<String>) -> Setup {
    // Node.
    let node = if inputs.node.online {
        step("node", DONE, "node online".into())
    } else if inputs.node.starting {
        Step {
            unlocks: strs(&["run tasks", "services"]),
            ..step(
                "node",
                TODO,
                "node starting: waiting for its first report".into(),
            )
        }
    } else if inputs.node.ever {
        let detail = match inputs.node.report_age {
            Some(s) => format!("node offline: last report {s}s ago"),
            None => "node offline: no report since the server started".into(),
        };
        Step {
            unlocks: strs(&["run tasks", "services"]),
            ..step("node", ATTENTION, detail)
        }
    } else {
        Step {
            unlocks: strs(&["run tasks", "services"]),
            ..step(
                "node",
                TODO,
                "no node has connected: on this machine run `axe mono` (server and node in \
                 one) or `axe node`; for another machine, mint a code with `axe node code` and \
                 run the `axe node join` line it prints there"
                    .into(),
            )
        }
    };
    // Runtime.
    let shown: Vec<&Value> = inputs
        .runtimes
        .iter()
        .filter(|r| r["pending"] != true)
        .collect();
    let runtime_unlocks = strs(&["run tasks", "routines", "bots"]);
    let ready_rows: Vec<_> = shown.iter().copied().filter(|r| ready(r)).collect();
    let runtime = if !ready_rows.is_empty() {
        let names = ready_rows
            .iter()
            .map(|r| crate::runtime::identified(r))
            .collect::<Vec<_>>()
            .join(", ");
        // A label may itself contain commas. Give the portal the count.
        let detail = if ready_rows
            .iter()
            .any(|r| crate::runtime::reported_display_name(r).is_some())
        {
            format!("{} ready · {names}", ready_rows.len())
        } else {
            format!("{names} ready")
        };
        step("runtime", DONE, detail)
    } else if node.state == TODO {
        Step {
            needs: strs(&["node"]),
            unlocks: runtime_unlocks,
            ..step("runtime", BLOCKED, String::new())
        }
    } else if let Some(r) = shown.iter().find(|r| broke(r)) {
        Step {
            unlocks: runtime_unlocks,
            ..step("runtime", ATTENTION, why_not(r))
        }
    } else {
        let detail = match shown.first() {
            Some(r) => why_not(r),
            None => format!("connect {}", crate::runtime_views::tools()),
        };
        Step {
            unlocks: runtime_unlocks,
            ..step("runtime", TODO, detail)
        }
    };
    // Bot: every task, routine and service is owned by one, so it comes
    // before any work and needs nothing first.
    let bot = if !inputs.bots.is_empty() {
        step("bot", DONE, inputs.bots.join(", "))
    } else {
        Step {
            unlocks: strs(&[
                "tasks, routines and services (each owned by a bot)",
                "agent that works on its own",
            ]),
            ..step(
                "bot",
                TODO,
                "create the first bot: `axe bot add cos` (cos, chief of staff, is the suggested name)"
                    .into(),
            )
        }
    };
    // Channel.
    let at = |(bot, _, user, _): &(String, String, Option<String>, Option<String>)| match user {
        Some(u) => format!("{bot} (@{u})"),
        None => bot.clone(),
    };
    let of = |state: &'static str| inputs.channels.iter().filter(move |c| c.1 == state);
    let channel_unlocks = strs(&["chat from Telegram"]);
    let channel = if let Some(c) = of(crate::channels::ERROR).next() {
        let why = c.3.clone().unwrap_or_else(|| "error".into());
        Step {
            unlocks: channel_unlocks,
            ..step("channel", ATTENTION, format!("{}: {why}", at(c)))
        }
    } else if of(crate::channels::ACTIVE).next().is_some() {
        let names: Vec<String> = of(crate::channels::ACTIVE).map(at).collect();
        step("channel", DONE, names.join(", "))
    } else if inputs.bots.is_empty() {
        Step {
            needs: strs(&["bot"]),
            unlocks: channel_unlocks,
            ..step("channel", BLOCKED, String::new())
        }
    } else {
        let detail = match (
            of(crate::channels::PAIRING).next(),
            of(crate::channels::DISABLED).next(),
        ) {
            (Some(c), _) => format!("{}: waiting for the owner's /start", at(c)),
            (None, Some(c)) => format!("{}: disabled", at(c)),
            (None, None) => "connect Telegram to a bot (optional)".into(),
        };
        Step {
            unlocks: channel_unlocks,
            ..step("channel", TODO, detail)
        }
    };
    let mut steps = vec![node, runtime, bot, channel];
    if !inputs.unowned.is_empty() {
        let n = inputs.unowned.len();
        steps.push(step(
            "owners",
            ATTENTION,
            format!(
                "{n} open work item{} no bot owns; give each an active bot: {}",
                if n == 1 { "" } else { "s" },
                inputs.unowned.join("; ")
            ),
        ));
    }
    Setup { steps, dismissed }
}

/// The owner's dismissals, kept in a small file (`setup.json`).
pub struct Dismissals {
    path: Option<PathBuf>,
    ids: Mutex<Vec<String>>,
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    #[serde(default)]
    dismissed: Vec<String>,
}

impl Dismissals {
    /// `setup.json` next to a database at `db_path`.
    pub fn path_for(db_path: &Path) -> PathBuf {
        db_path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join("setup.json")
    }

    /// The dismissals in `path` (none when there is no file). An unreadable
    /// file is reported and read as none: nothing here is worth a failed
    /// start.
    pub fn open(path: PathBuf) -> Dismissals {
        let ids = match std::fs::read(&path) {
            Ok(b) => match serde_json::from_slice::<Saved>(&b) {
                Ok(s) => s.dismissed,
                Err(e) => {
                    crate::warn!("axe server: setup: parse {}: {e}", path.display());
                    vec![]
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => {
                crate::warn!("axe server: setup: read {}: {e}", path.display());
                vec![]
            }
        };
        Dismissals {
            path: Some(path),
            ids: Mutex::new(ids),
        }
    }

    /// Dismissals kept in memory only.
    pub fn in_memory() -> Dismissals {
        Dismissals {
            path: None,
            ids: Mutex::new(vec![]),
        }
    }

    pub fn list(&self) -> Vec<String> {
        self.ids.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Dismisses `id` (`dismiss`) or brings it back; returns the list.
    pub fn set(&self, id: &str, dismiss: bool) -> Result<Vec<String>> {
        if !DISMISSIBLE.contains(&id) {
            bail!(
                "unknown setup item {id:?}; one of: {}",
                DISMISSIBLE.join(", ")
            );
        }
        let mut ids = self.ids.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = ids.clone();
        next.retain(|d| d != id);
        if dismiss {
            next.push(id.to_string());
        }
        if next == *ids {
            return Ok(next);
        }
        if let Some(path) = &self.path {
            let bytes = serde_json::to_vec(&Saved {
                dismissed: next.clone(),
            })?;
            crate::sealed::write_private(path, &bytes)
                .with_context(|| format!("save {}", path.display()))?;
        }
        *ids = next.clone();
        Ok(next)
    }
}

/// The checklist as terminal lines (`axe setup`, `axe mono`'s start).
pub fn render(s: &Setup) -> String {
    let mut out = String::new();
    for st in &s.steps {
        let mark = match st.state.as_str() {
            DONE => "[x]",
            ATTENTION => "[!]",
            BLOCKED => "[-]",
            _ => "[ ]",
        };
        let label = match st.id.as_str() {
            "node" => "Node",
            "runtime" => "Connect a runtime",
            "bot" => "Create a bot",
            "channel" => "Connect Telegram",
            "owners" => "Give work a bot",
            other => other,
        };
        let mut line = format!("{mark} {label:<18} {}", st.state);
        if !st.detail.is_empty() {
            line.push_str(&format!(": {}", st.detail));
        }
        if !st.needs.is_empty() {
            line.push_str(&format!(" (needs {})", st.needs.join(", ")));
        }
        if st.state != DONE && !st.unlocks.is_empty() {
            line.push_str(&format!("; unlocks {}", st.unlocks.join(", ")));
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state(s: &Setup, id: &str) -> String {
        s.steps.iter().find(|x| x.id == id).unwrap().state.clone()
    }

    fn online() -> NodeSeen {
        NodeSeen {
            online: true,
            ever: true,
            report_age: Some(1),
            starting: false,
        }
    }

    fn ch(state: &str, err: Option<&str>) -> (String, String, Option<String>, Option<String>) {
        (
            "cos".into(),
            state.into(),
            Some("cos_bot".into()),
            err.map(Into::into),
        )
    }

    #[test]
    fn a_fresh_server_has_everything_to_do_or_blocked() {
        let s = readiness(&Inputs::default(), vec![]);
        let states: Vec<(&str, &str)> = s
            .steps
            .iter()
            .map(|x| (x.id.as_str(), x.state.as_str()))
            .collect();
        assert_eq!(
            states,
            [
                ("node", TODO),
                ("runtime", BLOCKED),
                ("bot", TODO),
                ("channel", BLOCKED)
            ]
        );
        assert_eq!(s.steps[1].needs, ["node"]);
        // The first bot comes before any work and needs nothing: cos.
        assert!(s.steps[2].needs.is_empty());
        assert!(s.steps[2].detail.contains("axe bot add cos"), "{s:?}");
        assert_eq!(s.steps[3].needs, ["bot"]);
        assert_eq!(s.steps[1].unlocks, ["run tasks", "routines", "bots"]);
    }

    #[test]
    fn a_fresh_mono_needs_a_bot_and_a_runtime_then_a_channel() {
        let mut i = Inputs {
            node: online(),
            ..Default::default()
        };
        let s = readiness(&i, vec!["start_panel".into()]);
        assert_eq!(state(&s, "node"), DONE);
        assert_eq!(state(&s, "runtime"), TODO);
        assert_eq!(state(&s, "bot"), TODO);
        assert_eq!(s.dismissed, ["start_panel"]);
        // A runtime added but not logged in is still to do.
        i.runtimes = vec![json!({"name":"claude-1","state":"needs_login","never_logged_in":true})];
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "runtime"), TODO);
        assert_eq!(s.steps[1].detail, "claude-1 not logged in");
        // A pending runtime (first login not come yet) is not a runtime.
        i.runtimes = vec![json!({"name":"claude-1","state":"ok","healthy":true,"pending":true})];
        assert_eq!(state(&readiness(&i, vec![]), "runtime"), TODO);
        i.runtimes = vec![json!({"name":"claude-1","state":"ok","healthy":true})];
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "runtime"), DONE);
        assert_eq!(state(&s, "bot"), TODO);
        assert_eq!(state(&s, "channel"), BLOCKED);
        i.bots = vec!["cos".into()];
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "bot"), DONE);
        // A bot alone is no channel: Telegram stays the owner's channel.
        assert_eq!(state(&s, "channel"), TODO);
        i.channels = vec![ch("pairing", None)];
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "channel"), TODO);
        assert!(
            s.steps[3].detail.contains("/start"),
            "{}",
            s.steps[3].detail
        );
        i.channels = vec![ch("active", None)];
        let s = readiness(&i, vec![]);
        assert!(s.steps.iter().all(|x| x.state == DONE), "{s:?}");
        assert_eq!(s.steps[3].detail, "cos (@cos_bot)");
    }

    #[test]
    fn attention_runtime_that_needs_login_again() {
        let i = Inputs {
            node: online(),
            runtimes: vec![
                json!({"name":"codex-1","state":"needs_login","never_logged_in":true}),
                json!({"name":"claude-1","state":"needs_login","healthy":false}),
            ],
            ..Default::default()
        };
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "runtime"), ATTENTION);
        assert_eq!(s.steps[1].detail, "claude-1 needs login");
        // A bot can still be made while the runtime is being fixed.
        assert_eq!(state(&s, "bot"), TODO);
        // One ready runtime is enough.
        let mut i = i;
        i.runtimes
            .push(json!({"name":"codex-2","state":"ok","healthy":true}));
        assert_eq!(state(&readiness(&i, vec![]), "runtime"), DONE);
        i.runtimes.last_mut().unwrap()["display_name"] = json!("Team, west");
        assert!(render(&readiness(&i, vec![])).contains("1 ready · Team, west [codex-2]"));
    }

    #[test]
    fn attention_channel_in_error() {
        let i = Inputs {
            node: online(),
            runtimes: vec![json!({"name":"claude-1","state":"ok","healthy":true})],
            bots: vec!["cos".into(), "ops".into()],
            channels: vec![
                ch("active", None),
                ch("error", Some("token missing: replace token")),
            ],
            unowned: vec![],
        };
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "channel"), ATTENTION);
        assert_eq!(
            s.steps[3].detail,
            "cos (@cos_bot): token missing: replace token"
        );
    }

    #[test]
    fn attention_node_offline() {
        let i = Inputs {
            node: NodeSeen {
                online: false,
                ever: true,
                report_age: Some(400),
                starting: false,
            },
            runtimes: vec![json!({"name":"claude-1","state":"ok","healthy":true})],
            ..Default::default()
        };
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "node"), ATTENTION);
        assert_eq!(s.steps[0].detail, "node offline: last report 400s ago");
        // The runtime's last known state stands; the node step says why
        // nothing runs.
        assert_eq!(state(&s, "runtime"), DONE);
        // Linked again and not reported yet: starting, not broken.
        let mut i = i;
        i.node.starting = true;
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "node"), TODO);
        assert!(s.steps[0].detail.contains("starting"), "{s:?}");
    }

    #[test]
    fn dismissals_persist_in_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = Dismissals::path_for(&dir.path().join("axe.db"));
        let d = Dismissals::open(path.clone());
        assert!(d.list().is_empty());
        assert_eq!(d.set("start_panel", true).unwrap(), ["start_panel"]);
        assert_eq!(d.set("start_panel", true).unwrap(), ["start_panel"]);
        assert_eq!(Dismissals::open(path.clone()).list(), ["start_panel"]);
        assert!(d.set("wizard", true).is_err());
        assert!(d.set("start_panel", false).unwrap().is_empty());
        assert!(Dismissals::open(path).list().is_empty());
    }

    #[test]
    fn open_work_no_bot_owns_lists_the_command_for_each() {
        let mut i = Inputs {
            node: online(),
            bots: vec!["cos".into()],
            ..Default::default()
        };
        assert!(readiness(&i, vec![]).steps.iter().all(|x| x.id != "owners"));
        i.unowned = vec!["axe task set 3162 --owner bot:<name>".into()];
        let s = readiness(&i, vec![]);
        assert_eq!(state(&s, "owners"), ATTENTION);
        assert_eq!(
            s.steps[4].detail,
            "1 open work item no bot owns; give each an active bot: axe task set 3162 --owner bot:<name>"
        );
        assert!(render(&s).contains("[!] Give work a bot"), "{}", render(&s));
    }

    #[test]
    fn render_marks_each_state() {
        let s = readiness(&Inputs::default(), vec![]);
        let text = render(&s);
        assert!(text.starts_with("[ ] Node"), "{text}");
        assert!(text.contains("[-] Connect a runtime"), "{text}");
        assert!(text.contains("(needs node)"), "{text}");
    }
}
