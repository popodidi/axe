//! Telegram gateway inside `axe server`: one long-poll thread per configured
//! bot token, the inbound security filter, owner commands, and the outbound
//! Bot API calls behind `axe tg`. Tokens stay in this process; agents
//! talk to Telegram only through the server. Design:
//! `docs/design/bots.md` ("Telegram and security", "Wake delivery").
//!
//! Every method and field used here was checked against
//! <https://core.telegram.org/bots/api> (Bot API 10.3).
//!
//! Stored inbound rows use the Telegram `message_id` for messages. Rows that
//! are not a Telegram message of their own (kinds `edit`, `button`,
//! `reaction`) store the `update_id` instead, so each one is unique and a
//! redelivered update dedupes; they point at their target through `edit_of` or
//! `reply_to` (local ids).
use axe_core::telemetry::job;
use axe_core::telemetry::names::Job;
use axe_core::test_timer::timer;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::ask;
use crate::board;
use crate::bot::{self, MessageWake, NewMessage};
pub use crate::core::Axe;
use crate::db::{Actor, Forbidden};
use crate::notification;
use crate::notification::notices::Delivery;
use crate::routing::{self, Account, Routing};
use crate::runtime_views::Clock;
use crate::tg_board;
use crate::transcribe;

pub use crate::channel::{
    check_buttons, check_upload, get_message, history, pct_encode, safe_name, SendOpts,
    StoredMessage, CALLBACK_DATA_LIMIT, PHOTO_UPLOAD_LIMIT, UPLOAD_LIMIT,
};

/// Update types requested explicitly: the default excludes `message_reaction`.
pub const ALLOWED_UPDATES: [&str; 5] = [
    "message",
    "edited_message",
    "callback_query",
    "my_chat_member",
    "message_reaction",
];
/// `sendMessage` text limit, counted in UTF-16 units (never fewer than characters).
pub const TEXT_LIMIT: usize = 4096;
/// `getFile` downloads files up to 20 MB.
pub const DOWNLOAD_LIMIT: u64 = 20 * 1024 * 1024;
/// `answerCallbackQuery` text is 0-200 characters.
const TOAST_LIMIT: usize = 200;
/// `typing` lasts 5 s or less; a live run's chats get it again this often.
const TYPING_REFRESH: Duration = Duration::from_secs(4);
/// The words of the status line, one silent bot message edited in place
/// from the start of the run an owner message woke until the bot answers or
/// that run ends ([`thinking_pass`]): the first, then a random other one
/// every [`WORD_CHANGE`] (owner msgs #6917, #6919, #6931). With the channel
/// option `thinking_activity` a turning [`SPINNER`] frame leads the word (owner msg
/// #6961); without it, no spinner.
pub const THINKING_WORDS: [&str; 10] = [
    "Thinking…",
    "Pondering…",
    "Mulling…",
    "Reasoning…",
    "Tinkering…",
    "Brewing…",
    "Considering…",
    "Untangling…",
    "Working…",
    "Musing…",
];
/// the channel option `thinking_activity`: the braille spinner before the word,
/// one frame further every [`SPIN_INTERVAL`] ([`thinking_pass`]).
pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/// One spinner frame per chat at most this often (owner msg #7006): 0.5 s
/// (task 2545's demo rate) drew 429s live once the bot's reply went out too;
/// 1 s is the rate of the line that drew none (task 2562). After a 429 the
/// spinner holds its frame for the rest of the line.
const SPIN_INTERVAL: Duration = Duration::from_secs(1);
/// How often the status line's word changes.
const WORD_CHANGE: Duration = Duration::from_secs(8);
/// the channel option `thinking_activity`: the run's activity on the second line is
/// cut to this many characters, ending with "…".
pub const ACTIVITY_MAX: usize = 60;
/// A changed status line goes out at most this often per chat.
const LINE_MIN_INTERVAL: Duration = Duration::from_secs(1);
/// After a 429 without `retry_after`, the line pauses this long.
const THINKING_BACKOFF: Duration = Duration::from_secs(5);
/// The status line's word while an owner message waits for the bot's live
/// run to take it (a hook, or the next run).
pub const QUEUED_WORD: &str = "Queued for the bot…";
/// The status line's word while the node drains for a restart or upgrade
/// and the owner's message waits for it ([`Axe::node_restarting`]): no
/// run takes it until the node is back, so no thinking word.
pub const RESTART_WORD: &str = "Queued: node restarting…";
/// The status line's word for one [`WORD_CHANGE`] once a hook of the live
/// run took the owner's message ([`read_word`]).
pub const READ_WORD: &str = "Read";
/// [`READ_WORD`] quotes this many characters of the message.
pub const READ_QUOTE: usize = 40;
/// The last status line frame when a run that took an owner message ends
/// without sending the chat a message: shown for [`READ_DONE_HOLD`], then
/// the line is deleted, so it leaves nothing in the chat history (owner msg
/// #7218; it replaced a "Noted" reply). A press leaves nothing: its card
/// edit acknowledges it (owner msg #7509).
pub const READ_DONE: &str = "Read, no reply needed";
/// How long [`READ_DONE`] stays before the line is deleted.
const READ_DONE_HOLD: Duration = Duration::from_secs(10);
/// About one message per second per chat.
const SEND_INTERVAL: Duration = Duration::from_secs(1);
const SEND_ATTEMPTS: usize = 3;
/// Wait before the first retry of a transient send failure
/// ([`ApiError::transient`]); it doubles for each later attempt.
const SEND_RETRY: Duration = Duration::from_secs(1);
/// Most messages one `send` may split into (sends are about 1 s apart).
pub const MAX_PARTS: usize = 20;
const MAX_RETRY_AFTER: u64 = 60;
/// At most one security alert to the owner per interval.
const ALERT_INTERVAL: Duration = Duration::from_secs(60);
/// Attempts at one update before it is skipped (recorded as an event).
const UPDATE_ATTEMPTS: u32 = 3;
/// The owner commands [`command`] routes, with the description each bot's
/// `/` menu shows ([`Gateway::publish_commands`]). `BotCommand`: the command
/// is 1-32 lowercase letters, digits and underscores; the description 1-256
/// characters. `/web` is listed only when the control plane is on
/// (`[server] domain` set; [`WEB_COMMAND`]). Typed by habit but not in the menu:
/// [`HIDDEN_COMMANDS`].
pub const OWNER_COMMANDS: [(&str, &str); 11] = [
    (
        "status",
        "This bot: state, live run, wakes, services, schedules",
    ),
    (
        "node",
        "A node's CPU, memory, disk, runs, versions; buttons switch nodes",
    ),
    (
        "cost",
        "All of axe's spend over 7 days; buttons pick a breakdown (/cost BOT: one bot)",
    ),
    ("goals", "This bot's goals and budgets"),
    ("services", "This bot's services and their state"),
    ("routines", "Routines this bot owns, next fire"),
    ("cancel", "Abort the current run; your messages are kept"),
    ("runtimes", "Runtimes, their logins, and routing"),
    ("stt", "Each node's speech-to-text model"),
    (
        "board",
        "This chat's board pin: /board pin on|off, /board repost off|CRON",
    ),
    (
        "web",
        "A sign-in link to the web portal (works once, 10 min)",
    ),
];
/// The bot event kind recorded for each owner command, body
/// `{"command": NAME}`: the name only, no argument.
pub const COMMAND_EVENT: &str = "command";
/// The owner command that replies with a web login link; it is in the menu
/// and answers with a link only when the control plane is on (`[server]
/// domain` set).
pub const WEB_COMMAND: &str = "web";
/// Owner commands that are handled but not in the menu: `/stop` acts as
/// `/cancel`; `/pause` and `/resume` were removed and only say so (an
/// unknown `/command` would reach the bot as a plain message instead).
pub const HIDDEN_COMMANDS: [&str; 3] = ["stop", "pause", "resume"];
/// The reply to a removed `/pause` or `/resume`.
const REMOVED_COMMAND: &str = "removed; ask your bot or the admin (/cancel aborts the current run)";
/// Callback data of the *Resume* button on a bot's automatic-pause alert
/// ([`Gateway::attention_alerts`]).
const RESUME_BUTTON: &str = "bot:resume";
/// The `/web` reply when the control plane is off (no `[server] domain`).
const WEB_OFF: &str = "The web portal is not enabled on this install.";
/// The `/web` reply in a group, whose other members would see the link.
const WEB_GROUP: &str = "A sign-in link goes only to my private chat: send /web there.";
/// Callback data of the `/runtimes` screens and runtime cards (store doc
/// harvis/research/20261130-runtime-tg-ux-proposal-v2.md): `runtimes` the
/// runtimes list (A1), `rtacct:<runtime>` one runtime (A2), `rtnew` pick a
/// provider (A3), `rtadd:<harness>` add one and pick a login (A4),
/// `rtlogin:<runtime>` its login methods, `rtlogin:<runtime>:<method>` start
/// that login (`rtlogin:<runtime>:api_key:<provider>` a provider's key),
/// `rtprov:<runtime>` pick a provider for a runtime whose logins accumulate
/// (its first, or Add provider), `rtkey:<runtime>:<provider>` that
/// provider's key screen, `rtx:<runtime>` cancel a login (a new runtime that never
/// logged in is dropped), `rtrm:<runtime>` confirm a removal (A6),
/// `rtrm!:<runtime>` remove, `rtroute` the routing view (R1, read only),
/// `rtbot` this chat's bot's runtimes (R2), `rtbotp` and `rtbotb` pick its
/// primary or backup (R3), `rtset:<p|b>:<runtime>` confirm that pick (R4),
/// `rtset!:<p|b>:<runtime>` apply it,
/// `rtcheck:<runtime>` check a login now (out of credit: after a top-up),
/// `rtretry:<runtime>` end a limited or degraded state now, `rtinst:<runtime>`
/// install its CLI and `rtdone` close a card. On a screen a press edits it in
/// place; on a card it replies with the screen.
const RUNTIMES_BUTTON: &str = "runtimes";
const ACCOUNT_BUTTON: &str = "rtacct:";
const NEW_BUTTON: &str = "rtnew";
const ADD_BUTTON: &str = "rtadd:";
const LOGIN_BUTTON: &str = "rtlogin:";
const LOGIN_CANCEL: &str = "rtx:";
const REMOVE_BUTTON: &str = "rtrm:";
const REMOVE_CONFIRM: &str = "rtrm!:";
const ROUTING_BUTTON: &str = "rtroute";
const BOT_ROUTING_BUTTON: &str = "rtbot";
const BOT_PRIMARY_BUTTON: &str = "rtbotp";
const BOT_BACKUP_BUTTON: &str = "rtbotb";
const BOT_CONFIRM_PREFIX: &str = "rtset:";
const BOT_APPLY_PREFIX: &str = "rtset!:";
const DONE_BUTTON: &str = "rtdone";
const CHECK_BUTTON: &str = "rtcheck:";
const RETRY_BUTTON: &str = "rtretry:";
const PROVIDER_BUTTON: &str = "rtprov:";
const KEY_BUTTON: &str = "rtkey:";
/// Install a runtime's pinned CLI on the node (task 2735).
const INSTALL_BUTTON: &str = "rtinst:";
/// The toast of a press on a runtime card that is already closed.
const CARD_CLOSED_TOAST: &str = "This card is closed: /runtimes lists your runtimes.";
/// Callback data prefix of the `/cost` reply's buttons: `cost:<group>`
/// shows that breakdown ([`crate::owner_views::COST_SPLITS`]), `cost:` the daily
/// bars again.
const COST_BUTTON: &str = "cost:";
/// Callback data prefix of the `/node` reply's buttons: `node:<key>` shows
/// that node ([`crate::owner_views::NodeView`]).
const NODE_BUTTON: &str = "node:";
/// The toast of a press for a node removed since: the reply then shows the
/// node `/node` opens on.
const NODE_GONE_TOAST: &str = "That node was removed.";
/// Node buttons per row.
const NODE_ROW: usize = 2;

/// A press on a `/runtimes` screen's or runtime card's button, by its
/// callback data.
#[derive(Debug, PartialEq)]
enum RuntimePress<'a> {
    List,
    Account(&'a str),
    New,
    Add(&'a str),
    /// Log in: the runtime's login methods.
    Menu(&'a str),
    /// Start a login: runtime, method, and the provider of a key login.
    Login(&'a str, &'a str, Option<&'a str>),
    /// Pick a provider for a runtime whose logins accumulate.
    Providers(&'a str),
    /// A provider's key screen: runtime, provider.
    Key(&'a str, &'a str),
    CancelLogin(&'a str),
    Remove(&'a str),
    Confirm(&'a str),
    /// Check a login now: a passing check ends out of credit.
    Check(&'a str),
    /// Clear a limited or degraded state now and wake held tasks.
    Retry(&'a str),
    /// Install a runtime's CLI on the node.
    Install(&'a str),
    Routing,
    /// Current chat bot's runtime recovery screen (R2).
    BotRouting,
    /// Pick primary runtime for current chat bot (R3p).
    BotPickPrimary,
    /// Pick backup runtime for current chat bot (R3b).
    BotPickBackup,
    /// Confirmation screen for switching current chat bot's primary or backup (R4p/R4b).
    BotConfirm {
        backup: bool,
        runtime: &'a str,
    },
    /// Execute confirmed primary or backup switch for current chat bot.
    BotApply {
        backup: bool,
        runtime: &'a str,
    },
    Done,
}

impl<'a> RuntimePress<'a> {
    fn parse(data: &'a str) -> Option<RuntimePress<'a>> {
        match data {
            RUNTIMES_BUTTON => return Some(RuntimePress::List),
            NEW_BUTTON => return Some(RuntimePress::New),
            ROUTING_BUTTON => return Some(RuntimePress::Routing),
            BOT_ROUTING_BUTTON => return Some(RuntimePress::BotRouting),
            BOT_PRIMARY_BUTTON => return Some(RuntimePress::BotPickPrimary),
            BOT_BACKUP_BUTTON => return Some(RuntimePress::BotPickBackup),
            DONE_BUTTON => return Some(RuntimePress::Done),
            _ => {}
        }
        if let Some(rest) = data.strip_prefix(BOT_APPLY_PREFIX) {
            let (kind, runtime) = rest.split_once(':')?;
            if runtime.is_empty() {
                return None;
            }
            let backup = match kind {
                "p" => false,
                "b" => true,
                _ => return None,
            };
            return Some(RuntimePress::BotApply { backup, runtime });
        }
        if let Some(rest) = data.strip_prefix(BOT_CONFIRM_PREFIX) {
            let (kind, runtime) = rest.split_once(':')?;
            if runtime.is_empty() {
                return None;
            }
            let backup = match kind {
                "p" => false,
                "b" => true,
                _ => return None,
            };
            return Some(RuntimePress::BotConfirm { backup, runtime });
        }
        if let Some(n) = data.strip_prefix(ACCOUNT_BUTTON) {
            return Some(RuntimePress::Account(n));
        }
        if let Some(n) = data.strip_prefix(CHECK_BUTTON) {
            return Some(RuntimePress::Check(n));
        }
        if let Some(n) = data.strip_prefix(RETRY_BUTTON) {
            return Some(RuntimePress::Retry(n));
        }
        if let Some(n) = data.strip_prefix(INSTALL_BUTTON) {
            return Some(RuntimePress::Install(n));
        }
        if let Some(n) = data.strip_prefix(LOGIN_CANCEL) {
            return Some(RuntimePress::CancelLogin(n));
        }
        if let Some(l) = data.strip_prefix(LOGIN_BUTTON) {
            return Some(match l.split_once(':') {
                Some((name, rest)) => match rest.split_once(':') {
                    Some((method, provider)) => RuntimePress::Login(name, method, Some(provider)),
                    None => RuntimePress::Login(name, rest, None),
                },
                None => RuntimePress::Menu(l),
            });
        }
        if let Some(n) = data.strip_prefix(PROVIDER_BUTTON) {
            return Some(RuntimePress::Providers(n));
        }
        if let Some(k) = data.strip_prefix(KEY_BUTTON) {
            let (name, provider) = k.split_once(':')?;
            return Some(RuntimePress::Key(name, provider));
        }
        if let Some(n) = data.strip_prefix(REMOVE_CONFIRM) {
            return Some(RuntimePress::Confirm(n));
        }
        if let Some(n) = data.strip_prefix(REMOVE_BUTTON) {
            return Some(RuntimePress::Remove(n));
        }
        let h = data.strip_prefix(ADD_BUTTON)?;
        crate::harness::known(h).then_some(RuntimePress::Add(h))
    }
}

/// A screen: its text and keyboard rows of (label, callback data).
type Screen = (String, Vec<Vec<(String, String)>>);

fn button(label: impl Into<String>, data: impl Into<String>) -> (String, String) {
    (label.into(), data.into())
}

/// Keyboard rows without buttons whose callback data Telegram would refuse.
fn fit(rows: Vec<Vec<(String, String)>>) -> Vec<Vec<(String, String)>> {
    rows.into_iter()
        .map(|r| {
            r.into_iter()
                .filter(|(_, d)| d.len() <= CALLBACK_DATA_LIMIT)
                .collect::<Vec<_>>()
        })
        .filter(|r| !r.is_empty())
        .collect()
}

/// The flat buttons and row sizes [`keyboard`] takes.
fn flat(rows: &[Vec<(String, String)>]) -> (Vec<(String, String)>, Vec<usize>) {
    (rows.concat(), rows.iter().map(Vec::len).collect())
}

/// The full name is in the message. Give a long name its own row, and
/// prefer the address in "Claude team@example.com" to the tool prefix.
fn account_button(a: &Account, mark: &str) -> String {
    let name = a.display();
    let limit = 16 - mark.len();
    if name.chars().count() <= limit {
        return format!("{name}{mark}");
    }
    let text = name
        .split_whitespace()
        .find(|w| w.contains('@'))
        .unwrap_or(&name);
    let mut short: String = text.chars().take(limit).collect();
    if text.chars().count() > limit {
        short.pop();
        short.push('…');
    }
    format!("{short}{mark}")
}

/// The runtimes list (A1): one button per runtime (`!` when it needs the
/// owner, three a row), Add runtime, Routing and Done; with no runtime, one
/// login button per tool the node has installed, and Done. A node that does
/// not manage its runtimes gets no buttons.
fn runtimes_screen(r: &Routing, c: &Clock) -> Screen {
    let text = crate::runtime_views::runtimes_text(r, c);
    if !r.managed {
        return (text, vec![]);
    }
    if r.accounts.is_empty() {
        let buttons: Vec<_> = installed(r)
            .map(|h| {
                let verb = if h.accumulates() { "Set up" } else { "Log in" };
                // A long name alone (`Antigravity`): buttons stay 16 wide.
                let label = Some(format!("{verb} {}", h.display))
                    .filter(|l| l.chars().count() <= 16)
                    .unwrap_or_else(|| h.display.to_string());
                button(label, format!("{ADD_BUTTON}{}", h.name))
            })
            .chain(install_buttons(r))
            .collect();
        let mut rows: Vec<_> = buttons.chunks(3).map(<[_]>::to_vec).collect();
        rows.push(vec![button("Done", DONE_BUTTON)]);
        return (text, fit(rows));
    }
    let mut rows: Vec<Vec<(String, String)>> = r
        .accounts
        .chunks(if r.accounts.iter().any(|a| a.display_name.is_some()) {
            1
        } else {
            3
        })
        .map(|c| {
            c.iter()
                .map(|a| {
                    let mark = if a.attention() { " !" } else { "" };
                    button(
                        account_button(a, mark),
                        format!("{ACCOUNT_BUTTON}{}", a.name),
                    )
                })
                .collect()
        })
        .collect();
    rows.push(vec![button("Add runtime", NEW_BUTTON)]);
    rows.push(vec![
        button("Routing →", ROUTING_BUTTON),
        button("Done", DONE_BUTTON),
    ]);
    (text, fit(rows))
}

/// One runtime (A2): Install when its CLI is missing, Log in when it needs
/// one, Remove…, Back and Done.
fn runtime_screen(r: &Routing, a: &Account, c: &Clock) -> Screen {
    let mut rows = vec![];
    if r.managed && a.state == crate::runtime::NOT_INSTALLED {
        rows.push(vec![button(
            "Install",
            format!("{INSTALL_BUTTON}{}", a.name),
        )]);
    }
    let can_login = !crate::runtime::login_methods(&a.harness).is_empty();
    if r.managed && can_login && a.state == crate::runtime::NEEDS_LOGIN {
        rows.push(vec![button("Log in", format!("{LOGIN_BUTTON}{}", a.name))]);
    }
    let credit = a.out_of_credit
        || a.providers
            .iter()
            .any(|(_, s)| s == crate::failure::OUT_OF_CREDIT);
    if r.managed && credit {
        rows.push(vec![button("Check", format!("{CHECK_BUTTON}{}", a.name))]);
    }
    if r.managed
        && !credit
        && (matches!(
            a.state.as_str(),
            crate::runtime::LIMITED | crate::runtime::DEGRADED
        ) || (a.healthy && a.model_limits.iter().any(|l| l.holds(None, c.now))))
    {
        rows.push(vec![button(
            "Retry now",
            format!("{RETRY_BUTTON}{}", a.name),
        )]);
    }
    // A runtime whose logins accumulate takes one more provider's key.
    let more = crate::harness::get(&a.harness).is_some_and(|h| {
        h.accumulates()
            && crate::provider::of_harness(h.name)
                .any(|p| h.takes_provider(p) && !a.providers.iter().any(|(id, _)| id == p.id))
    });
    let usable = a.state != crate::runtime::NEEDS_LOGIN && a.state != crate::runtime::NOT_INSTALLED;
    if r.managed && more && usable {
        rows.push(vec![button(
            "Add provider",
            format!("{PROVIDER_BUTTON}{}", a.name),
        )]);
    }
    if r.managed {
        rows.push(vec![button(
            "Remove…",
            format!("{REMOVE_BUTTON}{}", a.name),
        )]);
    }
    rows.push(vec![
        button("Back", RUNTIMES_BUTTON),
        button("Done", DONE_BUTTON),
    ]);
    (crate::runtime_views::runtime_text(a, c), fit(rows))
}

/// The harnesses the node has installed: a login of any other could not
/// start ([`crate::runtime::NOT_INSTALLED`]).
fn installed(r: &Routing) -> impl Iterator<Item = &'static crate::harness::Harness> + '_ {
    crate::harness::HARNESSES
        .iter()
        .filter(|h| !r.not_installed.iter().any(|n| n == h.name))
}

/// `Install <Tool>` for each tool the node has not installed: Add, which
/// installs it first ([`crate::runtime::Registry::create`]).
fn install_buttons(r: &Routing) -> impl Iterator<Item = (String, String)> + '_ {
    r.not_installed
        .iter()
        .filter_map(|n| crate::harness::get(n))
        .map(|h| {
            button(
                format!("Install {}", h.display),
                format!("{ADD_BUTTON}{}", h.name),
            )
        })
}

/// Pick a provider (A3): the tools the node has installed, then Install
/// for each other one.
fn add_screen(r: &Routing) -> Screen {
    let buttons: Vec<_> = installed(r)
        .map(|h| button(h.display, format!("{ADD_BUTTON}{}", h.name)))
        .chain(install_buttons(r))
        .collect();
    let mut rows: Vec<_> = buttons.chunks(3).map(<[_]>::to_vec).collect();
    rows.push(vec![button("Cancel", RUNTIMES_BUTTON)]);
    (crate::runtime_views::add_text(&r.not_installed), fit(rows))
}

/// Pick a provider for runtime `name` of `harness` (O-a): one button per
/// provider it does not hold yet (`held`), `Other…` last, then Cancel (a runtime that
/// never logged in is dropped) or Back. A harness with one login (Claude's
/// `Other provider…`) lists every row it takes and goes Back to its login
/// methods: a provider key replaces its login.
fn provider_screen(r: &Routing, name: &str, harness: &str, held: &[String], first: bool) -> Screen {
    let h = crate::harness::get(harness);
    let single = h.is_some_and(|h| !h.accumulates());
    let offered: Vec<&crate::provider::Provider> = crate::provider::of_harness(harness)
        .filter(|p| h.is_some_and(|h| h.takes_provider(p)))
        .filter(|p| single || !held.iter().any(|x| x == p.id))
        .collect();
    let pick = |p: &&crate::provider::Provider| {
        button(p.pick_label(), format!("{KEY_BUTTON}{name}:{}", p.id))
    };
    // The named providers three a row, then `Other…` on its own.
    let named: Vec<_> = offered.iter().filter(|p| !p.custom).map(pick).collect();
    let mut rows: Vec<Vec<(String, String)>> = named.chunks(3).map(<[_]>::to_vec).collect();
    rows.extend(offered.iter().filter(|p| p.custom).map(|p| vec![pick(p)]));
    rows.push(vec![match (single, first) {
        (true, _) => button("Back", format!("{LOGIN_BUTTON}{name}")),
        (false, true) => button("Cancel", format!("{LOGIN_CANCEL}{name}")),
        (false, false) => button("Back", format!("{ACCOUNT_BUTTON}{name}")),
    }]);
    (
        crate::runtime_views::provider_text(&r.display(name), harness, first),
        fit(rows),
    )
}

/// Paste provider `id`'s key for runtime `name` of `harness` (O-b): the
/// sealed form (`Other…`: its base URL and key), or Cancel.
fn key_screen(r: &Routing, name: &str, harness: &str, id: &str) -> Screen {
    let anthropic = crate::harness::get(harness).is_some_and(|h| !h.accumulates());
    let custom = crate::provider::get(id).is_some_and(|p| p.custom);
    let label = if custom {
        "Paste URL + key"
    } else {
        "Paste API key"
    };
    (
        crate::runtime_views::key_text(&r.display(name), id, anthropic),
        fit(vec![vec![
            button(label, format!("{LOGIN_BUTTON}{name}:api_key:{id}")),
            button("Cancel", format!("{LOGIN_CANCEL}{name}")),
        ]]),
    )
}

/// The first screen of a login of runtime `name` of `harness`: its
/// providers when its logins accumulate (O-a), else its login methods (A4).
fn first_login_screen(r: &Routing, name: &str, harness: &str) -> Screen {
    match crate::harness::get(harness).is_some_and(|h| h.accumulates()) {
        true => provider_screen(r, name, harness, &[], true),
        false => login_screen(r, name, harness),
    }
}

/// A login method's button label.
fn method_label(method: &str, label: &str) -> String {
    match method {
        "device" if label == "web sign-in" => "Sign in on web".into(),
        // `Google sign-in` (Antigravity) as it is.
        "device" if label.ends_with(" sign-in") => crate::form::capitalize(label),
        "device" => "Device code".into(),
        "token" => "Paste token".into(),
        "api_key" => "Paste API key".into(),
        _ => crate::form::capitalize(label),
    }
}

/// Log in runtime `name` of `harness` (A4): its methods, `Other provider…`
/// when it takes a provider-table row's key (C1), then Cancel.
fn login_screen(r: &Routing, name: &str, harness: &str) -> Screen {
    let methods: Vec<(String, String)> = crate::runtime::login_methods(harness)
        .iter()
        .map(|(m, _, label)| button(method_label(m, label), format!("{LOGIN_BUTTON}{name}:{m}")))
        .collect();
    // The first method alone (the web sign-in), the pasted ones together.
    let mut rows = match methods.split_first() {
        Some((first, rest)) if methods.len() > 2 => vec![vec![first.clone()], rest.to_vec()],
        _ => vec![methods],
    };
    if let Some(label) = crate::runtime_views::other_provider(harness) {
        rows.push(vec![button(label, format!("{PROVIDER_BUTTON}{name}"))]);
    }
    rows.push(vec![button("Cancel", format!("{LOGIN_CANCEL}{name}"))]);
    (
        crate::runtime_views::login_text(&r.display(name), harness),
        fit(rows),
    )
}

/// An install runs on the node (`/runtimes` Install or Add of a tool it
/// lacks): its card follows.
fn installing_screen(harness: &str) -> Screen {
    let version = crate::harness::get(harness).map_or("", |h| h.cli.min);
    (
        crate::runtime_views::installing_text(harness, version),
        vec![vec![button("Back", RUNTIMES_BUTTON)]],
    )
}

/// Confirm removing `a` (A6): Keep, or Remove.
fn remove_screen(r: &Routing, a: &Account) -> Screen {
    let text = crate::runtime_views::remove_text(a, r.primary_of(&a.name).len());
    let rows = vec![
        vec![button("Keep", format!("{ACCOUNT_BUTTON}{}", a.name))],
        vec![button(
            if a.display().chars().count() <= 9 {
                format!("Remove {}", a.display())
            } else {
                "Remove".into()
            },
            format!("{REMOVE_CONFIRM}{}", a.name),
        )],
    ];
    (text, fit(rows))
}

/// The routing view (R1): shows all bots and tasks, with an in-place
/// recovery entry for the current chat's bot (`me`).
fn routing_screen(r: &Routing, me: &str, c: &Clock) -> Screen {
    let mut rows = vec![];
    if r.bot(me).is_some() {
        rows.push(vec![button(format!("Change {me}…"), BOT_ROUTING_BUTTON)]);
    }
    rows.push(vec![
        button("← Runtimes", RUNTIMES_BUTTON),
        button("Done", DONE_BUTTON),
    ]);
    (
        crate::runtime_views::routing_text(r, Some(me), c),
        fit(rows),
    )
}

/// Current chat bot's runtime recovery screen (R2).
fn bot_routing_screen(r: &Routing, me: &str, c: &Clock) -> Screen {
    let mut rows = vec![];
    if r.bot(me).is_some() {
        if r.stale {
            rows.push(vec![button("Refresh", BOT_ROUTING_BUTTON)]);
        } else {
            rows.push(vec![
                button("Change primary", BOT_PRIMARY_BUTTON),
                button("Change backup", BOT_BACKUP_BUTTON),
            ]);
        }
    }
    rows.push(vec![
        button("← Routing", ROUTING_BUTTON),
        button("Done", DONE_BUTTON),
    ]);
    (crate::runtime_views::bot_routing_text(r, me, c), fit(rows))
}

/// Primary or backup runtime picker screen for the current chat bot (R3p/R3b).
fn bot_pick_screen(r: &Routing, me: &str, backup: bool, c: &Clock) -> Screen {
    let mut rows = vec![];
    if r.stale {
        let refresh = if backup {
            BOT_BACKUP_BUTTON
        } else {
            BOT_PRIMARY_BUTTON
        };
        rows.push(vec![button("Refresh", refresh)]);
        rows.push(vec![
            button("← Back", BOT_ROUTING_BUTTON),
            button("Done", DONE_BUTTON),
        ]);
        return (
            crate::runtime_views::bot_pick_text(r, me, backup, c),
            fit(rows),
        );
    }
    let kind = if backup { "b" } else { "p" };
    let candidates = r.recovery_candidates(me, backup);
    let buttons: Vec<(String, String)> = candidates
        .iter()
        .map(|a| {
            button(
                account_button(a, ""),
                format!("{BOT_CONFIRM_PREFIX}{kind}:{}", a.name),
            )
        })
        .collect();
    for pair in buttons.chunks(if candidates.iter().any(|a| a.display_name.is_some()) {
        1
    } else {
        2
    }) {
        rows.push(pair.to_vec());
    }
    if backup && r.bot(me).is_some_and(|b| b.backup.is_some()) {
        rows.push(vec![button(
            "Clear backup",
            format!("{BOT_CONFIRM_PREFIX}b:none"),
        )]);
    }
    if candidates.is_empty() {
        rows.push(vec![
            button("← Runtimes", RUNTIMES_BUTTON),
            button("← Back", BOT_ROUTING_BUTTON),
            button("Done", DONE_BUTTON),
        ]);
    } else {
        rows.push(vec![
            button("← Back", BOT_ROUTING_BUTTON),
            button("Done", DONE_BUTTON),
        ]);
    }
    (
        crate::runtime_views::bot_pick_text(r, me, backup, c),
        fit(rows),
    )
}

/// Confirmation screen for switching the current chat bot's primary or backup (R4p/R4b).
fn bot_confirm_screen(r: &Routing, me: &str, backup: bool, target: Option<&str>) -> Screen {
    let kind = if backup { "b" } else { "p" };
    let rt = target.unwrap_or("none");
    let rows = vec![vec![
        button("Confirm switch", format!("{BOT_APPLY_PREFIX}{kind}:{rt}")),
        button("Cancel", BOT_ROUTING_BUTTON),
    ]];
    (
        crate::runtime_views::bot_confirm_text(r, me, backup, target),
        fit(rows),
    )
}

/// Validate a Telegram recovery target against fresh routing `r`.
/// Returns `Ok(target)` (`None` means clear backup) or `Err((toast, fallback_screen))`.
fn validate_bot_recovery_target<'a>(
    r: &Routing,
    me: &str,
    backup: bool,
    runtime: &'a str,
    c: &Clock,
) -> std::result::Result<Option<&'a str>, (String, Screen)> {
    if r.stale {
        return Err((
            "Node report is stale; tap Refresh before switching.".into(),
            bot_pick_screen(r, me, backup, c),
        ));
    }
    let Some(b) = r.bot(me) else {
        return Err((
            format!("Bot {me} was not found on this node."),
            routing_screen(r, me, c),
        ));
    };
    if backup && runtime == "none" {
        if b.backup.is_none() {
            return Err((
                format!("{me} already has no backup."),
                routing_screen(r, me, c),
            ));
        }
        return Ok(None);
    }
    if runtime.is_empty() || runtime == "none" {
        return Err((
            "Invalid runtime selection.".into(),
            bot_pick_screen(r, me, backup, c),
        ));
    }
    let Some(a) = r.account(runtime) else {
        return Err((
            format!(
                "{} is no longer available on this node.",
                r.display(runtime)
            ),
            bot_pick_screen(r, me, backup, c),
        ));
    };
    if !a.healthy {
        return Err((
            format!("{} is not ready ({}).", r.display(runtime), a.state),
            bot_pick_screen(r, me, backup, c),
        ));
    }
    let resolved_primary = r.resolve(&b.primary).map(|p| p.name.as_str());
    if !backup {
        if b.primary == runtime || resolved_primary == Some(runtime) {
            return Err((
                format!("{me} already uses {} as primary.", r.display(runtime)),
                routing_screen(r, me, c),
            ));
        }
    } else {
        if b.primary == runtime || resolved_primary == Some(runtime) {
            return Err((
                format!("{} is already {me}'s primary runtime.", r.display(runtime)),
                bot_pick_screen(r, me, backup, c),
            ));
        }
        if b.backup.as_deref() == Some(runtime) {
            return Err((
                format!("{me} already uses {} as backup.", r.display(runtime)),
                routing_screen(r, me, c),
            ));
        }
    }
    Ok(Some(runtime))
}

/// A runtime card's buttons (A5, A7), and whether it is a state card that
/// closes when the runtime works again (`flags.runtime_alert`) rather than
/// a one-off outcome (`flags.runtime_ready`).
fn card_buttons(a: &Value, r: &Routing) -> (Vec<(String, String)>, bool) {
    use crate::failure::OUT_OF_CREDIT;
    use crate::runtime::{
        ADD_REMOVED, CREDIT_FAILED, CREDIT_OK, DEGRADED, INSTALLED, INSTALL_FAILED, LIMITED,
        LOGIN_FAILED, LOGIN_OK, NEARLY_OUT, NEEDS_LOGIN, REMOVED,
    };
    let name = a["runtime"].as_str().unwrap_or_default();
    let harness = a["harness"].as_str().unwrap_or_default();
    let runtimes = || button("Runtimes", RUNTIMES_BUTTON);
    let done = || button("Done", DONE_BUTTON);
    let (buttons, state_card) = match (a["class"].as_str(), a["state"].as_str()) {
        (Some(NEARLY_OUT), _) => (vec![runtimes()], true),
        (Some(LOGIN_OK), _) => (vec![button("Routing →", ROUTING_BUTTON), done()], false),
        // A provider key that failed on a runtime that keeps working: try
        // that provider again.
        (Some(LOGIN_FAILED), Some(s)) if s != REMOVED && a["provider"].is_string() => (
            vec![
                button(
                    "Try again",
                    format!(
                        "{KEY_BUTTON}{name}:{}",
                        a["provider"].as_str().unwrap_or_default()
                    ),
                ),
                done(),
            ],
            false,
        ),
        (Some(LOGIN_FAILED), Some(REMOVED)) => (
            vec![
                button("Try again", format!("{ADD_BUTTON}{harness}")),
                done(),
            ],
            false,
        ),
        (Some(LOGIN_FAILED), Some(NEEDS_LOGIN)) => (
            vec![button("Try again", format!("{LOGIN_BUTTON}{name}")), done()],
            true,
        ),
        (Some(LOGIN_FAILED), _) => (vec![done()], false),
        (Some(INSTALLED), Some(NEEDS_LOGIN)) => (
            vec![button("Log in", format!("{LOGIN_BUTTON}{name}")), done()],
            false,
        ),
        (Some(INSTALLED), _) => (vec![done()], false),
        (Some(INSTALL_FAILED), _) => (
            vec![button("Install", format!("{INSTALL_BUTTON}{name}")), done()],
            false,
        ),
        (Some(CREDIT_OK), _) => (vec![], false),
        (Some(CREDIT_FAILED), _) => (vec![done()], false),
        // Out of credit (402): the owner tops up, then checks (no end time).
        (Some(OUT_OF_CREDIT), _) => (
            vec![button("Check", format!("{CHECK_BUTTON}{name}")), runtimes()],
            true,
        ),
        (Some(ADD_REMOVED), _) => (vec![button("Add runtime", NEW_BUTTON), done()], false),
        (_, Some(NEEDS_LOGIN)) => (
            vec![
                button("Log in", format!("{LOGIN_BUTTON}{name}")),
                runtimes(),
            ],
            true,
        ),
        (_, Some(LIMITED | DEGRADED)) => {
            let mut b = vec![
                button("Retry now", format!("{RETRY_BUTTON}{name}")),
                runtimes(),
            ];
            if r.effect(name, None).waits() {
                b.insert(0, button("Routing →", ROUTING_BUTTON));
            }
            (b, true)
        }
        _ => (vec![], false),
    };
    let buttons = buttons
        .into_iter()
        .filter(|(_, d)| d.len() <= CALLBACK_DATA_LIMIT)
        .collect();
    (buttons, state_card)
}

/// First wait after a failed board edit; it doubles up to [`BOARD_RETRY_MAX`].
const BOARD_RETRY: Duration = Duration::from_secs(5);
const BOARD_RETRY_MAX: Duration = Duration::from_secs(300);
/// A board pass also runs this often with no change signal, for changes that
/// did not come through the API.
const BOARD_RESYNC: Duration = Duration::from_secs(60);
/// At most one board pass this often, however busy the database is.
const BOARD_MIN_INTERVAL: Duration = Duration::from_millis(500);
/// After a pass, wait at least this many times as long as it took
/// ([`board_pause`]), so each bot's board loop stays under about a tenth of
/// the server's time however slow its passes get: every bot runs one, and
/// every change wakes them all (task 3138).
const BOARD_DUTY: u32 = 9;
/// The longest [`board_pause`] a slow pass earns.
const BOARD_MAX_PAUSE: Duration = Duration::from_secs(15);

/// The wait after a board pass that took `took`: [`BOARD_MIN_INTERVAL`], or
/// [`BOARD_DUTY`] times `took` when longer, at most [`BOARD_MAX_PAUSE`].
fn board_pause(took: Duration) -> Duration {
    (took * BOARD_DUTY).clamp(BOARD_MIN_INTERVAL, BOARD_MAX_PAUSE)
}

/// A failed Bot API call. Never contains the token.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub method: String,
    pub code: Option<i64>,
    pub description: String,
    pub retry_after: Option<u64>,
    /// No HTTP response arrived: the connection failed, was reset or timed
    /// out ([`Api::finish`]).
    pub network: bool,
}

impl ApiError {
    /// Worth sending again: no response arrived (a network error) or the
    /// server answered 5xx. Any other answer, including one whose body could
    /// not be read, is final, so a retried send never repeats a call Telegram
    /// acknowledged.
    pub fn transient(&self) -> bool {
        self.network || self.code.is_some_and(|c| (500..600).contains(&c))
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(c) => write!(f, "telegram {}: {c} {}", self.method, self.description),
            None => write!(f, "telegram {}: {}", self.method, self.description),
        }
    }
}

impl std::error::Error for ApiError {}

/// Bot API client for one token.
pub struct Api {
    base: String,
    token: String,
    agent: ureq::Agent,
    poll_agent: ureq::Agent,
    /// When a message last went out to each chat ([`Api::note_sent`]).
    sent: Mutex<HashMap<i64, Instant>>,
}

impl Api {
    pub fn new(base: &str, token: &str, poll_timeout: u64) -> Api {
        let agent = |secs| {
            axe_core::proxy::agent_builder(base)
                .timeout_connect(Duration::from_secs(10))
                .timeout(Duration::from_secs(secs))
                .build()
        };
        Api {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            agent: agent(120),
            poll_agent: agent(poll_deadline(poll_timeout)),
            sent: Mutex::new(HashMap::new()),
        }
    }

    /// Records a successful `send*` of a message to `chat` (not a chat
    /// action or a draft): Telegram clears a draft when the bot sends one.
    fn note_sent(&self, method: &str, chat: Option<i64>) {
        let draft = matches!(
            method,
            "sendChatAction" | "sendMessageDraft" | "sendRichMessageDraft"
        );
        if let (true, false, Some(c)) = (method.starts_with("send"), draft, chat) {
            let mut m = self.sent.lock().unwrap_or_else(|e| e.into_inner());
            m.insert(c, Instant::now());
        }
    }

    /// When a message last went out to `chat` from this process.
    fn last_sent(&self, chat: i64) -> Option<Instant> {
        let m = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        m.get(&chat).copied()
    }

    fn clean(&self, s: &str) -> String {
        s.replace(&self.token, "<token>")
    }

    fn finish(
        &self,
        method: &str,
        r: std::result::Result<ureq::Response, ureq::Error>,
    ) -> Result<Value, ApiError> {
        let err = |code, description: String, retry_after| ApiError {
            method: method.to_string(),
            code,
            description,
            retry_after,
            network: false,
        };
        let body: Value = match r {
            Ok(resp) => resp.into_json().map_err(|e| {
                err(
                    None,
                    format!("bad response: {}", self.clean(&e.to_string())),
                    None,
                )
            })?,
            Err(ureq::Error::Status(code, resp)) => {
                let mut body = resp
                    .into_json()
                    .unwrap_or_else(|_| json!({"ok":false,"error_code":code}));
                // A 5xx is transient whatever its body says.
                if code >= 500 {
                    body["error_code"] = json!(code);
                }
                body
            }
            Err(ureq::Error::Transport(t)) => {
                use ureq::ErrorKind::{ConnectionFailed, Dns, Io};
                return Err(ApiError {
                    network: matches!(t.kind(), Dns | ConnectionFailed | Io),
                    ..err(None, self.clean(&t.to_string()), None)
                });
            }
        };
        if body["ok"] == true {
            return Ok(body["result"].clone());
        }
        Err(err(
            body["error_code"].as_i64(),
            self.clean(body["description"].as_str().unwrap_or("request failed")),
            body["parameters"]["retry_after"].as_u64(),
        ))
    }

    /// Calls a method with a JSON body.
    pub fn call(&self, method: &str, params: &Value) -> Result<Value, ApiError> {
        let r = self.call_unnoted(method, params);
        if r.is_ok() {
            self.note_sent(method, params["chat_id"].as_i64());
        }
        r
    }

    /// [`Api::call`] without [`Api::note_sent`]: for the status line, which
    /// is not the bot's answer.
    fn call_unnoted(&self, method: &str, params: &Value) -> Result<Value, ApiError> {
        let url = format!("{}/bot{}/{method}", self.base, self.token);
        let agent = if method == "getUpdates" {
            &self.poll_agent
        } else {
            &self.agent
        };
        self.finish(method, agent.post(&url).send_json(params.clone()))
    }

    /// Uploads one file with multipart/form-data.
    pub fn upload(
        &self,
        method: &str,
        fields: &[(&str, String)],
        file_field: &str,
        file_name: &str,
        bytes: &[u8],
    ) -> Result<Value, ApiError> {
        let boundary = format!("axe-{}", uuid::Uuid::new_v4().simple());
        let mut body = Vec::with_capacity(bytes.len() + 1024);
        for (k, v) in fields {
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
                )
                .as_bytes(),
            );
        }
        let safe: String = file_name
            .chars()
            .map(|c| if c == '"' || c.is_control() { '_' } else { c })
            .collect();
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{safe}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let url = format!("{}/bot{}/{method}", self.base, self.token);
        let r = self.finish(
            method,
            self.agent
                .post(&url)
                .set(
                    "Content-Type",
                    &format!("multipart/form-data; boundary={boundary}"),
                )
                .send_bytes(&body),
        );
        if r.is_ok() {
            let chat = fields.iter().find(|(k, _)| *k == "chat_id");
            self.note_sent(method, chat.and_then(|(_, v)| v.parse().ok()));
        }
        r
    }

    /// Downloads `file_path` from `getFile`, refusing more than `limit` bytes.
    pub fn download(&self, file_path: &str, limit: u64) -> Result<Vec<u8>, ApiError> {
        let url = format!("{}/file/bot{}/{file_path}", self.base, self.token);
        let err = |d: String| ApiError {
            method: "download".into(),
            code: None,
            description: d,
            retry_after: None,
            network: false,
        };
        let resp = match self.agent.get(&url).call() {
            Ok(r) => r,
            Err(ureq::Error::Status(code, _)) => return Err(err(format!("HTTP {code}"))),
            Err(e) => return Err(err(self.clean(&e.to_string()))),
        };
        let mut out = Vec::new();
        std::io::Read::read_to_end(
            &mut std::io::Read::take(resp.into_reader(), limit + 1),
            &mut out,
        )
        .map_err(|e| err(self.clean(&e.to_string())))?;
        if out.len() as u64 > limit {
            return Err(err(format!("file is larger than {limit} bytes")));
        }
        Ok(out)
    }
}

impl TgBot {
    /// The axe bot this Telegram bot talks for.
    pub fn name(&self) -> String {
        self.bound.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Its channel id (`channels.id`).
    pub fn channel(&self) -> i64 {
        self.channel
    }

    /// The chats it accepts messages from and may send to.
    pub fn chats(&self) -> Vec<i64> {
        self.chats.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Its channel waits for the owner's first `/start <code>`: it answers
    /// nothing else.
    pub fn pairing(&self) -> bool {
        self.pairing.load(Ordering::SeqCst)
    }

    /// Time since its last successful `getUpdates` (since its start before
    /// the first).
    fn poll_age(&self) -> Duration {
        self.polled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed()
    }

    /// The supervisor stopped it: its threads end.
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
}

/// What the supervisor starts a channel with ([`Gateway::start_channel`]).
#[derive(Clone)]
pub struct ChannelSpec {
    /// `channels.id`.
    pub id: i64,
    /// The axe bot it talks for.
    pub bot: String,
    /// The BotFather token, unsealed; never logged.
    pub token: String,
    pub chats: Vec<i64>,
    /// The channel is in `pairing`.
    pub pairing: bool,
    /// The channel is the ops bot (`channels.ops`).
    pub ops: bool,
    pub options: crate::channels::Options,
}

impl std::fmt::Debug for ChannelSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChannelSpec")
            .field("id", &self.id)
            .field("bot", &self.bot)
            .field("token", &"<token>")
            .field("chats", &self.chats)
            .field("pairing", &self.pairing)
            .field("ops", &self.ops)
            .field("options", &self.options)
            .finish()
    }
}

/// One running Telegram channel.
pub struct TgBot {
    /// Its channel id.
    channel: i64,
    /// The axe bot it talks for; follows a rename ([`Gateway::renamed`]).
    bound: std::sync::RwLock<String>,
    /// Allowlisted chats; pairing adds the owner's private chat.
    chats: std::sync::RwLock<Vec<i64>>,
    /// See [`TgBot::pairing`].
    pairing: AtomicBool,
    /// The ops bot flag.
    ops: bool,
    /// Set when the supervisor stops it.
    stop: AtomicBool,
    /// When its last `getUpdates` succeeded (its start before the first).
    polled: Mutex<Instant>,
    /// Its poller was logged as stalled ([`Gateway::log_stalled`]).
    stalled: AtomicBool,
    api: Api,
    /// Per-chat outbound pacing: the earliest next send.
    queues: Mutex<HashMap<i64, Arc<Mutex<Instant>>>>,
    alerts: Mutex<Alerts>,
    /// `getMe` username, for `/cmd@username`.
    username: Mutex<Option<String>>,
    /// `getMe` user id, to recognise the bot's own service messages.
    id: Mutex<Option<i64>>,
    /// The web portal's base URL for every portal link this bot sends (view
    /// links, goal and task links on pins, form targets, `/web`): set when
    /// the control plane is on (`[server] domain`), else `None` and no
    /// portal links at all. Blob links do not use it.
    web: Option<String>,
    /// The channel option `thinking_activity`: the line adds the run's activity.
    thinking_activity: bool,
    /// When the owner's last accepted message or press in each chat (and
    /// thread) arrived; its status line shows until the bot next sends there.
    woke: Mutex<HashMap<(i64, Option<i64>), Woke>>,
}

/// The owner's last accepted message or press in a chat ([`TgBot::accepted`]).
#[derive(Clone, Copy, PartialEq, Debug)]
struct Woke {
    at: Instant,
    /// The stored id of the owner's message; `None` for a press.
    msg: Option<i64>,
}

#[derive(Default)]
struct Alerts {
    sources: HashSet<String>,
    last: Option<Instant>,
}

/// The gateway: a supervisor of the running Telegram channels. The server
/// builds it with no channels and starts, stops and reloads each channel
/// as the API changes it, with no restart.
pub struct Gateway {
    /// The instance owner's Telegram user id (`owner_identities`); 0: none.
    owner: AtomicI64,
    api_base: String,
    poll_timeout: u64,
    /// The portal's base URL (`hosts::Links::portal`): `None` when the
    /// control plane is off.
    web: Option<String>,
    /// Running channels by channel id.
    bots: std::sync::RwLock<std::collections::BTreeMap<i64, Arc<TgBot>>>,
    /// The store the channel threads use, set by [`Gateway::start`].
    store: std::sync::OnceLock<Arc<dyn Axe>>,
    /// The service layer host for migrated operations, set by [`Gateway::start`].
    service: std::sync::OnceLock<Arc<dyn axe_service::Host>>,
    /// Logins the owner started from a bot's chat (Add runtime, or a login
    /// method), by runtime. That login's result card goes there instead of
    /// through the ops bot ([`Gateway::runtime_alert`]).
    logins: Mutex<HashMap<String, Login>>,
    /// Serialize a card's creation and presses so simultaneous edits cannot
    /// restore a stale keyboard after a dismissal on the other channel.
    retros: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// What a `getUpdates` may take beyond its long poll.
const POLL_SLACK: Duration = Duration::from_secs(15);
/// The wait after a failed `getUpdates` that named none.
const POLL_RETRY: Duration = Duration::from_secs(3);

/// The deadline of one `getUpdates`, in seconds: the long poll and slack.
fn poll_deadline(poll_timeout: u64) -> u64 {
    poll_timeout + timer(POLL_SLACK).as_secs()
}

/// `getUpdates` 409s in a row before a channel turns `error`.
const CONFLICT_LIMIT: u32 = 2;

/// Where a login started: the bot and chat of the press, and when.
#[derive(Debug, Clone)]
struct Login {
    bot: String,
    chat: i64,
    at: i64,
}

/// How long a started login keeps its chat: the longest a result can take
/// (an Add with no login is dropped by `runtime::ADD_LOGIN_WAIT` at the latest), plus
/// slack for the node's report.
const LOGIN_CHAT_TTL: i64 = crate::runtime::ADD_LOGIN_WAIT + 600;

/// How often the retro send checks whether a bot's slot came.
const RETRO_TICK: Duration = Duration::from_secs(10);
/// How often the owner's due Telegram notifications are sent
/// ([`Gateway::notify_loop`]).
const NOTIFY_TICK: Duration = Duration::from_secs(15);

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Splits text into parts of at most `limit` UTF-16 units, at line boundaries
/// where possible (a longer line is split inside). Blank parts are dropped.
pub fn split_text(text: &str, limit: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut len = 0;
    let mut flush = |cur: &mut String, len: &mut usize| {
        let part = cur.trim_end_matches('\n');
        if !part.trim().is_empty() {
            parts.push(part.to_string());
        }
        cur.clear();
        *len = 0;
    };
    for line in text.split_inclusive('\n') {
        let l = utf16_len(line);
        if len + l > limit && !cur.is_empty() {
            flush(&mut cur, &mut len);
        }
        if l > limit {
            for ch in line.chars() {
                if len + ch.len_utf16() > limit {
                    flush(&mut cur, &mut len);
                }
                cur.push(ch);
                len += ch.len_utf16();
            }
        } else {
            cur.push_str(line);
            len += l;
        }
    }
    flush(&mut cur, &mut len);
    parts
}

/// Attachments of an inbound message: `[{type,file_id,file_unique_id,name,mime,size}]`.
fn attachments(m: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut push = |kind: &str, f: &Value, name: Option<&str>| {
        if f["file_id"].is_string() {
            out.push(json!({
                "type": kind, "file_id": f["file_id"], "file_unique_id": f["file_unique_id"],
                "name": name.or(f["file_name"].as_str()), "mime": f["mime_type"],
                "size": f["file_size"],
            }));
        }
    };
    // `photo` is an array of sizes; keep the largest (the last).
    if let Some(p) = m["photo"].as_array().and_then(|a| a.last()) {
        push("photo", p, Some("photo.jpg"));
    }
    for kind in ["document", "audio", "voice", "video"] {
        if m[kind].is_object() {
            let default = match kind {
                "voice" => Some("voice.ogg"),
                _ => None,
            };
            push(kind, &m[kind], default);
        }
    }
    out
}

/// Whether `m` is the "pinned a message" service message Telegram creates
/// when this bot (user id `me`) pins a message itself: nothing to store or
/// alert. Unknown `me` (failed `getMe`) never matches, so it is still dropped.
fn own_pin(me: Option<i64>, m: &Value) -> bool {
    me.is_some()
        && m["pinned_message"].is_object()
        && m["from"]["id"].as_i64() == me
        && m["from"]["is_bot"] == true
}

/// The actor of an inbound update: the owner, with session `tg:<user id>`,
/// when the sender is verified as the owner in an allowlisted chat; else
/// why it is refused. Every Telegram action acts as this actor.
fn verified_owner(
    owner: i64,
    chats: &[i64],
    from: &Value,
    m: &Value,
    chat: Option<i64>,
) -> Result<Actor, &'static str> {
    if from["id"].as_i64() != Some(owner) {
        return Err("sender is not the owner");
    }
    if from["is_bot"] != false {
        return Err("sender is a bot");
    }
    if !m["sender_chat"].is_null() || !m["actor_chat"].is_null() {
        return Err("sent on behalf of a chat");
    }
    if !m["via_bot"].is_null() {
        return Err("sent via a bot");
    }
    match chat {
        Some(c) if chats.contains(&c) => Ok(Actor {
            name: "owner".into(),
            session: Some(format!("tg:{owner}")),
        }),
        _ => Err("chat is not allowlisted"),
    }
}

fn now() -> i64 {
    crate::remote::epoch()
}

fn service_dispatch(
    host: &dyn axe_service::Host,
    op: &axe_service::Op,
    params: &[(&str, &str)],
    query: &[(&str, &str)],
    body: Value,
) -> Result<Value> {
    let req = axe_service::Request {
        method: op.http.method.to_string(),
        path: op.http.segments().map(String::from).collect(),
        params: params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        query: query
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body,
    };
    let reply = axe_service::Service::new(host)
        .dispatch(op, &axe_service::Caller::unchecked(), &req)
        .map_err(|e| anyhow::anyhow!("{}", e.message))?;
    Ok(reply.json())
}

fn actor_body(actor: &Actor, mut body: Value) -> Value {
    if let Some(o) = body.as_object_mut() {
        o.insert("actor".into(), json!(actor.name));
        if let Some(s) = &actor.session {
            o.insert("session".into(), json!(s));
        }
    }
    body
}

/// Longest [`reply_quote`] kept, in chars.
const REPLY_QUOTE_CHARS: usize = 500;

/// The text Telegram quotes for a reply in `m` (the part the sender
/// selected, else the replied-to message's text or caption), at most
/// [`REPLY_QUOTE_CHARS`] chars: what a wake shows when the replied-to
/// message is not stored (sent while the channel was down or pairing, or
/// before it was connected).
fn reply_quote(m: &Value) -> Option<String> {
    let r = &m["reply_to_message"];
    let text = m["quote"]["text"]
        .as_str()
        .or(r["text"].as_str())
        .or(r["caption"].as_str())?
        .trim();
    (!text.is_empty()).then(|| text.chars().take(REPLY_QUOTE_CHARS).collect())
}

/// Bounds a `getUpdates` outage: one log line, plus a `poll_recovered` bot
/// event when it outlasted two long-poll windows (`min_secs`), long enough for
/// the owner to notice. Updates sent meanwhile arrive now: the offset never
/// advanced.
fn poll_recovered(b: &TgBot, store: &dyn Axe, since: i64, polls: u32, min_secs: u64) {
    let secs = now() - since;
    axe_core::warn!(
        "telegram: bot {}: getUpdates recovered after {polls} failed polls over {secs}s (since {})",
        b.name(),
        bot::ts(since)
    );
    if secs < min_secs as i64 {
        return;
    }
    let body = json!({"failed_polls": polls, "since": bot::ts(since), "seconds": secs});
    if let Err(e) = store.bot_event(&b.name(), &Actor::new("telegram"), "poll_recovered", &body) {
        axe_core::warn!("telegram: bot {}: poll_recovered event: {e:#}", b.name());
    }
}

impl Gateway {
    /// A gateway with no channels. `api_base` is the Bot API base URL (a
    /// stub in tests), `poll_timeout` the long-poll seconds and `web` the
    /// portal's base URL, `None` with the control plane off (no `[server]
    /// domain`): then no channel sends a portal link or answers `/web`.
    pub fn new(api_base: &str, poll_timeout: u64, web: Option<String>) -> Gateway {
        Gateway {
            owner: AtomicI64::new(0),
            api_base: api_base.to_string(),
            poll_timeout,
            web,
            bots: Default::default(),
            store: std::sync::OnceLock::new(),
            service: std::sync::OnceLock::new(),
            logins: Mutex::new(HashMap::new()),
            retros: Mutex::default(),
        }
    }

    /// The instance owner's Telegram user id; 0 when none is set.
    fn owner(&self) -> i64 {
        self.owner.load(Ordering::SeqCst)
    }

    /// Sets (or, with `None`, clears) the instance owner.
    pub fn set_owner(&self, owner: Option<i64>) {
        self.owner.store(owner.unwrap_or(0), Ordering::SeqCst);
    }

    /// The running channels, oldest first.
    fn running(&self) -> Vec<Arc<TgBot>> {
        self.bots
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    /// `axe_telegram_poll_age_seconds` for `/metrics`: a healthy poller's
    /// stays under the long-poll timeout and a round trip.
    pub fn render_poll_age(&self) -> String {
        let mut out = "# HELP axe_telegram_poll_age_seconds Time since each running Telegram channel's last successful getUpdates.\n\
                       # TYPE axe_telegram_poll_age_seconds gauge\n"
            .to_string();
        for b in self.running() {
            let bot = b.name().replace('\\', "\\\\").replace('"', "\\\"");
            let age = b.poll_age().as_secs_f64();
            out += &format!("axe_telegram_poll_age_seconds{{bot=\"{bot}\"}} {age:.1}\n");
        }
        out
    }

    /// Logs each poller once when it had no successful `getUpdates` for
    /// three poll deadlines, whatever stopped it, and once when it is back.
    fn log_stalled(&self) {
        let limit = Duration::from_secs(3 * poll_deadline(self.poll_timeout));
        for b in self.running() {
            let age = b.poll_age();
            let stalled = age > limit;
            if b.stalled.swap(stalled, Ordering::SeqCst) == stalled {
                continue;
            }
            if stalled {
                axe_core::warn!(
                    "telegram: bot {}: poller stalled: no successful getUpdates for {}s",
                    b.name(),
                    age.as_secs()
                );
            } else {
                axe_core::warn!("telegram: bot {}: poller no longer stalled", b.name());
            }
        }
    }

    /// Whether channel `id` runs.
    pub fn is_running(&self, id: i64) -> bool {
        self.bots
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&id)
    }

    /// The bot that sends runtime cards and alerts for bots with no
    /// channel: the channel flagged `ops`, else the oldest paired one.
    fn ops_bot(&self) -> Option<Arc<TgBot>> {
        let all = self.running();
        all.iter()
            .find(|b| b.ops && !b.pairing())
            .or_else(|| all.iter().find(|b| !b.pairing()))
            .cloned()
    }

    /// Starts (or restarts) one channel: its poller, typing and board
    /// threads. A running channel of the same id is stopped first.
    pub fn start_channel(self: &Arc<Self>, spec: ChannelSpec) {
        self.stop_channel(spec.id);
        let b = Arc::new(TgBot {
            channel: spec.id,
            bound: std::sync::RwLock::new(spec.bot.clone()),
            chats: std::sync::RwLock::new(spec.chats.clone()),
            pairing: AtomicBool::new(spec.pairing),
            ops: spec.ops,
            stop: AtomicBool::new(false),
            polled: Mutex::new(Instant::now()),
            stalled: AtomicBool::new(false),
            api: Api::new(&self.api_base, &spec.token, self.poll_timeout),
            queues: Mutex::new(HashMap::new()),
            alerts: Mutex::new(Alerts::default()),
            username: Mutex::new(None),
            id: Mutex::new(None),
            web: self.web.clone(),
            thinking_activity: spec.options.thinking_activity,
            woke: Mutex::new(HashMap::new()),
        });
        self.bots
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(spec.id, Arc::clone(&b));
        let Some(store) = self.store.get().cloned() else {
            // Threads start with the gateway ([`Gateway::start`]).
            return;
        };
        self.spawn(&b, store);
    }

    fn spawn(self: &Arc<Self>, b: &Arc<TgBot>, store: Arc<dyn Axe>) {
        let svc = self
            .service
            .get()
            .cloned()
            .expect("gateway started with service");
        let (gw, b2, store2) = (Arc::clone(self), Arc::clone(b), Arc::clone(&store));
        axe_core::metrics::spawn_named("tg-poll", move || gw.poll(&b2, store2.as_ref()));
        let (b2, store2, svc2) = (Arc::clone(b), Arc::clone(&store), Arc::clone(&svc));
        axe_core::metrics::spawn_named("tg-board", move || {
            board_loop(&b2, store2.as_ref(), svc2.as_ref())
        });
        let (b, store) = (Arc::clone(b), Arc::clone(&store));
        axe_core::metrics::spawn_named("tg-typing", move || {
            typing_loop(&b, store.as_ref(), svc.as_ref())
        });
    }

    /// Stops channel `id` if it runs: its threads end at their next check,
    /// and it sends nothing more. Returns whether it ran.
    pub fn stop_channel(&self, id: i64) -> bool {
        let b = self
            .bots
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        match b {
            Some(b) => {
                b.stop.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    }

    /// Removes `b` from the running channels when it is still the one
    /// running for its channel (a reload may have replaced it).
    fn retire(&self, b: &TgBot) {
        b.stop.store(true, Ordering::SeqCst);
        let mut bots = self.bots.write().unwrap_or_else(|e| e.into_inner());
        if bots
            .get(&b.channel)
            .is_some_and(|r| std::ptr::eq(r.as_ref(), b))
        {
            bots.remove(&b.channel);
        }
    }

    /// Notes that the owner started a login of `runtime` in bot `bot`'s
    /// `chat`, so its result card goes there.
    fn login_started(&self, runtime: &str, bot: &str, chat: i64) {
        let at = now();
        let mut l = self.logins.lock().unwrap_or_else(|e| e.into_inner());
        l.retain(|_, s| at - s.at < LOGIN_CHAT_TTL);
        l.insert(
            runtime.to_string(),
            Login {
                bot: bot.to_string(),
                chat,
                at,
            },
        );
    }

    /// The bot and chat that started the login alert `a` reports on, taken
    /// (a result goes there once). None for an alert no login started (a
    /// state change, a nearly-out card), for a login started elsewhere (the
    /// CLI) or too long ago, and when that bot is gone.
    pub fn take_login_origin(&self, a: &Value) -> Option<(String, i64)> {
        use crate::runtime::{ADD_REMOVED, CREDIT_FAILED, CREDIT_OK, LOGIN_FAILED, LOGIN_OK};
        let class = a["class"].as_str()?;
        if ![
            LOGIN_OK,
            LOGIN_FAILED,
            ADD_REMOVED,
            CREDIT_OK,
            CREDIT_FAILED,
        ]
        .contains(&class)
        {
            return None;
        }
        let runtime = a["runtime"].as_str()?;
        let s = self
            .logins
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(runtime)?;
        if now() - s.at >= LOGIN_CHAT_TTL {
            return None;
        }
        let b = self.bot(&s.bot).ok()?;
        Some((b.name(), s.chat))
    }

    /// The running Telegram channel of axe bot `name`.
    pub fn bot(&self, name: &str) -> Result<Arc<TgBot>> {
        self.running()
            .into_iter()
            .find(|b| b.name() == name && !b.pairing())
            .with_context(|| format!("telegram is not connected for bot {name}"))
    }

    /// Whether axe bot `name` has a running channel allowlisted for the
    /// owner's private chat, so an [`Gateway::owner_alert`] from it reaches
    /// the owner there.
    pub fn reaches_owner(&self, name: &str) -> bool {
        let owner = self.owner();
        owner != 0 && self.bot(name).is_ok_and(|b| b.chats().contains(&owner))
    }

    /// The axe bots the gateway talks for (paired channels).
    pub fn names(&self) -> Vec<String> {
        let mut n: Vec<String> = self
            .running()
            .iter()
            .filter(|b| !b.pairing())
            .map(|b| b.name())
            .collect();
        n.sort();
        n
    }

    /// Re-binds the Telegram channel of axe bot `old`, just renamed to
    /// `new`. Returns the new name when the gateway runs one for it.
    pub fn renamed(&self, old: &str, new: &str) -> Option<String> {
        let b = self.running().into_iter().find(|b| b.name() == old)?;
        *b.bound.write().unwrap_or_else(|e| e.into_inner()) = new.to_string();
        Some(new.to_string())
    }

    /// Starts the threads of every channel started so far, and of each one
    /// started from now on, plus the retro loop. Call once.
    pub fn start(self: &Arc<Self>, store: Arc<dyn Axe>, service: Arc<dyn axe_service::Host>) {
        if self.store.set(Arc::clone(&store)).is_err() {
            return;
        }
        let _ = self.service.set(service);
        for b in self.running() {
            self.spawn(&b, Arc::clone(&store));
        }
        let (gw, retro) = (Arc::clone(self), Arc::clone(&store));
        axe_core::metrics::spawn_named("tg-retro", move || gw.retro_loop(retro.as_ref()));
        let (gw, store) = (Arc::clone(self), Arc::clone(&store));
        axe_core::metrics::spawn_named("tg-notify", move || gw.notify_loop(store.as_ref()));
    }

    /// The service layer host (`axe_service::Host`).
    fn service(&self) -> Result<&dyn axe_service::Host> {
        self.service
            .get()
            .map(|s| s.as_ref())
            .ok_or_else(|| anyhow::anyhow!("telegram gateway not started with service host"))
    }

    /// Dispatches a migrated operation through [`axe_service::Service::dispatch`].
    fn dispatch(
        &self,
        op: &axe_service::Op,
        params: &[(&str, &str)],
        query: &[(&str, &str)],
        body: Value,
    ) -> Result<Value> {
        service_dispatch(self.service()?, op, params, query, body)
    }

    /// The Telegram delivery subscriber of the owner's notifications
    /// (`notification::due_telegram`): each one still unread after its
    /// delay goes to the owner's private chat through the bot the
    /// subscriber names. Read on another surface first, it never goes.
    fn notify_loop(&self, store: &dyn Axe) {
        while !store.stopping() {
            job(Job::TelegramNotify, || {
                self.log_stalled();
                if let Err(e) = self.notify_tick(store) {
                    axe_core::warn!("telegram: notifications: {e:#}");
                }
            });
            let until = Instant::now() + timer(NOTIFY_TICK);
            while !store.stopping() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }

    fn notify_tick(&self, store: &dyn Axe) -> Result<()> {
        for d in store.due_notifications()? {
            // Not connected (yet, or another server's): it stays due.
            let Ok(b) = self.bot(&d.bot) else {
                continue;
            };
            let owner = self.owner();
            if owner == 0 || !b.chats().contains(&owner) {
                store.settle_notification(
                    d.delivery,
                    "failed: the bot has no chat with the owner",
                )?;
                continue;
            }
            let text = notification::telegram_text(&d.notification);
            let p = json!({"chat_id": owner, "text": text});
            match b.paced(store, owner, || b.api.call("sendMessage", &p)) {
                Ok(sent) => {
                    store.settle_notification(d.delivery, "sent")?;
                    let flags = json!({"system": true, "notification": d.notification.id});
                    let r = record_out(
                        store,
                        &b.name(),
                        &sent,
                        "text",
                        &text,
                        None,
                        json!([]),
                        flags,
                    );
                    if let Err(e) = r {
                        axe_core::warn!("telegram: bot {}: record notification: {e:#}", b.name());
                    }
                }
                // Refused for good (blocked, a bad chat): not retried.
                Err(e) if matches!(e.code, Some(400 | 403)) => {
                    store.settle_notification(d.delivery, &format!("failed: {}", e.description))?
                }
                Err(e) => axe_core::warn!(
                    "telegram: bot {}: notification #{}: {e}",
                    b.name(),
                    d.notification.id
                ),
            }
        }
        Ok(())
    }

    // Only serialize actions on the same bot. An edit waiting on the
    // Telegram API must not hold up a different bot's Desktop card.
    fn retro_lock(&self, name: &str) -> Arc<Mutex<()>> {
        self.retros
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(name.into())
            .or_default()
            .clone()
    }

    /// Sends each bot's retro card at its own slots (`bots.retro`, read
    /// from the store on every tick), once per slot and bot: not when that
    /// bot's retro is off, not when its retro card already went out since
    /// the slot (by hand or before a restart), and not at all when it has
    /// no unrated asks from the last interval. A slot missed while the
    /// server was down is still sent up to `ask::RETRO_CATCH_UP` late.
    fn retro_loop(&self, store: &dyn Axe) {
        let mut tried: HashMap<String, i64> = HashMap::new();
        while !store.stopping() {
            let schedules = store.retro_schedules().unwrap_or_else(|e| {
                axe_core::warn!("retro schedules: {e:#}");
                Vec::new()
            });
            for (name, cfg) in schedules {
                if !cfg.on || (cfg.delivery == Delivery::Telegram && self.bot(&name).is_err()) {
                    continue;
                }
                let mut t = tried.get(&name).copied();
                job(Job::TelegramRetro, || {
                    if let Err(e) = self.retro_tick(store, &name, &cfg, &mut t) {
                        axe_core::warn!("telegram: bot {name}: retro: {e:#}");
                    }
                });
                if let Some(t) = t {
                    tried.insert(name, t);
                }
            }
            let until = Instant::now() + timer(RETRO_TICK);
            while !store.stopping() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }

    fn retro_tick(
        &self,
        store: &dyn Axe,
        name: &str,
        cfg: &ask::RetroConfig,
        tried: &mut Option<i64>,
    ) -> Result<()> {
        let (at, every) = (cfg.offset(), cfg.period());
        let now = now();
        let Some(slot) = ask::retro_due(now, at, every, None, *tried) else {
            return Ok(());
        };
        let lock = self.retro_lock(name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        // The card before this slot, left open with ratings on it: its
        // bot gets the wake now, once per card. A failure here does not
        // hold up the new card.
        if let Err(e) = self.retro_wake_open(store, name, slot) {
            axe_core::warn!("telegram: bot {name}: retro wake: {e:#}");
        }
        let opts = SendOpts {
            chat: (cfg.delivery != Delivery::Desktop && self.reaches_owner(name))
                .then(|| self.owner()),
            ..Default::default()
        };
        if let Some(last) = store.previous_retro(name, None)?.filter(|m| m.sent >= slot) {
            // A restart or send failure can fall between the two writes.
            // Finish the missing copy from the original page and ratings.
            let card = &last.flags["retro"];
            if cfg.delivery == Delivery::Both
                && last.chat.is_some()
                && card["mirror"] == true
                && card["dismissed"] != true
                && store.desktop_retro(last.id)?.1.telegram.is_none()
            {
                let items: Vec<ask::RetroItem> = serde_json::from_value(card["items"].clone())?;
                let r = ask::render_retro(
                    &items,
                    card["more"].as_u64().unwrap_or(0) as usize,
                    &serde_json::from_value(card["ratings"].clone())?,
                    card["page"].as_u64().unwrap_or(0) as usize,
                    Some(name),
                    ask::card_every(card),
                );
                self.send_retro_page(store, name, &opts, &r, json!({"desktop":last.id}))?;
            }
            *tried = Some(slot);
            return Ok(());
        }
        let v = self.deliver_retro(store, name, &opts, None, cfg)?;
        *tried = Some(slot);
        if v["sent"] == true {
            axe_core::info!(
                "telegram: bot {name}: retro sent #{} ({} asks)",
                v["id"],
                v["items"]
            );
        }
        Ok(())
    }

    fn poll(&self, b: &TgBot, store: &dyn Axe) {
        let mut offset: Option<i64> = None;
        let mut started = false;
        let mut last_attention = 0i64;
        let mut failures: HashMap<i64, u32> = HashMap::new();
        // (first failure, failed polls) since the last successful getUpdates.
        let mut outage: Option<(i64, u32)> = None;
        let mut conflicts = 0u32;
        let live = |b: &TgBot| !store.stopping() && !b.stopped();
        while live(b) {
            let id = store.bot_id(&b.name()).ok();
            let Some(id) = id else {
                // Updates wait up to 24 h on Telegram until the bot exists.
                std::thread::sleep(Duration::from_secs(1));
                continue;
            };
            if !started {
                match self.startup(b, store) {
                    Ok(()) => {}
                    Err(e) => {
                        self.fail(b, store, &e);
                        return;
                    }
                }
                last_attention = store.last_bot_event(id);
                started = true;
            }
            if !b.pairing() {
                if let Err(e) = self.attention_alerts(b, store, id, &mut last_attention) {
                    axe_core::warn!("telegram: bot {}: attention alerts: {e:#}", b.name());
                }
            }
            let mut params =
                json!({"timeout": self.poll_timeout, "allowed_updates": ALLOWED_UPDATES});
            if let Some(o) = offset {
                params["offset"] = json!(o);
            }
            let updates = match job(Job::TelegramPoll, || {
                b.api
                    .call("getUpdates", &params)
                    .inspect_err(|_| axe_core::telemetry::failed())
            }) {
                Ok(u) => {
                    conflicts = 0;
                    *b.polled.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                    if let Some((since, polls)) = outage.take() {
                        poll_recovered(b, store, since, polls, 2 * self.poll_timeout);
                    }
                    u
                }
                Err(_) if !live(b) => return,
                Err(e) if e.code == Some(409) => {
                    // Another poller or a webhook on this token: do not fight.
                    conflicts += 1;
                    axe_core::warn!("telegram: bot {}: {e}", b.name());
                    if conflicts >= CONFLICT_LIMIT {
                        self.fail(
                            b,
                            store,
                            &format!(
                                "another getUpdates poller or a webhook uses this token ({}); \
                                 stop it or delete the webhook, then enable the channel",
                                e.description
                            ),
                        );
                        return;
                    }
                    std::thread::sleep(Duration::from_secs(2));
                    continue;
                }
                Err(e) if e.code == Some(401) => {
                    self.fail(
                        b,
                        store,
                        &format!("invalid token ({}): replace token", e.description),
                    );
                    return;
                }
                Err(e) => {
                    axe_core::warn!("telegram: bot {}: {e}", b.name());
                    outage.get_or_insert((now(), 0)).1 += 1;
                    std::thread::sleep(e.retry_after.map_or(timer(POLL_RETRY), |s| {
                        Duration::from_secs(s.min(MAX_RETRY_AFTER))
                    }));
                    continue;
                }
            };
            if !live(b) {
                // Not confirmed: the channel's next poller gets them.
                return;
            }
            for u in updates.as_array().into_iter().flatten() {
                let Some(uid) = u["update_id"].as_i64() else {
                    continue;
                };
                match self.handle_update(b, store, u) {
                    Ok(()) => {
                        failures.remove(&uid);
                    }
                    Err(e) => {
                        let n = failures.entry(uid).or_default();
                        *n += 1;
                        axe_core::warn!(
                            "telegram: bot {}: update {uid} (attempt {n}): {e:#}",
                            b.name()
                        );
                        if *n < UPDATE_ATTEMPTS {
                            // Not confirmed: Telegram redelivers it on the next poll.
                            std::thread::sleep(Duration::from_secs(1));
                            break;
                        }
                        let _ = store.bot_event(
                            &b.name(),
                            &Actor::new("telegram"),
                            "update_skipped",
                            &json!({"update": uid, "error": format!("{e:#}")}),
                        );
                        failures.remove(&uid);
                    }
                }
                // Confirmed only on the next getUpdates, after this commit.
                offset = Some(uid + 1);
            }
        }
    }

    /// The channel failed for good (`error`): stops it, records the state
    /// and tells the owner through another channel, if one runs.
    fn fail(&self, b: &TgBot, store: &dyn Axe, error: &str) {
        axe_core::warn!("telegram: bot {}: channel error: {error}", b.name());
        self.retire(b);
        if let Err(e) = store.channel_report(b.channel, Err(error.to_string())) {
            axe_core::warn!("telegram: bot {}: record channel error: {e:#}", b.name());
        }
        if let Some(ops) = self.ops_bot().filter(|o| o.channel != b.channel) {
            self.notify_owner(
                &ops,
                store,
                &format!(
                    "axe bot {}: its Telegram channel stopped: {error}",
                    b.name()
                ),
            );
        }
    }

    /// `getMe`: records the bot's id and handle, and warns about group
    /// joins. An invalid token (401, 404) is an error; a network failure is
    /// not (the poller retries).
    fn startup(&self, b: &TgBot, store: &dyn Axe) -> std::result::Result<(), String> {
        match b.api.call("getMe", &json!({})) {
            Ok(me) => {
                *b.username.lock().unwrap_or_else(|e| e.into_inner()) =
                    me["username"].as_str().map(String::from);
                *b.id.lock().unwrap_or_else(|e| e.into_inner()) = me["id"].as_i64();
                if let Some(external) = me["id"].as_i64() {
                    let username = me["username"].as_str().map(String::from);
                    store
                        .channel_report(b.channel, Ok((external.to_string(), username)))
                        .map_err(|e| format!("{e:#}"))?;
                }
                let groups = b.chats().iter().any(|c| *c < 0);
                if me["can_join_groups"] == true && !groups {
                    axe_core::info!(
                        "telegram: bot {} (@{}) can join groups but no group is allowlisted; \
                         disable it with BotFather /setjoingroups",
                        b.name(),
                        me["username"].as_str().unwrap_or("?")
                    );
                }
            }
            Err(e) if matches!(e.code, Some(401 | 404)) => {
                return Err(format!(
                    "invalid token (getMe: {}): replace token",
                    e.description
                ));
            }
            Err(e) => axe_core::warn!("telegram: bot {}: {e}", b.name()),
        }
        if !b.pairing() {
            self.publish_commands(b);
        }
        Ok(())
    }

    /// Sets the `/` menu to [`OWNER_COMMANDS`] (`/web` only in the private
    /// chat and only with the control plane on) where the owner can use them:
    /// the owner's private chat (a `chat` scope; its id is the owner's user
    /// id) and, for each allowlisted group, the owner there (`chat_member`).
    /// Nobody else gets a menu. Runs at every start, so a changed command set
    /// ships with the binary; `setMyCommands` replaces the list, so it is
    /// idempotent.
    fn publish_commands(&self, b: &TgBot) {
        let commands = |private: bool| -> Vec<Value> {
            OWNER_COMMANDS
                .iter()
                .filter(|(c, _)| (b.web.is_some() && private) || *c != WEB_COMMAND)
                .map(|(c, d)| json!({"command": c, "description": d}))
                .collect()
        };
        for scope in command_scopes(self.owner(), &b.chats()) {
            let private = scope["type"] == "chat";
            let params = json!({"commands": commands(private), "scope": scope});
            if let Err(e) = b.api.call("setMyCommands", &params) {
                axe_core::warn!("telegram: bot {}: command menu for {scope}: {e}", b.name());
            }
        }
    }

    /// Alerts the owner about new `attention` events (bot paused by failures).
    fn attention_alerts(&self, b: &TgBot, store: &dyn Axe, id: i64, last: &mut i64) -> Result<()> {
        let events = store.attention_since(id, *last)?;
        if let Some((max, _)) = events.last() {
            *last = *max;
        }
        for (_, body) in events {
            let keyboard = json!({"inline_keyboard": [[
                {"text": "Resume", "callback_data": RESUME_BUTTON}
            ]]});
            self.send_owner(
                b,
                store,
                &format!("axe bot {}: {body}", b.name()),
                Some(keyboard),
                json!({"system": true, "attention": true}),
            );
        }
        Ok(())
    }

    /// A press on the *Resume* button of an automatic-pause alert: resumes
    /// the bot (as `axe bot resume`) and drops the button; no bot wake.
    /// False when it is not that button on such an alert.
    #[allow(clippy::too_many_arguments)]
    fn resume_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        if data != RESUME_BUTTON {
            return Ok(false);
        }
        let Some(m) = store.message_at(&b.name(), chat, tg_msg)? else {
            return Ok(false);
        };
        if m.flags["attention"] != true {
            return Ok(false);
        }
        match self.dispatch(
            &axe_service::ops::bot::RESUME,
            &[("name", &b.name())],
            &[],
            actor_body(actor, json!({})),
        ) {
            Ok(_) => {
                self.toast(b, query, "Resumed");
                let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                    "reply_markup": {"inline_keyboard": []}});
                if let Err(e) = b.paced(store, m.chat_id, || {
                    b.api.call("editMessageReplyMarkup", &p)
                }) {
                    axe_core::warn!("telegram: bot {}: drop the Resume button: {e}", b.name());
                }
            }
            Err(e) => self.toast(b, query, &format!("Resume: {e:#}")),
        }
        Ok(true)
    }

    /// A server-originated message to the owner's private chat.
    fn notify_owner(&self, b: &TgBot, store: &dyn Axe, text: &str) {
        self.send_owner(b, store, text, None, json!({"system": true}));
    }

    /// [`Self::notify_owner`] with an optional inline keyboard and the
    /// stored message's flags.
    fn send_owner(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        text: &str,
        keyboard: Option<Value>,
        flags: Value,
    ) {
        let mut params = json!({"chat_id": self.owner(), "text": text});
        if let Some(k) = keyboard {
            params["reply_markup"] = k;
        }
        match b.paced(store, self.owner(), || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    flags,
                ) {
                    axe_core::warn!("telegram: bot {}: record alert: {e:#}", b.name());
                }
            }
            Err(e) => axe_core::warn!("telegram: bot {}: alert: {e}", b.name()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn security_drop(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        update: i64,
        kind: &str,
        reason: &str,
        from: Option<i64>,
        chat: Option<i64>,
    ) -> Result<()> {
        store.bot_event(
            &b.name(),
            &Actor::new("telegram"),
            "security_drop",
            &json!({"update":update,"type":kind,"reason":reason,"from_id":from,"chat_id":chat}),
        )?;
        let source = format!("{from:?}/{chat:?}");
        let alert = {
            let mut a = b.alerts.lock().unwrap_or_else(|e| e.into_inner());
            let due = a.last.is_none_or(|t| t.elapsed() >= ALERT_INTERVAL);
            if due && !a.sources.contains(&source) {
                a.sources.insert(source);
                a.last = Some(Instant::now());
                true
            } else {
                false
            }
        };
        if alert {
            let who = from.map_or("an unknown sender".into(), |f| format!("user {f}"));
            let chat = chat.map_or("an unknown chat".into(), |c| format!("chat {c}"));
            self.notify_owner(
                b,
                store,
                &format!(
                    "axe bot {}: dropped a Telegram {kind} from {who} in {chat} ({reason}). \
                     Later drops from this source are only logged (`axe bot log`).",
                    b.name()
                ),
            );
        }
        Ok(())
    }

    /// Handles one update; returns after its effects are committed.
    pub fn handle_update(&self, b: &TgBot, store: &dyn Axe, u: &Value) -> Result<()> {
        let uid = u["update_id"].as_i64().unwrap_or_default();
        if self.pairing_update(b, store, u)? || b.pairing() {
            // A channel in pairing answers only a valid `/start <code>`.
            return Ok(());
        }
        if u["message"].is_object() {
            self.inbound(b, store, uid, &u["message"], false)
        } else if u["edited_message"].is_object() {
            self.inbound(b, store, uid, &u["edited_message"], true)
        } else if u["callback_query"].is_object() {
            self.button(b, store, uid, &u["callback_query"])
        } else if u["my_chat_member"].is_object() {
            self.membership(b, store, uid, &u["my_chat_member"])
        } else if u["message_reaction"].is_object() {
            self.reaction(b, store, uid, &u["message_reaction"])
        } else {
            Ok(())
        }
    }

    /// An owner pairing (`/start <code>` from a person in their private
    /// chat with the bot, `channels::pair`): returns true when the update
    /// was one and is handled. A wrong or expired code gets no reply; in a
    /// channel already active it then goes on as any other message.
    fn pairing_update(&self, b: &TgBot, store: &dyn Axe, u: &Value) -> Result<bool> {
        let m = &u["message"];
        let (Some(text), Some(from), Some(chat)) = (
            m["text"].as_str(),
            m["from"]["id"].as_i64(),
            m["chat"]["id"].as_i64(),
        ) else {
            return Ok(false);
        };
        let me = b.username.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(code) = start_code(text, me.as_deref()) else {
            return Ok(false);
        };
        let person = m["from"]["is_bot"] == false
            && m["chat"]["type"] == "private"
            && chat == from
            && m["sender_chat"].is_null()
            && m["via_bot"].is_null()
            && m["forward_origin"].is_null();
        if !person || code.is_empty() || code.len() > 64 {
            return Ok(false);
        }
        if !b.pairing() && !store.channel_pairing_open(b.channel)? {
            return Ok(false);
        }
        let display = m["from"]["username"]
            .as_str()
            .map(|u| format!("@{u}"))
            .or(m["from"]["first_name"].as_str().map(String::from));
        let reply = match store.channel_pair(b.channel, code, from, display.as_deref(), chat)? {
            crate::channels::Paired::Invalid => return Ok(b.pairing()),
            crate::channels::Paired::OtherOwner => crate::channels::OTHER_OWNER.to_string(),
            crate::channels::Paired::Paired { bot, owner, .. } => {
                self.set_owner(Some(owner));
                {
                    let mut chats = b.chats.write().unwrap_or_else(|e| e.into_inner());
                    if !chats.contains(&chat) {
                        chats.push(chat);
                    }
                }
                b.pairing.store(false, Ordering::SeqCst);
                self.publish_commands(b);
                axe_core::info!("telegram: bot {bot}: paired with the owner's private chat");
                format!("Connected to axe bot {bot}.")
            }
        };
        let params = json!({"chat_id": chat, "text": reply});
        if let Err(e) = b.api.call("sendMessage", &params) {
            axe_core::warn!("telegram: bot {}: pairing reply: {e}", b.name());
        }
        Ok(true)
    }

    fn inbound(&self, b: &TgBot, store: &dyn Axe, uid: i64, m: &Value, edit: bool) -> Result<()> {
        let chat = m["chat"]["id"].as_i64();
        let kind = if edit { "edited_message" } else { "message" };
        if own_pin(*b.id.lock().unwrap_or_else(|e| e.into_inner()), m) {
            return Ok(());
        }
        let actor = match verified_owner(self.owner(), &b.chats(), &m["from"], m, chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = m["from"]["id"].as_i64();
                return self.security_drop(b, store, uid, kind, reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let tg_id = m["message_id"]
            .as_i64()
            .context("message without message_id")?;
        let text = m["text"]
            .as_str()
            .or(m["caption"].as_str())
            .unwrap_or("")
            .to_string();
        // Commands only from the owner's own plain text, never forwarded
        // content or captions.
        let plain = m["text"].is_string()
            && m["forward_origin"].is_null()
            && m["is_automatic_forward"].is_null();
        // A sealed form reply (Mini App data, pasted text or a `.sealed`
        // file) goes to the node; it is not stored and wakes no bot.
        if !edit {
            if let Some(data) = m["web_app_data"]["data"].as_str() {
                return self.form_reply(b, store, chat, tg_id, Ok(data.to_string()));
            }
            if plain && crate::sealed::Sealed::looks_like(&text) {
                return self.form_reply(b, store, chat, tg_id, Ok(text));
            }
            let doc = &m["document"];
            if m["forward_origin"].is_null()
                && doc["file_name"]
                    .as_str()
                    .is_some_and(|n| n.ends_with(".sealed"))
            {
                let data = self.sealed_file(b, doc);
                return self.form_reply(b, store, chat, tg_id, data);
            }
        }
        if !edit && plain {
            let me = b.username.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some((cmd, arg)) = command(&text, me.as_deref()) {
                return self.owner_command(b, store, &actor, chat, tg_id, m, cmd, arg);
            }
        }
        let files = attachments(m);
        let mut flags = json!({});
        if !m["forward_origin"].is_null() {
            flags["forwarded"] = json!(true);
        }
        if m["is_automatic_forward"] == true {
            flags["automatic_forward"] = json!(true);
        }
        if let Some(q) = reply_quote(m) {
            flags["reply_quote"] = json!(q);
        }
        let message_id = if edit { uid } else { tg_id };
        let kind = if edit {
            "edit".to_string()
        } else {
            files
                .first()
                .and_then(|a| a["type"].as_str())
                .unwrap_or("text")
                .to_string()
        };
        let voice = kind == "voice";
        let (dup, msg) = store.record_inbound(
            &actor,
            &b.name(),
            edit.then_some(tg_id),
            m["reply_to_message"]["message_id"].as_i64(),
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                thread_id: m["message_thread_id"].as_i64(),
                message_id,
                from_id: m["from"]["id"].as_i64(),
                kind,
                text,
                attachments: json!(files),
                media_group_id: m["media_group_id"].as_str().map(String::from),
                flags,
                ..Default::default()
            },
        )?;
        if !dup {
            // Acknowledge: `typing`, and the status line in a private chat
            // ([`TgBot::accepted`]); no reaction in any chat (emoji
            // reactions are for real replies).
            if !edit && voice {
                voice_ack(b, store, chat, m["message_thread_id"].as_i64(), tg_id, msg);
            }
            b.accepted(chat, m["message_thread_id"].as_i64(), Some(msg));
        }
        Ok(())
    }

    fn button(&self, b: &TgBot, store: &dyn Axe, uid: i64, cq: &Value) -> Result<()> {
        let chat = cq["message"]["chat"]["id"].as_i64();
        let actor = match verified_owner(self.owner(), &b.chats(), &cq["from"], &json!({}), chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = cq["from"]["id"].as_i64();
                return self.security_drop(b, store, uid, "callback_query", reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let data = cq["data"].as_str().unwrap_or("").to_string();
        let thread = cq["message"]["message_thread_id"].as_i64();
        let tg_msg = cq["message"]["message_id"].as_i64();
        if let Some(t) = tg_msg {
            let q = cq["id"].as_str();
            if self.retro_press(b, store, &actor, chat, t, &data, q)? {
                return Ok(());
            }
            // A bot's runtime screens show and change the runtimes of the
            // node it lives on; a card, and the screens it opens, those of
            // the node that sent it.
            if let Some(m) = store.message_at(&b.name(), chat, t)? {
                let mut pressed = Ok(false);
                store.on_bot_node(&b.name(), m.flags["node"].as_str(), &mut || {
                    pressed = self.runtimes_press(b, store, &actor, &m, &data, q);
                });
                if pressed? {
                    return Ok(());
                }
            }
            if self.view_press(b, store, chat, t, &data, q)? {
                return Ok(());
            }
            if self.resume_press(b, store, &actor, chat, t, &data, q)? {
                return Ok(());
            }
        }
        let label_of = |flags: &Value| button_label(flags, &data);
        let (target, answered) = store.record_press(
            &actor,
            &b.name(),
            tg_msg,
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                thread_id: thread,
                message_id: uid,
                from_id: cq["from"]["id"].as_i64(),
                kind: "button".into(),
                text: data.clone(),
                ..Default::default()
            },
            &data,
            &label_of,
        )?;
        let label = target
            .as_ref()
            .map_or(data.clone(), |m| button_label(&m.flags, &data));
        // The client shows the toast and stops its progress indicator.
        if let Some(qid) = cq["id"].as_str() {
            let text = if answered {
                "Already received".to_string()
            } else {
                truncate(&format!("Got it: {label}"), TOAST_LIMIT)
            };
            let r = b.api.call(
                "answerCallbackQuery",
                &json!({"callback_query_id": qid, "text": text}),
            );
            if let Err(e) = r {
                axe_core::warn!("telegram: bot {}: {e}", b.name());
            }
        }
        if answered {
            return Ok(());
        }
        if let Some(t) = tg_msg {
            self.mark_selected(b, store, chat, t, target.as_ref(), &label);
        }
        b.accepted(chat, thread, None);
        Ok(())
    }

    /// `/board` in a chat: this chat's view, or a change to it (`pin on|off`,
    /// `repost off|CRON`).
    fn board_command(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        thread: Option<i64>,
        arg: &str,
    ) -> Result<String> {
        let name = b.name();
        let th = thread.unwrap_or(0);
        let words: Vec<&str> = arg.split_whitespace().collect();
        let onoff = |w: Option<&&str>| match w.copied() {
            Some("on") => Some(true),
            Some("off") => Some(false),
            _ => None,
        };
        let mut e = board::ViewEdit::default();
        let changed = match (words.first().copied(), words.get(1)) {
            (None, _) => None,
            (Some("pin"), w) if onoff(w).is_some() => {
                e.pin = onoff(w);
                Some("pin")
            }
            (Some("repost"), Some(_)) => {
                e.repost = Some(words[1..].join(" "));
                Some("repost")
            }
            _ => return Ok(board_usage()),
        };
        let v: Option<board::View> = if changed.is_none() {
            let views: Vec<board::View> = serde_json::from_value(self.dispatch(
                &axe_service::ops::bot::BOARD_VIEWS,
                &[("name", &name)],
                &[],
                json!({}),
            )?)?;
            views
                .into_iter()
                .find(|v| v.channel == "telegram" && v.chat_id == chat && v.thread_id == th)
        } else {
            let mut body = serde_json::to_value(&e)?;
            if let Some(o) = body.as_object_mut() {
                o.insert("thread".into(), json!(th));
            }
            let chat_s = chat.to_string();
            let out = self.dispatch(
                &axe_service::ops::bot::BOARD_VIEW_SET,
                &[("name", &name), ("channel", "telegram"), ("chat", &chat_s)],
                &[],
                actor_body(actor, body),
            )?;
            Some(serde_json::from_value(out)?)
        };
        let tz = store.bot_timezone(&name)?;
        Ok(match v {
            None => "<b>No board pin in this chat</b>\n<code>/board pin on</code> adds one.".into(),
            Some(v) => board_reply(&v, &tz, changed),
        })
    }

    /// A press on a button of a `/cost` ([`COST_BUTTON`]) or `/node`
    /// ([`NODE_BUTTON`]) reply: the reply is edited in place to that
    /// breakdown (or back to the daily bars) or node, with no bot wake; Done
    /// ([`DONE_BUTTON`]) removes the keyboard. False when the message is not
    /// such a reply or the button not its own.
    fn view_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let (split, node) = (
            data.strip_prefix(COST_BUTTON),
            data.strip_prefix(NODE_BUTTON),
        );
        if split.is_none() && node.is_none() && data != DONE_BUTTON {
            return Ok(false);
        }
        let Some(m) = store.message_at(&b.name(), chat, tg_msg)? else {
            return Ok(false);
        };
        let cost = m.flags["cost"].as_str();
        let is_node = m.flags["node_view"] == true;
        // Done, as on a `/runtimes` screen: the keyboard goes, nothing is sent.
        if data == DONE_BUTTON && (cost.is_some() || is_node) {
            self.clear_buttons(b, chat, tg_msg);
            self.toast_quiet(b, query);
            return Ok(true);
        }
        let web = b.web.as_deref();
        let (cmd, view) = match (cost, split, node) {
            (Some(bot), Some(split), _) => {
                let arg = match split {
                    "" => bot.to_string(),
                    s => format!("{bot} by={s}").trim().to_string(),
                };
                let text = store.view("cost", &b.name(), &arg, web);
                ("cost", text.map(|t| (t, cost_keyboard(&arg), None)))
            }
            (_, _, Some(node)) if is_node => {
                let view = store.node_view(&b.name(), node, web);
                let view = view.map(|v| {
                    let keyboard = node_keyboard(&v.buttons);
                    (v.text, keyboard, v.gone.then_some(NODE_GONE_TOAST))
                });
                ("node", view)
            }
            _ => return Ok(false),
        };
        let r = view.and_then(|(text, keyboard, toast)| {
            let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                "text": text, "parse_mode": "HTML",
                "link_preview_options": {"is_disabled": true},
                "reply_markup": keyboard});
            if let Some(t) = m.thread_id {
                p["message_thread_id"] = json!(t);
            }
            match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
                Ok(_) => {}
                // A second press on the same button.
                Err(e) if e.description.contains("message is not modified") => {}
                Err(e) => return Err(e.into()),
            }
            store.set_text_edited(m.id, &text)?;
            Ok(toast)
        });
        match r {
            Ok(None) => self.toast_quiet(b, query),
            Ok(Some(toast)) => self.toast(b, query, toast),
            Err(e) => self.toast(b, query, &format!("/{cmd}: {e:#}")),
        }
        Ok(true)
    }

    /// Answers callback query `query` (if any) with no toast.
    fn toast_quiet(&self, b: &TgBot, query: Option<&str>) {
        if let Some(qid) = query {
            if let Err(e) = b
                .api
                .call("answerCallbackQuery", &json!({"callback_query_id": qid}))
            {
                axe_core::warn!("telegram: bot {}: {e}", b.name());
            }
        }
    }

    /// A press on a `/runtimes` screen's or runtime card's button: on a
    /// screen it edits that message to the next screen, on a card it replies
    /// with the screen (a Retry that worked closes the card in place
    /// instead); Done removes the keyboard; a closed card only gets a toast;
    /// no bot wakes. `stored`: the message, whose node (`flags.node`) the
    /// caller targets ([`Axe::on_bot_node`]). False when it is not ours.
    fn runtimes_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        stored: &StoredMessage,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let Some(press) = RuntimePress::parse(data) else {
            return Ok(false);
        };
        let (chat, tg_msg) = (stored.chat_id, stored.message_id);
        let f = &stored.flags;
        let node = f["node"].as_str();
        let screen = f["runtimes_list"] == true;
        let card = f["runtime_alert"] == true || f["runtime_ready"] == true;
        let ours = match &press {
            RuntimePress::List
            | RuntimePress::Routing
            | RuntimePress::Menu(_)
            | RuntimePress::Add(_)
            | RuntimePress::New
            | RuntimePress::Check(_)
            | RuntimePress::Retry(_)
            | RuntimePress::Install(_)
            | RuntimePress::Done => screen || card,
            _ => screen,
        };
        if !ours {
            return Ok(false);
        }
        // A second press on a card a first one (or a pass) closed.
        if card && !f["closed"].is_null() {
            if let Some(qid) = query {
                let p = json!({"callback_query_id": qid, "text": CARD_CLOSED_TOAST});
                if let Err(e) = b.api.call("answerCallbackQuery", &p) {
                    axe_core::warn!("telegram: bot {}: {e}", b.name());
                }
            }
            return Ok(true);
        }
        let answer = |toast: Option<&str>| {
            if let Some(qid) = query {
                let mut p = json!({"callback_query_id": qid});
                if let Some(t) = toast {
                    p["text"] = json!(t);
                }
                if let Err(e) = b.api.call("answerCallbackQuery", &p) {
                    axe_core::warn!("telegram: bot {}: {e}", b.name());
                }
            }
        };
        let r = store.routing(node)?;
        let mut retried = false;
        let deferred_answer = matches!(
            press,
            RuntimePress::BotConfirm { .. } | RuntimePress::BotApply { .. }
        );
        // A check answers with a toast; its outcome comes back as a card
        // (a passing one closes the out-of-credit card in place).
        let toast = match press {
            RuntimePress::Check(name) => Some(match store.runtime_check(name) {
                Ok(()) => {
                    self.login_started(name, &b.name(), chat);
                    format!("Checking {}…", r.display(name))
                }
                Err(e) => format!("The check did not start: {e:#}")
                    .chars()
                    .take(190)
                    .collect(),
            }),
            RuntimePress::Retry(name) => Some(match store.runtime_retry(name) {
                Ok((_, woken)) => {
                    retried = true;
                    format!(
                        "{} is ok again; woke {} held task(s)",
                        r.display(name),
                        woken.len()
                    )
                }
                Err(e) => format!("The retry did not run: {e:#}")
                    .chars()
                    .take(190)
                    .collect(),
            }),
            _ => None,
        };
        if !deferred_answer {
            answer(toast.as_deref());
        }
        let me = b.name();
        let clock = Clock::new(&store.bot_timezone(&me).unwrap_or_default(), now());
        let raw = |name: &str| -> Option<Value> {
            store.runtimes(node)["runtimes"]
                .as_array()
                .and_then(|l| l.iter().find(|r| r["name"] == name).cloned())
        };
        let account = |name: &str| -> Screen {
            match r.account(name) {
                Some(a) => runtime_screen(&r, a, &clock),
                None => runtimes_screen(&r, &clock),
            }
        };
        let next: Screen = match press {
            RuntimePress::Check(_) => return Ok(true),
            RuntimePress::Done => {
                if card {
                    store.claim_close(stored.id, &stored.text, "done")?;
                }
                self.clear_buttons(b, chat, tg_msg);
                return Ok(true);
            }
            // The card says it works again; no screen follows.
            RuntimePress::Retry(name) if card && retried => {
                close_runtime_card(b, store, stored, name, Closed::Ok)?;
                return Ok(true);
            }
            RuntimePress::List => runtimes_screen(&r, &clock),
            RuntimePress::Routing => routing_screen(&r, &me, &clock),
            RuntimePress::BotRouting => bot_routing_screen(&r, &me, &clock),
            RuntimePress::BotPickPrimary => bot_pick_screen(&r, &me, false, &clock),
            RuntimePress::BotPickBackup => bot_pick_screen(&r, &me, true, &clock),
            RuntimePress::BotConfirm { backup, runtime } => {
                match validate_bot_recovery_target(&r, &me, backup, runtime, &clock) {
                    Ok(target) => {
                        answer(None);
                        bot_confirm_screen(&r, &me, backup, target)
                    }
                    Err((msg, fallback)) => {
                        answer(Some(&msg));
                        fallback
                    }
                }
            }
            RuntimePress::BotApply { backup, runtime } => {
                match validate_bot_recovery_target(&r, &me, backup, runtime, &clock) {
                    Ok(target) => {
                        let mut body = json!({"why": "telegram /runtimes recovery"});
                        if backup {
                            body["backup"] = json!(target.unwrap_or("none"));
                        } else {
                            body["agent"] = json!(runtime);
                        }
                        match self.dispatch(
                            &axe_service::ops::bot::SET,
                            &[("name", &me)],
                            &[],
                            actor_body(actor, body),
                        ) {
                            Ok(updated) => {
                                let fresh = store.routing(node)?;
                                let toast_msg = match (backup, target) {
                                    (false, Some(rt)) => {
                                        format!("Primary set to {}.", fresh.display(rt))
                                    }
                                    (true, Some(rt)) => {
                                        format!("Backup set to {}.", fresh.display(rt))
                                    }
                                    (true, None) => "Backup cleared.".into(),
                                    (false, None) => "Updated.".into(),
                                };
                                answer(Some(&toast_msg));
                                let head = crate::runtime_views::bot_switched_text(
                                    &fresh,
                                    &me,
                                    backup,
                                    target,
                                    updated["state"].as_str() == Some("paused"),
                                );
                                let (text, rows) = routing_screen(&fresh, &me, &clock);
                                (format!("{head}\n\n{text}"), rows)
                            }
                            Err(e) => {
                                let raw_err = format!("{e:#}");
                                let toast_msg: String = if raw_err.contains("has a live run") {
                                    "Active run in progress: send /cancel or wait before changing primary."
                                        .into()
                                } else {
                                    raw_err.chars().take(190).collect()
                                };
                                answer(Some(&toast_msg));
                                let fresh = store.routing(node).unwrap_or(r);
                                bot_routing_screen(&fresh, &me, &clock)
                            }
                        }
                    }
                    Err((msg, fallback)) => {
                        answer(Some(&msg));
                        fallback
                    }
                }
            }
            RuntimePress::Account(name) | RuntimePress::Retry(name) => account(name),
            RuntimePress::New => add_screen(&r),
            // A bot with no runtime yet starts on its first login (the action).
            // A tool the node lacks is installed first: its card offers the
            // login.
            RuntimePress::Add(harness) => match store.runtime_add(actor, harness, Some(&me)) {
                Ok(name) => {
                    self.login_started(&name, &me, chat);
                    match r.not_installed.iter().any(|h| h == harness) {
                        true => installing_screen(harness),
                        false => first_login_screen(&r, &name, harness),
                    }
                }
                Err(e) => {
                    let (text, rows) = runtimes_screen(&r, &clock);
                    let p = routing::tool_name(harness);
                    (format!("No {p} runtime added: {e:#}\n\n{text}"), rows)
                }
            },
            RuntimePress::Install(name) => match store.runtime_install(name) {
                Ok(v) => {
                    self.login_started(name, &me, chat);
                    installing_screen(v["harness"].as_str().unwrap_or_default())
                }
                Err(e) => {
                    let (text, rows) = account(name);
                    (format!("Not installed: {e:#}\n\n{text}"), rows)
                }
            },
            RuntimePress::Menu(name) => {
                let harness = raw(name)
                    .and_then(|r| r["harness"].as_str().map(String::from))
                    .unwrap_or_default();
                first_login_screen(&r, name, &harness)
            }
            RuntimePress::Providers(name) => match raw(name) {
                Some(rt) => {
                    let harness = rt["harness"].as_str().unwrap_or_default();
                    let held: Vec<String> = rt["providers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|p| p["id"].as_str().map(String::from))
                        .collect();
                    provider_screen(&r, name, harness, &held, rt["pending"] == true)
                }
                None => runtimes_screen(&r, &clock),
            },
            RuntimePress::Key(name, provider) => {
                let harness = raw(name)
                    .and_then(|r| r["harness"].as_str().map(String::from))
                    .unwrap_or_default();
                key_screen(&r, name, &harness, provider)
            }
            RuntimePress::Login(name, method, provider) => {
                let text = match store.runtime_login(&me, name, method, provider) {
                    Ok(text) => {
                        self.login_started(name, &me, chat);
                        text
                    }
                    Err(e) => format!("The login of {} did not start: {e:#}", r.display(name)),
                };
                (text, vec![vec![button("Back", RUNTIMES_BUTTON)]])
            }
            // A new runtime that never logged in is dropped; a runtime
            // that has logged in before goes back to its screen.
            RuntimePress::CancelLogin(name) => match raw(name) {
                Some(rt) if rt["pending"] == true => {
                    if let Err(e) = store.runtime_cancel_add(name) {
                        axe_core::warn!("telegram: bot {me}: drop {name}: {e:#}");
                    }
                    let mut r = r.clone();
                    r.accounts.retain(|a| a.name != name);
                    runtimes_screen(&r, &clock)
                }
                _ => account(name),
            },
            RuntimePress::Remove(name) => match r.account(name) {
                Some(a) => remove_screen(&r, a),
                None => runtimes_screen(&r, &clock),
            },
            // The node refuses a runtime with live runs (`Registry::remove`).
            RuntimePress::Confirm(name) => {
                let primaries = r.primary_of(name).len();
                match store.runtime_remove(name) {
                    Ok(_) => {
                        let label = r.display(name);
                        let mut r = r.clone();
                        r.accounts.retain(|a| a.name != name);
                        let (text, rows) = runtimes_screen(&r, &clock);
                        let head = crate::runtime_views::removed_text(&label, primaries);
                        (format!("{head}\n\n{text}"), rows)
                    }
                    Err(e) => {
                        let (text, rows) = account(name);
                        (format!("Not removed: {e:#}\n\n{text}"), rows)
                    }
                }
            }
        };
        match screen {
            true => self.edit_screen(b, store, stored, &next),
            false => self.send_screen(b, store, chat, Some(tg_msg), None, node, &next),
        }
        Ok(true)
    }

    /// Edits screen message `m` in place to `screen` (best effort).
    fn edit_screen(&self, b: &TgBot, store: &dyn Axe, m: &StoredMessage, screen: &Screen) {
        let (text, rows) = screen;
        let (buttons, sizes) = flat(rows);
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "link_preview_options": {"is_disabled": true},
            "reply_markup": {"inline_keyboard": []}});
        if !buttons.is_empty() {
            p["reply_markup"] = keyboard(&buttons, &sizes);
        }
        let r = match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => store.set_text_edited(m.id, text),
            // A second press on the same button.
            Err(e) if e.description.contains("message is not modified") => Ok(()),
            Err(e) => Err(e.into()),
        };
        if let Err(e) = r {
            axe_core::warn!("telegram: bot {}: runtimes screen: {e:#}", b.name());
        }
    }

    /// Sends `screen` as a new `/runtimes` message, in reply to `reply_to`.
    /// `node`: the node its buttons act on (`None`: the bot's).
    #[allow(clippy::too_many_arguments)]
    fn send_screen(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        thread: Option<i64>,
        node: Option<&str>,
        screen: &Screen,
    ) {
        let (text, rows) = screen;
        let (buttons, sizes) = flat(rows);
        let mut p = json!({"chat_id": chat, "text": text,
            "link_preview_options": {"is_disabled": true}});
        if let Some(r) = reply_to {
            p["reply_parameters"] = json!({"message_id": r, "allow_sending_without_reply": true});
        }
        if let Some(t) = thread {
            p["message_thread_id"] = json!(t);
        }
        if !buttons.is_empty() {
            p["reply_markup"] = keyboard(&buttons, &sizes);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
            Ok(sent) => {
                let mut flags = json!({"system": true, "runtimes_list": true});
                if let Some(n) = node {
                    flags["node"] = json!(n);
                }
                let r = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    flags,
                );
                if let Err(e) = r {
                    axe_core::warn!("telegram: bot {}: record runtimes screen: {e:#}", b.name());
                }
            }
            Err(e) => axe_core::warn!("telegram: bot {}: runtimes screen: {e}", b.name()),
        }
    }

    /// Removes the keyboard of Telegram message `tg_msg` (best effort).
    fn clear_buttons(&self, b: &TgBot, chat: i64, tg_msg: i64) {
        let p = json!({"chat_id": chat, "message_id": tg_msg,
                       "reply_markup": {"inline_keyboard": []}});
        if let Err(e) = b.api.call("editMessageReplyMarkup", &p) {
            axe_core::warn!("telegram: bot {}: clear buttons: {e}", b.name());
        }
    }

    /// `/runtimes`: the runtimes list (A1), in reply to `reply_to`.
    fn runtimes_reply(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        thread: Option<i64>,
    ) {
        let clock = Clock::new(&store.bot_timezone(&b.name()).unwrap_or_default(), now());
        let screen = match store.routing(None) {
            Ok(r) => runtimes_screen(&r, &clock),
            Err(e) => (format!("Runtimes\nNot available: {e:#}"), vec![]),
        };
        self.send_screen(b, store, chat, reply_to, thread, None, &screen);
    }

    /// Downloads a `.sealed` document's text.
    fn sealed_file(&self, b: &TgBot, doc: &Value) -> Result<String> {
        let limit = crate::sealed::MAX_SEALED as u64;
        if doc["file_size"].as_u64().is_some_and(|s| s > limit) {
            bail!("the .sealed file is over {limit} bytes");
        }
        let id = doc["file_id"]
            .as_str()
            .context("document without file_id")?;
        let f = b.api.call("getFile", &json!({"file_id": id}))?;
        let path = f["file_path"]
            .as_str()
            .context("getFile returned no file_path")?;
        let bytes = b.api.download(path, limit)?;
        String::from_utf8(bytes).context("the .sealed file is not text")
    }

    /// Hands a sealed reply to the node and tells the owner the
    /// outcome; once the form is done, the outcome replaces the form
    /// keyboard with the buttons of the forms still open in the chat, or
    /// removes it. A form that finishes later has its prompt closed by the
    /// server (`Forms::take_closing`).
    fn form_reply(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_id: i64,
        data: Result<String>,
    ) -> Result<()> {
        let outcome = data.and_then(|d| {
            let parsed = crate::sealed::Sealed::parse(&d)?;
            let _ = self.dispatch(
                &axe_service::ops::form::SUBMIT,
                &[("id", &parsed.form)],
                &[],
                json!({"sealed": d}),
            )?;
            self.service()?
                .forms()
                .get(&parsed.form, now())
                .ok_or_else(|| anyhow::anyhow!("form {} not found after submit", parsed.form))
        });
        let (text, open) = match &outcome {
            Ok(f) => (
                crate::form::outcome_text(f),
                store.form_close(&f.spec.form, &b.name(), chat),
            ),
            Err(e) => (format!("Sealed form reply refused: {e:#}."), None),
        };
        self.form_say(b, store, chat, Some(tg_id), &text, open.as_deref());
        Ok(())
    }

    /// Sends a system message about a form; `open` (the open forms'
    /// purpose and link) replaces the chat's form keyboard, and an empty
    /// `open` removes it.
    fn form_say(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        reply_to: Option<i64>,
        text: &str,
        open: Option<&[(String, String)]>,
    ) {
        let mut p = json!({"chat_id": chat, "text": text});
        if let Some(r) = reply_to {
            p["reply_parameters"] = json!({"message_id": r, "allow_sending_without_reply": true});
        }
        if let Some(open) = open {
            p["reply_markup"] = form_keyboard(open);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
            Ok(sent) => {
                let r = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    text,
                    None,
                    json!([]),
                    json!({"system": true}),
                );
                if let Err(e) = r {
                    axe_core::warn!("telegram: bot {}: record form reply: {e:#}", b.name());
                }
            }
            Err(e) => axe_core::warn!("telegram: bot {}: form reply: {e}", b.name()),
        }
    }

    /// Checks that `name` can send a form prompt: a configured bot that may
    /// write to the owner's private chat (a Mini App button needs one).
    pub fn form_sender(&self, name: &str) -> Result<Arc<TgBot>> {
        let b = self.bot(name)?;
        if !b.chats().contains(&self.owner()) {
            bail!(
                "bot {name} cannot write to the owner's private chat, which a Mini App button needs"
            );
        }
        Ok(b)
    }

    /// Sends the owner a form's prompt with a reply keyboard of Mini App
    /// buttons (`web_app`, private chats only) from bot `name`. A chat shows
    /// only its latest reply keyboard, so it holds a button for each form
    /// `open` returns: the open forms prompted in that chat (this one
    /// included), as purpose and link.
    pub fn form_prompt(
        &self,
        store: &dyn Axe,
        name: &str,
        f: &crate::form::Form,
        link: &str,
        open: impl FnOnce(&crate::form::Prompt) -> Vec<(String, String)>,
    ) -> Result<Value> {
        let b = &*self.form_sender(name)?;
        store.bot_id(name)?;
        let name = name.to_string();
        let chat = self.owner();
        let buttons = open(&crate::form::Prompt {
            bot: name.clone(),
            chat,
        });
        let html = crate::form::prompt_html(f, b.web.as_deref(), link, now());
        let p = json!({
            "chat_id": chat,
            "text": html,
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": true},
            "reply_markup": form_keyboard(&buttons),
        });
        let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
        let id = record_out(
            store,
            &name,
            &sent,
            "text",
            &html,
            None,
            json!([]),
            json!({"system": true, "html": true, "form": f.spec.form}),
        )?;
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// Sends the owner a sealed message (`sealed.rs`, sealed messages) from
    /// bot `name`: `text` (the sender and purpose, never a secret) and an
    /// inline Mini App button to `link`, the form page with the ciphertext in
    /// its fragment. Only that text is recorded.
    pub fn send_sealed(
        &self,
        store: &dyn Axe,
        name: &str,
        text: &str,
        link: &str,
    ) -> Result<Value> {
        let b = &*self.form_sender(name)?;
        store.bot_id(name)?;
        let chat = self.owner();
        let p = json!({
            "chat_id": chat,
            "text": text,
            "link_preview_options": {"is_disabled": true},
            "reply_markup": {
                "inline_keyboard": [[{"text": "Open sealed message", "web_app": {"url": link}}]],
            },
        });
        let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
        let id = record_out(
            store,
            name,
            &sent,
            "text",
            text,
            None,
            json!([]),
            json!({"system": true, "sealed": true}),
        )?;
        Ok(json!({"sent": true, "bot": name, "chat": chat, "id": id,
                  "message_id": sent["message_id"]}))
    }

    /// Tells the owner a form's outcome in its prompt's chat (delivered after
    /// a wait or outside Telegram, rejected for good, or expired); `open`
    /// replaces the prompt's keyboard (as `form_say`).
    pub fn form_outcome(
        &self,
        store: &dyn Axe,
        bot: &str,
        chat: i64,
        f: &crate::form::Form,
        open: Option<&[(String, String)]>,
    ) {
        if let Ok(b) = self.bot(bot) {
            self.form_say(&b, store, chat, None, &crate::form::outcome_text(f), open);
        }
    }

    /// Sends the owner one card for a runtime alert (`runtime::Alert`) from
    /// the ops bot, in the owner's private chat when the bot may write there
    /// (store doc section A7; a login check's outcome is A5). The result of
    /// a login the owner started from a bot's chat (`/runtimes` Add runtime
    /// or a login method) goes to that chat, from that bot, instead. An
    /// alert of an ok runtime (a login that works) closes that runtime's
    /// open cards first, whichever bot sent them ([`close_runtime_card`]).
    /// A nearly-out alert goes out once per quota window: not while that
    /// window's card is open.
    pub fn runtime_alert(
        &self,
        store: &dyn Axe,
        a: &Value,
        origin: Option<(String, i64)>,
    ) -> Result<Value> {
        let (name, chat) = match origin {
            Some((name, chat)) => (name, Some(chat)),
            None => {
                let Some(name) = self.ops_bot().map(|b| b.name()) else {
                    return Ok(
                        json!({"sent": false, "reason": "no telegram bot to send runtime cards"}),
                    );
                };
                let chat = self
                    .bot(&name)?
                    .chats()
                    .contains(&self.owner())
                    .then_some(self.owner());
                (name, chat)
            }
        };
        // The bot exists once it was created; until then the node retries.
        store.bot_id(&name)?;
        let runtime = a["runtime"].as_str().unwrap_or_default();
        let nearly = a["class"] == crate::runtime::NEARLY_OUT;
        let window = a["quota"]["resets_at"].as_i64().or(a["until"].as_i64());
        let model = &a["quota"]["model"];
        if nearly || model.is_string() {
            let open = store.open_runtime_cards(&name)?;
            if open.iter().any(|m| {
                card_runtime(m).as_deref() == Some(runtime)
                    && card_node_is(m, a)
                    && m.flags["model"] == *model
                    && if nearly {
                        m.flags["nearly_out"].as_i64() == window
                    } else {
                        m.flags["nearly_out"].is_null() && m.flags["window"].as_i64() == window
                    }
            }) {
                let reason = if nearly {
                    "this window's nearly-out card is open"
                } else {
                    "this window's model-out card is open"
                };
                return Ok(json!({"sent": false, "reason": reason}));
            }
        }
        if a["state"] == crate::runtime::OK && !nearly {
            // A bot not created yet has no cards.
            for b in self.running() {
                let Ok(open) = store.open_runtime_cards(&b.name()) else {
                    continue;
                };
                for m in open {
                    if m.flags["model"].is_null()
                        && card_runtime(&m).as_deref() == Some(runtime)
                        && card_node_is(&m, a)
                    {
                        close_runtime_card(&b, store, &m, runtime, Closed::Ok)?;
                    }
                }
            }
        }
        // A passing check after a top-up: the closed cards say it all.
        if a["class"] == crate::runtime::CREDIT_OK {
            return Ok(json!({"sent": false, "reason": "its out-of-credit cards closed"}));
        }
        // With several nodes (`node`): what runs on the one that reported.
        let r = store.routing(a["node"].as_str())?;
        let clock = Clock::new(&store.bot_timezone(&name).unwrap_or_default(), now());
        let text = crate::runtime_views::alert_text(a, &r, Some(&name), &clock);
        let (buttons, state_card) = card_buttons(a, &r);
        let opts = SendOpts {
            chat,
            buttons,
            ..SendOpts::default()
        };
        let out = self.send(store, &name, &text, &opts)?;
        let id = out
            .last()
            .and_then(|m| m["id"].as_i64())
            .context("runtime card was not recorded")?;
        // Before it counts as an open card: `runtime_cards` reads it.
        if let Some(node) = a["node"].as_str() {
            store.set_flag(id, "$.node", json!(node))?;
        }
        match state_card {
            true => store.mark_runtime_alert(id, runtime)?,
            false => {
                store.set_flag(id, "$.runtime_ready", json!(true))?;
                store.set_flag(id, "$.runtime", json!(runtime))?;
            }
        }
        if model.is_string() {
            store.set_flag(id, "$.model", model.clone())?;
            store.set_flag(id, "$.window", json!(window))?;
        }
        if let (true, Some(w)) = (nearly, window) {
            store.set_flag(id, "$.nearly_out", json!(w))?;
        }
        // A provider login's card closes with that login, not the runtime.
        if let (true, Some(p)) = (state_card, a["provider"].as_str()) {
            store.set_flag(id, "$.provider", json!(p))?;
        }
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// A message to the owner from bot `bot` (a service crash loop the bot
    /// could not fix): sent by that bot when the gateway talks for it, else
    /// by the ops bot.
    pub fn owner_alert(&self, store: &dyn Axe, bot: &str, text: &str) -> Result<Value> {
        let name = match self.bot(bot) {
            Ok(b) => b.name(),
            Err(_) => match self.ops_bot() {
                Some(b) => b.name(),
                None => {
                    return Ok(
                        json!({"sent": false, "reason": format!("no telegram bot to alert the owner for {bot}")}),
                    )
                }
            },
        };
        let chat = self
            .bot(&name)?
            .chats()
            .contains(&self.owner())
            .then_some(self.owner());
        let opts = SendOpts {
            chat,
            ..SendOpts::default()
        };
        let out = self.send(store, &name, text, &opts)?;
        let id = out.last().and_then(|m| m["id"].as_i64());
        Ok(json!({"sent": true, "bot": name, "id": id}))
    }

    /// A press on a retro card (`flags.retro`): rates an item, accepts the
    /// recommendations of a page's unrated items, turns a page or dismisses
    /// the card, then re-renders it in place. A single rating wakes no bot;
    /// the card closing (Dismiss, or its last item rated) with ratings on it
    /// wakes its bot once ([`retro_closed`]). Returns false when the message
    /// is not a retro card.
    #[allow(clippy::too_many_arguments)]
    fn retro_press(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_msg: i64,
        data: &str,
        query: Option<&str>,
    ) -> Result<bool> {
        let name = b.name();
        let Some(stored) = store.message_at(&name, chat, tg_msg)? else {
            return Ok(false);
        };
        if !stored.flags["retro"].is_object() {
            return Ok(false);
        }
        let lock = self.retro_lock(&name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let card = if let Some(id) = stored.flags["retro"]["desktop"].as_i64() {
            store.desktop_retro(id)?.1
        } else {
            ask::SentRetro {
                id: stored.id,
                sent: bot::epoch_of(&stored.at).unwrap_or_else(now),
                chat: None,
                telegram: Some(stored.id),
                flags: stored.flags,
            }
        };
        let toast = self
            .apply_retro(store, &name, actor, card, data)
            .unwrap_or_else(|e| format!("Not rated: {e:#}"));
        self.toast(b, query, &toast);
        Ok(true)
    }

    /// The chat service has verified the owner and message. Reload under
    /// the same lock as Telegram callbacks before touching its ratings.
    pub fn desktop_press(
        &self,
        store: &dyn Axe,
        name: &str,
        id: i64,
        data: &str,
        actor: &Actor,
    ) -> Result<()> {
        let lock = self.retro_lock(name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let (sender, card) = store.desktop_retro(id)?;
        anyhow::ensure!(name == sender, "retro sender changed");
        self.apply_retro(store, name, actor, card, data)?;
        Ok(())
    }

    fn apply_retro(
        &self,
        store: &dyn Axe,
        name: &str,
        actor: &Actor,
        card: ask::SentRetro,
        data: &str,
    ) -> Result<String> {
        let mut retro = card.flags["retro"].clone();
        if card.flags["dismissed"] == true || retro["dismissed"] == true {
            return Ok("This retro was dismissed".into());
        }
        let items: Vec<ask::RetroItem> = serde_json::from_value(retro["items"].clone())?;
        let more = retro["more"].as_u64().unwrap_or(0) as usize;
        let every = ask::card_every(&retro);
        let ids: Vec<String> = items.iter().map(|i| i.ask.clone()).collect();
        let pages = items.len().div_ceil(ask::RETRO_PAGE);
        let press = ask::Press::parse(data);
        let dismissed = press == Some(ask::Press::Dismiss);
        let (toast, page) = match press {
            Some(ask::Press::Dismiss) => ("Dismissed; unrated asks stay unrated".into(), 0),
            Some(ask::Press::Item(a, rating)) if ids.contains(&a) => {
                self.dispatch(
                    &axe_service::ops::ask::RATE,
                    &[("id", &a)],
                    &[],
                    actor_body(actor, json!({"rating":rating})),
                )?;
                (format!("Rated: {rating}"), ask::page_of(&items, &a))
            }
            Some(ask::Press::Page(p)) if p < pages => (format!("Page {}", p + 1), p),
            Some(ask::Press::Accept(p)) if p < pages => {
                let ask_ids: Vec<_> = ask::page_items(&items, p).iter().map(|i| &i.ask).collect();
                let out = self.dispatch(
                    &axe_service::ops::ask::ACCEPT,
                    &[],
                    &[],
                    actor_body(actor, json!({"asks":ask_ids})),
                )?;
                let toast = match out["accepted"].as_u64().unwrap_or(0) {
                    0 => "Nothing left to accept on this page".to_string(),
                    1 => "Accepted 1 rec".to_string(),
                    n => format!("Accepted {n} recs"),
                };
                (toast, p)
            }
            _ => return Ok("Not an item on this card".into()),
        };
        let rated = store.ratings(&ids)?;
        let mut r = ask::render_retro(&items, more, &rated, page, Some(name), every);
        if dismissed {
            r.text = ask::dismissed_retro(&items, &rated, Some(name), every);
            r.rows.clear();
        }
        if let Some(chat) = card.chat {
            retro["ratings"] = json!(rated);
            retro["page"] = json!(page);
            retro["dismissed"] = json!(dismissed);
            store.update_retro(
                self.service()?.chat_sink().as_ref(),
                chat,
                card.id,
                &r.text,
                &retro,
            )?;
        }
        if let Some(id) = card.telegram {
            if dismissed {
                store.set_flag(id, "$.dismissed", json!(true))?;
            }
            if let Err(e) = self.edit(
                store,
                name,
                id,
                Some(&r.text),
                false,
                (!dismissed).then_some(r.buttons.as_slice()),
                &r.rows,
            ) {
                axe_core::warn!("telegram: bot {name}: retro card: {e:#}");
            }
        }
        if dismissed || rated.len() == items.len() {
            retro_closed(self.service()?, name, &card, every, rated.len(), false)?;
        }
        Ok(toast)
    }

    /// Answers callback query `query` (if any) with a short toast. Best
    /// effort: the press is already handled.
    fn toast(&self, b: &TgBot, query: Option<&str>, text: &str) {
        if let Some(qid) = query {
            let r = b.api.call(
                "answerCallbackQuery",
                &json!({"callback_query_id": qid, "text": truncate(text, TOAST_LIMIT)}),
            );
            if let Err(e) = r {
                axe_core::warn!("telegram: bot {}: {e}", b.name());
            }
        }
    }

    /// At bot `name`'s retro slot `slot`: its card from before the slot,
    /// if the owner rated some of it but never closed it, wakes the bot
    /// (once per card, the same wake a close queues).
    fn retro_wake_open(&self, store: &dyn Axe, name: &str, slot: i64) -> Result<()> {
        let Some(card) = store.previous_retro(name, Some(slot))? else {
            return Ok(());
        };
        let retro = &card.flags["retro"];
        if card.flags["dismissed"] == true || retro["dismissed"] == true {
            return Ok(());
        }
        let items: Vec<ask::RetroItem> = serde_json::from_value(retro["items"].clone())?;
        let ids: Vec<_> = items.iter().map(|i| i.ask.clone()).collect();
        let rated = store.ratings(&ids)?.len();
        retro_closed(
            self.service()?,
            name,
            &card,
            ask::card_every(retro),
            rated,
            rated < items.len(),
        )
    }

    /// Bot `name`'s retro card (`ask::bot_retro`): the asks it raised in its
    /// interval, at most `limit` of them (`None`: its retro size).
    pub fn retro_of(
        &self,
        _store: &dyn Axe,
        name: &str,
        limit: Option<usize>,
    ) -> Result<ask::Retro> {
        let mut q = vec![("bot", name.to_string())];
        if let Some(l) = limit {
            q.push(("limit", l.to_string()));
        }
        let q_ref: Vec<(&str, &str)> = q.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let out = self.dispatch(&axe_service::ops::ask::RETRO, &[], &q_ref, json!({}))?;
        Ok(serde_json::from_value(out)?)
    }

    /// Sends bot `name`'s retro card (`retro_of`): one message, paged in
    /// place, one row of rating buttons per ask of its interval it raised
    /// that nobody rated. With nothing to rate it sends nothing.
    pub fn send_retro(
        &self,
        store: &dyn Axe,
        name: &str,
        o: &SendOpts,
        limit: Option<usize>,
    ) -> Result<Value> {
        let lock = self.retro_lock(name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let bot = self.dispatch(
            &axe_service::ops::bot::SHOW,
            &[("name", name)],
            &[],
            json!({}),
        )?;
        let cfg = serde_json::from_value(bot["retro"].clone())?;
        self.deliver_retro(store, name, o, limit, &cfg)
    }

    fn deliver_retro(
        &self,
        store: &dyn Axe,
        name: &str,
        o: &SendOpts,
        limit: Option<usize>,
        cfg: &ask::RetroConfig,
    ) -> Result<Value> {
        if cfg.delivery == Delivery::Telegram {
            self.bot(name)?;
        }
        let r = self.retro_of(store, name, limit)?;
        if r.items.is_empty() {
            return Ok(json!({"sent": false, "text": r.text}));
        }
        let mut card = json!({"items":r.items,"more":r.more,"every":cfg.period()});
        let telegram = cfg.delivery == Delivery::Telegram
            || (cfg.delivery == Delivery::Both && self.bot(name).is_ok());
        let desktop = if cfg.delivery != Delivery::Telegram {
            card["mirror"] = json!(telegram);
            card["page"] = json!(0);
            card["page_size"] = json!(ask::RETRO_PAGE);
            card["ratings"] = json!({});
            Some(store.post_retro(
                self.service()?.chat_sink().as_ref(),
                name,
                &r.text,
                card.clone(),
            )?)
        } else {
            None
        };
        let id = if telegram {
            let flags = desktop.map_or(card, |id| json!({"desktop": id}));
            let sent = self.send_retro_page(store, name, o, &r, flags)?;
            desktop.unwrap_or(sent)
        } else {
            desktop.context("retro card was not recorded")?
        };
        Ok(json!({"sent": true, "id": id, "items": r.items.len(), "more": r.more}))
    }

    fn send_retro_page(
        &self,
        store: &dyn Axe,
        name: &str,
        opts: &SendOpts,
        page: &ask::Retro,
        flags: Value,
    ) -> Result<i64> {
        let opts = SendOpts {
            buttons: page.buttons.clone(),
            rows: page.rows.clone(),
            html: false,
            task: None,
            retro: Some(flags),
            ..opts.clone()
        };
        self.send(store, name, &page.text, &opts)?
            .last()
            .and_then(|m| m["id"].as_i64())
            .context("retro card was not recorded")
    }

    /// Replaces the pressed message's keyboard with the chosen label:
    /// `editMessageText` with a `> label (selected)` line, else (text unknown
    /// or too long, or the edit failed) `editMessageReplyMarkup` alone.
    /// Best effort: the press is already recorded.
    fn mark_selected(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: i64,
        tg_msg: i64,
        stored: Option<&StoredMessage>,
        label: &str,
    ) {
        let none = json!({"inline_keyboard": []});
        if let Some(m) = stored.filter(|m| m.kind == "text" && !m.text.is_empty()) {
            let html = m.flags["html"] == true;
            let line = if html {
                format!("&gt; {} (selected)", html_escape(label))
            } else {
                format!("> {label} (selected)")
            };
            let text = format!("{}\n\n{line}", m.text);
            if utf16_len(&text) <= TEXT_LIMIT {
                let mut p = json!({"chat_id": chat, "message_id": tg_msg, "text": text, "reply_markup": none});
                if html {
                    p["parse_mode"] = json!("HTML");
                }
                match b.paced(store, chat, || b.api.call("editMessageText", &p)) {
                    Ok(_) => return,
                    Err(e) => axe_core::warn!("telegram: bot {}: {e}", b.name()),
                }
            }
        }
        let p = json!({"chat_id": chat, "message_id": tg_msg, "reply_markup": none});
        if let Err(e) = b.paced(store, chat, || b.api.call("editMessageReplyMarkup", &p)) {
            axe_core::warn!("telegram: bot {}: {e}", b.name());
        }
    }

    fn membership(&self, b: &TgBot, store: &dyn Axe, uid: i64, cm: &Value) -> Result<()> {
        let chat = cm["chat"]["id"].as_i64();
        let status = cm["new_chat_member"]["status"].as_str().unwrap_or("");
        let joined = matches!(
            status,
            "member" | "administrator" | "restricted" | "creator"
        );
        let allowed = chat.is_some_and(|c| b.chats().contains(&c));
        if joined && !allowed {
            let left = match chat {
                Some(c) => match b.api.call("leaveChat", &json!({"chat_id": c})) {
                    Ok(_) => "added to a chat that is not allowlisted; left it",
                    Err(e) => {
                        axe_core::warn!("telegram: bot {}: {e}", b.name());
                        "added to a chat that is not allowlisted; leaveChat failed"
                    }
                },
                None => "added to an unknown chat",
            };
            return self.security_drop(
                b,
                store,
                uid,
                "my_chat_member",
                left,
                cm["from"]["id"].as_i64(),
                chat,
            );
        }
        Ok(())
    }

    fn reaction(&self, b: &TgBot, store: &dyn Axe, uid: i64, r: &Value) -> Result<()> {
        let chat = r["chat"]["id"].as_i64();
        let actor = match verified_owner(self.owner(), &b.chats(), &r["user"], r, chat) {
            Ok(a) => a,
            Err(reason) => {
                let from = r["user"]["id"].as_i64();
                return self.security_drop(b, store, uid, "message_reaction", reason, from, chat);
            }
        };
        let chat = chat.expect("verified_owner() checks the chat");
        let emoji: Vec<&str> = r["new_reaction"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|x| x["emoji"].as_str().unwrap_or("(custom)"))
            .collect();
        if emoji.is_empty() {
            return Ok(()); // A reaction was removed.
        }
        store.record_reaction(
            &actor,
            &b.name(),
            r["message_id"].as_i64(),
            NewMessage {
                direction: "in".into(),
                chat_id: chat,
                message_id: uid,
                from_id: r["user"]["id"].as_i64(),
                kind: "reaction".into(),
                text: emoji.join(" "),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// `/status`, `/node`, `/cost`, `/goals`, `/services`, `/routines`,
    /// `/stt`, `/cancel`, `/runtimes`, `/board`, `/web` (and the hidden `/stop`,
    /// `/pause`, `/resume`): handled here, never waking the bot, so they
    /// work with no agent runtime logged in. The reply is recorded.
    #[allow(clippy::too_many_arguments)]
    fn owner_command(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        actor: &Actor,
        chat: i64,
        tg_id: i64,
        m: &Value,
        cmd: &str,
        arg: &str,
    ) -> Result<()> {
        // A `command` bot event per owner command, for usage counts: the
        // name only, never its argument (an argument can be message content).
        if let Err(e) = store.bot_event(&b.name(), actor, COMMAND_EVENT, &json!({"command": cmd})) {
            axe_core::warn!("telegram: bot {}: record /{cmd}: {e:#}", b.name());
        }
        if cmd == "runtimes" {
            let thread = m["message_thread_id"].as_i64();
            store.on_bot_node(&b.name(), None, &mut || {
                self.runtimes_reply(b, store, chat, Some(tg_id), thread)
            });
            return Ok(());
        }
        if cmd == WEB_COMMAND {
            self.web_reply(b, store, chat, tg_id, m["message_thread_id"].as_i64());
            return Ok(());
        }
        // The read-only views (`owner_views`) and `/board` reply in HTML, for
        // their links, bold headlines and `<code>` commands.
        let view = crate::core::VIEWS.contains(&cmd);
        let html = view || cmd == "board";
        // `/node`'s keyboard, from the same read as its text.
        let mut nodes = None;
        let reply = {
            let web = b.web.as_deref();
            let r = match cmd {
                "node" => store.node_view(&b.name(), arg, web).and_then(|v| {
                    anyhow::ensure!(!v.gone, "node {arg:?} not found");
                    nodes = Some(node_keyboard(&v.buttons));
                    Ok(v.text)
                }),
                v if view => store.view(v, &b.name(), arg, web),
                "runtimes" => Ok(crate::runtime_views::render(&store.runtimes(None))),
                // `/stop` is the hidden alias (typed by habit).
                // This chat's run (its context); with none live there, every
                // live run of the bot, as before contexts.
                "cancel" | "stop" => match self.dispatch(
                    &axe_service::ops::bot::SHOW,
                    &[("name", &b.name())],
                    &[],
                    json!({}),
                ) {
                    Ok(bot) if bot["live_run"].is_null() => Ok("Nothing is running".to_string()),
                    Ok(_) => self
                        .dispatch(
                            &axe_service::ops::bot::STOP,
                            &[("name", &b.name())],
                            &[],
                            actor_body(
                                actor,
                                json!({"context": axe_core::bot_context::telegram_key(chat)}),
                            ),
                        )
                        .or_else(|_| {
                            self.dispatch(
                                &axe_service::ops::bot::STOP,
                                &[("name", &b.name())],
                                &[],
                                actor_body(actor, json!({})),
                            )
                        })
                        .map(|_| "Cancelled the current run; queued messages run next".to_string()),
                    Err(e) => Err(e),
                },
                "pause" | "resume" => Ok(format!("/{cmd} was {REMOVED_COMMAND}")),
                "board" => {
                    self.board_command(b, store, actor, chat, m["message_thread_id"].as_i64(), arg)
                }
                c => Err(anyhow::anyhow!("unknown command /{c}")),
            };
            r.unwrap_or_else(|e| {
                let e = format!("/{cmd}: {e:#}");
                if html {
                    html_escape(&e)
                } else {
                    e
                }
            })
        };
        let thread = m["message_thread_id"].as_i64();
        let mut params =
            json!({"chat_id":chat,"text":reply,"reply_parameters":{"message_id":tg_id}});
        if let Some(t) = thread {
            params["message_thread_id"] = json!(t);
        }
        if html {
            params["parse_mode"] = json!("HTML");
            params["link_preview_options"] = json!({"is_disabled": true});
        }
        let mut flags = if html {
            json!({"system": true, "html": true})
        } else {
            json!({"system": true})
        };
        // A `/cost` reply gets its breakdown buttons; its
        // flags keep the bot it is for, so a press re-renders the same view.
        if cmd == "cost" {
            if let Ok((bot, _)) = crate::owner_views::cost_arg(arg) {
                if !reply.starts_with("/cost:") {
                    params["reply_markup"] = cost_keyboard(arg);
                    flags["cost"] = json!(bot.unwrap_or(""));
                }
            }
        }
        if let Some(keyboard) = nodes {
            params["reply_markup"] = keyboard;
            flags["node_view"] = json!(true);
        }
        // The command already committed: a failed reply must not make the
        // update redeliver and repeat it.
        match b.paced(store, chat, || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    &reply,
                    None,
                    json!([]),
                    flags,
                ) {
                    axe_core::warn!("telegram: bot {}: record /{cmd} reply: {e:#}", b.name());
                }
            }
            Err(e) => axe_core::warn!("telegram: bot {}: /{cmd} reply: {e}", b.name()),
        }
        Ok(())
    }

    /// `/web`: a one-time login link to the web portal as plain text, or
    /// [`WEB_OFF`] when the control plane is off, or [`WEB_GROUP`] in a
    /// group (only the owner's private chat gets a link). The link preview is
    /// off, since Telegram fetching the link would use up the code, and the
    /// recorded reply leaves the link out, so it never reaches the history.
    fn web_reply(&self, b: &TgBot, store: &dyn Axe, chat: i64, tg_id: i64, thread: Option<i64>) {
        let (text, record) = if b.web.is_none() {
            (WEB_OFF.to_string(), WEB_OFF.to_string())
        } else if chat != self.owner() {
            (WEB_GROUP.to_string(), WEB_GROUP.to_string())
        } else {
            match self.dispatch(&axe_service::ops::iam::WEB_LOGIN_LINK, &[], &[], json!({})) {
                Ok(v) => {
                    let url = v["url"]
                        .as_str()
                        .or_else(|| v["path"].as_str())
                        .unwrap_or_default();
                    let until = v["expires_at"].as_str().unwrap_or_default();
                    (
                        format!(
                            "Sign in to the axe web portal (works once, until {until}):\n{url}"
                        ),
                        format!(
                            "Sign in to the axe web portal (works once, until {until}): [link]"
                        ),
                    )
                }
                Err(e) => {
                    let e = format!("/{WEB_COMMAND}: {e:#}");
                    (e.clone(), e)
                }
            }
        };
        let mut params = json!({
            "chat_id": chat,
            "text": text,
            "reply_parameters": {"message_id": tg_id},
            "link_preview_options": {"is_disabled": true},
        });
        if let Some(t) = thread {
            params["message_thread_id"] = json!(t);
        }
        match b.paced(store, chat, || b.api.call("sendMessage", &params)) {
            Ok(sent) => {
                if let Err(e) = record_out(
                    store,
                    &b.name(),
                    &sent,
                    "text",
                    &record,
                    None,
                    json!([]),
                    json!({"system": true}),
                ) {
                    axe_core::warn!(
                        "telegram: bot {}: record /{WEB_COMMAND} reply: {e:#}",
                        b.name()
                    );
                }
            }
            Err(e) => axe_core::warn!("telegram: bot {}: /{WEB_COMMAND} reply: {e}", b.name()),
        }
    }

    // Outbound, for `axe tg`.

    fn target(
        &self,
        b: &TgBot,
        store: &dyn Axe,
        chat: Option<i64>,
        reply_to: Option<i64>,
    ) -> Result<(i64, Option<StoredMessage>)> {
        let reply = reply_to.map(|r| store.message(&b.name(), r)).transpose()?;
        if let Some(r) = &reply {
            if r.kind == "edit" || r.kind == "button" || r.kind == "reaction" {
                bail!(
                    "message {} is a {}, not a Telegram message; reply to #{}",
                    r.id,
                    r.kind,
                    r.edit_of
                        .or(r.reply_to)
                        .map_or("?".into(), |i| i.to_string())
                );
            }
        }
        let chat = match (chat, &reply) {
            (Some(c), Some(r)) if c != r.chat_id => {
                bail!("--chat {c} differs from the chat of message {}", r.id)
            }
            (Some(c), _) => c,
            (None, Some(r)) => r.chat_id,
            (None, None) => store
                .last_inbound_chat(&b.name())?
                .filter(|c| b.chats().contains(c))
                .or_else(|| b.chats().first().copied())
                .with_context(|| format!("bot {} has no allowlisted chat yet", b.name()))?,
        };
        b.allowed(chat)?;
        Ok((chat, reply))
    }

    /// Sends text, split at line boundaries; returns the stored messages.
    pub fn send(
        &self,
        store: &dyn Axe,
        name: &str,
        text: &str,
        o: &SendOpts,
    ) -> Result<Vec<Value>> {
        let b = &*self.bot(name)?;
        if text.trim().is_empty() {
            bail!("text must not be empty");
        }
        if o.html && utf16_len(text) > TEXT_LIMIT {
            bail!("--html text is over {TEXT_LIMIT} characters; split it yourself so markup stays balanced");
        }
        check_buttons(&o.buttons, &o.rows)?;
        if let Some(t) = o.task {
            if o.buttons.is_empty() {
                bail!("--task needs --buttons: a card is a message with buttons");
            }
            store.task_exists(t)?;
        }
        let (chat, reply) = self.target(b, store, o.chat, o.reply_to)?;
        let parts = split_text(text, TEXT_LIMIT);
        if parts.len() > MAX_PARTS {
            bail!(
                "text needs {} messages (max {MAX_PARTS}); send it as a file",
                parts.len()
            );
        }
        let mut out = Vec::new();
        for (i, part) in parts.iter().enumerate() {
            let mut p = json!({"chat_id": chat, "text": part});
            if let Some(t) = o.thread {
                p["message_thread_id"] = json!(t);
            }
            if o.html {
                p["parse_mode"] = json!("HTML");
            }
            if o.silent {
                p["disable_notification"] = json!(true);
            }
            if let (0, Some(r)) = (i, &reply) {
                p["reply_parameters"] = json!({"message_id": r.message_id});
            }
            if i + 1 == parts.len() && !o.buttons.is_empty() {
                p["reply_markup"] = keyboard(&o.buttons, &o.rows);
            }
            let sent = b.paced(store, chat, || b.api.call("sendMessage", &p))?;
            let reply_local = if i == 0 {
                reply.as_ref().map(|r| r.id)
            } else {
                None
            };
            // The keyboard's buttons and parse mode, for marking a press.
            let flags = if p["reply_markup"].is_null() {
                json!({})
            } else if let Some(t) = o.task {
                json!({"buttons": o.buttons, "html": o.html, "task": t})
            } else if let Some(r) = &o.retro {
                json!({"buttons": o.buttons, "html": o.html, "retro": r})
            } else {
                // `ask` marks an owner ask for good (`ask.rs`): it stays when
                // the card closes and its buttons go.
                json!({"buttons": o.buttons, "html": o.html, "ask": true})
            };
            let id = record_out(
                store,
                name,
                &sent,
                "text",
                part,
                reply_local,
                json!([]),
                flags,
            )?;
            store.board_view_default(name, "telegram", chat, o.thread.unwrap_or(0))?;
            out.push(json!({"id": id, "message_id": sent["message_id"]}));
        }
        Ok(out)
    }

    /// Uploads a file as `photo`, `document` or `voice`.
    #[allow(clippy::too_many_arguments)]
    pub fn send_file(
        &self,
        store: &dyn Axe,
        name: &str,
        kind: &str,
        file_name: &str,
        bytes: &[u8],
        caption: Option<&str>,
        o: &SendOpts,
    ) -> Result<Value> {
        let b = &*self.bot(name)?;
        check_upload(kind, bytes.len() as u64)?;
        let method = match kind {
            "photo" => "sendPhoto",
            "voice" => "sendVoice",
            _ => "sendDocument",
        };
        let (chat, reply) = self.target(b, store, o.chat, o.reply_to)?;
        let mut fields = vec![("chat_id", chat.to_string())];
        if let Some(c) = caption.filter(|c| !c.is_empty()) {
            fields.push(("caption", c.to_string()));
        }
        if let Some(t) = o.thread {
            fields.push(("message_thread_id", t.to_string()));
        }
        if let Some(r) = &reply {
            fields.push((
                "reply_parameters",
                json!({"message_id": r.message_id}).to_string(),
            ));
        }
        let sent = b.paced(store, chat, || {
            b.api.upload(method, &fields, kind, file_name, bytes)
        })?;
        let files = attachments(&sent);
        let id = record_out(
            store,
            name,
            &sent,
            kind,
            caption.unwrap_or(""),
            reply.map(|r| r.id),
            json!(files),
            json!({}),
        )?;
        Ok(json!({"id": id, "message_id": sent["message_id"]}))
    }

    fn own_message(&self, b: &TgBot, store: &dyn Axe, msg: i64) -> Result<StoredMessage> {
        let m = store.message(&b.name(), msg)?;
        if m.kind == "edit" || m.kind == "button" || m.kind == "reaction" {
            bail!("message {msg} is a {}, not a Telegram message", m.kind);
        }
        b.allowed(m.chat_id)?;
        Ok(m)
    }

    /// Edits one of the bot's text messages. `text` replaces the text
    /// (`editMessageText`); `buttons` replaces the inline keyboard, and
    /// `Some(&[])` removes it. With only `buttons`, the text is kept
    /// (`editMessageReplyMarkup`). A text edit without `buttons` sends no
    /// `reply_markup`, as before; Telegram then drops an existing keyboard.
    /// `rows` lays the buttons out as in [`SendOpts::rows`].
    #[allow(clippy::too_many_arguments)]
    pub fn edit(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        text: Option<&str>,
        html: bool,
        buttons: Option<&[(String, String)]>,
        rows: &[usize],
    ) -> Result<Value> {
        let b = &*self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        if m.direction != "out" || m.kind != "text" {
            bail!("only the bot's own text messages can be edited");
        }
        if let Some(t) = text {
            if t.trim().is_empty() || utf16_len(t) > TEXT_LIMIT {
                bail!("edited text must be 1-{TEXT_LIMIT} characters");
            }
        }
        match buttons {
            Some(bs) => check_buttons(bs, rows)?,
            None if !rows.is_empty() => bail!("button rows need buttons"),
            None => {}
        }
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        if let Some(bs) = buttons {
            p["reply_markup"] = keyboard(bs, rows);
        }
        let method = match text {
            Some(t) => {
                p["text"] = json!(t);
                if html {
                    p["parse_mode"] = json!("HTML");
                }
                "editMessageText"
            }
            None if buttons.is_some() => "editMessageReplyMarkup",
            None => bail!("nothing to edit: give text, buttons or clear-buttons"),
        };
        let res = match b.paced(store, m.chat_id, || b.api.call(method, &p)) {
            Ok(r) => r,
            // Telegram already shows this (for example clearing a keyboard an
            // older text edit dropped): record the state all the same.
            Err(e) if e.description.contains("message is not modified") => Value::Null,
            Err(e) => return Err(e.into()),
        };
        // Without `buttons`, Telegram drops the keyboard: the card closes. A
        // new keyboard keeps the message's parse mode unless the text changed.
        let html = if text.is_some() {
            html
        } else {
            m.flags["html"] == true
        };
        store.record_edit(msg, text, buttons, html)?;
        // The edited Message Telegram returned says which buttons remain.
        let left = res["reply_markup"]["inline_keyboard"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| r.as_array())
                    .map(Vec::len)
                    .sum::<usize>()
            })
            .or_else(|| res.is_object().then_some(0));
        Ok(json!({"id": msg, "buttons": left}))
    }

    /// Pins or unpins one of the bot's own messages. The board pin is the
    /// server's: a list goes on the board, not in a hand-kept pin.
    pub fn pin(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        pin: bool,
        silent: bool,
    ) -> Result<Value> {
        let b = &*self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        if m.direction != "out" {
            bail!("only the bot's own messages can be pinned or unpinned");
        }
        let mut p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        let method = if pin {
            if silent {
                p["disable_notification"] = json!(true);
            }
            "pinChatMessage"
        } else {
            "unpinChatMessage"
        };
        b.paced(store, m.chat_id, || b.api.call(method, &p))?;
        store.record_pin(msg, pin)?;
        Ok(json!({"id": msg, "pinned": pin}))
    }

    pub fn react(&self, store: &dyn Axe, name: &str, msg: i64, emoji: &str) -> Result<Value> {
        let b = &*self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        b.api.call(
            "setMessageReaction",
            &json!({"chat_id": m.chat_id, "message_id": m.message_id, "reaction": [{"type":"emoji","emoji":emoji}]}),
        )?;
        store.record_react(msg)?;
        Ok(json!({"id": msg}))
    }

    pub fn delete(&self, store: &dyn Axe, name: &str, msg: i64) -> Result<Value> {
        let b = &*self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        b.api.call(
            "deleteMessage",
            &json!({"chat_id": m.chat_id, "message_id": m.message_id}),
        )?;
        // The stored row stays (history is never deleted); it is marked.
        store.mark_deleted(msg)?;
        Ok(json!({"id": msg}))
    }

    pub fn typing(&self, store: &dyn Axe, name: &str, chat: Option<i64>) -> Result<Value> {
        let b = &*self.bot(name)?;
        let (chat, _) = self.target(b, store, chat, None)?;
        b.api.call(
            "sendChatAction",
            &json!({"chat_id": chat, "action": "typing"}),
        )?;
        Ok(json!({"chat": chat}))
    }

    /// Downloads attachment `n` (1-based) of a stored message:
    /// (file name, MIME type, bytes).
    pub fn file(
        &self,
        store: &dyn Axe,
        name: &str,
        msg: i64,
        n: Option<usize>,
    ) -> Result<(String, String, Vec<u8>)> {
        let b = &*self.bot(name)?;
        let m = self.own_message(b, store, msg)?;
        let list = m.attachments.as_array().cloned().unwrap_or_default();
        let a = match (n, list.len()) {
            (_, 0) => bail!("message {msg} has no attachments"),
            (None, 1) => &list[0],
            (None, k) => bail!("message {msg} has {k} attachments; use {msg}/1..{msg}/{k}"),
            (Some(i), k) if i >= 1 && i <= k => &list[i - 1],
            (Some(i), k) => bail!("message {msg} has {k} attachments, not {i}"),
        };
        let too_big = |size: u64| {
            anyhow::anyhow!(
                "the attachment is {:.1} MB; Telegram bots can download at most 20 MB",
                size as f64 / 1_048_576.0
            )
        };
        if let Some(size) = a["size"].as_u64().filter(|s| *s > DOWNLOAD_LIMIT) {
            return Err(too_big(size));
        }
        let file_id = a["file_id"]
            .as_str()
            .context("attachment without file_id")?;
        let f = b.api.call("getFile", &json!({"file_id": file_id}))?;
        if let Some(size) = f["file_size"].as_u64().filter(|s| *s > DOWNLOAD_LIMIT) {
            return Err(too_big(size));
        }
        let path = f["file_path"]
            .as_str()
            .context("getFile returned no file_path")?;
        let bytes = b.api.download(path, DOWNLOAD_LIMIT)?;
        let fallback = format!("{msg}-{}", path.rsplit('/').next().unwrap_or("file"));
        let name = safe_name(a["name"].as_str().unwrap_or(&fallback));
        let mime = a["mime"]
            .as_str()
            .unwrap_or("application/octet-stream")
            .to_string();
        Ok((name, mime, bytes))
    }
}

/// Keeps `typing` showing while the bot has a live run: about every
/// [`TYPING_REFRESH`] in each chat whose message or button woke that run
/// (wakes claimed at start or delivered through the hook). It stops when the
/// run ends; runs without a chat wake (schedules, self-wakes) show nothing.
/// The [`thinking_line`] shows in each private chat whose live run has not
/// answered yet ([`thinking_pass`]).
fn typing_loop(b: &TgBot, store: &dyn Axe, service: &dyn axe_service::Host) {
    let mut last: HashMap<(i64, Option<i64>), Instant> = HashMap::new();
    let mut lines: HashMap<(i64, Option<i64>), Line> = HashMap::new();
    while !store.stopping() && !b.stopped() {
        let spinning = job(Job::TelegramTyping, || {
            // The bot may not exist yet.
            let chats = store.live_chats(&b.name()).unwrap_or_default();
            last.retain(|k, _| chats.contains(k));
            for (chat, thread) in chats {
                if !b.chats().contains(&chat) {
                    continue;
                }
                let due = last
                    .get(&(chat, thread))
                    .is_none_or(|t| t.elapsed() >= timer(TYPING_REFRESH));
                if due {
                    b.typing(chat, thread);
                    last.insert((chat, thread), Instant::now());
                }
            }
            let live = last.keys().copied().collect::<Vec<_>>();
            thinking_pass(b, store, service, &live, &mut lines)
        });
        let tick = if spinning { 100 } else { 500 };
        std::thread::sleep(Duration::from_millis(tick));
    }
}

/// The status line (Telegram HTML): [`SPINNER`] frame `spin` (if any) and
/// the word, and `activity` (cut to [`ACTIVITY_MAX`]) in italic on a second
/// line; both escaped.
pub fn thinking_line(spin: Option<usize>, word: &str, activity: Option<&str>) -> String {
    let word = match spin {
        Some(i) => format!("{} {}", SPINNER[i % SPINNER.len()], html_escape(word)),
        None => html_escape(word),
    };
    match activity {
        None => word,
        Some(a) => {
            let a = if a.chars().count() > ACTIVITY_MAX {
                let cut: String = a.chars().take(ACTIVITY_MAX - 1).collect();
                format!("{}…", cut.trim_end())
            } else {
                a.to_string()
            };
            format!("{word}\n<i>{}</i>", html_escape(&a))
        }
    }
}

/// [`READ_WORD`] and the first [`READ_QUOTE`] characters of the owner's
/// message `msg` (its transcript for a voice message), on one line.
fn read_word(store: &dyn Axe, bot: &str, msg: Option<i64>) -> String {
    let m = msg.and_then(|m| store.message(bot, m).ok());
    let text = m.map_or(String::new(), |m| {
        let t = if m.text.trim().is_empty() {
            m.flags["transcript"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        } else {
            m.text
        };
        t.split_whitespace().collect::<Vec<_>>().join(" ")
    });
    if text.is_empty() {
        return READ_WORD.to_string();
    }
    let mut cut: String = text.chars().take(READ_QUOTE).collect();
    if cut.len() < text.len() {
        cut.push('…');
    }
    format!("{READ_WORD}: \"{cut}\"")
}

/// A random index into [`THINKING_WORDS`] other than `prev`.
fn next_word(prev: usize) -> usize {
    use std::hash::{BuildHasher, Hasher};
    let r = std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish() as usize;
    (prev + 1 + r % (THINKING_WORDS.len() - 1)) % THINKING_WORDS.len()
}

/// The status line of one chat (and thread), for the accept at `woke`.
struct Line {
    woke: Instant,
    /// The line's message (its Telegram id), once sent.
    msg: Option<i64>,
    /// Index into [`THINKING_WORDS`], and when it last changed.
    word: usize,
    word_at: Instant,
    /// What went out last, and when.
    sent: String,
    sent_at: Instant,
    /// No send before this (after a 429).
    paused: Option<Instant>,
    /// [`SPINNER`] frame shown (`thinking_activity` only), and whether it
    /// holds after a 429.
    spin: Option<usize>,
    spin_held: bool,
    /// A run for the chat was live since `woke`.
    seen_live: bool,
    /// The run that took the owner's message ended without answering.
    done: bool,
    /// When the line's message goes after [`READ_DONE`].
    delete_at: Option<Instant>,
    /// A hook took the owner's message: [`read_word`] shows from then for
    /// one [`WORD_CHANGE`].
    read_at: Option<Instant>,
}

impl Line {
    fn new(woke: Instant, spin: bool) -> Line {
        Line {
            woke,
            msg: None,
            word: 0,
            word_at: woke,
            sent: String::new(),
            sent_at: woke,
            paused: None,
            spin: spin.then_some(0),
            spin_held: false,
            seen_live: false,
            done: false,
            delete_at: None,
            read_at: None,
        }
    }

    /// Deletes the line's message, if any.
    fn clear(&mut self, b: &TgBot, chat: i64) {
        if let Some(id) = self.msg.take() {
            b.status_delete(chat, id);
        }
        self.delete_at = None;
    }
}

/// Keeps the status line in each private chat awaiting the bot's reply,
/// while the run woken there is live (`live` holds the chats with a live
/// run; the line starts with the run, owner msg #8325). It is one silent bot
/// message, sent at the first frame and then edited in place when it
/// changes (a new word every [`WORD_CHANGE`]; with the channel
/// option `thinking_activity` the live run's activity), at most every
/// [`LINE_MIN_INTERVAL`]. With `thinking_activity` the [`SPINNER`] also
/// turns one frame every [`SPIN_INTERVAL`] and holds its frame after a 429.
/// Not a `sendMessageDraft`: while a bot draft is live in the chat Telegram
/// holds the owner's own messages until the bot sends one or the draft
/// lapses (task 2974), so a hook could never take them mid-run. The line's
/// message is deleted once the bot answers, the owner writes again (the next
/// line starts below) or, after [`READ_DONE`], once the run ended without
/// answering; it pauses after a 429 (its `retry_after` or
/// [`THINKING_BACKOFF`]): real sends share the chat's budget. While the
/// node drains for a restart, a message no live run holds shows
/// [`RESTART_WORD`], with or without a run. True while a spinner turns.
fn thinking_pass(
    b: &TgBot,
    store: &dyn Axe,
    service: &dyn axe_service::Host,
    live: &[(i64, Option<i64>)],
    lines: &mut HashMap<(i64, Option<i64>), Line>,
) -> bool {
    let mut spinning = false;
    let waiting: Vec<_> = b
        .woken()
        .into_iter()
        .filter(|(k, _)| b.awaits_reply(k.0, k.1))
        .collect();
    // The bot answered there: the line goes.
    lines.retain(|k, l| {
        let keep = waiting.iter().any(|(w, _)| w == k);
        if !keep {
            l.clear(b, k.0);
        }
        keep
    });
    let restarting = !waiting.is_empty() && store.node_restarting();
    let activity = if b.thinking_activity && !waiting.is_empty() && !live.is_empty() {
        let name = b.name();
        let runs: Vec<bot::BotRun> = service_dispatch(
            service,
            &axe_service::ops::bot::RUNS,
            &[],
            &[("bot", &name), ("live", "1"), ("limit", "1")],
            json!({}),
        )
        .ok()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
        runs.into_iter()
            .next()
            .and_then(|r| r.current_activity)
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
    } else {
        None
    };
    for (key, w) in waiting {
        let woke = w.at;
        let spin = b.thinking_activity;
        let l = lines.entry(key).or_insert_with(|| Line::new(woke, spin));
        if l.woke != woke {
            // The owner wrote again: a new line, below that message.
            l.clear(b, key.0);
            *l = Line::new(woke, spin);
        }
        // Where the owner's message stands: queued for the live run, or
        // taken by its hook (the read signal), or by a run's prompt.
        let state = w
            .msg
            .and_then(|m| store.message_wake(&b.name(), m).ok().flatten());
        let untaken = matches!(state, Some(MessageWake::Pending | MessageWake::Queued));
        if state == Some(MessageWake::Hook) && l.read_at.is_none() {
            l.read_at = Some(Instant::now());
        }
        let is_live = live.contains(&key);
        // The node is draining for a restart: a message no live run holds
        // waits for it to come back, and says so.
        let held = restarting && (untaken || !is_live);
        if held {
            l.done = false;
            l.delete_at = None;
        } else if is_live {
            l.seen_live = true;
        } else if l.seen_live && !untaken {
            // The run that took it ended without a reply: after a message,
            // the last frame for a while; after a press, nothing (its card
            // edit is the acknowledgement).
            if !l.done {
                l.done = true;
                match l.msg.filter(|_| w.msg.is_some()) {
                    Some(id) => match b.status_edit(key.0, id, &html_escape(READ_DONE)) {
                        Ok(()) => l.delete_at = Some(Instant::now() + timer(READ_DONE_HOLD)),
                        Err(_) => l.clear(b, key.0),
                    },
                    None => l.clear(b, key.0),
                }
            }
            if l.delete_at.is_some_and(|t| Instant::now() >= t) {
                l.clear(b, key.0);
            }
            continue;
        } else {
            // No run yet, or between runs while it waits for the next one.
            continue;
        }
        if l.paused.is_some_and(|p| Instant::now() < p) {
            continue;
        }
        let reading = l.read_at.is_some_and(|t| t.elapsed() < WORD_CHANGE);
        if reading {
            l.word_at = Instant::now();
        } else if l.word_at.elapsed() >= WORD_CHANGE {
            l.word = next_word(l.word);
            l.word_at = Instant::now();
        }
        let read;
        let word = if held {
            RESTART_WORD
        } else if reading {
            read = read_word(store, &b.name(), w.msg);
            read.as_str()
        } else if state == Some(MessageWake::Queued) {
            QUEUED_WORD
        } else {
            THINKING_WORDS[l.word]
        };
        let act = activity.as_deref();
        let since = l.sent_at.elapsed();
        // The next frame, once SPIN_INTERVAL has passed.
        let turning = l.spin.is_some() && !l.spin_held;
        spinning |= turning;
        let spin = if turning && l.msg.is_some() && since >= SPIN_INTERVAL {
            l.spin.map(|f| f + 1)
        } else {
            l.spin
        };
        let html = thinking_line(spin, word, act);
        let due = l.msg.is_none() || (html != l.sent && since >= LINE_MIN_INTERVAL);
        if !due {
            continue;
        }
        l.sent_at = Instant::now();
        let r = match l.msg {
            None => b
                .status_send(key.0, key.1, &html)
                .map(|id| l.msg = Some(id)),
            Some(id) => b.status_edit(key.0, id, &html),
        };
        match r {
            Ok(()) => {
                l.sent = html;
                l.spin = spin;
                l.paused = None;
            }
            Err(e) => {
                axe_core::warn!("telegram: bot {}: status line: {e}", b.name());
                if e.code == Some(429) {
                    // Hold the frame: real sends share the chat's budget.
                    l.spin_held = true;
                    let wait = e.retry_after.map_or(THINKING_BACKOFF, Duration::from_secs);
                    l.paused = Some(Instant::now() + wait);
                } else if e.description.contains("message to edit not found") {
                    // Deleted by the owner: send a new one.
                    l.msg = None;
                }
            }
        }
    }
    spinning
}

/// Keeps the bot's board pins in step with stored state ([`board_pass`]): a pass
/// after every committed change on what the board reads
/// ([`Axe::board_topics`]: the bot's own writes, tasks, goals, runtimes;
/// not run activity or other bots' messages), paced by [`board_pause`], and
/// at least every [`BOARD_RESYNC`]. A failed pass is logged (stderr and a
/// `board_error` bot event) and retried with backoff.
fn board_loop(b: &TgBot, store: &dyn Axe, service: &dyn axe_service::Host) {
    let mut backoff: Option<Duration> = None;
    while !store.stopping() && !b.stopped() {
        let seen = store.seq();
        let started = Instant::now();
        let pass = match b.pairing() {
            true => Ok(()),
            false => {
                store.board_passed(&b.name());
                job(Job::TelegramBoard, || {
                    board_pass(b, store, service).inspect_err(|_| axe_core::telemetry::failed())
                })
            }
        };
        let took = started.elapsed();
        match pass {
            Ok(_) => backoff = None,
            Err(e) => {
                let mut d = backoff.map_or(BOARD_RETRY, |d| (d * 2).min(BOARD_RETRY_MAX));
                if let Some(s) = e.downcast_ref::<ApiError>().and_then(|a| a.retry_after) {
                    d = d.max(Duration::from_secs(s.min(MAX_RETRY_AFTER)));
                }
                backoff = Some(d);
                axe_core::warn!(
                    "telegram: bot {}: board: {e:#}; retrying in {}s",
                    b.name(),
                    d.as_secs()
                );
                let body = json!({"error": format!("{e:#}"), "retry_seconds": d.as_secs()});
                let _ = store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body);
            }
        }
        match backoff {
            Some(d) => {
                let end = Instant::now() + d;
                while !store.stopping() && !b.stopped() && Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(200).min(end - Instant::now()));
                }
            }
            None => {
                let topics = store.board_topics(&b.name());
                store.wait_changed(seen, &topics, BOARD_RESYNC);
                std::thread::sleep(board_pause(took));
            }
        }
    }
}

/// One board pass: asks the bot for the cards of escalated tasks when it has
/// a home chat, closes the keyboards of parked cards, then keeps one board
/// pin per view ([`board_pins`]). Each step is recorded in message flags, so
/// a retry or a restart repeats only what is left.
fn board_pass(b: &TgBot, store: &dyn Axe, service: &dyn axe_service::Host) -> Result<()> {
    if store.bot_id(&b.name()).is_err() {
        return Ok(());
    }
    voice_acks(b, store)?;
    runtime_cards(b, store)?;
    if store.board_home(&b.name())?.is_some() {
        task_cards(b, store)?;
    }
    parked_cards(b, store)?;
    board_pins(b, store, service)?;
    Ok(())
}

/// Replies [`transcribe::ACK`] to voice message `msg` (Telegram message
/// `tg_msg`), at once, so the owner sees it is being transcribed;
/// [`voice_acks`] edits it into the transcript. Best effort.
fn voice_ack(b: &TgBot, store: &dyn Axe, chat: i64, thread: Option<i64>, tg_msg: i64, msg: i64) {
    let mut p = json!({"chat_id": chat, "text": transcribe::ACK,
        "reply_parameters": {"message_id": tg_msg, "allow_sending_without_reply": true},
        "disable_notification": true});
    if let Some(t) = thread {
        p["message_thread_id"] = json!(t);
    }
    let sent = match b.paced(store, chat, || b.api.call("sendMessage", &p)) {
        Ok(s) => s,
        Err(e) => return axe_core::warn!("telegram: bot {}: voice ack #{msg}: {e}", b.name()),
    };
    let flags = json!({"system": true, "voice_ack": msg});
    let r = record_out(
        store,
        &b.name(),
        &sent,
        "text",
        transcribe::ACK,
        Some(msg),
        json!([]),
        flags,
    );
    if let Err(e) = r {
        axe_core::warn!("telegram: bot {}: record voice ack #{msg}: {e:#}", b.name());
    }
}

/// Edits each voice ack whose voice message got its transcript (stored by
/// the node before the bot's run) into the transcript or a failure line;
/// a run that started without one makes it [`transcribe::NOT_TRANSCRIBED`].
/// A refused edit (400, e.g. the ack was deleted) is logged and dropped.
fn voice_acks(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for (ack, voice) in store.due_voice_acks(&b.name())? {
        let text = transcribe::ack_text(&voice.flags)
            .unwrap_or_else(|| transcribe::NOT_TRANSCRIBED.into());
        let p = json!({"chat_id": ack.chat_id, "message_id": ack.message_id, "text": text});
        match b.paced(store, ack.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => store.settle_voice_ack(ack.id, Some(&text))?,
            Err(e) if e.description.contains("message is not modified") => {
                store.settle_voice_ack(ack.id, Some(&text))?
            }
            Err(e) => {
                skip_refused(b, store, "voice_ack", ack.id, e)?;
                store.settle_voice_ack(ack.id, None)?;
            }
        }
    }
    Ok(())
}

/// Logs a Telegram refusal (400) of `step` on message `msg` as a skipped
/// `board_error`, so one bad message never holds up the inbox; other errors
/// are returned and retried.
fn skip_refused(b: &TgBot, store: &dyn Axe, step: &str, msg: i64, e: ApiError) -> Result<()> {
    if e.code != Some(400) {
        return Err(e.into());
    }
    let body = json!({"error": e.to_string(), "step": step, "message": msg, "skipped": true});
    store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body)
}

/// Queues the one wake a retro card gives its bot (`ask::retro_wake_key`)
/// when the owner rated `rated` of its items: on close (`open` false) or at
/// the bot's next slot with the card still open. No ratings, no wake; a
/// repeat (another press, a restart, the next slot) adds none.
fn retro_closed(
    service: &dyn axe_service::Host,
    name: &str,
    card: &ask::SentRetro,
    every: i64,
    rated: usize,
    open: bool,
) -> Result<()> {
    if rated == 0 {
        return Ok(());
    }
    let sent = card.sent;
    let body = actor_body(
        &Actor::new(if card.chat.is_some() {
            "axe_chat"
        } else {
            "telegram"
        }),
        json!({
            "now": true,
            "note": ask::retro_wake(card.id, name, sent, every, rated, open),
            "key": card.wake_key(),
        }),
    );
    service_dispatch(
        service,
        &axe_service::ops::bot::WAKE,
        &[("name", name)],
        &[],
        body,
    )?;
    Ok(())
}

/// Escalated tasks without a card since their escalation: the bot gets one
/// wake (keyed by task and escalation, so a restart never repeats it) to post
/// the card and add its Decide line ([`board::card_wake_note`]), in the
/// context of its watch on the task if it has one ([`board::CardNeed`]).
fn task_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for n in store.card_needs(&b.name())? {
        store.card_wake(&Actor::new("telegram"), &b.name(), &n)?;
    }
    Ok(())
}

/// Open runtime cards ([`Gateway::runtime_alert`]) of runtimes the node
/// reports ok again close ([`close_runtime_card`]); a runtime can recover
/// without a card of its own (its periodic probe passes). A nearly-out card
/// closes when its quota window resets instead (its runtime is ok all
/// along). Cards of runtimes the node no longer lists close too: the
/// runtime was removed. Each card follows the node that sent it
/// (`flags.node`). Nothing closes on a stale report, nor as removed on
/// a node that does not manage its runtimes (its list is not the registry).
fn runtime_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for m in store.open_runtime_cards(&b.name())? {
        let Some(name) = card_runtime(&m) else {
            continue;
        };
        let view = store.runtimes(m.flags["node"].as_str());
        if view["stale"] != false {
            continue;
        }
        let list = view["runtimes"].as_array().cloned().unwrap_or_default();
        let listed = list.iter().find(|r| r["name"] == name.as_str());
        if let Some(r) = listed.filter(|_| m.flags["model"].is_string()) {
            if crate::runtime::model_notice_resolved(
                r,
                &m.flags,
                m.flags["nearly_out"].is_number(),
                now(),
            ) {
                close_runtime_card(b, store, &m, &name, Closed::Ok)?;
            }
            continue;
        }
        if let (Some(p), Some(r)) = (m.flags["provider"].as_str(), listed) {
            let out = r["providers"].as_array().is_some_and(|l| {
                l.iter()
                    .any(|x| x["id"] == p && x["state"] == crate::failure::OUT_OF_CREDIT)
            });
            if !out {
                close_runtime_card(b, store, &m, &name, Closed::Ok)?;
            }
            continue;
        }
        if let (Some(w), Some(r)) = (m.flags["nearly_out"].as_i64(), listed) {
            let reported = r["quota"]["resets_at"].as_i64().unwrap_or(w);
            if now() >= w || reported > w {
                close_runtime_card(b, store, &m, &name, Closed::Reset)?;
            }
            continue;
        }
        match listed {
            Some(r) if r["state"] == crate::runtime::OK => {
                close_runtime_card(b, store, &m, &name, Closed::Ok)?
            }
            None if view["managed"] == true => {
                close_runtime_card(b, store, &m, &name, Closed::Removed)?
            }
            _ => {}
        }
    }
    Ok(())
}

/// Why a runtime card closes.
#[derive(Clone, Copy)]
enum Closed {
    /// The runtime is ok again.
    Ok,
    /// The runtime was removed from the node.
    Removed,
    /// A nearly-out card's quota window reset.
    Reset,
}

/// The runtime a card is about: `flags.runtime`, or (cards sent before it
/// was recorded) the name after the text's leading `Runtime `.
fn card_runtime(m: &StoredMessage) -> Option<String> {
    if let Some(r) = m.flags["runtime"].as_str() {
        return Some(r.to_string());
    }
    let rest = m.text.strip_prefix("Runtime ")?;
    let end = rest.find([' ', ':'])?;
    Some(rest[..end].to_string()).filter(|r| !r.is_empty())
}

/// Whether card `m` is about the node alert `a` came from; a card that
/// names no node (one node, or sent before it was recorded) may be.
fn card_node_is(m: &StoredMessage, a: &Value) -> bool {
    m.flags["node"].is_null() || m.flags["node"] == a["node"]
}

/// Closes runtime card `m` as task cards close: its keyboard goes, its text
/// becomes the outcome ("Claude 1 works again.") and `flags.closed` says
/// why. The stored card is claimed first, so a card closes once however
/// many passes see it; the Telegram edit is best effort (a refusal is logged).
fn close_runtime_card(
    b: &TgBot,
    store: &dyn Axe,
    m: &StoredMessage,
    runtime: &str,
    why: Closed,
) -> Result<()> {
    // The card is edited to its outcome, in place of its old text (A7).
    let node = m.flags["node"].as_str();
    let label = store.routing(node)?.display(runtime);
    let (reason, text) = match why {
        Closed::Ok => (
            format!("runtime {runtime} is ok"),
            crate::runtime_views::closed_text(&label, node, "ok"),
        ),
        Closed::Removed => (
            format!("runtime {runtime} was removed"),
            crate::runtime_views::closed_text(&label, node, "removed"),
        ),
        Closed::Reset => (
            format!("runtime {runtime}'s quota window reset"),
            crate::runtime_views::closed_text(&label, node, "reset"),
        ),
    };
    let text = match m.flags["model"].as_str() {
        Some(model) => format!("{} · {model} quota notice closed.", label),
        None => text,
    };
    let fits = utf16_len(&text) <= TEXT_LIMIT && m.flags["html"] != true;
    if !store.claim_close(m.id, if fits { &text } else { &m.text }, &reason)? {
        return Ok(());
    }
    if b.allowed(m.chat_id).is_err() {
        return Ok(());
    }
    let none = json!({"inline_keyboard": []});
    let (method, p) = match fits {
        true => (
            "editMessageText",
            json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text, "reply_markup": none}),
        ),
        false => (
            "editMessageReplyMarkup",
            json!({"chat_id": m.chat_id, "message_id": m.message_id, "reply_markup": none}),
        ),
    };
    match b.paced(store, m.chat_id, || b.api.call(method, &p)) {
        Ok(_) => {}
        Err(e) if e.description.contains("message is not modified") => {}
        Err(e) => {
            axe_core::warn!(
                "telegram: bot {}: close runtime card {}: {e}",
                b.name(),
                m.id
            );
            let body = json!({"error": e.to_string(), "step": "close runtime card",
                              "message": m.id, "skipped": true});
            store.bot_event(&b.name(), &Actor::new("telegram"), "board_error", &body)?;
        }
    }
    Ok(())
}

/// Parked cards lose their Telegram keyboard (`flags.parked_cleared`).
fn parked_cards(b: &TgBot, store: &dyn Axe) -> Result<()> {
    for m in store.parked_cards(&b.name())? {
        if m.flags["deleted"] != true && b.allowed(m.chat_id).is_ok() {
            let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
                "reply_markup": {"inline_keyboard": []}});
            match b.paced(store, m.chat_id, || {
                b.api.call("editMessageReplyMarkup", &p)
            }) {
                Ok(_) => {}
                Err(e) if e.description.contains("message is not modified") => {}
                Err(e) => skip_refused(b, store, "close parked card", m.id, e)?,
            }
        }
        store.set_flag(m.id, "$.parked_cleared", json!(true))?;
    }
    Ok(())
}

/// The body of a rendered board: its text without the header line, which
/// holds the date. A repost happens only when the body changed.
fn board_body(text: &str) -> &str {
    text.split_once("\n\n").map_or("", |(_, b)| b)
}

/// One board pin per Telegram view with the pin on; a view with the pin
/// off (or a chat no longer allowed) has none. See [`view_pin`].
fn board_pins(b: &TgBot, store: &dyn Axe, service: &dyn axe_service::Host) -> Result<()> {
    let name = b.name();
    let views: Vec<board::View> = serde_json::from_value::<Vec<board::View>>(service_dispatch(
        service,
        &axe_service::ops::bot::BOARD_VIEWS,
        &[("name", &name)],
        &[],
        json!({}),
    )?)?
    .into_iter()
    .filter(|v| v.channel == "telegram")
    .collect();
    let tz = store.bot_timezone(&name)?;
    let t = now();
    let pins = store.board_pins(&name)?;
    for m in &pins {
        let view = m.flags["board_view"].as_i64();
        if m.flags["deleted"] == true {
            store.drop_board_pin(m.id, None)?;
        } else if !views.iter().any(|v| Some(v.id) == view) {
            retire_pin(b, store, m, tg_board::OFF_TEXT)?;
        }
    }
    for v in &views {
        let mut mine: Vec<&StoredMessage> = pins
            .iter()
            .filter(|m| m.flags["board_view"].as_i64() == Some(v.id) && m.flags["deleted"] != true)
            .collect();
        let cur = mine.pop();
        for old in mine {
            retire_pin(b, store, old, tg_board::MOVED_TEXT)?;
        }
        if !v.pin || b.allowed(v.chat_id).is_err() {
            if let Some(c) = cur {
                retire_pin(b, store, c, tg_board::OFF_TEXT)?;
            }
            continue;
        }
        view_pin(b, store, service, v, cur, &tz, t)?;
    }
    Ok(())
}

/// Keeps view `v`'s pin `cur` in step: posts and pins one (silently) when
/// there is none; edits it in place when its text or keyboard changed; at
/// the view's repost time, when the board changed since it was posted,
/// posts a new one and retires the old ([`tg_board::MOVED_TEXT`]). A
/// refused edit (the message is gone) drops it, so the next pass posts a
/// new one; a refused pin is logged and not retried (`flags.pin_skipped`).
fn view_pin(
    b: &TgBot,
    store: &dyn Axe,
    service: &dyn axe_service::Host,
    v: &board::View,
    cur: Option<&StoredMessage>,
    tz: &str,
    t: i64,
) -> Result<()> {
    let name = b.name();
    let day = board::day_start(tz, t);
    let posted = cur.and_then(|m| bot::epoch_of(&m.at));
    // Done items stay until the next repost, or the day's end without one.
    let since = match (&v.repost, posted) {
        (Some(_), Some(p)) => p.min(day),
        _ => day,
    };
    let since_s = since.to_string();
    let model: board::Board = serde_json::from_value(service_dispatch(
        service,
        &axe_service::ops::bot::BOARD,
        &[("name", &name)],
        &[("since", &since_s)],
        json!({}),
    )?)?;
    let text = tg_board::render(&model, t, tz);
    // No buttons: an edit with an empty keyboard clears those of a pin
    // sent before they were removed (its key changes).
    let kb = json!({"inline_keyboard": []});
    let key = format!("{text}\n{kb}");
    let due = match (cur, posted) {
        (Some(m), Some(p)) => {
            board::repost_due(v, tz, p, t)
                && m.flags["board_posted"].as_str() != Some(board_body(&text))
        }
        _ => false,
    };
    let m = match cur {
        Some(m) if !due => m.clone(),
        _ => {
            let id = post_pin(b, store, v, &text, &kb, &key)?;
            if let Some(old) = cur {
                retire_pin(b, store, old, tg_board::MOVED_TEXT)?;
            }
            store.message(&name, id)?
        }
    };
    if m.flags["board_key"].as_str() != Some(key.as_str()) {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "parse_mode": "HTML", "link_preview_options": {"is_disabled": true},
            "reply_markup": kb});
        match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => {}
            Err(e) if e.description.contains("message is not modified") => {}
            Err(e) if e.code == Some(400) => {
                skip_refused(b, store, "edit board", m.id, e)?;
                return store.drop_board_pin(m.id, None);
            }
            Err(e) => return Err(e.into()),
        }
        store.set_board_text(m.id, &text, &key)?;
    }
    if m.flags["pinned"] != true && m.flags["pin_skipped"] != true {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id,
            "disable_notification": true});
        match b.paced(store, m.chat_id, || b.api.call("pinChatMessage", &p)) {
            Ok(_) => store.record_pin(m.id, true)?,
            Err(e) => {
                skip_refused(b, store, "pin board", m.id, e)?;
                store.set_flag(m.id, "$.pin_skipped", json!(true))?;
            }
        }
    }
    Ok(())
}

/// Posts view `v`'s board silently; returns its local id.
fn post_pin(
    b: &TgBot,
    store: &dyn Axe,
    v: &board::View,
    text: &str,
    kb: &Value,
    key: &str,
) -> Result<i64> {
    b.allowed(v.chat_id)?;
    let mut p = json!({"chat_id": v.chat_id, "text": text, "parse_mode": "HTML",
        "disable_notification": true, "link_preview_options": {"is_disabled": true}});
    if kb["inline_keyboard"]
        .as_array()
        .is_some_and(|r| !r.is_empty())
    {
        p["reply_markup"] = kb.clone();
    }
    if v.thread_id != 0 {
        p["message_thread_id"] = json!(v.thread_id);
    }
    let sent = b.paced(store, v.chat_id, || b.api.call("sendMessage", &p))?;
    let id = record_out(
        store,
        &b.name(),
        &sent,
        "text",
        text,
        None,
        json!([]),
        json!({"html": true, "system": true, "board_view": v.id, "board_key": key,
               "board_posted": board_body(text)}),
    )?;
    store.bot_event(
        &b.name(),
        &Actor::new("telegram"),
        "board_pin",
        &json!({"message": id, "view": v.id, "action": "posted"}),
    )?;
    Ok(id)
}

/// Board pin `m` is no longer the board: unpinned, edited to `text` with no
/// keyboard, and its flags dropped. Refusals (400) are logged and skipped.
fn retire_pin(b: &TgBot, store: &dyn Axe, m: &StoredMessage, text: &str) -> Result<()> {
    let live = m.flags["deleted"] != true && b.allowed(m.chat_id).is_ok();
    if live && m.flags["pinned"] == true {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id});
        if let Err(e) = b.paced(store, m.chat_id, || b.api.call("unpinChatMessage", &p)) {
            skip_refused(b, store, "unpin board", m.id, e)?;
        }
    }
    let mut edited = None;
    if live {
        let p = json!({"chat_id": m.chat_id, "message_id": m.message_id, "text": text,
            "reply_markup": {"inline_keyboard": []}});
        match b.paced(store, m.chat_id, || b.api.call("editMessageText", &p)) {
            Ok(_) => edited = Some(text),
            Err(e) if e.description.contains("message is not modified") => edited = Some(text),
            Err(e) => skip_refused(b, store, "edit old board", m.id, e)?,
        }
    }
    store.drop_board_pin(m.id, edited)?;
    store.bot_event(
        &b.name(),
        &Actor::new("telegram"),
        "board_pin",
        &json!({"message": m.id, "view": m.flags["board_view"], "action": "retired"}),
    )
}

/// The longest form purpose a form keyboard button shows.
const FORM_LABEL_MAX: usize = 40;

/// The reply keyboard of the open forms in a chat (purpose, link), one
/// Mini App button per row: "Open sealed form" for a single form, else each
/// form's purpose. No forms removes the keyboard.
fn form_keyboard(open: &[(String, String)]) -> Value {
    if open.is_empty() {
        return json!({"remove_keyboard": true});
    }
    let rows: Vec<Value> = open
        .iter()
        .map(|(purpose, link)| {
            let text = if open.len() == 1 {
                "Open sealed form".to_string()
            } else if purpose.chars().count() > FORM_LABEL_MAX {
                let cut: String = purpose.chars().take(FORM_LABEL_MAX - 1).collect();
                format!("Open: {}…", cut.trim_end())
            } else {
                format!("Open: {purpose}")
            };
            json!([{"text": text, "web_app": {"url": link}}])
        })
        .collect();
    json!({
        "keyboard": rows,
        "resize_keyboard": true,
        "one_time_keyboard": true,
        "input_field_placeholder": "Sealed form",
    })
}

/// The inline keyboard: `rows` buttons per row (checked by
/// [`check_buttons`]), or one row when `rows` is empty. No buttons is an
/// empty keyboard, which removes an existing one.
fn keyboard(buttons: &[(String, String)], rows: &[usize]) -> Value {
    let all = [buttons.len()];
    let sizes = if rows.is_empty() { &all[..] } else { rows };
    let mut rest = buttons;
    let mut keyboard = Vec::new();
    for &n in sizes {
        let (row, tail) = rest.split_at(n.min(rest.len()));
        rest = tail;
        if !row.is_empty() {
            let row: Vec<Value> = row
                .iter()
                .map(|(l, d)| json!({"text":l,"callback_data":d}))
                .collect();
            keyboard.push(row);
        }
    }
    json!({ "inline_keyboard": keyboard })
}

/// The keyboard under a `/cost` reply for `arg` (`owner_views::cost_arg`):
/// one row with ‹ Total (when a breakdown is shown) and a button per other
/// breakdown ([`owner_views::cost_buttons`]), then Done on its own row, as
/// on `/runtimes` (owner msg #9364). No web button (owner msg #5756).
fn cost_keyboard(arg: &str) -> Value {
    let split = crate::owner_views::cost_arg(arg).ok().and_then(|(_, s)| s);
    let mut row = Vec::new();
    if split.is_some() {
        row.push(json!({"text": "‹ Total", "callback_data": COST_BUTTON}));
    }
    for (key, label) in crate::owner_views::cost_buttons(arg) {
        row.push(json!({"text": label, "callback_data": format!("{COST_BUTTON}{key}")}));
    }
    with_done(vec![row])
}

/// The keyboard under a `/node` reply: `buttons`
/// (`owner_views::NodeView::buttons`), [`NODE_ROW`] a row, then Done.
fn node_keyboard(buttons: &[(String, String)]) -> Value {
    let rows = buttons.chunks(NODE_ROW).map(|row| {
        row.iter()
            .map(|(label, key)| json!({"text": label, "callback_data": format!("{NODE_BUTTON}{key}")}))
            .collect()
    });
    with_done(rows.collect())
}

/// An owner view's keyboard: `rows`, then Done on its own row.
fn with_done(mut rows: Vec<Vec<Value>>) -> Value {
    rows.push(vec![json!({"text": "Done", "callback_data": DONE_BUTTON})]);
    json!({ "inline_keyboard": rows })
}

fn button_label(flags: &Value, data: &str) -> String {
    flags["buttons"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|b| b[1] == data)
        .and_then(|b| b[0].as_str())
        .unwrap_or(data)
        .to_string()
}

/// At most `limit` characters.
fn truncate(s: &str, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s.to_string();
    }
    let mut t: String = s.chars().take(limit - 1).collect();
    t.push('…');
    t
}

/// The `/board` commands, one per line, for its replies.
const BOARD_CHANGE: &str =
    "<b>Change</b>\n<code>/board pin on|off</code>\n<code>/board repost off|CRON</code>";

/// `/board` with words it does not read (HTML).
fn board_usage() -> String {
    format!("<b>/board: unknown setting</b>\n\n{BOARD_CHANGE}")
}

/// A chat's board settings (HTML): a headline, one setting per line (the
/// repost cron in words when it can be, in the bot's time zone), then the
/// commands. `changed` (`pin` or `repost`) marks its line.
fn board_reply(v: &board::View, tz: &str, changed: Option<&str>) -> String {
    let onoff = |b: bool| if b { "on" } else { "off" }.to_string();
    let repost = v.repost.as_deref().map_or("off".to_string(), |r| {
        let when = axe_core::owner_views::cron_words(r)
            .unwrap_or_else(|| format!("<code>{}</code>", html_escape(r)));
        format!("{when} {}", tz_words(tz))
    });
    let mut out = String::from("<b>Board in this chat</b>\n");
    for (key, label, value) in [("pin", "Pin", onoff(v.pin)), ("repost", "Repost", repost)] {
        if changed == Some(key) {
            out.push_str(&format!("<b>{label}: {value}</b> (changed)\n"));
        } else {
            out.push_str(&format!("{label}: {value}\n"));
        }
    }
    out.push('\n');
    out.push_str(BOARD_CHANGE);
    out
}

/// A time zone for a reader: `Asia/Taipei` is `Taipei time`,
/// `America/New_York` is `New York time`; `UTC` and the like stay as they are.
fn tz_words(tz: &str) -> String {
    match tz.rsplit_once('/') {
        Some((_, city)) => format!("{} time", html_escape(&city.replace('_', " "))),
        None => html_escape(tz),
    }
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// `/cmd[@bot] [arg]` when it is an owner command for this bot (`me` is its
/// username from `getMe`; a command addressed to another bot is not ours).
fn command<'a>(text: &'a str, me: Option<&str>) -> Option<(&'static str, &'a str)> {
    let rest = text.strip_prefix('/')?;
    let (head, arg) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let (cmd, to) = match head.split_once('@') {
        Some((c, to)) => (c, Some(to)),
        None => (head, None),
    };
    if to.is_some_and(|to| me.is_none_or(|me| !me.eq_ignore_ascii_case(to))) {
        return None;
    }
    OWNER_COMMANDS
        .iter()
        .map(|(c, _)| c)
        .chain(HIDDEN_COMMANDS.iter())
        .find(|c| **c == cmd)
        .map(|c| (*c, arg.trim()))
}

/// The argument of `/start <code>` (or `/start@me <code>`), trimmed.
fn start_code<'a>(text: &'a str, me: Option<&str>) -> Option<&'a str> {
    let rest = text.strip_prefix("/start")?;
    let rest = match rest.strip_prefix('@') {
        Some(r) => {
            let (to, arg) = r.split_once(char::is_whitespace).unwrap_or((r, ""));
            if me.is_none_or(|me| !me.eq_ignore_ascii_case(to)) {
                return None;
            }
            arg
        }
        None if rest.starts_with(char::is_whitespace) => rest,
        None => return None,
    };
    Some(rest.trim())
}

/// The `BotCommandScope`s of the owner's command menu: the owner's private
/// chat when it is allowlisted, and the owner in each allowlisted group.
fn command_scopes(owner: i64, chats: &[i64]) -> Vec<Value> {
    chats
        .iter()
        .filter_map(|&c| match c {
            c if c == owner => Some(json!({"type": "chat", "chat_id": c})),
            c if c < 0 => Some(json!({"type": "chat_member", "chat_id": c, "user_id": owner})),
            _ => None,
        })
        .collect()
}

/// Records a sent message (the `Message` the Bot API returned).
#[allow(clippy::too_many_arguments)]
fn record_out(
    store: &dyn Axe,
    name: &str,
    sent: &Value,
    kind: &str,
    text: &str,
    reply_to: Option<i64>,
    attachments: Value,
    flags: Value,
) -> Result<i64> {
    store.record_message(
        name,
        &NewMessage {
            direction: "out".into(),
            chat_id: sent["chat"]["id"]
                .as_i64()
                .context("sent message without chat")?,
            thread_id: sent["message_thread_id"].as_i64(),
            message_id: sent["message_id"]
                .as_i64()
                .context("sent message without message_id")?,
            reply_to,
            from_id: sent["from"]["id"].as_i64(),
            kind: kind.into(),
            text: text.into(),
            attachments,
            flags,
            ..Default::default()
        },
    )
}

impl TgBot {
    /// The outbound allowlist.
    fn allowed(&self, chat: i64) -> Result<()> {
        if !self.chats().contains(&chat) {
            return Err(Forbidden(format!(
                "chat {chat} is not in bot {}'s Telegram allowlist",
                self.name()
            ))
            .into());
        }
        Ok(())
    }

    /// An owner message (stored as `msg`) or press (`None`) was accepted in
    /// `chat`: `typing`; in a private chat [`thinking_pass`] shows the
    /// [`thinking_line`] once a run woken there is live.
    fn accepted(&self, chat: i64, thread: Option<i64>, msg: Option<i64>) {
        self.typing(chat, thread);
        if chat <= 0 {
            return;
        }
        let mut woke = self.woke.lock().unwrap_or_else(|e| e.into_inner());
        let at = Instant::now();
        woke.insert((chat, thread), Woke { at, msg });
    }

    /// The owner's last message or press
    /// in this private chat came after the bot's last message there.
    fn awaits_reply(&self, chat: i64, thread: Option<i64>) -> bool {
        if chat <= 0 {
            return false;
        }
        let woke = self.woke.lock().unwrap_or_else(|e| e.into_inner());
        let Some(w) = woke.get(&(chat, thread)).copied() else {
            return false;
        };
        self.api.last_sent(chat).is_none_or(|s| s < w.at)
    }

    /// Sends the status line `html` as a silent message (not the bot's
    /// answer: [`Api::call_unnoted`]); its Telegram id.
    fn status_send(&self, chat: i64, thread: Option<i64>, html: &str) -> Result<i64, ApiError> {
        let mut p = json!({"chat_id": chat, "text": html, "parse_mode": "HTML",
            "disable_notification": true});
        if let Some(t) = thread {
            p["message_thread_id"] = json!(t);
        }
        let m = self.api.call_unnoted("sendMessage", &p)?;
        m["message_id"].as_i64().ok_or_else(|| ApiError {
            method: "sendMessage".into(),
            code: None,
            description: "sent message without message_id".into(),
            retry_after: None,
            network: false,
        })
    }

    /// Edits the status line's message `id` to `html` (an unchanged text is
    /// not an error).
    fn status_edit(&self, chat: i64, id: i64, html: &str) -> Result<(), ApiError> {
        let p = json!({"chat_id": chat, "message_id": id, "text": html, "parse_mode": "HTML"});
        match self.api.call_unnoted("editMessageText", &p) {
            Err(e) if e.description.contains("message is not modified") => Ok(()),
            r => r.map(|_| ()),
        }
    }

    /// Deletes the status line's message `id`, best effort.
    fn status_delete(&self, chat: i64, id: i64) {
        let p = json!({"chat_id": chat, "message_id": id});
        if let Err(e) = self.api.call_unnoted("deleteMessage", &p) {
            axe_core::warn!("telegram: bot {}: status line: {e}", self.name());
        }
    }

    /// The chats (and threads) with an accepted owner message or press, and
    /// when the last one arrived.
    fn woken(&self) -> Vec<((i64, Option<i64>), Woke)> {
        let woke = self.woke.lock().unwrap_or_else(|e| e.into_inner());
        woke.iter().map(|(k, t)| (*k, *t)).collect()
    }

    /// `sendChatAction typing`, best effort.
    fn typing(&self, chat: i64, thread: Option<i64>) {
        let mut p = json!({"chat_id": chat, "action": "typing"});
        if let Some(t) = thread {
            p["message_thread_id"] = json!(t);
        }
        if let Err(e) = self.api.call("sendChatAction", &p) {
            axe_core::warn!("telegram: bot {}: {e}", self.name());
        }
    }

    /// Runs one outbound call through the chat's queue: calls are serialized
    /// per chat, spaced by [`SEND_INTERVAL`], and retried, up to
    /// [`SEND_ATTEMPTS`] calls in all, after a 429's `retry_after` or, for a
    /// transient failure ([`ApiError::transient`]), after [`SEND_RETRY`]
    /// doubling. Each retry is a `send_retry` bot event.
    fn paced<T>(
        &self,
        store: &dyn Axe,
        chat: i64,
        mut f: impl FnMut() -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let slot = Arc::clone(
            self.queues
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(chat)
                .or_insert_with(|| Arc::new(Mutex::new(Instant::now()))),
        );
        let mut next = slot.lock().unwrap_or_else(|e| e.into_inner());
        let mut attempt = 0;
        loop {
            let wait = next.saturating_duration_since(Instant::now());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
            attempt += 1;
            match f() {
                Ok(v) => {
                    *next = Instant::now() + timer(SEND_INTERVAL);
                    return Ok(v);
                }
                Err(e) if e.code == Some(429) && attempt < SEND_ATTEMPTS => {
                    let secs = e.retry_after.unwrap_or(1).clamp(1, MAX_RETRY_AFTER);
                    let wait = Duration::from_secs(secs);
                    self.send_retry(store, &e, attempt, wait);
                    *next = Instant::now() + wait;
                }
                Err(e) if e.transient() && attempt < SEND_ATTEMPTS => {
                    let wait = SEND_RETRY * (1 << (attempt - 1));
                    self.send_retry(store, &e, attempt, wait);
                    *next = Instant::now() + wait;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Records a `send_retry` bot event: call `attempt` failed with `e` and
    /// is retried after `wait`. Best effort: the send goes on regardless.
    fn send_retry(&self, store: &dyn Axe, e: &ApiError, attempt: usize, wait: Duration) {
        axe_core::warn!(
            "telegram: bot {}: {e} (attempt {attempt}/{SEND_ATTEMPTS}, retrying in {}s)",
            self.name(),
            wait.as_secs_f64()
        );
        let body = json!({
            "method": e.method,
            "attempt": attempt,
            "error": e.to_string(),
            "retry_in_ms": wait.as_millis() as u64,
        });
        if let Err(e) = store.bot_event(&self.name(), &Actor::new("telegram"), "send_retry", &body)
        {
            axe_core::warn!("telegram: bot {}: send_retry event: {e:#}", self.name());
        }
    }
}

/// The gateway as the core's outbound seam (`messaging::ChannelSink`, store
/// doc harvis/docs/decisions/axe-chat-channel.md §7.2): `axe tg` calls enter
/// the core, which delivers through this. `store` is the host the gateway
/// records its messages with; nothing here touches the database.
pub struct TgSink<'a> {
    pub gateway: &'a Gateway,
    pub store: &'a dyn Axe,
}

impl crate::messaging::ChannelSink for TgSink<'_> {
    fn tg_send(&self, bot: &str, text: &str, opts: &SendOpts) -> Result<Vec<Value>> {
        self.gateway.send(self.store, bot, text, opts)
    }

    fn tg_edit(&self, bot: &str, msg: i64, e: &crate::messaging::TgEdit) -> Result<Value> {
        self.gateway.edit(
            self.store,
            bot,
            msg,
            e.text.as_deref(),
            e.html,
            e.buttons.as_deref(),
            &e.rows,
        )
    }

    fn tg_react(&self, bot: &str, msg: i64, emoji: &str) -> Result<Value> {
        self.gateway.react(self.store, bot, msg, emoji)
    }

    fn tg_rm(&self, bot: &str, msg: i64) -> Result<Value> {
        self.gateway.delete(self.store, bot, msg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `typing` shows for 5 s: it goes out again before that, a pass of
    /// [`typing_loop`] (0.5 s) late.
    #[test]
    fn typing_never_lapses_between_refreshes() {
        assert!(TYPING_REFRESH + Duration::from_millis(500) < Duration::from_secs(5));
    }

    /// A board loop waits [`BOARD_MIN_INTERVAL`] after a quick pass, nine
    /// times a slow pass's length after a slow one, and never more than
    /// [`BOARD_MAX_PAUSE`].
    #[test]
    fn board_pause_scales_with_the_pass_and_is_bounded() {
        assert_eq!(board_pause(Duration::ZERO), BOARD_MIN_INTERVAL);
        assert_eq!(board_pause(Duration::from_millis(40)), BOARD_MIN_INTERVAL);
        assert_eq!(
            board_pause(Duration::from_millis(200)),
            Duration::from_millis(1800)
        );
        assert_eq!(board_pause(Duration::from_secs(5)), BOARD_MAX_PAUSE);
    }

    /// The `/runtimes` screens and runtime cards (store doc
    /// harvis/research/20261130-runtime-tg-ux-proposal-v2.md, sections 3, 4
    /// and A7), rendered from fixed data.
    mod runtime_screens {
        use super::*;
        use axe_core::rule::Rule;

        /// Sun 2026-11-29 12:00 UTC.
        const NOW: i64 = 1_796_040_000;
        /// Sat 2026-12-05 05:00 UTC: the week's reset.
        const RESET: i64 = 1_796_533_200;

        fn clock() -> Clock {
            Clock {
                tz: chrono_tz::UTC,
                now: NOW,
            }
        }

        fn bot(name: &str, primary: &str, backup: Option<&str>, state: &str) -> bot::Bot {
            let mut b: bot::Bot = serde_json::from_value(json!({
                "id": 1, "name": name, "agent": primary, "identity": "",
                "conduct": "", "notes": "", "nudge_after_seconds": 0,
                "state": state, "session_agent": null, "session_id": null, "resume_count": 0,
                "failures": 0, "created_at": "", "updated_at": ""}))
            .unwrap();
            b.backup = backup.map(String::from);
            b
        }

        fn rule(id: i64, m: &[&str], uses: &str) -> Rule {
            let mut matcher = axe_core::rule::Match::default();
            for p in m {
                matcher.set(p).unwrap();
            }
            Rule {
                id,
                matcher,
                uses: uses.split(' ').map(|u| u.parse().unwrap()).collect(),
                priority: 0,
                created_at: String::new(),
                owner: None,
            }
        }

        /// A runtime as the node reports it.
        fn rt(name: &str, state: &str, week: Option<f64>, running: u64) -> Value {
            let (harness, agent) = match name.starts_with("codex") {
                true => ("codex", "codex"),
                false => ("claude-code", "claude"),
            };
            json!({"name": name, "harness": harness, "agent": agent, "state": state,
                   "healthy": state == "ok", "in_use": running,
                   "never_logged_in": false,
                   "until": (state == "limited").then_some(RESET),
                   "last_failure": (state == "needs_login").then(|| json!({"class": "auth_invalid", "at": NOW - 6480})),
                   "quota": week.map(|u| json!({"window": "seven_day", "utilization": u, "resets_at": RESET}))})
        }

        fn routing(list: Vec<Value>, bots: &[bot::Bot], rules: &[Rule]) -> Routing {
            let v = json!({"managed": true, "runtimes": list, "report_age_seconds": 3,
                           "stale": false});
            Routing::build(&v, bots, rules)
        }

        /// The live install of 20261130: six bots on Claude 1, Codex 1 idle.
        fn live(claude: &str, week: f64) -> Routing {
            let bots = [
                bot("tn-cos", "claude", None, "active"),
                bot("axe-os", "claude", None, "active"),
                bot("rake-quant", "claude", None, "active"),
                bot("tt-ceo", "claude", None, "active"),
                bot("hlab-admin", "claude", None, "active"),
                bot("svc-test", "claude", None, "paused"),
            ];
            routing(
                vec![
                    rt("claude-1", claude, Some(week), 2),
                    rt("codex-1", "ok", None, 0),
                ],
                &bots,
                &[rule(1, &[], "claude-code")],
            )
        }

        fn labels(rows: &[Vec<(String, String)>]) -> Vec<Vec<&str>> {
            rows.iter()
                .map(|r| r.iter().map(|(l, _)| l.as_str()).collect())
                .collect()
        }

        fn data(rows: &[Vec<(String, String)>]) -> Vec<&str> {
            rows.iter().flatten().map(|(_, d)| d.as_str()).collect()
        }

        /// Copy never shows file paths, rule ids or harness ids.
        fn clean(text: &str) {
            for bad in [
                "claude-code",
                "claude-1",
                "codex-1",
                "claude-2",
                "rule:",
                "rule #",
                "/home",
                "~/",
                ".json",
                ".toml",
            ] {
                assert!(!text.contains(bad), "{bad:?} in:\n{text}");
            }
        }

        /// Every screen's copy is clean, and every keyboard keeps to the
        /// conventions: at most 3 buttons a row, at most 16 characters.
        fn check(screen: &Screen) -> String {
            clean(&screen.0);
            for row in &screen.1 {
                assert!(row.len() <= 3, "{row:?}");
                for (label, data) in row {
                    assert!(label.chars().count() <= 16, "{label:?}");
                    assert!(data.len() <= CALLBACK_DATA_LIMIT, "{data:?}");
                }
            }
            screen.0.clone()
        }

        #[test]
        fn runtime_labels_are_plain_text_and_buttons_still_target_ids() {
            let mut r = live("ok", 0.2);
            for label in [
                "Claude someone@example.com",
                &"名".repeat(80),
                "<team> & @example.com",
            ] {
                r.accounts[0].display_name = Some(label.into());
                let screen = runtimes_screen(&r, &clock());
                assert!(check(&screen).contains(label));
                assert_eq!(screen.1[0][0].1, format!("{ACCOUNT_BUTTON}claude-1"));
                if label.starts_with("Claude ") {
                    assert!(screen.1[0][0].0.contains("someone"));
                }
                assert!(check(&remove_screen(&r, &r.accounts[0])).contains(label));
                assert!(check(&login_screen(&r, "claude-1", "claude-code")).contains(label));
                assert!(check(&routing_screen(&r, "tn-cos", &clock())).contains(label));
                assert!(check(&bot_pick_screen(&r, "tn-cos", false, &clock())).contains(label));
            }
        }

        #[test]
        fn a1_runtimes_list() {
            let c = clock();
            let s = runtimes_screen(&live("ok", 0.2), &c);
            assert_eq!(
                check(&s),
                "Runtimes\n\
                 Claude 1   working · 20% of week · 2 running\n\
                 Codex 1    working · idle"
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Claude 1", "Codex 1"],
                    vec!["Add runtime"],
                    vec!["Routing →", "Done"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtacct:claude-1",
                    "rtacct:codex-1",
                    "rtnew",
                    "rtroute",
                    "rtdone"
                ]
            );
            // Needs login, nearly out, out: the `!` line and the marked button.
            let s = runtimes_screen(&live("needs_login", 0.2), &c);
            assert_eq!(
                check(&s),
                "Runtimes\n! Claude 1 needs a login.\n\
                 Claude 1   needs login since 10:12\n\
                 Codex 1    working · idle"
            );
            assert_eq!(labels(&s.1)[0], ["Claude 1 !", "Codex 1"]);
            assert_eq!(
                check(&runtimes_screen(&live("ok", 0.86), &c)),
                "Runtimes\n! Claude 1 is nearly out: 86% of week, resets Sun 05:00.\n\
                 Claude 1   nearly out · 86% of week · 2 running\n\
                 Codex 1    working · idle"
            );
            assert_eq!(
                check(&runtimes_screen(&live("limited", 1.0), &c)),
                "Runtimes\n! Claude 1 is out until Sun 05:00.\n\
                 Claude 1   out until Sun 05:00\n\
                 Codex 1    working · idle"
            );
            // None set up: one login per provider, no Routing.
            let none = routing(vec![], &[bot("tn-cos", "claude", None, "active")], &[]);
            let s = runtimes_screen(&none, &c);
            assert_eq!(
                check(&s),
                "Runtimes\nNo runtime yet. Set up Claude, Codex, Antigravity, OpenCode or Pi to start \
                 your bots."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Log in Claude", "Log in Codex", "Antigravity"],
                    vec!["Set up OpenCode", "Set up Pi"],
                    vec!["Done"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtadd:claude-code",
                    "rtadd:codex",
                    "rtadd:antigravity",
                    "rtadd:opencode",
                    "rtadd:pi",
                    "rtdone"
                ]
            );
            // A pilot with one runtime.
            let one = routing(
                vec![rt("claude-1", "ok", Some(0.2), 1)],
                &[bot("tn-cos", "claude", None, "active")],
                &[],
            );
            assert_eq!(
                check(&runtimes_screen(&one, &c)),
                "Runtimes\nClaude 1   working · 20% of week · 1 running\n\
                 Only one runtime: if it runs out, work waits."
            );
            // The node is not reporting.
            let mut stale = live("ok", 0.2);
            (stale.stale, stale.report_age) = (true, Some(360));
            assert!(check(&runtimes_screen(&stale, &c))
                .ends_with("\nData from 6m ago: the node is not reporting."));
            // A node that does not manage its runtimes: no buttons.
            let mut unmanaged = live("ok", 0.2);
            unmanaged.managed = false;
            assert!(runtimes_screen(&unmanaged, &c).1.is_empty());
        }

        #[test]
        fn a2_runtime_detail_and_a6_remove() {
            let c = clock();
            let r = live("ok", 0.2);
            let s = runtime_screen(&r, &r.accounts[0], &c);
            assert_eq!(
                check(&s),
                "Claude 1 · Claude\nWorking. 20% of week used, resets Sun 05:00.\nRunning now: 2"
            );
            assert_eq!(labels(&s.1), [vec!["Remove…"], vec!["Back", "Done"]]);
            assert_eq!(data(&s.1), ["rtrm:claude-1", "runtimes", "rtdone"]);
            let r = live("needs_login", 0.2);
            let s = runtime_screen(&r, &r.accounts[0], &c);
            assert_eq!(
                check(&s),
                "Claude 1 · Claude\nNeeds login since 10:12.\nRunning now: 2"
            );
            assert_eq!(
                labels(&s.1),
                [vec!["Log in"], vec!["Remove…"], vec!["Back", "Done"]]
            );
            assert_eq!(data(&s.1)[0], "rtlogin:claude-1");
            let s = remove_screen(&r, &r.accounts[0]);
            assert_eq!(
                check(&s),
                "Remove Claude 1?\n\
                 · 2 runs are going: it can go once they finish.\n\
                 · Its login is deleted from your node.\n\
                 · 6 bots use it. They will need a new primary."
            );
            assert_eq!(labels(&s.1), [vec!["Keep"], vec!["Remove Claude 1"]]);
            assert_eq!(data(&s.1), ["rtacct:claude-1", "rtrm!:claude-1"]);
            let codex = r.account("codex-1").unwrap();
            assert_eq!(
                check(&remove_screen(&r, codex)),
                "Remove Codex 1?\n· Its login is deleted from your node."
            );
            assert_eq!(
                crate::runtime_views::removed_text("Claude 1", 6),
                "Removed Claude 1. 6 bots have no primary: tell me which runtime they should use."
            );
        }

        /// A model limit offers Retry now only until its reset, also while
        /// the node's last report still says `held`.
        #[test]
        fn a_model_limit_past_its_reset_offers_no_retry() {
            let mut claude = rt("claude-1", "ok", Some(0.2), 0);
            claude["model_limits"] =
                json!([{"model": "Fable", "utilization": 1.0, "held": true, "resets_at": RESET}]);
            let r = routing(vec![claude], &[], &[]);
            let retry = |now: i64| {
                let c = Clock { now, ..clock() };
                let s = runtime_screen(&r, &r.accounts[0], &c);
                data(&s.1).contains(&"rtretry:claude-1")
            };
            assert!(retry(RESET - 1));
            assert!(!retry(RESET));
        }

        /// A harness whose CLI the node lacks (`agy` not on its PATH): its
        /// runtime shows "not installed" with why and Install, no login
        /// (task 2734); Add offers Install <tool>, which installs it first,
        /// and the install's card offers the login (task 2735).
        #[test]
        fn a_harness_not_installed_offers_install_then_login() {
            let c = Clock::new("Asia/Taipei", NOW);
            let pin = axe_core::harness::get("antigravity").unwrap().cli.min;
            let why = "agy is not installed on the node";
            let agy = json!({"name": "antigravity-1", "harness": "antigravity",
                             "agent": "antigravity", "state": "not_installed",
                             "healthy": false, "in_use": 0, "never_logged_in": true,
                             "install": why});
            let v = json!({"managed": true, "report_age_seconds": 3, "stale": false,
                           "runtimes": [rt("claude-1", "ok", None, 0), agy],
                           "not_installed": ["antigravity"]});
            let r = Routing::build(&v, &[], &[]);
            let (text, _) = runtimes_screen(&r, &c);
            assert!(
                text.contains("! Antigravity 1 is not installed on the node: tap it to install."),
                "{text}"
            );
            assert!(text.contains("Antigravity 1   not installed"), "{text}");
            let a = r.account("antigravity-1").unwrap();
            let (text, rows) = runtime_screen(&r, a, &c);
            assert!(
                text.starts_with("Antigravity 1 · Antigravity\nNot installed."),
                "{text}"
            );
            assert!(text.contains(&format!("Why: {why}.")), "{text}");
            assert!(
                text.contains(&format!("Install puts Antigravity {pin} on the node")),
                "{text}"
            );
            assert_eq!(
                labels(&rows),
                [vec!["Install"], vec!["Remove…"], vec!["Back", "Done"]]
            );
            assert_eq!(data(&rows)[0], "rtinst:antigravity-1");
            assert_eq!(
                RuntimePress::parse("rtinst:antigravity-1"),
                Some(RuntimePress::Install("antigravity-1"))
            );
            let (text, rows) = add_screen(&r);
            assert_eq!(
                text,
                format!(
                    "Add a runtime\nWhich one?\nAntigravity is not installed on the node: Install \
                     Antigravity puts agy {pin} there."
                )
            );
            assert_eq!(
                labels(&rows),
                [
                    vec!["Claude", "Codex", "OpenCode"],
                    vec!["Pi", "Install Antigravity"],
                    vec!["Cancel"]
                ]
            );
            assert!(data(&rows).contains(&"rtadd:antigravity"));
            let (text, rows) = installing_screen("antigravity");
            assert_eq!(
                text,
                format!(
                    "Installing Antigravity {pin} on the node…\nA card follows when it is done (a \
                     minute or two), with the login."
                )
            );
            assert_eq!(labels(&rows), [vec!["Back"]]);
            // No runtime yet: Install, never a login, for it.
            let v = json!({"managed": true, "report_age_seconds": 3, "stale": false,
                           "runtimes": [], "not_installed": ["antigravity"]});
            let (text, rows) = runtimes_screen(&Routing::build(&v, &[], &[]), &c);
            assert!(
                text.ends_with(&format!("Install Antigravity puts agy {pin} there.")),
                "{text}"
            );
            assert!(
                labels(&rows).concat().contains(&"Install Antigravity"),
                "{rows:?}"
            );
            // The install's cards: the login once it is in, Install again
            // after a failure.
            let ok = json!({"runtime": "antigravity-1", "harness": "antigravity",
                            "state": "needs_login", "class": "installed", "message": "1.5.22"});
            assert_eq!(
                crate::runtime_views::alert_text(&ok, &r, Some("cos"), &c),
                "Antigravity 1: Antigravity 1.5.22 is installed on the node.\nLog in to use it."
            );
            let (b, state_card) = card_buttons(&ok, &r);
            assert_eq!(
                b,
                [
                    ("Log in".to_string(), "rtlogin:antigravity-1".to_string()),
                    ("Done".to_string(), "rtdone".to_string())
                ]
            );
            assert!(!state_card);
            let failed = json!({"runtime": "antigravity-1", "harness": "antigravity",
                                "state": "needs_login", "class": "install_failed",
                                "message": "download https://x: Connection refused"});
            assert_eq!(
                crate::runtime_views::alert_text(&failed, &r, Some("cos"), &c),
                "Antigravity 1: Antigravity could not be installed on the node.\nWhy: download \
                 https://x: Connection refused\nIt stays not installed; tap Install to try again."
            );
            assert_eq!(card_buttons(&failed, &r).0[0].1, "rtinst:antigravity-1");
        }

        #[test]
        fn r2_r3_r4_bot_recovery_screens_and_callbacks() {
            // Callback parsing and retirement compatibility.
            assert_eq!(RuntimePress::parse("rtbot"), Some(RuntimePress::BotRouting));
            assert_eq!(
                RuntimePress::parse("rtbotp"),
                Some(RuntimePress::BotPickPrimary)
            );
            assert_eq!(
                RuntimePress::parse("rtbotb"),
                Some(RuntimePress::BotPickBackup)
            );
            assert_eq!(
                RuntimePress::parse("rtset:p:codex-1"),
                Some(RuntimePress::BotConfirm {
                    backup: false,
                    runtime: "codex-1"
                })
            );
            assert_eq!(
                RuntimePress::parse("rtset:b:none"),
                Some(RuntimePress::BotConfirm {
                    backup: true,
                    runtime: "none"
                })
            );
            assert_eq!(
                RuntimePress::parse("rtset!:p:codex-1"),
                Some(RuntimePress::BotApply {
                    backup: false,
                    runtime: "codex-1"
                })
            );
            assert_eq!(
                RuntimePress::parse("rtset!:b:codex-1"),
                Some(RuntimePress::BotApply {
                    backup: true,
                    runtime: "codex-1"
                })
            );
            assert_eq!(RuntimePress::parse("rtset:x:codex-1"), None);
            assert_eq!(RuntimePress::parse("rtset:p:"), None);
            assert_eq!(RuntimePress::parse("rtset!:b:"), None);
            let c = clock();
            let bots = [bot("cos", "claude-1", Some("codex-1"), "active")];
            let r = routing(
                vec![
                    rt("claude-1", "limited", Some(1.0), 0),
                    rt("codex-1", "ok", None, 0),
                    rt("codex-2", "ok", None, 0),
                ],
                &bots,
                &[],
            );
            let r2 = bot_routing_screen(&r, "cos", &c);
            let t2 = check(&r2);
            assert!(t2.contains("cos runtime"), "{t2}");
            assert!(t2.contains("Scope: changes cos only."), "{t2}");
            assert_eq!(
                labels(&r2.1),
                [
                    vec!["Change primary", "Change backup"],
                    vec!["← Routing", "Done"]
                ]
            );
            let r3p = bot_pick_screen(&r, "cos", false, &c);
            assert!(check(&r3p).contains("Change primary for cos"));
            assert_eq!(
                data(&r3p.1),
                ["rtset:p:codex-1", "rtset:p:codex-2", "rtbot", "rtdone"]
            );
            let r3b = bot_pick_screen(&r, "cos", true, &c);
            assert!(check(&r3b).contains("Change backup for cos"));
            assert_eq!(
                data(&r3b.1),
                ["rtset:b:codex-2", "rtset:b:none", "rtbot", "rtdone"]
            );
            let r4p = bot_confirm_screen(&r, "cos", false, Some("codex-1"));
            assert!(check(&r4p).contains("Confirm primary switch for cos"));
            assert_eq!(data(&r4p.1), ["rtset!:p:codex-1", "rtbot"]);
            let r4b = bot_confirm_screen(&r, "cos", true, None);
            assert!(check(&r4b).contains("Confirm clearing backup for cos"));
            assert_eq!(data(&r4b.1), ["rtset!:b:none", "rtbot"]);
            for (_, d) in
                r2.1.iter()
                    .chain(&r3p.1)
                    .chain(&r3b.1)
                    .chain(&r4p.1)
                    .chain(&r4b.1)
                    .flatten()
            {
                assert!(d.len() <= CALLBACK_DATA_LIMIT, "callback too long: {d}");
            }

            // Stale report blocks switch and shows Refresh.
            let mut stale = r.clone();
            stale.stale = true;
            stale.report_age = Some(120);
            let sr2 = bot_routing_screen(&stale, "cos", &c);
            assert_eq!(labels(&sr2.1), [vec!["Refresh"], vec!["← Routing", "Done"]]);
            let sr3 = bot_pick_screen(&stale, "cos", false, &c);
            assert_eq!(labels(&sr3.1), [vec!["Refresh"], vec!["← Back", "Done"]]);
            assert!(validate_bot_recovery_target(&stale, "cos", false, "codex-1", &c).is_err());

            // Validation rejects unhealthy, missing, already-primary, already-backup.
            assert!(validate_bot_recovery_target(&r, "cos", false, "claude-1", &c).is_err());
            assert!(validate_bot_recovery_target(&r, "cos", false, "ghost-1", &c).is_err());
            assert!(validate_bot_recovery_target(&r, "cos", true, "codex-1", &c).is_err());
            assert!(validate_bot_recovery_target(&r, "cos", false, "none", &c).is_err());
            assert_eq!(
                validate_bot_recovery_target(&r, "cos", false, "codex-1", &c).unwrap(),
                Some("codex-1")
            );
            assert_eq!(
                validate_bot_recovery_target(&r, "cos", true, "none", &c).unwrap(),
                None
            );

            // All runtimes unavailable offers ← Runtimes.
            let down = routing(
                vec![
                    rt("claude-1", "limited", Some(1.0), 0),
                    rt("codex-1", "needs_login", None, 0),
                ],
                &[bot("cos", "claude-1", None, "active")],
                &[],
            );
            let dr3 = bot_pick_screen(&down, "cos", false, &c);
            assert!(check(&dr3).contains("No ready runtime available on this node."));
            assert_eq!(labels(&dr3.1), [vec!["← Runtimes", "← Back", "Done"]]);
        }

        #[test]
        fn a3_add_and_a4_login() {
            let s = add_screen(&routing(vec![], &[], &[]));
            assert_eq!(check(&s), "Add a runtime\nWhich one?");
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Claude", "Codex", "Antigravity"],
                    vec!["OpenCode", "Pi"],
                    vec!["Cancel"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtadd:claude-code",
                    "rtadd:codex",
                    "rtadd:antigravity",
                    "rtadd:opencode",
                    "rtadd:pi",
                    "runtimes"
                ]
            );
            // Claude and Codex go straight to their login methods.
            assert_eq!(
                first_login_screen(&Routing::default(), "claude-2", "claude-code"),
                login_screen(&Routing::default(), "claude-2", "claude-code")
            );
            let s = login_screen(&Routing::default(), "claude-2", "claude-code");
            assert_eq!(
                check(&s),
                "Log in Claude 2\nPick how. A token or key goes through a sealed form that \
                 only your node can read."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["Sign in on web"],
                    vec!["Paste token", "Paste API key"],
                    vec!["Other provider…"],
                    vec!["Cancel"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtlogin:claude-2:device",
                    "rtlogin:claude-2:token",
                    "rtlogin:claude-2:api_key",
                    "rtprov:claude-2",
                    "rtx:claude-2"
                ]
            );
            let s = login_screen(&Routing::default(), "codex-2", "codex");
            assert_eq!(
                labels(&s.1),
                [vec!["Device code", "Paste API key"], vec!["Cancel"]]
            );
        }

        #[test]
        fn r1_routing_view_and_recovery_entry() {
            let c = clock();
            let s = routing_screen(&live("ok", 0.2), "tn-cos", &c);
            assert_eq!(
                check(&s),
                "Routing\nBots\n\
                 tn-cos       Claude 1 · no backup  (this chat)\n\
                 axe-os       Claude 1 · no backup\n\
                 rake-quant   Claude 1 · no backup\n\
                 tt-ceo       Claude 1 · no backup\n\
                 hlab-admin   Claude 1 · no backup\n\
                 svc-test     Claude 1 · no backup (paused)\n\
                 \n\
                 Tasks\n\
                 All tasks   Claude · then waits\n\
                 \n\
                 ! If Claude 1 runs out, everything waits.\n\
                 \x20 Codex 1 is idle.\n\
                 \n\
                 Tap Change tn-cos… to switch this bot's runtime here (works even when blocked). \
                 Task routing and other bots are unchanged."
            );
            // Current-bot recovery entry plus Back and Done.
            assert_eq!(
                s.1,
                vec![
                    vec![button("Change tn-cos…", "rtbot")],
                    vec![button("← Runtimes", "runtimes"), button("Done", "rtdone")]
                ]
            );
            // Backups, a bot's model, a label route and other rules.
            let bots = [
                bot("tn-cos", "claude", Some("codex-1"), "active"),
                bot("rake-quant", "codex-1", Some("claude-1"), "active"),
                bot("tt-ceo", "claude", None, "active"),
            ];
            let rules = [
                rule(1, &[], "claude-code codex"),
                rule(2, &["label=tiktape"], "claude-code:opus:high"),
                rule(3, &["bot=rake-quant"], "codex:gpt-5:high"),
                rule(4, &["repo=axe"], "codex"),
                rule(5, &["workload=feature"], "codex"),
            ];
            let set = |state: &str| {
                routing(
                    vec![
                        rt("claude-1", state, Some(0.86), 1),
                        rt("codex-1", "ok", None, 0),
                    ],
                    &bots,
                    &rules,
                )
            };
            assert_eq!(
                check(&routing_screen(&set("ok"), "tn-cos", &c)),
                "Routing\n\
                 ! Claude 1 is nearly out (86% of week).\n\
                 \x20 If it runs out: tn-cos moves to Codex 1; tt-ceo and some tasks wait.\n\
                 Bots\n\
                 tn-cos       Claude 1 → Codex 1  (this chat)\n\
                 rake-quant   Codex 1 → Claude 1 · gpt-5 high\n\
                 tt-ceo       Claude 1 · no backup\n\
                 \n\
                 Tasks\n\
                 All tasks   Claude → Codex\n\
                 tiktape     Claude · opus high · then waits\n\
                 + 2 more rules (by repo or workload): axe rule list\n\
                 \n\
                 Tap Change tn-cos… to switch this bot's runtime here (works even when blocked). \
                 Task routing and other bots are unchanged."
            );
            // Failover active: who is on a backup and who waits.
            let text = check(&routing_screen(&set("limited"), "tn-cos", &c));
            for line in [
                "! Claude 1 is out until Sun 05:00.",
                "tn-cos       on Codex 1 (backup) · Claude 1 out  (this chat)",
                "tt-ceo       waiting · Claude 1 out, no backup",
                "All tasks   on Codex (2nd) · Claude out",
                "tiktape     waiting · Claude only",
                "! If Codex 1 runs out: tn-cos, rake-quant and all tasks wait.",
            ] {
                assert!(text.contains(line), "{line:?} in:\n{text}");
            }
            // A pilot with one runtime.
            let one = routing(
                vec![rt("claude-1", "ok", Some(0.2), 1)],
                &[bot("tn-cos", "claude", None, "active")],
                &[],
            );
            assert_eq!(
                check(&routing_screen(&one, "tn-cos", &c)),
                "Routing\nEverything runs on Claude 1.\nBots: tn-cos\nTasks: all\n\
                 No backup possible: add a second runtime."
            );
            // The node is not reporting: no live column.
            let mut stale = set("limited");
            (stale.stale, stale.report_age) = (true, Some(360));
            let text = check(&routing_screen(&stale, "tn-cos", &c));
            assert!(!text.contains("waiting") && !text.contains("! "), "{text}");
            assert!(
                text.ends_with("\nData from 6m ago: live state unknown."),
                "{text}"
            );
        }

        fn card(r: &Routing, runtime: &str, class: &str, state: &str, message: &str) -> Screen {
            let a = json!({"runtime": runtime, "harness": if runtime.starts_with("codex") {"codex"} else {"claude-code"},
                "state": state, "class": class, "message": message, "until": RESET,
                "quota": {"window": "seven_day", "utilization": 0.9, "resets_at": RESET}});
            let text = crate::runtime_views::alert_text(&a, r, Some("tn-cos"), &clock());
            (text, vec![card_buttons(&a, r).0])
        }

        #[test]
        fn a7_runtime_cards() {
            let bots = [
                bot("tn-cos", "claude", Some("codex-1"), "active"),
                bot("axe-os", "claude", None, "active"),
                bot("tt-ceo", "claude", None, "active"),
            ];
            let r = |state: &str| {
                routing(
                    vec![
                        rt("claude-1", state, Some(0.9), 0),
                        rt("codex-1", "ok", None, 0),
                    ],
                    &bots,
                    &[rule(1, &[], "claude-code")],
                )
            };
            let s = card(
                &r("needs_login"),
                "claude-1",
                "auth_invalid",
                "needs_login",
                "401",
            );
            assert_eq!(
                check(&s),
                "Claude 1 needs a new login.\n\
                 Meanwhile: tn-cos moved to Codex 1; axe-os and tt-ceo wait (no backup); tasks wait."
            );
            assert_eq!(labels(&s.1), [vec!["Log in", "Runtimes"]]);
            assert_eq!(data(&s.1), ["rtlogin:claude-1", "runtimes"]);
            // Nearly out (owner msg #6148): the card, nothing moves.
            let s = card(&r("ok"), "claude-1", "nearly_out", "ok", "");
            assert_eq!(
                check(&s),
                "Claude 1 is nearly out: 90% of week, resets Sun 05:00.\nNothing moves yet."
            );
            assert_eq!(labels(&s.1), [vec!["Runtimes"]]);
            // Out: Routing, since something waits.
            let s = card(&r("limited"), "claude-1", "quota_exhausted", "limited", "");
            assert_eq!(
                check(&s),
                "Claude 1 is out until Sun 05:00.\n\
                 Meanwhile: tn-cos moved to Codex 1; axe-os and tt-ceo wait (no backup); tasks wait."
            );
            assert_eq!(labels(&s.1), [vec!["Routing →", "Retry now", "Runtimes"]]);
            // Out with nothing waiting (tn-cos only backs up to it): no Routing.
            let s = card(&r("ok"), "codex-1", "quota_exhausted", "limited", "");
            assert_eq!(
                s.0,
                "Codex 1 is out until Sun 05:00.\nMeanwhile: nothing waits."
            );
            assert_eq!(labels(&s.1), [vec!["Retry now", "Runtimes"]]);
            let none = routing(
                vec![
                    rt("claude-1", "ok", None, 0),
                    rt("codex-1", "limited", None, 0),
                ],
                &bots[1..],
                &[],
            );
            let s = card(&none, "codex-1", "quota_exhausted", "limited", "");
            assert_eq!(
                s.0,
                "Codex 1 is out until Sun 05:00.\nMeanwhile: nothing waits."
            );
            assert_eq!(labels(&s.1), [vec!["Retry now", "Runtimes"]]);
            // Closed: edited to the outcome.
            assert_eq!(
                crate::runtime_views::closed_text("Claude 1", None, "ok"),
                "Claude 1 works again."
            );
        }

        #[test]
        fn a5_login_result_cards() {
            let r = routing(
                vec![
                    rt("claude-1", "ok", Some(0.2), 1),
                    rt("claude-2", "ok", None, 0),
                ],
                &[bot("tn-cos", "claude-1", None, "active")],
                &[rule(1, &[], "codex")],
            );
            let s = card(&r, "claude-2", "login_ok", "ok", "");
            assert_eq!(
                check(&s),
                "Claude 2 is ready for all bots and tasks.\nNot used yet. Tap Routing → to assign it to tn-cos, \
                 or ask your bot for task routing."
            );
            assert_eq!(labels(&s.1), [vec!["Routing →", "Done"]]);
            // Picked up at once: tasks run on Claude.
            let used = routing(
                vec![
                    rt("claude-1", "ok", Some(0.2), 1),
                    rt("claude-2", "ok", None, 0),
                ],
                &[bot("tn-cos", "claude-1", None, "active")],
                &[],
            );
            assert_eq!(
                card(&used, "claude-2", "login_ok", "ok", "").0,
                "Claude 2 is ready for all bots and tasks. It shares the Claude work."
            );
            let s = card(&r, "claude-2", "login_failed", "removed", "invalid token");
            assert_eq!(
                check(&s),
                "Claude 2: the login didn't work.\nThe check said: invalid token\nNothing was added."
            );
            assert_eq!(labels(&s.1), [vec!["Try again", "Done"]]);
            assert_eq!(data(&s.1), ["rtadd:claude-code", "rtdone"]);
            let s = card(
                &r,
                "claude-2",
                "login_failed",
                "needs_login",
                "invalid token",
            );
            assert!(
                s.0.ends_with("It still needs a login (rechecked every 5 minutes)."),
                "{}",
                s.0
            );
            assert_eq!(data(&s.1), ["rtlogin:claude-2", "rtdone"]);
            let s = card(&r, "claude-2", "add_removed", "removed", "");
            assert_eq!(
                check(&s),
                "Claude 2 was not added: no login was finished in time.\nNothing was added; \
                 add it again from Runtimes."
            );
        }

        /// Pi sets up exactly as OpenCode does, the tool's name swapped: no
        /// Pi-only screen.
        #[test]
        fn pi_sets_up_like_opencode() {
            let s = first_login_screen(&Routing::default(), "pi-1", "pi");
            assert_eq!(
                check(&s),
                "Set up Pi 1\nPi runs models from many providers. Pick the first; \
                 you can add more later. You pay the provider per use."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["DeepSeek", "OpenRouter", "OpenAI"],
                    vec!["Anthropic", "Google Gemini"],
                    vec!["Other…"],
                    vec!["Cancel"]
                ]
            );
            assert_eq!(
                data(&s.1),
                [
                    "rtkey:pi-1:deepseek",
                    "rtkey:pi-1:openrouter",
                    "rtkey:pi-1:openai",
                    "rtkey:pi-1:anthropic",
                    "rtkey:pi-1:google",
                    "rtkey:pi-1:other",
                    "rtx:pi-1"
                ]
            );
            let s = key_screen(&Routing::default(), "pi-1", "pi", "openrouter");
            assert!(check(&s).starts_with("Pi 1 · OpenRouter\n"), "{}", s.0);
            assert_eq!(data(&s.1), ["rtlogin:pi-1:api_key:openrouter", "rtx:pi-1"]);
        }

        /// Antigravity logs in with the owner's Google account only (owner
        /// msg #6704): one sign-in button, no key, no other provider.
        #[test]
        fn antigravity_signs_in_with_google() {
            let s = first_login_screen(&Routing::default(), "antigravity-1", "antigravity");
            assert_eq!(
                check(&s),
                "Log in Antigravity 1\nPick how. A token or key goes through a sealed form \
                 that only your node can read."
            );
            assert_eq!(labels(&s.1), [vec!["Google sign-in"], vec!["Cancel"]]);
            assert_eq!(
                data(&s.1),
                ["rtlogin:antigravity-1:device", "rtx:antigravity-1"]
            );
        }

        /// Claude on another provider (store doc
        /// harvis/research/20261201-claude-code-providers.md, C1): `Other
        /// provider…` lists the rows with an Anthropic-Messages endpoint,
        /// each through O1's key screen and sealed form; Back returns to the
        /// login methods, and a held provider is still offered (its key
        /// replaces the one login).
        #[test]
        fn claude_other_provider_step_reuses_provider_screens() {
            for held in [vec![], vec!["deepseek".to_string()]] {
                let s =
                    provider_screen(&Routing::default(), "claude-2", "claude-code", &held, true);
                assert_eq!(
                    check(&s),
                    "Log in Claude 2 with another provider\nClaude runs on that provider's \
                     models instead of its own. Pick one; its key replaces this runtime's login. \
                     You pay the provider per use."
                );
                // Only rows with an Anthropic-Messages endpoint, and
                // `Other…` on an Anthropic-compatible URL.
                assert_eq!(
                    labels(&s.1),
                    [vec!["DeepSeek", "OpenRouter"], vec!["Other…"], vec!["Back"]]
                );
                assert_eq!(
                    data(&s.1),
                    [
                        "rtkey:claude-2:deepseek",
                        "rtkey:claude-2:openrouter",
                        "rtkey:claude-2:other",
                        "rtlogin:claude-2"
                    ]
                );
            }
            assert_eq!(
                RuntimePress::parse("rtlogin:claude-2"),
                Some(RuntimePress::Menu("claude-2"))
            );
            assert_eq!(
                RuntimePress::parse("rtprov:claude-2"),
                Some(RuntimePress::Providers("claude-2"))
            );
            let s = key_screen(&Routing::default(), "claude-2", "claude-code", "openrouter");
            assert_eq!(
                check(&s),
                "Claude 2 · OpenRouter\nPaste a OpenRouter API key. It goes through a sealed \
                 form that only your node can read. Get one at openrouter.ai/keys."
            );
            assert_eq!(
                data(&s.1),
                ["rtlogin:claude-2:api_key:openrouter", "rtx:claude-2"]
            );
            assert_eq!(
                RuntimePress::parse("rtlogin:claude-2:api_key:openrouter"),
                Some(RuntimePress::Login(
                    "claude-2",
                    "api_key",
                    Some("openrouter")
                ))
            );
            // Other…: a base URL and a key in one sealed form.
            let s = key_screen(&Routing::default(), "claude-2", "claude-code", "other");
            assert_eq!(
                check(&s),
                "Claude 2 · Other provider\nAny server with an Anthropic-compatible API \
                 (Messages) that lists its models. Give its base URL (https://…, or \
                 http://localhost for one on your node) and an API key in a sealed form that \
                 only your node can read."
            );
            assert_eq!(labels(&s.1), [vec!["Paste URL + key", "Cancel"]]);
            assert_eq!(
                data(&s.1),
                ["rtlogin:claude-2:api_key:other", "rtx:claude-2"]
            );
            // Codex takes no provider row: no Other provider….
            assert!(
                !labels(&login_screen(&Routing::default(), "codex-2", "codex").1)
                    .concat()
                    .contains(&"Other provider…")
            );
        }

        /// OpenCode (store doc harvis/research/20261201-open-harness-runtimes.md,
        /// section 4.1): Add asks for the first provider (O-a), its screen
        /// for the key (O-b) through a sealed form, and the card is about
        /// that provider; a working runtime adds more with Add provider.
        #[test]
        fn opencode_provider_step_key_form_and_add_provider() {
            let c = clock();
            let s = first_login_screen(&Routing::default(), "opencode-1", "opencode");
            assert_eq!(
                check(&s),
                "Set up OpenCode 1\nOpenCode runs models from many providers. Pick the first; \
                 you can add more later. You pay the provider per use."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["DeepSeek", "OpenRouter", "OpenAI"],
                    vec!["Anthropic", "Google Gemini"],
                    vec!["Other…"],
                    vec!["Cancel"]
                ]
            );
            assert_eq!(data(&s.1)[0], "rtkey:opencode-1:deepseek");
            assert_eq!(data(&s.1)[5], "rtkey:opencode-1:other");
            let s = key_screen(&Routing::default(), "opencode-1", "opencode", "other");
            assert!(
                check(&s).contains("Any server with an OpenAI-compatible API that lists"),
                "{}",
                s.0
            );
            let s = key_screen(&Routing::default(), "opencode-1", "opencode", "deepseek");
            assert_eq!(
                check(&s),
                "OpenCode 1 · DeepSeek\nPaste a DeepSeek API key. It goes through a sealed form \
                 that only your node can read. Get one at platform.deepseek.com."
            );
            assert_eq!(labels(&s.1), [vec!["Paste API key", "Cancel"]]);
            assert_eq!(
                data(&s.1),
                ["rtlogin:opencode-1:api_key:deepseek", "rtx:opencode-1"]
            );
            for (d, want) in [
                (
                    "rtlogin:opencode-1:api_key:deepseek",
                    RuntimePress::Login("opencode-1", "api_key", Some("deepseek")),
                ),
                (
                    "rtlogin:claude-2:token",
                    RuntimePress::Login("claude-2", "token", None),
                ),
                ("rtprov:opencode-1", RuntimePress::Providers("opencode-1")),
                (
                    "rtkey:opencode-1:openrouter",
                    RuntimePress::Key("opencode-1", "openrouter"),
                ),
                ("rtadd:opencode", RuntimePress::Add("opencode")),
            ] {
                assert_eq!(RuntimePress::parse(d), Some(want), "{d}");
            }
            assert_eq!(RuntimePress::parse("rtkey:opencode-1"), None);

            // A working OpenCode runtime with DeepSeek: Add provider offers
            // the providers it does not hold, and goes back to it.
            let mut oc = rt("opencode-1", "ok", None, 1);
            oc["harness"] = json!("opencode");
            oc["agent"] = json!("opencode");
            oc["meter"] = json!("spend");
            oc["spend_7d"] = json!(1.84);
            oc["providers"] = json!([{"id": "deepseek", "state": "ok"}]);
            let r = routing(
                vec![rt("claude-1", "ok", Some(0.2), 0), oc.clone()],
                &[bot("tn-cos", "claude-1", None, "active")],
                &[],
            );
            let s = runtime_screen(&r, r.account("opencode-1").unwrap(), &c);
            assert_eq!(
                check(&s),
                "OpenCode 1 · OpenCode\nWorking. $1.84 spent this week.\nDeepSeek   working\n\
                 Running now: 1"
            );
            assert_eq!(
                labels(&s.1),
                [vec!["Add provider"], vec!["Remove…"], vec!["Back", "Done"]]
            );
            assert_eq!(data(&s.1)[0], "rtprov:opencode-1");
            let s = provider_screen(
                &Routing::default(),
                "opencode-1",
                "opencode",
                &["deepseek".into()],
                false,
            );
            assert_eq!(
                check(&s),
                "Add a provider to OpenCode 1\nPick one. You pay the provider per use."
            );
            assert_eq!(
                labels(&s.1),
                [
                    vec!["OpenRouter", "OpenAI", "Anthropic"],
                    vec!["Google Gemini"],
                    vec!["Other…"],
                    vec!["Back"]
                ]
            );
            assert_eq!(data(&s.1)[0], "rtkey:opencode-1:openrouter");
            assert_eq!(data(&s.1).last(), Some(&"rtacct:opencode-1"));
            // Holding every provider: no Add provider.
            let mut all = oc.clone();
            all["providers"] = json!(crate::provider::PROVIDERS
                .iter()
                .map(|p| json!({"id": p.id, "state": "ok"}))
                .collect::<Vec<_>>());
            let r2 = routing(vec![all], &[], &[]);
            let s = runtime_screen(&r2, r2.account("opencode-1").unwrap(), &c);
            assert_eq!(labels(&s.1), [vec!["Remove…"], vec!["Back", "Done"]]);

            // The cards: ready with the provider, or its key didn't work.
            let a = |class: &str, state: &str, message: &str| {
                json!({"runtime": "opencode-1", "harness": "opencode", "state": state,
                       "class": class, "message": message, "until": null,
                       "provider": "deepseek"})
            };
            let ok = a("login_ok", "ok", "");
            assert_eq!(
                crate::runtime_views::alert_text(&ok, &r, Some("tn-cos"), &c),
                "OpenCode 1 is ready with DeepSeek (deepseek-flash). For another model, tell me \
                 which (e.g. \"run research tasks on OpenCode 1 with model X\").\nNot used yet. \
                 To use it, tell me (e.g. \"run research tasks on OpenCode 1\"); Routing shows \
                 the result."
            );
            // A ready card has no model buttons: rules choose models.
            assert_eq!(
                card_buttons(&ok, &r).0,
                [button("Routing →", "rtroute"), button("Done", "rtdone")]
            );
            // `Other…` has no default model: a rule names it.
            let mut other = ok.clone();
            other["provider"] = json!("other");
            assert_eq!(
                crate::runtime_views::alert_text(&other, &r, Some("tn-cos"), &c)
                    .lines()
                    .next(),
                Some(
                    "OpenCode 1 is ready with Other. It has no default model: tell me which \
                     model to run on it (e.g. \"run research tasks on OpenCode 1 with model X\")."
                )
            );
            let msg = "DeepSeek: wrong API key (HTTP 401) {\"error\":\"invalid key\"}";
            let failed = a("login_failed", "removed", msg);
            assert_eq!(
                crate::runtime_views::alert_text(&failed, &r, Some("tn-cos"), &c),
                format!(
                    "OpenCode 1: the DeepSeek key didn't work.\nThe check said: {msg}\n\
                     Nothing was added."
                )
            );
            assert_eq!(
                card_buttons(&failed, &r).0,
                [
                    button("Try again", "rtadd:opencode"),
                    button("Done", "rtdone")
                ]
            );
            // Add provider on a working runtime: try that provider again.
            let again = a("login_failed", "ok", msg);
            assert!(crate::runtime_views::alert_text(&again, &r, None, &c)
                .ends_with("Nothing was added."));
            assert_eq!(
                card_buttons(&again, &r).0,
                [
                    button("Try again", "rtkey:opencode-1:deepseek"),
                    button("Done", "rtdone")
                ]
            );
        }

        /// One meter slot per line (store doc
        /// harvis/research/20261201-open-harness-runtimes.md, section 4.2):
        /// a Claude subscription shows its week as before, a key runtime
        /// its spend, Codex nothing; out of credit (402) is a state with a
        /// Check button and no end time.
        #[test]
        fn meters_and_out_of_credit() {
            let c = clock();
            let mut key = rt("claude-2", "ok", Some(0.5), 1);
            key["meter"] = json!("spend");
            key["spend_7d"] = json!(1.837);
            let mut broke = rt("claude-3", "limited", None, 0);
            broke["meter"] = json!("spend");
            broke["until"] = Value::Null;
            broke["out_of_credit"] = json!(true);
            broke["spend_7d"] = json!(12.0);
            let r = routing(
                vec![
                    rt("claude-1", "ok", Some(0.2), 2),
                    key,
                    rt("codex-1", "ok", None, 0),
                    broke,
                ],
                &[bot("tn-cos", "claude-3", None, "active")],
                &[],
            );
            let s = runtimes_screen(&r, &c);
            assert_eq!(
                check(&s),
                "Runtimes\n! Claude 3 is out of credit.\n\
                 Claude 1   working · 20% of week · 2 running\n\
                 Claude 2   working · $1.84 this week · 1 running\n\
                 Codex 1    working · idle\n\
                 Claude 3   out of credit"
            );
            assert_eq!(labels(&s.1)[0], ["Claude 1", "Claude 2", "Codex 1"]);
            assert_eq!(labels(&s.1)[1], ["Claude 3 !"]);
            // A2: the spend, and Check while out of credit.
            let s = runtime_screen(&r, r.account("claude-3").unwrap(), &c);
            assert_eq!(
                check(&s),
                "Claude 3 · Claude\n\
                 Out of credit. $12.00 spent this week. Top up, then tap Check.\n\
                 Running now: 0"
            );
            assert_eq!(
                labels(&s.1),
                [vec!["Check"], vec!["Remove…"], vec!["Back", "Done"]]
            );
            assert_eq!(data(&s.1)[0], "rtcheck:claude-3");
            let s = runtime_screen(&r, r.account("claude-2").unwrap(), &c);
            assert_eq!(
                check(&s),
                "Claude 2 · Claude\nWorking. $1.84 spent this week.\nRunning now: 1"
            );
            assert_eq!(labels(&s.1), [vec!["Remove…"], vec!["Back", "Done"]]);
            // The subscription's detail is unchanged.
            assert_eq!(
                check(&runtime_screen(&r, r.account("claude-1").unwrap(), &c))
                    .lines()
                    .nth(1),
                Some("Working. 20% of week used, resets Sun 05:00.")
            );
            // The card: sent on the first 402, Check and Runtimes, a state
            // card (it closes when the runtime works again).
            let a = json!({"runtime": "claude-3", "harness": "claude-code", "state": "limited",
                "class": "out_of_credit", "message": "Insufficient Balance", "until": null});
            let text = crate::runtime_views::alert_text(&a, &r, Some("tn-cos"), &c);
            assert_eq!(
                text,
                "Claude 3 is out of credit. Top up, then tap Check.\n\
                 Meanwhile: tn-cos waits (no backup)."
            );
            let (buttons, state_card) = card_buttons(&a, &r);
            assert!(state_card);
            assert_eq!(
                buttons,
                [
                    button("Check", "rtcheck:claude-3"),
                    button("Runtimes", "runtimes")
                ]
            );
            // One provider's login on a runtime that holds several.
            let mut p = a.clone();
            p["provider"] = json!("deepseek");
            assert_eq!(
                crate::runtime_views::alert_text(&p, &r, Some("tn-cos"), &c),
                "Claude 3: DeepSeek is out of credit. Top up, then tap Check."
            );
            // A check that fails says so; one that passes sends nothing new
            // (the card closes: "Claude 3 works again.").
            let f = json!({"runtime": "claude-3", "harness": "claude-code", "state": "limited",
                "class": "credit_failed", "message": "401 invalid key"});
            assert_eq!(
                crate::runtime_views::alert_text(&f, &r, Some("tn-cos"), &c),
                "Claude 3 is still out of credit: the check didn't pass.\n\
                 The check said: 401 invalid key"
            );
            assert_eq!(
                card_buttons(&f, &r),
                (vec![button("Done", "rtdone")], false)
            );
            let ok = json!({"runtime": "claude-3", "harness": "claude-code", "state": "ok",
                "class": "credit_ok", "message": ""});
            assert_eq!(card_buttons(&ok, &r), (vec![], false));
            assert_eq!(
                RuntimePress::parse("rtcheck:claude-3"),
                Some(RuntimePress::Check("claude-3"))
            );
            assert_eq!(
                RuntimePress::parse("rtretry:codex-1"),
                Some(RuntimePress::Retry("codex-1"))
            );
        }

        #[test]
        fn presses_parse_and_routing_has_no_edit_buttons() {
            use RuntimePress as P;
            assert_eq!(P::parse("runtimes"), Some(P::List));
            assert_eq!(P::parse("rtacct:claude-1"), Some(P::Account("claude-1")));
            assert_eq!(P::parse("rtnew"), Some(P::New));
            assert_eq!(P::parse("rtadd:codex"), Some(P::Add("codex")));
            assert_eq!(P::parse("rtadd:nope"), None);
            assert_eq!(P::parse("rtlogin:claude-1"), Some(P::Menu("claude-1")));
            assert_eq!(
                P::parse("rtlogin:claude-1:token"),
                Some(P::Login("claude-1", "token", None))
            );
            assert_eq!(P::parse("rtx:claude-2"), Some(P::CancelLogin("claude-2")));
            assert_eq!(P::parse("rtrm:claude-1"), Some(P::Remove("claude-1")));
            assert_eq!(P::parse("rtrm!:claude-1"), Some(P::Confirm("claude-1")));
            assert_eq!(P::parse("rtroute"), Some(P::Routing));
            assert_eq!(P::parse("rtdone"), Some(P::Done));
        }
    }

    fn view(pin: bool, repost: Option<&str>) -> board::View {
        board::View {
            id: 1,
            channel: "telegram".into(),
            chat_id: 1,
            thread_id: 0,
            pin,
            repost: repost.map(String::from),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn board_reply_puts_one_setting_per_line_in_words() {
        assert_eq!(
            board_reply(&view(true, Some("0 10 * * 1-5")), "Asia/Taipei", None),
            "<b>Board in this chat</b>\n\
             Pin: on\n\
             Repost: weekdays 10:00 Taipei time\n\
             \n\
             <b>Change</b>\n\
             <code>/board pin on|off</code>\n\
             <code>/board repost off|CRON</code>"
        );
        let off = board_reply(&view(false, None), "Asia/Taipei", Some("pin"));
        assert!(off.contains("<b>Pin: off</b> (changed)\nRepost: off\n"));
        // A cron with no words stays raw, escaped.
        let raw = board_reply(
            &view(true, Some("5 4 1-7 * 1")),
            "America/New_York",
            Some("repost"),
        );
        assert!(
            raw.contains("<b>Repost: <code>5 4 1-7 * 1</code> New York time</b> (changed)"),
            "{raw}"
        );
        assert_eq!(tz_words("UTC"), "UTC");
    }
}
