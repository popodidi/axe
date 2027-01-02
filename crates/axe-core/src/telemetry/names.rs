//! Every name an event can hold. A [`Name`] is made only here, from one of
//! these fixed lists, so text from a user, a file or an error message can
//! never become one: a name that is not listed is `other`.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// A name from a fixed list. Its text is private: outside this module there
/// is no way to make one from a string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Name(&'static str);

impl Name {
    pub fn text(self) -> &'static str {
        self.0
    }
}

/// What an unlisted name is recorded as.
pub const OTHER: Name = Name("other");
/// No name applies.
pub const NONE: Name = Name("none");

/// A fixed list of names looked up by text.
pub struct List {
    pub items: &'static [&'static str],
    index: OnceLock<HashMap<&'static str, Name>>,
}

impl List {
    const fn new(items: &'static [&'static str]) -> List {
        List {
            items,
            index: OnceLock::new(),
        }
    }

    /// The listed name equal to `text`, else [`OTHER`].
    pub fn get(&self, text: &str) -> Name {
        self.index
            .get_or_init(|| self.items.iter().map(|i| (*i, Name(i))).collect())
            .get(text)
            .copied()
            .unwrap_or(OTHER)
    }
}

/// An enum whose variants are the whole list.
macro_rules! names {
    ($(#[$doc:meta])* $name:ident { $($variant:ident = $text:literal,)+ }) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name { $($variant,)+ }

        impl $name {
            pub const ALL: &'static [&'static str] = &[$($text,)+];
            pub fn name(self) -> Name {
                match self { $($name::$variant => Name($text),)+ }
            }
        }
    };
}

names! {
    /// An HTTP method.
    Method {
        Get = "GET", Post = "POST", Put = "PUT", Patch = "PATCH", Delete = "DELETE",
        Head = "HEAD", Options = "OPTIONS", Other = "other",
    }
}

impl Method {
    pub fn of(method: &str) -> Method {
        match method {
            "GET" => Method::Get,
            "POST" => Method::Post,
            "PUT" => Method::Put,
            "PATCH" => Method::Patch,
            "DELETE" => Method::Delete,
            "HEAD" => Method::Head,
            "OPTIONS" => Method::Options,
            _ => Method::Other,
        }
    }
}

names! {
    /// How a call or a process ended.
    Outcome {
        Ok = "ok",
        // The other side said no: a 4xx.
        Refused = "refused",
        // It broke: a 5xx, a pass that logged a warning, a non-zero exit.
        Failed = "failed",
        // No answer from the server.
        Unreachable = "unreachable",
        // Ended by a signal.
        Killed = "killed",
        // Could not be started.
        NotStarted = "not_started",
        // Its end was not seen.
        Unknown = "unknown",
    }
}

impl Outcome {
    pub fn of_status(status: u16) -> Outcome {
        match status {
            500.. => Outcome::Failed,
            400.. => Outcome::Refused,
            _ => Outcome::Ok,
        }
    }

    /// Whether it is recorded one by one.
    pub fn is_error(self) -> bool {
        !matches!(self, Outcome::Ok | Outcome::Refused | Outcome::Unknown)
    }
}

names! {
    /// Who called an operation: the kind of credential, never which one.
    CallerKind {
        Owner = "owner", Bot = "bot", Run = "run", Node = "node", Ops = "ops", Other = "other",
    }
}

names! {
    /// A database connection: the one writer, or a read-only one.
    DbConn { Write = "write", Read = "read", }
}

names! {
    /// A long-lived connection.
    StreamKind {
        Changes = "changes",
        RemoteControl = "remote_control",
        Chat = "chat",
        // The server's end of a node's connection, and the node's own end.
        NodeLink = "node_link",
        ServerLink = "server_link",
        Tunnel = "tunnel",
    }
}

names! {
    /// A background job.
    Job {
        Scheduler = "scheduler",
        Housekeeping = "housekeeping",
        Forms = "forms",
        DocMaintain = "doc_maintain",
        NodeWatch = "node_watch",
        SearchBackfill = "search_backfill",
        TelegramPoll = "telegram_poll",
        TelegramBoard = "telegram_board",
        TelegramTyping = "telegram_typing",
        TelegramRetro = "telegram_retro",
        TelegramNotify = "telegram_notify",
        NodeHousekeeping = "node_housekeeping",
    }
}

names! {
    /// What a child process is, never its command line.
    Program {
        TaskRun = "task_run",
        BotRun = "bot_run",
        PreCheck = "pre_check",
        Service = "service",
        ScheduledService = "scheduled_service",
        Git = "git",
        Harness = "harness",
        Speech = "speech",
        Axe = "axe",
        Tool = "tool",
        Shell = "shell",
    }
}

names! {
    /// What stopped axe from working.
    Problem {
        Database = "database",
        DiskFull = "disk_full",
        ServerUnreachable = "server_unreachable",
        NoAgentRun = "no_agent_run",
        StartFailed = "start_failed",
        UpgradeFailed = "upgrade_failed",
    }
}

names! {
    /// What an agent run was started for.
    Trigger {
        // A person's message or button press.
        Chat = "chat",
        Schedule = "schedule",
        // Anything else that wakes a bot: a watched task, a timer, another bot.
        Wake = "wake",
        Task = "task",
    }
}

names! {
    /// Whether an agent run began a session or went on with one.
    SessionKind { Fresh = "fresh", Resumed = "resumed", }
}

names! {
    /// What a server has, for the daily count of it.
    Item { Bot = "bot", Routine = "routine", Service = "service", Node = "node", Task = "task", }
}

names! {
    /// How many there are, as a range. 0 is a number that was read.
    Amount {
        Zero = "0", One = "1", Two = "2", UpTo5 = "3_to_5", UpTo10 = "6_to_10",
        UpTo20 = "11_to_20", UpTo50 = "21_to_50", UpTo100 = "51_to_100",
        UpTo200 = "101_to_200", UpTo500 = "201_to_500", UpTo1000 = "501_to_1000",
        UpTo5000 = "1001_to_5000", Over5000 = "over_5000",
    }
}

impl Amount {
    pub fn of(n: usize) -> Amount {
        match n {
            0 => Amount::Zero,
            1 => Amount::One,
            2 => Amount::Two,
            3..=5 => Amount::UpTo5,
            6..=10 => Amount::UpTo10,
            11..=20 => Amount::UpTo20,
            21..=50 => Amount::UpTo50,
            51..=100 => Amount::UpTo100,
            101..=200 => Amount::UpTo200,
            201..=500 => Amount::UpTo500,
            501..=1000 => Amount::UpTo1000,
            1001..=5000 => Amount::UpTo5000,
            _ => Amount::Over5000,
        }
    }
}

names! {
    LogLevel { Warn = "warn", Error = "error", }
}

/// The operations of the service layer (`axe_service::OPS`), by id. Add a
/// new operation's id here (`tests/service_ops.rs` fails until it is); an id
/// stays when its operation goes, so an old log still reads the same.
pub static OPS: List = List::new(&[
    "rule.list",
    "rule.add",
    "rule.rm",
    "rule.log",
    "rule.explain",
    "repo.list",
    "repo.show",
    "repo.set",
    "repo.rm",
    "stt.use",
    "stt.install",
    "stt.cancel",
    "stt.rm",
    "task.list",
    "task.show",
    "task.states",
    "task.log",
    "task.routine",
    "task.add",
    "task.set",
    "task.done",
    "task.note",
    "task.artifact",
    "task.classify",
    "task.protect",
    "task.wait",
    "task.escalate",
    "task.deps",
    "task.approve",
    "task.abort",
    "goal.list",
    "goal.show",
    "goal.log",
    "goal.add",
    "goal.set",
    "goal.activate",
    "goal.pause",
    "goal.resume",
    "goal.done",
    "goal.rm",
    "goal.join",
    "goal.leave",
    "goal.rename",
    "goal.record",
    "routine.list",
    "routine.show",
    "routine.tasks",
    "routine.log",
    "routine.add",
    "routine.set",
    "routine.pause",
    "routine.resume",
    "routine.trigger",
    "routine.rm",
    "chat.empty",
    "chat.prune",
    "chat.list",
    "chat.new",
    "chat.pair",
    "chat.show",
    "chat.set",
    "chat.log",
    "chat.find",
    "chat.message",
    "chat.send",
    "chat.thread",
    "chat.thread_start",
    "chat.press",
    "chat.edit",
    "chat.read",
    "chat.members",
    "chat.member_add",
    "chat.member_rm",
    "rc.list",
    "rc.show",
    "rc.set",
    "rc.do",
    "rc.run",
    "rc.ask",
    "rc.end",
    "doc.list",
    "doc.show",
    "doc.log",
    "doc.diff",
    "doc.attachments",
    "doc.set",
    "doc.attach",
    "doc.detach",
    "doc.rm",
    "doc.comments",
    "doc.comment_show",
    "doc.comment_add",
    "doc.comment_reply",
    "doc.comment_resolve",
    "doc.comment_reopen",
    "doc.comment_rm",
    "blob.list",
    "blob.resolve",
    "blob.link",
    "service.list",
    "service.show",
    "service.set",
    "service.start",
    "service.stop",
    "service.rm",
    "service.log",
    "tunnel.list",
    "tunnel.show",
    "tunnel.add",
    "tunnel.extend",
    "tunnel.rm",
    "admission.show",
    "admission.hold",
    "admission.release",
    "admission.lapsed",
    "ask.list",
    "ask.stats",
    "ask.retro",
    "ask.show",
    "ask.rate",
    "ask.rec",
    "ask.recs",
    "ask.accept",
    "form.list",
    "form.show",
    "form.ask",
    "form.submit",
    "iam.list",
    "iam.grant",
    "iam.revoke",
    "iam.audit_wakes",
    "token.list",
    "token.create",
    "token.pair",
    "token.revoke",
    "web.login-link",
    "bot.access",
    "bot.access_allow",
    "bot.access_deny",
    "bot.list",
    "bot.add",
    "bot.show",
    "bot.set",
    "bot.notes_append",
    "bot.notes_archive",
    "bot.contexts",
    "bot.log",
    "bot.activity",
    "bot.rename",
    "bot.archive",
    "bot.unarchive",
    "bot.pause",
    "bot.resume",
    "bot.stop",
    "bot.reset",
    "bot.inbox",
    "bot.wakes",
    "bot.wake",
    "bot.wake_set",
    "bot.wake_rm",
    "bot.runs",
    "bot.run_show",
    "bot.run_log",
    "bot.run_meta",
    "bot.schedules",
    "bot.schedule_add",
    "bot.schedule_set",
    "bot.schedule_pause",
    "bot.schedule_resume",
    "bot.schedule_rm",
    "bot.subscriptions",
    "bot.subscribe",
    "bot.unsubscribe",
    "bot.board",
    "bot.board_items",
    "bot.board_add",
    "bot.board_set",
    "bot.board_done",
    "bot.board_reopen",
    "bot.board_drop",
    "bot.board_park",
    "bot.board_views",
    "bot.board_view_set",
    "bot.channels",
    "bot.channel_list",
    "bot.channel_events",
    "bot.channel_connect",
    "bot.channel_set",
    "bot.channel_pair",
    "bot.channel_rm",
    "bot.tg_history",
    "bot.tg_send",
    "bot.tg_send_sealed",
    "bot.tg_edit",
    "bot.tg_retro",
    "bot.tg_pin",
    "bot.tg_unpin",
    "bot.tg_react",
    "bot.tg_delete",
    "bot.tg_typing",
    "node.list",
    "node.show",
    "node.add",
    "node.code",
    "node.logs",
    "node.drain",
    "node.undrain",
    "node.set",
    "node.migrate",
    "node.rotate-key",
    "node.reconcile",
    "node.rm",
    "node.current",
    "node.identity",
    "node.metrics",
    "node.tunnels",
    "runtimes.list",
    "runtimes.add",
    "runtimes.login",
    "runtimes.check",
    "runtimes.name",
    "runtimes.retry",
    "runtimes.install",
    "runtimes.upgrade",
    "runtimes.rm",
    "subscription.list",
    "subscription.add",
    "subscription.rm",
    "notification.list",
    "notification.show",
    "notification.read",
    "notification.read_one",
    "notification.sinks",
    "notification.sink_set",
    "setup.show",
    "setup.dismiss",
    "setup.undismiss",
    "owner.identities",
    "owner.identity_rm",
    "pin.list",
    "pin.add",
    "pin.set",
    "pin.rm",
    "inbox.list",
    "inbox.show",
    "inbox.read",
    "inbox.unread",
    "inbox.archive",
    "inbox.unarchive",
    "label.rename",
    "run.list",
    "run.log",
    "run.meta",
    "session.list",
    "session.show",
    "stats.history",
    "stats.cost",
    "stats.attention",
    "stats.flow",
    "usage.catalog",
    "usage.ingest",
    "meta.view",
    "meta.refs",
    "meta.search",
    "meta.config",
    "meta.version",
    "meta.ops",
    "meta.routing",
    "store.stats",
    "telemetry.max",
]);

/// The route templates `metrics::route` answers.
pub static ROUTES: List = List::new(&[
    "/tunnel",
    "/healthz",
    "/ui",
    "/metrics",
    "/form",
    "/api/telemetry",
    "/api/tasks",
    "/api/tasks/states",
    "/api/tasks/:id",
    "/api/tasks/:id/action",
    "/api/routines",
    "/api/routines/:id",
    "/api/routines/:id/action",
    "/api/bots",
    "/api/bots/:name",
    "/api/bots/:name/action",
    "/api/bots/:name/voice",
    "/api/bots/:name/board",
    "/api/bots/:name/channels",
    "/api/bots/:name/services",
    "/api/bots/:name/tg",
    "/api/bot-wakes/:id",
    "/api/goals",
    "/api/goals/:name",
    "/api/goals/:name/action",
    "/api/bot-runs",
    "/api/bot-runs/:id",
    "/api/bot-runs/:id/log",
    "/api/bot-runs/:id/meta",
    "/api/node",
    "/api/node/metrics",
    "/api/node/tunnels",
    "/api/node/identity",
    "/api/stats/history",
    "/api/stats/flow",
    "/api/stats/attention",
    "/api/stats/cost",
    "/api/runs",
    "/api/runs/:id/log",
    "/api/runs/:id/meta",
    "/api/sessions/:id",
    "/api/dispatcher",
    "/api/dispatcher/tunnel",
    "/api/dispatcher/operation",
    "/api/dispatcher/action",
    "/api/config",
    "/api/version",
    "/api/admission",
    "/api/stream",
    "/api/claim",
    "/api/chat/ws",
    "/api/backup",
    "/api/session",
    "/login",
    "/tunnel/auth",
    "/api/login-links",
    "/api/blobs",
    "/api/blobs/resolve",
    "/api/blobs/:sha",
    "/api/blobs/:sha/link",
    "/api/docs",
    "/api/store/stats",
    "/api/docs/action",
    "/api/docs/comments",
    "/api/docs/:path",
    "/b",
    "/api/asks",
    "/api/channels",
    "/api/chats/:id/messages",
    "/api/chats/:id",
    "/api/chats",
    "/api/forms",
    "/api/iam",
    "/api/labels",
    "/api/meta",
    "/api/nodes",
    "/api/nodes/:name",
    "/api/notification-sinks",
    "/api/notifications",
    "/api/owner",
    "/api/pins",
    "/api/inbox",
    "/api/rc",
    "/api/refs",
    "/api/repos",
    "/api/routing",
    "/api/rules",
    "/api/runtime-config",
    "/api/runtimes",
    "/api/search",
    "/api/services",
    "/api/sessions",
    "/api/setup",
    "/api/subscriptions",
    "/api/tokens",
    "/api/tunnels",
    "/api/usage",
    "/api/views",
]);

/// The node operations of `POST /api/dispatcher/operation`.
pub static NODE_OPS: List = List::new(&crate::metrics::NODE_OPS);

/// The agent tools axe runs (`harness::HARNESSES`).
pub static HARNESSES: List = List::new(&["claude-code", "codex", "antigravity", "opencode", "pi"]);

/// The models an agent run can name. Add a new one here; until then its runs
/// are `other`.
pub static MODELS: List = List::new(&[
    "claude-fable-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-haiku-4-5",
    "claude-haiku-5-5",
    "claude-opus-4-5",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-4-6",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "deepseek-flash",
    "deepseek-v4-pro",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.8-flash",
    "gemini-4-argon",
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-5.1",
    "gpt-5.2",
    "gpt-5.3-codex",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.5",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
]);

/// The listed model a run's usage calls `text`: without its provider
/// (`openrouter/anthropic/`), Claude Code's `[1m]` and a release date, and
/// with Claude's version written as Anthropic does (`5-6`, not `5.6`).
pub fn model(text: &str) -> Name {
    let text = text.rsplit('/').next().unwrap_or_default();
    let text = text.strip_suffix("[1m]").unwrap_or(text);
    let text = match text.rsplit_once('-') {
        Some((name, date)) if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => text,
    };
    match text.starts_with("claude-") {
        true => MODELS.get(&text.replace('.', "-")),
        false => MODELS.get(text),
    }
}

/// A place in axe's own source: `axe-core/log.rs`, or `other` for code of a
/// dependency. Made only from what the compiler wrote into the binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Code(&'static str);

/// The crates whose files [`Code::of`] names.
const CRATES: [&str; 7] = [
    "axe-core",
    "axe-service",
    "axe-telegram",
    "axe-node",
    "axe-server",
    "axe-os",
    "axe",
];

impl Code {
    pub const OTHER: Code = Code("other");

    pub fn text(self) -> &'static str {
        self.0
    }

    /// The source file `file!()` or a panic's location names, without the
    /// folder it was built in (an install by cargo has the home folder in
    /// it): `<crate>/<file under src>`.
    pub fn of(file: &str) -> Code {
        /// Files named so far; the source has fewer than this.
        const MAX: usize = 1000;
        static SEEN: Mutex<Option<HashMap<String, Code>>> = Mutex::new(None);
        let Some(text) = Code::shorten(file) else {
            return Code::OTHER;
        };
        let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
        let seen = seen.get_or_insert_with(HashMap::new);
        if let Some(c) = seen.get(&text) {
            return *c;
        }
        if seen.len() >= MAX {
            return Code::OTHER;
        }
        let code = Code(Box::leak(text.clone().into_boxed_str()));
        seen.insert(text, code);
        code
    }

    fn shorten(file: &str) -> Option<String> {
        let (before, rest) = file.rsplit_once("/src/")?;
        let folder = before.rsplit('/').next()?;
        let name = CRATES.iter().find(|c| {
            // `axe-core`, or `axe-core-0.15.0` in cargo's registry.
            folder.strip_prefix(**c).is_some_and(|v| {
                v.is_empty()
                    || v.strip_prefix('-')
                        .is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit()))
            })
        })?;
        let plain = rest.len() <= 100
            && rest.ends_with(".rs")
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_/.".contains(&b));
        plain.then(|| format!("{name}/{rest}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unlisted_name_is_other() {
        assert_eq!(OPS.get("task.add").text(), "task.add");
        assert_eq!(OPS.get("task.add ").text(), "other");
        assert_eq!(ROUTES.get("/api/tasks/41").text(), "other");
        assert_eq!(Method::of("BREW").name().text(), "other");
    }

    #[test]
    fn a_model_is_listed_whoever_serves_it() {
        for (text, want) in [
            ("claude-opus-5-6", "claude-opus-5-6"),
            ("claude-opus-5-6[1m]", "claude-opus-5-6"),
            ("claude-haiku-4-5-20251001", "claude-haiku-4-5"),
            ("openrouter/anthropic/claude-opus-5.6", "claude-opus-5-6"),
            ("openai/gpt-6.2-sol", "gpt-6.2-sol"),
            ("acme/secret-project-tune", "other"),
            ("codex", "other"),
            ("", "other"),
        ] {
            assert_eq!(model(text).text(), want, "{text}");
        }
        // Every model axe has a price for, and every agent tool it runs.
        for row in crate::usage::PRICES {
            assert_ne!(model(row.key), OTHER, "add {} to MODELS", row.key);
        }
        let tools: Vec<_> = crate::harness::HARNESSES.iter().map(|h| h.name).collect();
        assert_eq!(HARNESSES.items, tools);
    }

    #[test]
    fn code_is_an_axe_source_file_without_its_build_folder() {
        let of = |f| Code::of(f).text();
        assert_eq!(of("crates/axe-core/src/log.rs"), "axe-core/log.rs");
        assert_eq!(
            of("/home/ann/.cargo/registry/src/index.crates.io-1/axe-core-0.15.0/src/bot.rs"),
            "axe-core/bot.rs"
        );
        assert_eq!(
            of("crates/axe-server/src/server/ingress.rs"),
            "axe-server/server/ingress.rs"
        );
        for foreign in [
            "/home/ann/.cargo/registry/src/index.crates.io-1/ureq-2.1.0/src/lib.rs",
            "/home/ann/axe-secret/src/lib.rs",
            "crates/axe-core/src/My Secret.rs",
            "/rustc/abc/library/core/src/option.rs",
            "nonsense",
        ] {
            assert_eq!(of(foreign), "other", "{foreign}");
        }
    }
}
