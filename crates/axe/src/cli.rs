use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use anyhow::{Context, Result};
use clap::builder::PossibleValuesParser;
use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use serde_json::{json, Value};

use crate::bot::{continued, one_line};
use crate::client::{Client, ClientError};
use crate::config::{self, Config};
use crate::db;
use crate::dispatch;
use crate::server;
use crate::telemetry_cli::{notice_and_question, At};
use crate::transcribe;

#[derive(Parser)]
#[command(
    name = "axe",
    version = crate::version::VERSION,
    about = "Axe Core: personal agent task queue and agent node"
)]
pub struct Cli {
    /// Actor recorded on events (human, agent, ...)
    #[arg(long, global = true, env = "AXE_ACTOR", default_value = "human")]
    actor: String,
    #[command(subcommand)]
    cmd: Cmd,
}

fn state_parser() -> PossibleValuesParser {
    PossibleValuesParser::new(db::STATES)
}

#[derive(Subcommand)]
enum LabelCmd {
    /// Rename a label (an owner decision) in one transaction: in the label
    /// lists of tasks, bots, goals, services, routines and their
    /// occurrences and the bot feed, label subscriptions, selection rules,
    /// and in the doc store its `NAME/` docs, the attachments of paths under
    /// them and the `label:NAME` scope. Refused when NEW_NAME is in use, a
    /// task carrying NAME is in progress or a run is live. The old name is
    /// not kept as an alias
    Rename {
        name: String,
        new_name: String,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
        /// Print what would move (rows per table, doc paths) and change nothing
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum Cmd {
    /// Tasks: queue work, follow it, hold it for a human, record evidence
    Task {
        #[command(subcommand)]
        command: TaskCmd,
    },
    /// Routines: saved cron templates that create tasks (JSON output)
    Routine {
        #[command(subcommand)]
        command: RoutineCmd,
    },
    /// Selection rules: which harness, model and effort runs a task or bot
    ///
    /// The most specific matching rule wins, then the higher priority, then
    /// the newer rule; its use entries are tried in order
    Rule {
        #[command(subcommand)]
        command: RuleCmd,
    },
    /// The repo registry: the Git URL each repo name is cloned from
    ///
    /// `axe workspace` and the node clone a repo missing on their
    /// machine from it; a local `[repos.<name>] url` wins
    Repo {
        #[command(subcommand)]
        command: RepoCmd,
    },
    /// Bots: persistent agents woken by messages, wakes and schedules
    ///
    /// NAME defaults to $AXE_BOT
    Bot {
        // Boxed: `bot set` takes many flags.
        #[command(subcommand)]
        command: Box<BotCmd>,
    },
    /// axe_chat, axe's own chat channel: talk with bots
    ///
    /// Inside a bot run in an axe_chat context, CHAT defaults to that chat
    /// ($AXE_BOT_CONTEXT)
    Chat {
        #[command(subcommand)]
        command: ChatCmd,
    },
    /// Remote control: read and change a connected client's own UI (Axe
    /// Desktop)
    ///
    /// The server relays each call to one client connected for remote
    /// control; the client answers it: what it supports (`axe rc show`),
    /// validation and who may change what. With one client connected it is
    /// the target; with several, name one (--client or $AXE_RC_CLIENT)
    Rc {
        /// The client: its name or id (`axe rc list`); default the only one
        #[arg(long, env = "AXE_RC_CLIENT", global = true)]
        client: Option<String>,
        /// How long the client has to answer after consent, in seconds (default 5, at most 30;
        /// `ask`: how long the question waits, default and at most 60)
        #[arg(long, global = true)]
        timeout: Option<f64>,
        /// How long to wait for the owner's consent prompt, in seconds (default 60, at most 120; 0 for immediate rc_consent_pending)
        #[arg(long, global = true)]
        consent_timeout: Option<f64>,
        /// Do not wait for the owner's consent prompt (same as --consent-timeout 0)
        #[arg(long, global = true, conflicts_with = "consent_timeout")]
        no_wait: bool,
        /// Short reason shown in the owner's consent prompt (for bots)
        #[arg(long, global = true)]
        reason: Option<String>,
        #[command(subcommand)]
        command: RcCmd,
    },
    /// Talk on Telegram through the server (bots never hold the token)
    ///
    /// Inside a bot run --bot defaults to $AXE_BOT and the chat to the run's
    /// Telegram chat ($AXE_BOT_CONTEXT)
    Tg {
        /// Bot name (default $AXE_BOT)
        #[arg(long, env = "AXE_BOT", global = true)]
        bot: Option<String>,
        #[command(subcommand)]
        command: TgCmd,
    },
    /// Services: long-running or scheduled processes the node runs
    ///
    /// The node starts every declared, enabled service, restarts it by
    /// its policy with backoff, wakes the owning bot on a crash loop and
    /// before a restart stops it. Names are unique on the server; the owner
    /// is an active bot: bot:$AXE_BOT from a bot, else --owner bot:<name>
    Service {
        #[command(subcommand)]
        command: ServiceCmd,
    },
    /// Tunnels: a node's web app on its own host, any TCP port, or a shell
    ///
    /// `axe tunnel add 5173` gives the app at 127.0.0.1:5173 on the node a
    /// private address, t-<id>.<domain>, that only you open: the portal signs
    /// the browser in. Only on a server with [server] domain and tunnels on.
    /// $AXE_TASK (or --task), else $AXE_BOT, owns a new tunnel
    Tunnel {
        #[command(subcommand)]
        command: TunnelCmd,
    },
    /// Open a shell on a node (short for `axe tunnel shell`)
    ///
    /// It runs as the node's system user and ends when you close it or the
    /// connection is lost. Needs your own API key: a bot or a task run is
    /// refused
    Shell(ShellArgs),
    /// Goals: durable outcomes (intent, budget, trajectory) bots share
    ///
    /// Bots propose; the owner decides activation, intent, budget and deadline
    Goal {
        #[command(subcommand)]
        command: GoalCmd,
    },
    /// Owner asks (escalations, bot cards) and the owner's ratings of them
    ///
    /// Asks are task escalations and bot cards with buttons; ratings are
    /// needed, could_decide or should_not_exist
    Ask {
        #[command(subcommand)]
        command: AskCmd,
    },
    /// Subscriptions of a principal: the owner's notify, a bot's wake it
    ///
    /// The owner's subscriptions write notifications (Axe Desktop shows
    /// them); a bot's are the ones `axe bot subscribe` sets. PRINCIPAL is
    /// `owner` or `bot:<name>` (default: your own). Only the owner reads or
    /// changes another principal's (a bot: another bot's with bot.control)
    Subscription {
        #[command(subcommand)]
        command: SubscriptionCmd,
    },
    /// What is new for the owner, one row per thing (only the owner)
    ///
    /// A thing is a task, a service, a routine, a chat, a thread, a node, a
    /// runtime or the server. Its group names it: `task:12`, `service:feed`,
    /// `chat:4`. What is listed comes from the owner's subscriptions
    /// (`axe subscription`)
    Inbox {
        #[command(subcommand)]
        command: InboxCmd,
    },
    /// Run token usage: fill it in from local run logs and report coverage
    Usage {
        #[command(subcommand)]
        command: UsageCmd,
    },
    /// Delivery statistics for the tasks carrying a label (JSON)
    ///
    /// Interventions per verified shipped task, escalations by class, throughput, reopens, effort and backlog aging
    Stats {
        #[arg(long)]
        label: String,
        /// RFC3339 or an age such as 14d, 12h
        #[arg(long, default_value = "14d")]
        since: String,
        /// RFC3339 or an age; default now
        #[arg(long, default_value = "0s")]
        until: String,
        /// One workload, or "unset"
        #[arg(long)]
        workload: Option<String>,
        /// Only tasks that came from a routine occurrence (routine) or not (task)
        #[arg(long, value_parser = PossibleValuesParser::new(crate::flow::ORIGINS))]
        origin: Option<String>,
    },
    /// Serve the HTTP API (the only process that opens the database)
    Server {
        #[arg(long, default_value = server::DEFAULT_LISTEN)]
        listen: String,
        /// No bearer or session check on the API and portal (also
        /// `[server] no_auth`); warns loudly on a non-loopback address
        #[arg(long)]
        no_auth: bool,
    },
    /// Run the server and a node together: one command for one machine
    ///
    /// Without a config file it uses the built-in defaults. On a loopback
    /// address there is no sign-in unless `--auth`; on any other address
    /// auth is on unless `--no-auth`. Ctrl-C stops both.
    Mono {
        #[arg(long, default_value = server::DEFAULT_LISTEN)]
        listen: String,
        /// No bearer or session check, even on a non-loopback address
        #[arg(long, conflicts_with = "auth")]
        no_auth: bool,
        /// Require the token or a sign-in, even on loopback (creates the
        /// token file when there is none)
        #[arg(long)]
        auth: bool,
    },
    /// Run this machine's axe node: claim work, supervise agents and services
    ///
    /// The node (formerly the dispatcher) is the server's worker on one
    /// machine. With a verb, manage the
    /// enrolled nodes instead (the owner's): `axe node add|list|show|drain|
    /// undrain|rotate-key|reconcile|rm`
    #[command(args_conflicts_with_subcommands = true)]
    Node {
        #[command(subcommand)]
        command: Option<NodeCmd>,
        #[arg(long)]
        once: bool,
        /// After stopping prior workers, resolve their interrupted runs with this
        /// audit note and exit without claiming work
        #[arg(long)]
        reconcile_note: Option<String>,
        /// Print the run hand-off level this build reads and exit: a node
        /// self-upgrading to it hands its live task runs over only when set
        #[arg(long, hide = true)]
        handoff_level: bool,
    },
    /// One dry-run housekeeping sweep: prints each decision, deletes nothing
    ///
    /// Removal runs only inside `axe node`, on every tick
    Housekeeping {
        #[arg(long, required = true)]
        dry_run: bool,
    },
    /// The local activity log: what axe recorded on this machine
    ///
    /// Counts and timings of operations, requests, processes and errors of
    /// the last 7 days, in files on this machine. What of it may be sent, and
    /// when, is in telemetry/README.md of the axe repository.
    /// `[telemetry] enabled = false` or DO_NOT_TRACK=1 turns all of it off
    Telemetry {
        #[command(subcommand)]
        command: TelemetryCmd,
    },
    /// Report a problem with axe: write a report and open it as a GitHub issue
    ///
    /// A report is a file on this machine: what you write, and the version
    /// and system. `axe report open` fills in a public GitHub issue with it,
    /// in your browser, and you submit it there. Axe posts nothing itself.
    /// Agents prepare one with `draft`, for you to review
    Report {
        #[command(subcommand)]
        command: crate::telemetry_cli::ReportCmd,
    },
    /// Validate and print the local config ($AXE_CONFIG)
    Config,
    /// What to set up next: node, runtime, bot and channel, and what each unlocks
    ///
    /// The same checklist the portal's start panel shows (`GET /api/setup`):
    /// each step is done, todo, blocked (a step it needs is missing) or
    /// attention (it worked and broke). Nothing here is required: the store,
    /// tasks and services work without a runtime or a bot.
    Setup {
        /// Print the API's JSON
        #[arg(long)]
        json: bool,
    },
    /// Write a starter config ($AXE_CONFIG); never overwrites
    ///
    /// The config has a `stub` agent that needs no model; the command prints
    /// the commands for a first task
    Init {
        /// Print the starter config instead of writing it
        #[arg(long)]
        print: bool,
    },
    /// Show or hold the node's admission of new sessions
    ///
    /// Shows whether the node is admitting new sessions (resource
    /// pressure or a manual hold), or sets and releases a hold
    Admission {
        #[command(subcommand)]
        command: AdmissionCmd,
        /// The node (default: the only connected one; with several, changes name one and
        /// reads show the first enrolled; `axe node list`)
        #[arg(long, global = true)]
        node: Option<String>,
    },
    /// The node's runtimes: state, limit, last failure and quota
    ///
    /// A runtime is one harness (tool) set up on the node with its own
    /// logins, as the node last reported it
    Runtimes {
        #[command(subcommand)]
        command: RuntimesCmd,
        /// The node (default: the only connected one; with several, changes name one and
        /// `list` shows every node, grouped; `axe node list`). `add --bot B` goes to B's node
        #[arg(long, global = true)]
        node: Option<String>,
    },
    /// Sealed forms: ask the owner for secrets, codes or files
    ///
    /// Only the node can read the values. They are encrypted in the owner's browser, relayed
    /// as ciphertext and written to the target as 0600 files ($AXE_SECRETS_DIR)
    Form {
        #[command(subcommand)]
        command: FormCmd,
    },
    /// The web portal: every page and read needs a sign-in
    Web {
        #[command(subcommand)]
        command: WebCmd,
    },
    /// API keys and browser sessions: list, create and revoke them
    ///
    /// The owner's; the portal's Settings > API Keys & Sessions does the
    /// same. Every secret but the server's boot ops token is a token: CLI API
    /// keys, browser sessions, one-time login links and each run's own
    /// token. A new key's secret is shown once
    Token {
        #[command(subcommand)]
        command: TokenCmd,
    },
    /// IAM bindings: who holds which role or permission on what
    ///
    /// The owner's. A binding gives a principal (bot:<name>, agent for task
    /// runs, node:<id>, group:local_bots) a built-in role or one permission
    /// on `*` or on one bot (bot:<name>). `axe bot add` binds local_bots
    /// bot.reach on the new bot unless --owner-only; `axe bot access` is
    /// the shortcut for bot.reach. Each change is audited and the owner told
    Iam {
        #[command(subcommand)]
        command: IamCmd,
    },
    /// Transcribe a voice file on this machine with an installed speech model
    ///
    /// Ogg/Opus (a Telegram voice note) or WebM/Opus (a browser or Axe
    /// Desktop recording), up to 300 s. The model runs locally, with no API
    /// or key, from ~/.cache/axe/stt; one not installed is refused (`axe stt
    /// install MODEL --local`), never downloaded. Needs no server. Axe
    /// Desktop's voice input runs it
    Transcribe {
        file: PathBuf,
        /// The speech model (`axe stt list --local`); default sensevoice-small
        #[arg(long)]
        model: Option<String>,
        /// The spoken language: auto (detect it), zh, en, ja, ko or yue
        #[arg(long, default_value = "auto", value_parser = ["auto", "zh", "en", "ja", "ko", "yue"])]
        language: String,
        /// Print the transcript as JSON (`text` or `error`, `lang`,
        /// `audio_secs`, ...) and exit 0 even when transcription failed
        #[arg(long)]
        json: bool,
    },
    /// The user's shell on a terminal of its own, over stdin and stdout
    ///
    /// Axe Desktop's Terminal runs it for a shell on this computer. Needs no
    /// server and no configuration
    #[command(hide = true)]
    Pty {
        /// Carry the terminal in frames over stdin and stdout
        #[arg(long, required = true)]
        stdio: bool,
        #[arg(long, default_value_t = 80)]
        cols: u16,
        #[arg(long, default_value_t = 24)]
        rows: u16,
        /// Leave AXE_TOKEN, made for this shell alone, in its environment
        #[arg(long)]
        owner: bool,
    },
    /// Speech-to-text models: each node's, or this machine's (--local)
    ///
    /// A node's model is set on the server and downloaded on the node when
    /// picked; --local works on this machine's cache, for `axe transcribe`.
    Stt {
        #[command(subcommand)]
        command: SttCmd,
    },
    /// Download a consistent server-side snapshot of the database to a new file
    Backup { to: PathBuf },
    /// The widgets and docs pinned above your chats on phones and tablets
    ///
    /// One list for all devices, in your order
    Pin {
        #[command(subcommand)]
        command: PinCmd,
    },
    /// Labels: rename one everywhere at once
    Label {
        #[command(subcommand)]
        command: LabelCmd,
    },
    /// Content-addressed files, shared through signed, expiring links
    ///
    /// Blobs are immutable and kept by the server
    Blob {
        #[command(subcommand)]
        command: BlobCmd,
    },
    /// Versioned text docs: skills, docs, memory, conduct, bundles
    ///
    /// Kept by the server and attached to scopes: global, label:<name>, owner:<name>,
    /// repo:<name>
    Doc {
        #[command(subcommand)]
        command: DocCmd,
    },
    /// Widgets for Axe Desktop's canvas: write, publish, live-preview
    ///
    /// A widget is a bundle blob plus its manifest doc at
    /// widgets/<id>/manifest.json, shared with everyone on the instance
    /// (the same permission as any doc); there is no other registry
    Widget {
        #[command(subcommand)]
        command: crate::widget::WidgetCmd,
    },
    /// The docs and skills a run gets from its scopes
    Context {
        #[command(subcommand)]
        command: ContextCmd,
    },
    /// Build a task's or bot's run folder on this machine; sync edits back
    ///
    /// Builds the folder a run gets (AGENTS.md, skills/, docs/, repos/<r>
    /// worktrees), with the attached docs in full under docs/store/. Claims
    /// nothing and records no run; refuses an in_progress task. `axe
    /// workspace sync` writes edits to its store-backed files back to the
    /// doc store.
    ///
    /// The server is read without retries and a host lookup gives up after
    /// 10s, so a network failure ends the command at once. A build that did
    /// not finish resumes when run again; a folder an older build left
    /// behind needs --force
    #[command(args_conflicts_with_subcommands = true)]
    Workspace {
        #[command(subcommand)]
        command: Option<WorkspaceCmd>,
        /// Task id or bot name
        target: Option<String>,
        /// Folder to build in (default ~/axe/task-<id> or ~/axe/bot-<name>)
        #[arg(long)]
        dir: Option<PathBuf>,
        /// Rebuild the generated files and repo worktrees from scratch;
        /// refuses, listing them, while a repo has uncommitted changes or a
        /// store-backed file has an unsynced edit
        #[arg(long)]
        force: bool,
        /// Print each step with its duration; -vv adds each git command and
        /// HTTP call
        #[arg(short, long, action = clap::ArgAction::Count)]
        verbose: u8,
    },
    /// The agent skill built into this binary: install it, show its state
    ///
    /// Other commands refresh a copy `axe skill install` wrote when this
    /// binary is newer
    Skill {
        #[command(subcommand)]
        command: SkillCmd,
    },
    /// Replace this binary with the latest release, then refresh the skill
    ///
    /// Verifies the release's sha256 and swaps the binary in one rename. A
    /// platform without a release binary gets the `cargo install` command.
    /// `[upgrade] channel = "edge"` in the config file (or `--channel edge`)
    /// follows the `edge` prerelease, the build of main's head, instead.
    /// Commands hint at a newer build once a day on a terminal;
    /// `AXE_UPDATE_CHECK=0` turns that off
    Upgrade {
        /// A release tag, such as v0.6.0 (default: the latest release)
        #[arg(long, value_name = "TAG")]
        version: Option<String>,
        /// This run's channel instead of `[upgrade] channel`: stable (the
        /// latest release, even when this build is newer) or edge
        #[arg(long, value_name = "CHANNEL", value_parser = ["stable", "edge"])]
        channel: Option<String>,
        /// Only report whether an upgrade is available
        #[arg(long)]
        check: bool,
        /// Without a release binary for this platform, run the `cargo install`
        #[arg(long)]
        cargo: bool,
    },
    /// Call any server operation discovered from GET /api/meta/ops
    ///
    /// Discovers operations from the live server at runtime so an older CLI
    /// can invoke newer server operations without upgrading first.
    Call {
        /// Operation id (<noun>.<verb>, e.g. task.list)
        #[arg(required_unless_present = "list")]
        op: Option<String>,
        /// List operations available to this credential from the live server
        #[arg(long)]
        list: bool,
        /// Arguments as a JSON object (or `-` for stdin), or a flag with `--list` to emit raw JSON
        #[arg(long, num_args = 0..=1, default_missing_value = "", value_name = "JSON")]
        json: Option<String>,
    },
    /// Run a stdio MCP server over the configured axe server
    ///
    /// Reuses AXE_SERVER and the CLI's configured credentials (AXE_TOKEN or token file).
    /// Writes JSON-RPC 2.0 protocol messages to stdout and diagnostics to stderr.
    Mcp {},
}

#[derive(Subcommand)]
enum TelemetryCmd {
    /// The switches, when data was last sent, and what stops it
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Turn a switch on or off
    Set {
        switch: crate::telemetry_cli::SwitchName,
        to: crate::telemetry_cli::OnOff,
    },
    /// Ask whether usage may be shared, if that is not answered yet
    Ask,
    /// Print the kept lines, oldest first; the current hour's counts so far too
    Inspect {
        /// One JSON object per line
        #[arg(long)]
        json: bool,
        /// Only lines from this time on: RFC 3339, or how long ago (10m, 2h).
        /// An hour's counts carry the time the hour started
        #[arg(long, value_name = "TIME|DURATION", value_parser = telemetry_time)]
        since: Option<i64>,
        /// Only lines before this time: RFC 3339, or how long ago
        #[arg(long, value_name = "TIME|DURATION", value_parser = telemetry_time)]
        until: Option<i64>,
        /// The batches that wait to be sent, as they will be, instead
        #[arg(long, conflicts_with_all = ["since", "until"])]
        outgoing: bool,
    },
}

#[derive(Subcommand)]
enum SkillCmd {
    /// Write the skill to ~/.agents/skills/axe and link ~/.claude/skills/axe
    ///
    /// Re-run to refresh it. Writes a stamp (`.axe-skill.json`) so later
    /// commands can refresh it; an unstamped or edited copy needs --force.
    /// The link is made when ~/.claude exists and the link path is free
    Install {
        /// Install here instead of ~/.agents/skills/axe
        #[arg(long)]
        dir: Option<PathBuf>,
        /// Replace a copy axe did not install, or one edited since
        #[arg(long)]
        force: bool,
        /// Do not link ~/.claude/skills/axe
        #[arg(long)]
        no_link: bool,
    },
    /// Print a page of the skill, or show the installed copy's state
    ///
    /// `axe skill show routing` prints `references/routing.md` as this binary
    /// has it, so it needs no installed skill. Without PAGE: the installed
    /// skill's state against this binary
    Show {
        /// The page, by its file name in the skill's `references` folder
        #[arg(conflicts_with = "dir")]
        page: Option<String>,
        /// The installed copy, when it is not in ~/.agents/skills/axe
        #[arg(long)]
        dir: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum WorkspaceCmd {
    /// Write edited store-backed files back to the store, then rebuild
    ///
    /// Each edited attached doc, bundle or skill is written based on the
    /// version it was built from. A file the store changed since is kept,
    /// the store's copy is written next to it as <file>.store, and sync
    /// exits non-zero
    Sync {
        /// The workspace (default: the one holding the current directory)
        dir: Option<PathBuf>,
        /// Print each step with its duration; -vv adds each git command and
        /// HTTP call
        #[arg(short, long, action = clap::ArgAction::Count)]
        verbose: u8,
    },
}

/// The task verbs (`axe task <verb>`).
#[derive(Subcommand, Debug, PartialEq)]
pub(crate) enum TaskCmd {
    /// Create a task; prints its id
    Add {
        /// Runtime (or agent) for fresh sessions, overriding selection rules
        /// and --use; --use still sets its model and effort
        #[arg(long)]
        agent: Option<String>,
        /// The harness, model and effort its runs use, as `axe rule add
        /// --use`: the most specific selection input, with the matching
        /// rule's entries as fallbacks
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", help = use_help())]
        uses: Vec<String>,
        #[arg(long)]
        title: String,
        /// Kind of work, so statistics compare like with like
        #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(db::WORKLOADS))]
        workload: Option<String>,
        /// Link the task to a goal (by name)
        #[arg(long)]
        goal: Option<String>,
        #[arg(long, conflicts_with = "detail_file")]
        detail: Option<String>,
        /// Read the detail (spec) from this file; `-` reads stdin
        #[arg(long)]
        detail_file: Option<PathBuf>,
        /// pending when ready to dispatch; escalated for human decisions;
        /// blocked for external holds; use --blocked-by for task prerequisites
        #[arg(long, default_value = "pending", value_parser = state_parser())]
        state: String,
        /// Prerequisite task ids (repeat or comma-separate); created atomically. The
        /// task stays pending but is not claimed until every prerequisite is done
        #[arg(long, value_delimiter = ',')]
        blocked_by: Vec<i64>,
        /// The bot that owns the task, bot:<name> (an active bot). Omitted:
        /// bot:$AXE_BOT in a bot, the owning bot of $AXE_TASK in a task
        /// session; required from anywhere else
        #[arg(long)]
        owner: Option<String>,
        /// Repos to work in (repeat or comma-separate): the run workspace gets
        /// one worktree per repo. Omitted: a run workspace with no repos
        #[arg(long, value_delimiter = ',', conflicts_with = "no_repos")]
        repo: Vec<String>,
        /// A run workspace with no repos (the same as omitting --repo)
        #[arg(long)]
        no_repos: bool,
        /// What the task is about (repeat or comma-separate): docs attached
        /// to `label:<l>`, selection rules and subscriptions match them
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// The node it runs on (one of its owner's allowed nodes; `axe bot
        /// show`). Omitted: the first allowed node that is live and has room
        #[arg(long, value_name = "ID")]
        node: Option<String>,
    },
    /// List tasks (done hidden unless --all or --state done)
    ///
    /// --state matches the shown status: blocked includes tasks waiting on
    /// prerequisites. To find old tasks, search on the server (`--all
    /// --search TEXT`) instead of piping the whole list into grep
    List {
        #[arg(long, value_parser = state_parser())]
        state: Option<String>,
        /// Tasks with this label; repeat or comma-separate for tasks with
        /// every one
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        #[arg(long)]
        owner: Option<String>,
        /// Tasks working in this repo
        #[arg(long)]
        repo: Option<String>,
        /// Tasks pinned to this node (its first run's), else asked to run on
        /// it (`--node` before the first run); an id from `axe node list`
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// Tasks whose id, title or spec holds this text, ignoring case
        #[arg(long, value_name = "TEXT")]
        search: Option<String>,
        #[arg(long)]
        all: bool,
        /// Full tasks, each with its spec in `detail`
        #[arg(long)]
        json: bool,
        /// Leave `detail` (the spec) out of --json: a far smaller download
        #[arg(long, requires = "json")]
        no_detail: bool,
    },
    /// Show one task
    Show {
        id: i64,
        #[arg(long)]
        json: bool,
    },
    /// Notes, spec edits and other changes by someone else since the last
    /// call in this run: the Claude Code PostToolUse hook the node installs
    /// in task run folders. Prints hook JSON or nothing and never fails
    Inbox {
        #[arg(env = "AXE_TASK")]
        id: i64,
        #[arg(long, value_parser = PossibleValuesParser::new(["post-tool"]))]
        hook: String,
    },
    /// Show a task's event log (long body lines truncated unless --full)
    Log {
        id: i64,
        #[arg(long)]
        json: bool,
        /// Print event bodies without truncating long lines
        #[arg(long)]
        full: bool,
        /// Only events after this event id (`id` in --json)
        #[arg(long, value_name = "EVENT")]
        after: Option<i64>,
    },
    /// Change state/title/detail or reset runs, optionally with a note
    ///
    /// Escalate with `--state escalated --note ...`
    Set {
        id: i64,
        /// Reset the task run budget (refused for live node claims)
        #[arg(long)]
        reset_runs: bool,
        #[arg(long, value_parser = state_parser())]
        state: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, conflicts_with = "detail_file")]
        detail: Option<String>,
        /// Read the detail (spec) from this file; `-` reads stdin
        #[arg(long)]
        detail_file: Option<PathBuf>,
        #[arg(long)]
        note: Option<String>,
        /// Wake time for a pending task (RFC3339 or +<n>[smhd]); cleared by any state change
        #[arg(long)]
        not_before: Option<String>,
        /// Link the task to a goal (by name), or "none" to unlink; latest wins
        #[arg(long)]
        goal: Option<String>,
        /// New owner: bot:<name> of an active bot (it cannot be cleared)
        #[arg(long)]
        owner: Option<String>,
        /// Replace the repo list (repeat or comma-separate)
        #[arg(long, value_delimiter = ',', conflicts_with = "no_repos")]
        repo: Vec<String>,
        /// Replace the repo list with none
        #[arg(long)]
        no_repos: bool,
        /// Add labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Remove labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        unlabel: Vec<String>,
        /// Replace the task's use list (as `task add --use`)
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", conflicts_with = "no_use", help = use_help())]
        uses: Vec<String>,
        /// Clear the task's use list
        #[arg(long)]
        no_use: bool,
        /// Clear the task's legacy agent/runtime pin (refused for live node claims)
        #[arg(long)]
        no_agent: bool,
        /// The node it runs on, before its first run (one of its owner's
        /// allowed nodes; `none` clears it). A started task is pinned to the
        /// node it first ran on: see --unpin-node
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// Leave its pinned node (with --reset-session): its session and
        /// worktree there are abandoned and its next run starts fresh on
        /// the first allowed node that fits (or --node)
        #[arg(long, requires = "reset_session")]
        unpin_node: bool,
        /// With --unpin-node: drop its session
        #[arg(long, requires = "unpin_node")]
        reset_session: bool,
    },
    /// Mark the task done, optionally with a note: `set --state done` with
    /// the same server-side checks
    Done {
        id: i64,
        /// What was delivered (recorded as a note)
        #[arg(long)]
        note: Option<String>,
    },
    /// Append a note
    Note {
        id: i64,
        #[arg(required_unless_present = "file", conflicts_with = "file")]
        text: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Record an artifact (e.g. a PR URL)
    Artifact { id: i64, value: String },
    /// Approve an escalated (or blocked) task and set it pending
    ///
    /// Records the decision: the commit to ship and its deploy target
    Approve {
        id: i64,
        /// Commit to ship
        #[arg(long)]
        sha: String,
        /// Deploy target
        #[arg(long)]
        scope: String,
        #[arg(long)]
        note: Option<String>,
        /// The owner message or press this approval acts on (required for a
        /// bot; recorded as given, not verified)
        #[arg(long)]
        approval_ref: Option<String>,
    },
    /// Escalate for ops/owner with a block note; the task's session resumes later
    Escalate {
        id: i64,
        /// What stops the next step, and what was already tried
        #[arg(long)]
        blocked: String,
        /// Who must act and the exact action (e.g. "owner: approve ...")
        #[arg(long)]
        resolver: String,
        /// Condition for resuming
        #[arg(long)]
        resume: String,
        /// decision: a legitimate human call (product, risk, authorization).
        /// capability: the worker lacked tooling, context, instructions or
        /// verification. coordination: scheduling, ordering or recovery failed.
        /// runtime: axe or infrastructure failed
        #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(db::ESCALATION_CLASSES))]
        class: String,
    },
    /// Wait without a human: on other tasks (--on) or until a time
    ///
    /// --on waits for prerequisites, --until/--for for a time. The task keeps its session and resumes automatically
    Wait {
        id: i64,
        /// Prerequisite task ids (repeat or comma-separate)
        #[arg(long, value_delimiter = ',', required_unless_present_any = ["until", "for_"], conflicts_with_all = ["until", "for_"])]
        on: Vec<i64>,
        /// Wake time (RFC3339, e.g. 2026-10-29T20:00Z)
        #[arg(long, conflicts_with = "for_")]
        until: Option<String>,
        /// Wake after a duration (e.g. 90m, 2h, 1d)
        #[arg(long = "for")]
        for_: Option<String>,
        /// What to check or do when it resumes
        #[arg(long)]
        note: String,
    },
    /// Show or edit a task's prerequisites and dependents
    ///
    /// Shows blocked_by and blocks; --add or --remove edges first, in one
    /// transaction
    Deps {
        id: i64,
        /// Prerequisite ids to add (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        add: Vec<i64>,
        /// Prerequisite ids to remove (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        remove: Vec<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Correct a task's escalation class and/or its workload
    ///
    /// The escalation class of the latest episode unless --episode
    Classify {
        id: i64,
        #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(db::ESCALATION_CLASSES))]
        escalation: Option<String>,
        /// Which escalation episode to classify, 1-based in `axe task log` order
        /// (each entry into escalated starts one). Default: the latest
        #[arg(long, requires = "escalation", value_parser = clap::value_parser!(i64).range(1..))]
        episode: Option<i64>,
        #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(db::WORKLOADS))]
        workload: Option<String>,
    },
    /// Shield a non-repeatable step (merge, deploy) from rollout aborts
    ///
    /// Marks this task's live run as inside a non-repeatable step (merge,
    /// deploy, migration): a rollout drain waits for it instead of aborting it
    Protect {
        id: i64,
        /// The step is over; the run can be aborted again
        #[arg(long)]
        clear: bool,
        /// What the step is
        #[arg(long)]
        note: Option<String>,
    },
    /// Force-stop a run and hold its task; succeeds only after confirmation
    Abort {
        id: i64,
        /// Pin a retry to this run (default: latest run)
        #[arg(long)]
        run: Option<i64>,
        /// Seconds to wait for confirmed termination
        #[arg(long, default_value_t = 60)]
        timeout: u64,
    },
}

#[derive(Subcommand)]
enum ContextCmd {
    /// What a task's (or with --bot, a bot's) run includes from the doc
    /// store, from which scope, and why (repo > owner > label > global; an
    /// earlier label wins over a later one; policy and a repo's own skills
    /// are not overridable)
    Explain {
        #[arg(required_unless_present = "bot", conflicts_with = "bot")]
        id: Option<i64>,
        /// A bot's runs: its repos, owner:bot:<name>, its labels in order,
        /// global
        #[arg(long)]
        bot: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum DocCmd {
    /// Write a doc from a file or stdin, or a folder (e.g. a skill: SKILL.md
    /// plus files) from a directory; each write that changes something is a
    /// new version
    Set {
        /// Doc or folder path, e.g. notes/plan.md or skills/review
        path: String,
        /// File or directory to read (default: stdin)
        src: Option<PathBuf>,
        /// Only write if the doc is still at this version (else: conflict)
        #[arg(long, conflicts_with = "new")]
        base: Option<String>,
        /// Only write if the doc does not exist yet
        #[arg(long)]
        new: bool,
        /// Change message
        #[arg(long, short)]
        message: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Print a doc (or write it, or a folder, to --output), or its share link
    Show {
        path: String,
        /// Print only its share link: the full page `<web>/d/<path>`
        /// (needs the server's `[server] domain`)
        #[arg(long, conflicts_with_all = ["version", "output", "json"])]
        link: bool,
        /// A past version (default: current)
        #[arg(long)]
        version: Option<String>,
        /// File to write a doc to, or directory to write a folder into
        #[arg(long, short)]
        output: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// List docs (under a prefix), or the docs attached to a scope
    List {
        prefix: Option<String>,
        /// global, label:<name>, owner:<name> (a bot's: owner:bot:<name>) or
        /// repo:<name>
        #[arg(long)]
        scope: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Versions of a doc or folder, newest first
    Log {
        path: String,
        #[arg(long)]
        json: bool,
    },
    /// Unified diff between two versions (default: the last change)
    Diff {
        path: String,
        /// Older version (default: the one before TO)
        from: Option<String>,
        /// Newer version (default: current)
        to: Option<String>,
    },
    /// Attach a doc or folder to a scope
    Attach {
        path: String,
        /// global, label:<name>, owner:<name> (a bot's: owner:bot:<name>) or
        /// repo:<name>
        scope: String,
    },
    /// Detach a doc or folder from a scope
    Detach { path: String, scope: String },
    /// Remove a doc, or a folder and every doc under it: a new version that
    /// deletes it, so `axe doc log` keeps its history. Refused while a scope
    /// attaches it (or a path under it) unless --detach
    Rm {
        path: String,
        /// Also detach it, and paths under it, from every scope
        #[arg(long)]
        detach: bool,
        #[arg(long)]
        json: bool,
    },
    /// Comments on a doc (its page's threads): list, show, add, reply,
    /// resolve, reopen, remove, or ask a bot to handle the open ones
    Comment {
        #[command(subcommand)]
        command: DocCommentCmd,
    },
}

#[derive(Subcommand)]
enum DocCommentCmd {
    /// A doc's comments: each with its anchor, the version it was left on,
    /// where it sits in the version shown (default current) and its thread
    List {
        path: String,
        /// open, resolved, stale, unresolved (open and stale) or all
        #[arg(long, default_value = "unresolved")]
        state: String,
        /// Place the comments in this version (default: current)
        #[arg(long)]
        version: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// One comment with its anchor, placement and thread
    Show {
        id: i64,
        #[arg(long)]
        json: bool,
    },
    /// Comment on a doc: on the whole doc (default), on quoted text
    /// (--quote), or on a section (--section alone). Quote and section
    /// comments are on Markdown docs only
    Add {
        path: String,
        /// Comment text
        #[arg(long, conflicts_with = "file", required_unless_present = "file")]
        body: Option<String>,
        /// Read the text from a file (`-`: stdin)
        #[arg(long)]
        file: Option<PathBuf>,
        /// The text the comment is on, as it reads on the page
        #[arg(long)]
        quote: Option<String>,
        /// The heading of the section it is on (with --quote: the section
        /// to look in)
        #[arg(long)]
        section: Option<String>,
        /// The version it is left on (default: current)
        #[arg(long)]
        version: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Reply in a comment's thread
    Reply {
        id: i64,
        /// Reply text
        #[arg(long, conflicts_with = "file", required_unless_present = "file")]
        body: Option<String>,
        /// Read the reply from a file (`-`: stdin)
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Resolve a comment (open or stale), with an optional note in its thread
    Resolve {
        id: i64,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Open a resolved comment again
    Reopen {
        id: i64,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Remove a comment with its whole thread, or one reply (--reply).
    /// Only its author or the owner may
    Rm {
        id: i64,
        /// Remove only this reply of the thread (its id: `show --json`)
        #[arg(long)]
        reply: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Ask a bot to handle a doc's open comments: one wake in its
    /// background with a note naming them (the portal's Ask a bot)
    Ask {
        path: String,
        /// The bot to ask (required: `axe bot list` shows them)
        #[arg(long)]
        bot: Option<String>,
        /// Extra words for the bot, before the list of comments
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

/// Text from `--body` or `--file` (`-`: stdin).
fn body_or_file(body: &Option<String>, file: &Option<PathBuf>) -> Result<String> {
    Ok(match (body, file) {
        (Some(b), _) => b.clone(),
        (None, Some(p)) if p.as_os_str() == "-" => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).context("read stdin")?;
            s
        }
        (None, Some(p)) => {
            std::fs::read_to_string(p).with_context(|| format!("read {}", p.display()))?
        }
        (None, None) => anyhow::bail!("give --body or --file"),
    })
}

/// One doc comment for a reader that acts on it: id, state, kind, author,
/// the version it was left on, its anchor (section, quote with context),
/// where it sits now, its body and its thread (each entry's author).
fn print_doc_comment(cm: &Value) {
    let s = |v: &Value| v.as_str().unwrap_or("").to_string();
    let one = |t: &str| one_line(t).split_whitespace().collect::<Vec<_>>().join(" ");
    let path = s(&cm["path"]);
    println!(
        "#{}  {}  {}  by {}  {}  (left on version {})",
        cm["id"],
        s(&cm["state"]),
        s(&cm["kind"]),
        s(&cm["author"]),
        s(&cm["created_at"]),
        short(&cm["version"])
    );
    let a = &cm["anchor"];
    let section = |v: &Value| format!("\"{}\"", one(&s(&v["text"])));
    match cm["kind"].as_str() {
        Some("line") => {
            if a["section"].is_object() {
                println!("  section: {}", section(&a["section"]));
            }
            println!("  quote:   \"{}\"", one(&s(&a["quote"])));
        }
        Some("section") => println!("  section: {}", section(&a["section"])),
        _ => println!("  general: the whole doc"),
    }
    let p = &cm["placement"];
    if p.is_object() && cm["kind"] != "general" {
        let now = short(&p["version"]);
        let left = s(&cm["version"]);
        let line = match p["status"].as_str() {
            Some("anchored") => format!("now:     found in version {now}"),
            Some("changed") => format!(
                "now:     original text changed; on section {} in version {now} (old text: axe doc show {path} --version {})",
                section(&p["section"]),
                &left[..left.len().min(12)]
            ),
            _ => format!(
                "now:     outdated: its anchor is gone in version {now} (left on: axe doc show {path} --version {})",
                &left[..left.len().min(12)]
            ),
        };
        println!("  {line}");
    }
    for l in s(&cm["body"]).lines() {
        println!("  > {}", continued(l));
    }
    for r in cm["replies"].as_array().into_iter().flatten() {
        let what = match r["kind"].as_str().unwrap_or("") {
            "reply" => "replied",
            "resolve" => "resolved",
            "reopen" => "reopened",
            "stale" => "marked it outdated",
            "unstale" => "found it again",
            k => k,
        };
        println!("  - {} {what} {}", s(&r["author"]), s(&r["created_at"]));
        for l in s(&r["body"]).lines() {
            println!("      {}", continued(l));
        }
    }
}

fn run_doc_comment(c: &Client, command: &DocCommentCmd) -> Result<()> {
    use axe_service::ops::doc as op;
    let (v, json): (Value, bool) = match command {
        DocCommentCmd::List {
            path,
            state,
            version,
            json,
        } => {
            let mut q = vec![("path", path.as_str()), ("state", state.as_str())];
            if let Some(v) = version {
                q.push(("version", v.as_str()));
            }
            let v: Value = c.get_private(&op::COMMENTS.url(&[]), &q)?;
            if *json {
                return print_json(&v);
            }
            let list = v["comments"].as_array().cloned().unwrap_or_default();
            println!(
                "{} comment{} on {path} ({state}; placed in version {})",
                list.len(),
                if list.len() == 1 { "" } else { "s" },
                match short(&v["version"]) {
                    "" => "-",
                    s => s,
                }
            );
            for cm in &list {
                println!();
                print_doc_comment(cm);
            }
            return Ok(());
        }
        DocCommentCmd::Show { id, json } => (
            c.get_private(&op::COMMENT_SHOW.url(&[&id.to_string()]), &[])?,
            *json,
        ),
        DocCommentCmd::Add {
            path,
            body,
            file,
            quote,
            section,
            version,
            json,
        } => {
            let text = body_or_file(body, file)?;
            let heading = section.as_ref().map(|t| crate::doc_comment::Section {
                id: crate::doc_comment::slugify(&crate::doc_comment::key(t)),
                text: t.clone(),
            });
            let (kind, anchor) = match (quote, heading) {
                (Some(q), h) => (
                    crate::doc_comment::Kind::Line,
                    crate::doc_comment::Anchor {
                        quote: Some(q.clone()),
                        section: h,
                        ..Default::default()
                    },
                ),
                (None, Some(h)) => (
                    crate::doc_comment::Kind::Section,
                    crate::doc_comment::Anchor {
                        section: Some(h),
                        ..Default::default()
                    },
                ),
                (None, None) => (
                    crate::doc_comment::Kind::General,
                    crate::doc_comment::Anchor::default(),
                ),
            };
            let add = op::CommentAdd {
                path: path.clone(),
                version: version.clone(),
                kind,
                anchor,
                body: text,
            };
            (
                c.send(
                    op::COMMENT_ADD.method(),
                    &op::COMMENT_ADD.url(&[]),
                    serde_json::to_value(add)?,
                )?,
                *json,
            )
        }
        DocCommentCmd::Reply {
            id,
            body,
            file,
            json,
        } => (
            c.send(
                op::COMMENT_REPLY.method(),
                &op::COMMENT_REPLY.url(&[&id.to_string()]),
                serde_json::to_value(op::CommentNote {
                    body: Some(body_or_file(body, file)?),
                    note: None,
                })?,
            )?,
            *json,
        ),
        DocCommentCmd::Resolve { id, note, json } | DocCommentCmd::Reopen { id, note, json } => {
            let target = if matches!(command, DocCommentCmd::Resolve { .. }) {
                &op::COMMENT_RESOLVE
            } else {
                &op::COMMENT_REOPEN
            };
            (
                c.send(
                    target.method(),
                    &target.url(&[&id.to_string()]),
                    serde_json::to_value(op::CommentNote {
                        body: None,
                        note: note.clone(),
                    })?,
                )?,
                *json,
            )
        }
        DocCommentCmd::Rm { id, reply, json } => {
            let v: Value = c.send(
                op::COMMENT_RM.method(),
                &op::COMMENT_RM.url(&[&id.to_string()]),
                serde_json::to_value(op::CommentRm { reply: *reply })?,
            )?;
            if *json {
                return print_json(&v);
            }
            match reply {
                Some(r) => println!("removed reply {r} of comment #{id}"),
                None => {
                    let n = v["replies"].as_u64().unwrap_or(0);
                    println!(
                        "removed comment #{id} on {} with its thread ({n} entr{})",
                        v["path"].as_str().unwrap_or(""),
                        if n == 1 { "y" } else { "ies" }
                    );
                }
            }
            return Ok(());
        }
        DocCommentCmd::Ask {
            path,
            bot,
            note,
            json,
        } => {
            // Explicit over implicit (owner msg #9747): no default bot.
            let Some(bot) = bot.as_deref().map(str::trim).filter(|b| !b.is_empty()) else {
                anyhow::bail!(
                    "--bot is required: name the bot to hand the comments to (`axe bot list` shows them)"
                );
            };
            let bot = bot.strip_prefix("bot:").unwrap_or(bot);
            let list: Value = c.get_private(
                &op::COMMENTS.url(&[]),
                &[("path", path.as_str()), ("state", "unresolved")],
            )?;
            let open: Vec<i64> = list["comments"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["id"].as_i64())
                .collect();
            if open.is_empty() {
                anyhow::bail!("{path} has no open comments to hand to a bot");
            }
            let link = c
                .get_private::<Value>(&op::SHOW.url(&[]), &[("path", path.as_str())])
                .ok()
                .and_then(|d| d["url"].as_str().map(str::to_string));
            let mut text = crate::doc_comment::ask_note(path, &open, link.as_deref());
            if let Some(n) = note.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                text = format!("{n}\n\n{text}");
            }
            let v: Value = c
                .send(
                    "POST",
                    &format!("/api/bots/{bot}/wakes"),
                    json!({"now": true, "note": text, "client": HEADLESS_CLI,
                        "client_version": axe_core::version::VERSION}),
                )
                .with_context(|| format!("ask bot {bot} (`axe bot list` shows the bots)"))?;
            if *json {
                return print_json(
                    &json!({"bot": bot, "wake": v["wake"], "due_at": v["due_at"],
                    "comments": open, "note": text}),
                );
            }
            println!(
                "asked {bot} to handle {} open comment{} on {path} (wake {})",
                open.len(),
                if open.len() == 1 { "" } else { "s" },
                v["wake"]
            );
            return Ok(());
        }
    };
    if json {
        return print_json(&v);
    }
    print_doc_comment(&v);
    Ok(())
}

/// Files of a folder write: every non-hidden file under `dir`.
fn read_folder(dir: &std::path::Path) -> Result<Vec<Value>> {
    fn walk(root: &std::path::Path, dir: &std::path::Path, out: &mut Vec<Value>) -> Result<()> {
        let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<Result<_, _>>()?;
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let p = e.path();
            if e.file_type()?.is_dir() {
                walk(root, &p, out)?;
            } else {
                let rel = p.strip_prefix(root)?.to_string_lossy().replace('\\', "/");
                let content = std::fs::read_to_string(&p)
                    .with_context(|| format!("read {} (docs are UTF-8 text)", p.display()))?;
                out.push(json!({"path": rel, "content": content}));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out)?;
    Ok(out)
}

fn short(v: &Value) -> &str {
    let s = v.as_str().unwrap_or("");
    &s[..s.len().min(12)]
}

fn run_doc(c: &Client, command: &DocCmd) -> Result<()> {
    use axe_service::ops::doc as op;
    match command {
        DocCmd::Set {
            path,
            src,
            base,
            new,
            message,
            json,
        } => {
            let mut req = op::Set {
                path: path.clone(),
                message: message.clone().unwrap_or_default(),
                ..Default::default()
            };
            match src {
                Some(p) if p.is_dir() => {
                    req.files = Some(serde_json::from_value(Value::from(read_folder(p)?))?);
                }
                Some(p) if p.as_os_str() != "-" => {
                    req.content =
                        Some(std::fs::read_to_string(p).with_context(|| {
                            format!("read {} (docs are UTF-8 text)", p.display())
                        })?);
                }
                _ => {
                    let mut s = String::new();
                    std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)
                        .context("read stdin (docs are UTF-8 text)")?;
                    req.content = Some(s);
                }
            }
            if *new {
                req.base = Some(String::new());
            } else if let Some(b) = base {
                req.base = Some(b.clone());
            }
            let v: Value = c.send(
                op::SET.method(),
                &op::SET.url(&[]),
                serde_json::to_value(req)?,
            )?;
            if *json {
                return print_json(&v);
            }
            let state = if v["changed"] == true {
                "written"
            } else {
                "unchanged"
            };
            println!("{}  {}  {state}", v["version"].as_str().unwrap_or(""), path);
            if let Some(url) = v["url"].as_str() {
                println!("{url}");
            }
        }
        DocCmd::Show {
            path,
            link,
            version,
            output,
            json,
        } => {
            let v: Value = match version {
                Some(v) => c.get_private(
                    &op::SHOW.url(&[]),
                    &[("path", path.as_str()), ("version", v.as_str())],
                )?,
                None => {
                    // A config that does not load only means no cache.
                    let cfg = config::default_path().and_then(|p| Config::load(&p));
                    axe_node::doc_cache::show(c, cfg.ok().as_ref(), path)?
                }
            };
            if *link {
                let url = v["url"].as_str().context(
                    "no share link: the server has no [server] domain (control plane off)",
                )?;
                println!("{url}");
                return Ok(());
            }
            if *json {
                return print_json(&v);
            }
            if let Some(content) = v["content"].as_str() {
                match output {
                    Some(p) => std::fs::write(p, content)?,
                    None => print!("{content}"),
                }
                return Ok(());
            }
            let files = v["files"].as_array().cloned().unwrap_or_default();
            match output {
                Some(dir) => {
                    for f in &files {
                        let rel = crate::doc::check_path(f["path"].as_str().unwrap_or(""))?;
                        let p = dir.join(&rel);
                        if let Some(parent) = p.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        std::fs::write(&p, f["content"].as_str().unwrap_or(""))?;
                    }
                }
                None => {
                    for f in &files {
                        println!("==> {} <==", f["path"].as_str().unwrap_or(""));
                        print!("{}", f["content"].as_str().unwrap_or(""));
                    }
                }
            }
        }
        DocCmd::List {
            prefix,
            scope,
            json,
        } => {
            if let Some(s) = scope {
                let v: Vec<Value> = c.get_private(&op::ATTACHMENTS.url(&[]), &[("scope", s)])?;
                if *json {
                    return print_json(&v);
                }
                for a in &v {
                    let gone = if a["exists"] == false {
                        "  (missing)"
                    } else {
                        ""
                    };
                    println!("{}{gone}", a["path"].as_str().unwrap_or(""));
                }
                return Ok(());
            }
            let q: Vec<(&str, &str)> = prefix.iter().map(|p| ("prefix", p.as_str())).collect();
            let v: Vec<Value> = c.get_private(&op::LIST.url(&[]), &q)?;
            if *json {
                return print_json(&v);
            }
            for d in &v {
                println!(
                    "{}  {:>8}  {}  {}",
                    short(&d["version"]),
                    d["size"],
                    d["updated_at"].as_str().unwrap_or("-"),
                    d["path"].as_str().unwrap_or("")
                );
            }
        }
        DocCmd::Log { path, json } => {
            let v: Vec<Value> = c.get_private(&op::LOG.url(&[]), &[("path", path.as_str())])?;
            if *json {
                return print_json(&v);
            }
            for e in &v {
                println!(
                    "{}  {}  {}  {}",
                    short(&e["version"]),
                    e["at"].as_str().unwrap_or(""),
                    e["author"].as_str().unwrap_or(""),
                    continued(e["message"].as_str().unwrap_or(""))
                );
            }
        }
        DocCmd::Diff { path, from, to } => {
            let mut q = vec![("path", path.as_str())];
            if let Some(f) = from {
                q.push(("from", f.as_str()));
            }
            if let Some(t) = to {
                q.push(("to", t.as_str()));
            }
            let v: Value = c.get_private(&op::DIFF.url(&[]), &q)?;
            print!("{}", v["diff"].as_str().unwrap_or(""));
        }
        DocCmd::Attach { path, scope } | DocCmd::Detach { path, scope } => {
            let (verb, target) = if matches!(command, DocCmd::Attach { .. }) {
                ("attach", &op::ATTACH)
            } else {
                ("detach", &op::DETACH)
            };
            let v: Value = c.send(
                target.method(),
                &target.url(&[]),
                serde_json::to_value(op::Attach {
                    path: path.clone(),
                    scope: scope.clone(),
                })?,
            )?;
            let what = if v["changed"] == true {
                format!("{verb}ed")
            } else {
                "unchanged".into()
            };
            println!(
                "{} {} {what}",
                v["path"].as_str().unwrap_or(""),
                v["scope"].as_str().unwrap_or("")
            );
        }
        DocCmd::Comment { command } => run_doc_comment(c, command)?,
        DocCmd::Rm { path, detach, json } => {
            let v: Value = c.send(
                op::RM.method(),
                &op::RM.url(&[path]),
                serde_json::to_value(op::Rm { detach: *detach })?,
            )?;
            if *json {
                return print_json(&v);
            }
            let files = v["files"].as_array().map_or(0, Vec::len);
            println!(
                "{} removed ({files} file{}) at {}",
                v["path"].as_str().unwrap_or(""),
                if files == 1 { "" } else { "s" },
                short(&v["version"])
            );
            for a in v["detached"].as_array().into_iter().flatten() {
                println!(
                    "  detached {} from {}",
                    a["path"].as_str().unwrap_or(""),
                    a["scope"].as_str().unwrap_or("")
                );
            }
        }
    }
    Ok(())
}

#[derive(Subcommand)]
enum BlobCmd {
    /// Store a file; prints its sha256 (the same bytes are stored once)
    Add {
        file: PathBuf,
        /// Content type (default: from the file extension)
        #[arg(long = "type")]
        content_type: Option<String>,
        /// Also print a signed link that lasts this long (e.g. 1h, 7d)
        #[arg(long)]
        link: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Write a blob to a file, or to stdout
    Show {
        sha256: String,
        #[arg(long, short)]
        output: Option<PathBuf>,
    },
    /// List stored blobs
    List {
        #[arg(long)]
        json: bool,
    },
    /// Print a signed link that opens the blob without the token until it expires
    Link {
        sha256: String,
        /// Lifetime: 90s, 10m, 4h, 7d (at most 7d)
        #[arg(long, default_value = "24h")]
        ttl: String,
        /// File name shown when the link opens
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

/// Signs a link for `sha`. Its `url` is on the server's blob site, and null
/// when the server has no `[server] domain` (control plane off): no link
/// is guessed from this client's server address.
fn blob_link(c: &Client, sha: &str, ttl: &str, name: Option<&str>) -> Result<Value> {
    use axe_service::ops::blob as op;
    let ttl = crate::bot::parse_duration(ttl)?;
    c.send(
        op::LINK.method(),
        &op::LINK.url(&[sha]),
        serde_json::to_value(op::Link {
            ttl,
            name: name.map(str::to_string),
        })?,
    )
}

/// Why a signed link has no URL.
const NO_LINK_URL: &str =
    "no link: the server has no [server] domain (control plane off); send the file instead";

fn run_blob(c: &Client, command: &BlobCmd) -> Result<()> {
    match command {
        BlobCmd::Add {
            file,
            content_type,
            link,
            json,
        } => {
            let ct = content_type.clone().unwrap_or_else(|| {
                crate::blob::guess_content_type(&file.to_string_lossy()).to_string()
            });
            let mut v = c.put_blob(file, &ct)?;
            if let Some(ttl) = link {
                let name = file.file_name().map(|n| n.to_string_lossy().into_owned());
                let sha = v["sha256"].as_str().unwrap_or("").to_string();
                v["link"] = blob_link(c, &sha, ttl, name.as_deref())?;
            }
            if *json {
                return print_json(&v);
            }
            println!("{}", v["sha256"].as_str().unwrap_or(""));
            match v["link"]["url"].as_str() {
                Some(url) => println!("{url}"),
                None if link.is_some() => eprintln!("{NO_LINK_URL}"),
                None => {}
            }
        }
        BlobCmd::Show { sha256, output } => {
            crate::blob::check_sha(sha256)?;
            let path = format!("/api/blobs/{sha256}");
            match output {
                Some(p) => {
                    let tmp = p.with_extension("axe-partial");
                    let result = std::fs::File::create(&tmp)
                        .map_err(anyhow::Error::from)
                        .and_then(|mut f| c.download(&path, &mut f));
                    match result {
                        Ok(_) => std::fs::rename(&tmp, p)?,
                        Err(e) => {
                            let _ = std::fs::remove_file(&tmp);
                            return Err(e);
                        }
                    }
                }
                None => {
                    let stdout = std::io::stdout();
                    c.download(&path, &mut stdout.lock())?;
                }
            }
        }
        BlobCmd::List { json } => {
            let v: Vec<Value> = c.get_private(&axe_service::ops::blob::LIST.url(&[]), &[])?;
            if *json {
                return print_json(&v);
            }
            for b in &v {
                println!(
                    "{}  {:>12}  {}  {}",
                    b["sha256"].as_str().unwrap_or(""),
                    b["size"],
                    b["created_at"].as_str().unwrap_or("-"),
                    b["content_type"].as_str().unwrap_or("")
                );
            }
        }
        BlobCmd::Link {
            sha256,
            ttl,
            name,
            json,
        } => {
            crate::blob::check_sha(sha256)?;
            let v = blob_link(c, sha256, ttl, name.as_deref())?;
            if *json {
                return print_json(&v);
            }
            println!("{}", v["url"].as_str().context(NO_LINK_URL)?);
        }
    }
    Ok(())
}

/// How long `axe workspace` waits for the server host's DNS lookup.
const WORKSPACE_DNS_SECS: u64 = 10;
/// How long `axe admission hold|release` waits for the node to report it.
const HOLD_CONFIRM: std::time::Duration = std::time::Duration::from_secs(20);

/// Longest body line `axe task log` prints without `--full`.
const LOG_LINE_MAX: usize = 300;

/// Reads a `--*-file` argument; `-` reads stdin.
/// A JSON file for `axe bot add` or `axe goal add`.
fn json_file<T: serde::de::DeserializeOwned>(file: &PathBuf) -> Result<T> {
    serde_json::from_str(&read_file(file)?).with_context(|| format!("parse {}", file.display()))
}

fn read_file(p: &PathBuf) -> Result<String> {
    if p.as_os_str() == "-" {
        let mut s = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).context("read stdin")?;
        return Ok(s);
    }
    std::fs::read_to_string(p).with_context(|| format!("read {}", p.display()))
}

fn detail_arg(detail: Option<String>, file: Option<PathBuf>) -> Result<Option<String>> {
    match (detail, file) {
        (Some(d), _) => Ok(Some(d)),
        (None, Some(f)) => read_file(&f).map(Some),
        (None, None) => Ok(None),
    }
}

/// `axe transcribe`: reads voice file `file` (bounded like a voice
/// message) and runs installed model `model` (default: the built-in one)
/// on it in `language` (`auto` detects it). A model not installed is a
/// failure naming `axe stt install`; SIGTERM or Ctrl-C kills the engine.
fn transcribe_file(
    file: &std::path::Path,
    model: Option<&str>,
    language: &str,
) -> Result<transcribe::Transcript> {
    use std::io::Read;
    let id = model.unwrap_or(transcribe::DEFAULT_MODEL);
    if id == transcribe::PARAKEET {
        anyhow::bail!("{id} runs only in Axe Desktop's voice input");
    }
    let platform = transcribe::Platform::current();
    let spec = transcribe::supported(&platform)
        .into_iter()
        .find(|m| m.id == id)
        .with_context(|| {
            format!("speech model {id:?} is not supported on this machine (axe stt list --local)")
        })?;
    let f = std::fs::File::open(file).with_context(|| format!("open {}", file.display()))?;
    let mut audio = Vec::new();
    f.take(transcribe::MAX_AUDIO_BYTES as u64 + 1)
        .read_to_end(&mut audio)
        .with_context(|| format!("read {}", file.display()))?;
    if audio.len() > transcribe::MAX_AUDIO_BYTES {
        anyhow::bail!(
            "{} is over the {} byte limit",
            file.display(),
            transcribe::MAX_AUDIO_BYTES
        );
    }
    let cache = transcribe::default_dir().context("no cache folder for the speech engine")?;
    let mut engine = transcribe::Local::new(spec, cache);
    engine.language = spec
        .languages
        .iter()
        .find(|l| **l == language)
        .map(|l| l.to_string());
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&stop))?;
    signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&stop))?;
    engine.cancel = Some(stop);
    Ok(transcribe::transcribe(&engine, &audio))
}

fn print_json<T: serde::Serialize>(v: &T) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(v)?);
    Ok(())
}

/// `GET /api/tasks` with the filters `q`, for `axe task list`. `slim` asks for
/// the rows without their specs, so `detail` is empty.
fn list_tasks(
    c: &Client,
    q: &[(&str, &str)],
    search: Option<&str>,
    slim: bool,
) -> Result<Vec<db::Task>> {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Rows {
        /// Also what a server before `fields` answers to every request.
        Full(Vec<db::Task>),
        Slim(db::TaskList),
    }
    let url = axe_service::ops::task::LIST.url(&[]);
    let fetch = |search: Option<&str>| -> Result<Vec<db::Task>> {
        let mut q = q.to_vec();
        if slim {
            q.push(("fields", "list"));
        }
        if let Some(s) = search {
            q.push(("q", s));
        }
        Ok(match c.get(&url, &q)? {
            Rows::Full(tasks) => tasks
                .into_iter()
                // A server before `fields` ignores `q` too.
                .filter(|t| search.is_none_or(|s| t.matches(s)))
                .collect(),
            Rows::Slim(list) => list.tasks.into_iter().map(db::Task::from).collect(),
        })
    };
    let Some(s) = search else {
        return fetch(None);
    };
    match fetch(Some(s)) {
        // A v0.17 or older server searches only for ids: pick their rows here.
        Err(e)
            if e.downcast_ref::<ClientError>().is_some_and(|e| {
                e.code == Some(400) && e.message.contains("q needs fields=id")
            }) =>
        {
            let mut q = q.to_vec();
            q.extend([("fields", "id"), ("q", s)]);
            let ids: std::collections::HashSet<i64> = c.get(&url, &q)?;
            let mut tasks = fetch(None)?;
            tasks.retain(|t| ids.contains(&t.id));
            Ok(tasks)
        }
        r => r,
    }
}

fn print_table(tasks: &[db::Task]) {
    let rows: Vec<[String; 5]> = tasks
        .iter()
        .map(|t| {
            [
                t.id.to_string(),
                match t.labels.is_empty() {
                    true => "-".into(),
                    false => one_line(&t.labels.join(",")),
                },
                dispatch::list_label(t),
                t.runs.to_string(),
                one_line(&t.title),
            ]
        })
        .collect();
    let header = ["ID", "LABELS", "STATE", "RUNS", "TITLE"].map(String::from);
    let mut widths = [0usize; 4];
    for r in std::iter::once(&header).chain(&rows) {
        for (w, c) in widths.iter_mut().zip(r.iter()) {
            *w = (*w).max(c.chars().count());
        }
    }
    for r in std::iter::once(&header).chain(&rows) {
        let mut line = String::new();
        for (w, c) in widths.iter().zip(r.iter()) {
            line.push_str(&format!("{c:<w$}  "));
        }
        line.push_str(&r[4]);
        println!("{line}");
    }
}

/// Why ready work is not starting, when admission is held or paused.
fn admission_wait(a: &Value) -> Option<String> {
    if !a["hold"].is_null() && a["admitting"] == false {
        return Some(format!(
            "{}; starts automatically when the hold ends",
            a["reason"].as_str().unwrap_or("admission hold")
        ));
    }
    if a["draining"] == true && a["admitting"] == false {
        return Some(format!(
            "{}; starts automatically after the restart",
            a["reason"].as_str().unwrap_or("node draining")
        ));
    }
    if a["enabled"] != true || a["admitting"] == true {
        return None;
    }
    if a["restarting"] == true {
        return Some(format!(
            "{}; starts automatically once the node has a CPU window",
            a["reason"].as_str().unwrap_or("node restarting")
        ));
    }
    Some(format!(
        "resource admission paused ({}); starts automatically when pressure clears",
        a["reason"].as_str().unwrap_or("unknown")
    ))
}

/// `used/total` slot lines; absent with an older dispatcher.
fn format_pools(a: &Value) -> String {
    let p = &a["pools"];
    if p.is_null() {
        return String::new();
    }
    let total = |v: &Value| v.as_u64().map_or("?".to_string(), |n| n.to_string());
    let bots = &p["bots"];
    let note = if bots["configured"].is_null() {
        " (one per active bot)"
    } else {
        ""
    };
    format!(
        "tasks:  {}/{} slots\nbots:   {}/{} slots{note}\n",
        p["tasks"]["used"].as_u64().unwrap_or(0),
        total(&p["tasks"]["total"]),
        bots["used"].as_u64().unwrap_or(0),
        total(&bots["total"]),
    )
}

/// The bot run decision (hard floor), when the node reports one.
fn format_bot_admission(a: &Value) -> String {
    match a["bots_admitting"].as_bool() {
        Some(true) => "bots: admitting bot runs (only the hard floor holds them)\n".into(),
        Some(false) => format!(
            "bots: held at the hard floor ({})\n",
            a["bots_reason"].as_str().unwrap_or("unknown")
        ),
        None => String::new(),
    }
}

/// The manual hold line, when the node reports one.
fn format_hold(a: &Value) -> String {
    let h = &a["hold"];
    if h.is_null() {
        return String::new();
    }
    if let Some(e) = h["error"].as_str() {
        return format!("hold: task admission held, hold file unreadable: {e}\n");
    }
    let mut s = format!(
        "hold: no new task sessions until {}",
        h["until"].as_str().unwrap_or("?")
    );
    if let Some(r) = h["reason"].as_str() {
        s.push_str(&format!(" ({r})"));
    }
    if let Some(by) = h["set_by"].as_str() {
        s.push_str(&format!(", set by {by}"));
    }
    if let Some(t) = h["task"].as_i64() {
        s.push_str(&format!(" for task {t}"));
    }
    if let Some(at) = h["set_at"].as_str() {
        s.push_str(&format!(" at {at}"));
    }
    s.push('\n');
    s
}

fn format_admission(a: &Value) -> String {
    if a["admitting"].is_null() {
        return format!("admission: {}\n", a["reason"].as_str().unwrap_or("unknown"));
    }
    if a["enabled"] != true {
        let head = if a["hold"].is_null() && a["admitting"] != false {
            "admission: not gated (no [resources] in the node config)\n".to_string()
        } else {
            format!(
                "admission: paused ({})\n",
                a["reason"].as_str().unwrap_or("unknown")
            )
        };
        return format!("{head}{}{}", format_hold(a), format_pools(a));
    }
    let mut s = match a["admitting"].as_bool() {
        Some(true) => "admission: admitting new sessions\n".to_string(),
        _ => format!(
            "admission: paused ({})\n",
            a["reason"].as_str().unwrap_or("unknown")
        ),
    };
    s.push_str(&format_hold(a));
    s.push_str(&format_bot_admission(a));
    s.push_str(&format_pools(a));
    for sig in a["signals"].as_array().into_iter().flatten() {
        s.push_str(&format!(
            "{:<7} {:<12} {:<34} pause {:<28} resume {}\n",
            sig["name"].as_str().unwrap_or("?"),
            sig["level"].as_str().unwrap_or("?"),
            sig["reading"].as_str().unwrap_or("?"),
            sig["pause"].as_str().unwrap_or("?"),
            sig["resume"].as_str().unwrap_or("?"),
        ));
    }
    if let Some(at) = a["checked_at"].as_str() {
        s.push_str(&format!(
            "checked: {at} ({}s ago)\n",
            a["age_seconds"].as_u64().unwrap_or(0)
        ));
    }
    s
}

/// Where `axe form ask` puts a form (`--channel`): more can come later.
const FORM_CHANNELS: [&str; 2] = ["chat", "tg"];

#[derive(Subcommand, Clone)]
enum FormCmd {
    /// Ask for a form: prints its one-off link and puts it where the owner
    /// answers (--channel): a form card in an axe chat (axe Desktop fills it
    /// in) or a Telegram Mini App button. The values go to this task
    /// ($AXE_TASK) or bot ($AXE_BOT) as files in $AXE_SECRETS_DIR, or to a
    /// git credential
    Ask {
        /// Where the owner answers: chat (a form card in an axe chat: the
        /// run's chat, $AXE_BOT_CONTEXT, or --chat) or tg (a Telegram button
        /// from --bot)
        #[arg(long, value_name = "CHANNEL", value_parser = FORM_CHANNELS)]
        channel: String,
        /// With --channel chat: the chat that gets the card (7, c7 or
        /// axe_chat:7; default: the run's axe_chat context). The sender
        /// (this bot, or the task's owner bot) must be a member
        #[arg(long, value_name = "CHAT")]
        chat: Option<String>,
        /// What the values are for, shown to the owner
        #[arg(long)]
        purpose: String,
        /// NAME:TYPE[:FLAG...], repeatable. TYPE: secret, text, code,
        /// choice=A|B, file. FLAG: required, max=BYTES, env=VAR (also set on
        /// the target's later runs), label=TEXT; a format the page and node
        /// check: prefix=TEXT, len=MIN..MAX (characters), chars=digits|nospace.
        /// Example: token:secret:required:env=DEPLOY_TOKEN:chars=nospace
        #[arg(long = "field", value_name = "NAME:TYPE[:FLAG...]", required = true)]
        fields: Vec<String>,
        /// A git credential for https://HOST instead, used by the
        /// node's clones and fetches (fields token and, optionally, username)
        #[arg(long, value_name = "HOST")]
        git: Option<String>,
        /// With --git: the node whose clones use it (required while 2+
        /// nodes are connected; `axe node list`)
        #[arg(long, requires = "git", value_name = "ID")]
        node: Option<String>,
        /// The task the values go to
        #[arg(long, env = "AXE_TASK")]
        task: Option<i64>,
        /// The bot the values go to, when there is no task
        #[arg(long = "for-bot", env = "AXE_BOT")]
        for_bot: Option<String>,
        /// How long the form stays open: 1m to 1h (default 15m)
        #[arg(long)]
        ttl: Option<String>,
        /// With --channel tg (required): the Telegram bot that sends the
        /// prompt; it must be able to write to the owner's private chat
        #[arg(long, required_if_eq("channel", "tg"))]
        bot: Option<String>,
        /// Then wait for the reply (as `axe form wait`)
        #[arg(long)]
        wait: bool,
        /// How long --wait waits (default: until the form expires)
        #[arg(long)]
        timeout: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// A form's state and, once delivered, where the values went
    Show {
        form: String,
        #[arg(long)]
        json: bool,
    },
    /// Wait until the form is delivered (exit 0) or expires (exit 1)
    Wait {
        form: String,
        /// Longest wait (default 15m)
        #[arg(long, default_value = "15m")]
        timeout: String,
        #[arg(long)]
        json: bool,
    },
    /// Forms the server holds (open, and finished in the last hour)
    List {
        #[arg(long)]
        json: bool,
    },
    /// Hand in a sealed reply (`sealed.v1.<form>.<data>`, or `-` for stdin)
    /// from a channel without its own hook
    Submit { sealed: String },
    /// The node key's fingerprint, read on the node host (the key
    /// is made on first use). Compare it once with the one a form shows
    Key {
        #[arg(long)]
        json: bool,
    },
    /// Set the owner's reply key for sealed messages (`axe form send`): the
    /// owner types a passphrase (12+ characters) into a sealed form and the
    /// dispatcher keeps only the key derived from it (`[forms]
    /// reply_key_file`). Run it again to replace the key; messages sealed to
    /// the old one stop opening
    ReplyKey {
        /// The Telegram bot that sends the prompt
        #[arg(long)]
        bot: String,
        /// How long the form stays open: 1m to 1h (default 15m)
        #[arg(long)]
        ttl: Option<String>,
        /// Then wait for the reply
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
    },
    /// Send the owner a sealed message on Telegram: a secret, a link or a
    /// small file (2 KiB in all), encrypted on this host to the owner's reply
    /// key (`axe form reply-key`; run it on the node host). The server
    /// and Telegram see only ciphertext and the text "<from>: <purpose>"; the
    /// owner opens it in the form page with the passphrase
    #[command(group(clap::ArgGroup::new("payload").required(true).args(["secret_file", "link", "file"])))]
    Send {
        /// The Telegram bot that sends it (it must write to the owner's
        /// private chat)
        #[arg(long)]
        bot: String,
        /// Shown in the chat as plain text: never a secret
        #[arg(long)]
        purpose: String,
        /// A secret from a file (`-` for stdin; one trailing newline is dropped)
        #[arg(long, value_name = "FILE")]
        secret_file: Option<PathBuf>,
        /// An access link the owner opens with one tap
        #[arg(long, value_name = "URL")]
        link: Option<String>,
        /// A small file the owner downloads
        #[arg(long, value_name = "FILE")]
        file: Option<PathBuf>,
        /// How long the page opens it: 1m to 24h (default 15m)
        #[arg(long)]
        ttl: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Clone)]
enum WebCmd {
    /// Mint a one-time sign-in link to the portal: it works once, within
    /// --ttl, and sets a 30-day read session in the browser that opens it.
    /// The link carries a code, never the token. Prints it, or with --tg
    /// sends it to the owner as a sealed message (`axe form send`)
    LoginLink {
        /// Send it sealed on Telegram instead of printing it
        #[arg(long)]
        tg: bool,
        /// The Telegram bot for --tg
        #[arg(long, env = "AXE_BOT")]
        bot: Option<String>,
        /// How long the link works: 1m to 1h (default 10m)
        #[arg(long)]
        ttl: Option<String>,
        /// The page it lands on after signing in: a path such as
        /// '/bots/atlas?tab=board' (a bot's board), or `board` for the board
        /// of --bot (default: the dashboard's first page)
        #[arg(long)]
        next: Option<String>,
        /// The session's role (default roles/owner): a narrower built-in
        /// role, such as roles/ops.login_minter, limits what it may do
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Clone)]
enum IamCmd {
    /// Bindings, oldest first
    List {
        /// Only this principal's (bot:<name>, agent, node:<id>, group:local_bots)
        #[arg(long)]
        principal: Option<String>,
        /// Only those on this resource (bot:<name> includes the `*` ones)
        #[arg(long)]
        resource: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Grant a role or one permission
    Grant {
        principal: String,
        #[command(flatten)]
        grant: IamGrant,
    },
    /// Revoke a role or permission granted before
    Revoke {
        principal: String,
        #[command(flatten)]
        grant: IamGrant,
    },
}

#[derive(clap::Args, Clone)]
struct IamGrant {
    /// A built-in role, e.g. roles/bot.default
    #[arg(long, conflicts_with = "perm", required_unless_present = "perm")]
    role: Option<String>,
    /// One permission, e.g. bot.reach or service.manage
    #[arg(long)]
    perm: Option<String>,
    /// What it applies to: `*` (default) or bot:<name>. For label.runtime,
    /// use label:<name> or `*`. For doc.attach use one
    /// scope: global, label:<name>, owner:<name>, repo:<name>, or policy
    #[arg(long = "on", default_value = "*")]
    on: String,
    /// Why, for the audit log and the owner's notice
    #[arg(long)]
    why: Option<String>,
}

fn binding_line(b: &Value) -> String {
    let s = |k: &str| one_line(b[k].as_str().unwrap_or("-"));
    format!(
        "{}\t{}\t{} {}\ton {}\tby {}\t{}",
        b["id"],
        s("principal"),
        s("grant_kind"),
        s("grant"),
        s("resource"),
        s("created_by"),
        s("created_at"),
    )
}

fn run_iam(c: &Client, command: IamCmd) -> Result<()> {
    let add = matches!(command, IamCmd::Grant { .. });
    match command {
        IamCmd::List {
            principal,
            resource,
            json,
        } => {
            let mut q = Vec::new();
            if let Some(p) = principal.as_deref() {
                q.push(("principal", p));
            }
            if let Some(r) = resource.as_deref() {
                q.push(("resource", r));
            }
            let v: Value = c.get("/api/iam/bindings", &q)?;
            if json {
                return print_json(&v);
            }
            for b in v["bindings"].as_array().into_iter().flatten() {
                println!("{}", binding_line(b));
            }
        }
        IamCmd::Grant { principal, grant } | IamCmd::Revoke { principal, grant } => {
            let v: Value = c.send(
                if add { "POST" } else { "DELETE" },
                "/api/iam/bindings",
                json!({"principal": principal, "role": grant.role, "perm": grant.perm,
                    "resource": grant.on, "why": grant.why}),
            )?;
            print_binding_change(&v, add);
        }
    }
    Ok(())
}

fn print_binding_change(v: &Value, add: bool) {
    let s = |k: &str| v[k].as_str().unwrap_or("-").to_string();
    let what = format!(
        "{} {} {} on {}",
        s("principal"),
        s("grant_kind"),
        s("grant"),
        s("resource")
    );
    match (v["changed"].as_bool().unwrap_or(false), add) {
        (true, true) => println!("granted: {what}"),
        (true, false) => println!("revoked: {what}"),
        (false, true) => println!("already granted: {what}"),
        (false, false) => println!("no such binding: {what}"),
    }
}

#[derive(Subcommand, Clone)]
enum AccessCmd {
    /// Who may reach (wake, message) a bot, and its policy: owner_only,
    /// allowlist or local_bots
    Show {
        bot: String,
        #[arg(long)]
        json: bool,
    },
    /// Let a principal reach a bot: grants it bot.reach on bot:<bot>
    /// (`local_bots`: every local bot)
    Allow {
        bot: String,
        /// bot:<name> (or a bare bot name), agent, or local_bots
        principal: String,
        /// Why, for the audit log and the owner's notice
        #[arg(long)]
        why: Option<String>,
    },
    /// Take back what `allow` granted
    Deny {
        bot: String,
        principal: String,
        #[arg(long)]
        why: Option<String>,
    },
    /// Cross-bot wakes of the last days, each with the `allow` that would
    /// keep it working: for the owner to approve the links they want
    AuditWakes {
        #[arg(long, default_value_t = 30)]
        days: i64,
        #[arg(long)]
        json: bool,
    },
}

fn run_access(c: &Client, command: AccessCmd) -> Result<()> {
    let add = matches!(command, AccessCmd::Allow { .. });
    match command {
        AccessCmd::Show { bot, json } => {
            let v: Value = c.get(&format!("/api/bots/{bot}/access"), &[])?;
            if json {
                return print_json(&v);
            }
            println!("{bot}: {}", v["policy"].as_str().unwrap_or("owner_only"));
            for b in v["reach"].as_array().into_iter().flatten() {
                println!("{}", binding_line(b));
            }
        }
        AccessCmd::Allow {
            bot,
            principal,
            why,
        }
        | AccessCmd::Deny {
            bot,
            principal,
            why,
        } => {
            let v: Value = c.send(
                if add { "POST" } else { "DELETE" },
                &format!("/api/bots/{bot}/access"),
                json!({"principal": principal, "why": why}),
            )?;
            print_binding_change(&v, add);
        }
        AccessCmd::AuditWakes { days, json } => {
            let d = days.to_string();
            let v: Value = c.get("/api/iam/audit-wakes", &[("days", d.as_str())])?;
            if json {
                return print_json(&v);
            }
            let links = v["links"].as_array().cloned().unwrap_or_default();
            if links.is_empty() {
                println!("no cross-bot wakes in the last {days} days");
            }
            for l in &links {
                let from = &one_line(l["from"].as_str().unwrap_or("-"));
                let to = &one_line(l["to"].as_str().unwrap_or("-"));
                let line = format!(
                    "{from} -> {to}: {} wakes, last {}",
                    l["wakes"],
                    l["last_at"].as_str().unwrap_or("-")
                );
                if l["allowed"].as_bool().unwrap_or(false) {
                    println!("{line}: allowed");
                } else {
                    let note = if from == axe_core::iam::AGENT {
                        " (task runs: those from tasks the bot owns need no binding)"
                    } else {
                        ""
                    };
                    println!("{line}{note}\n  axe bot access allow {to} {from}");
                }
            }
        }
    }
    Ok(())
}

/// `axe stt <verb>`: speech-to-text models (store doc
/// harvis/docs/decisions/axe-stt-model-choice.md §3.3): a node's through
/// `/api/nodes/<name>/stt*`, this machine's (`--local`) in its own cache.
#[derive(Subcommand, Clone)]
enum SttCmd {
    /// The models a node supports (or, with --local, this machine), with
    /// which is active and what is installed or downloading
    List {
        /// The node (default: every node)
        #[arg(long, conflicts_with = "local")]
        node: Option<String>,
        /// This machine's cache (~/.cache/axe/stt), no server
        #[arg(long)]
        local: bool,
        #[arg(long)]
        json: bool,
    },
    /// Set a node's model; it downloads on the node when not installed
    /// (progress shown until done; Ctrl-C stops watching, not the download)
    Use {
        /// A model the node supports (`axe stt list --node NODE`)
        #[arg(required_unless_present = "default", conflicts_with = "default")]
        model: Option<String>,
        /// Back to the built-in default (sensevoice-small)
        #[arg(long)]
        default: bool,
        /// The node (default: the only one)
        #[arg(long)]
        node: Option<String>,
        /// Return at once instead of following the download
        #[arg(long)]
        no_wait: bool,
        /// Progress as JSON lines
        #[arg(long)]
        json: bool,
    },
    /// Download a model without switching to it: on a node, or with --local
    /// on this machine (Ctrl-C or SIGTERM then stops it and leaves nothing)
    Install {
        model: String,
        /// The node (default: the only one)
        #[arg(long, conflicts_with = "local")]
        node: Option<String>,
        #[arg(long)]
        local: bool,
        /// Return at once instead of following the download (a node's)
        #[arg(long)]
        no_wait: bool,
        /// Progress as JSON lines
        #[arg(long)]
        json: bool,
    },
    /// Stop a node's download of a model; its partial files are removed
    Cancel {
        model: String,
        /// The node (default: the only one)
        #[arg(long)]
        node: Option<String>,
    },
    /// Remove a cached model (and its engine when no other model uses it)
    Rm {
        model: String,
        /// The node (default: the only one)
        #[arg(long, conflicts_with = "local")]
        node: Option<String>,
        #[arg(long)]
        local: bool,
        /// Even the node's active model
        #[arg(long)]
        force: bool,
    },
}

/// `axe node <verb>`: the enrolled nodes (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.6). The owner's.
#[derive(Subcommand, Clone)]
enum NodeCmd {
    /// Enroll a node with a static key (legacy and scripted setups; prefer
    /// `axe node code` + `axe node join`): mints its key (shown once) and
    /// prints how to start it. Existing bots stay where they are; bind one
    /// with `axe bot add|set --node <name>`
    Add {
        /// Its id: letters, digits, `-`, `_`, `.` (its principal is node:<name>)
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Enrolled nodes: state, connection, last seen, bound bots, live runs,
    /// services and tunnels
    List {
        /// Also removed nodes
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// One node in full
    Show {
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Soft-drain the node: it claims no new task and holds scheduled
    /// service runs; its live runs finish, its bots keep answering (each is
    /// told) and its long-running services and tunnels stay up. Its bots do
    /// not move: their tasks wait until it is undrained or they are moved
    Drain {
        name: String,
        /// Also stop its long-running services (after a warning to their
        /// bots); they start again when it is undrained
        #[arg(long)]
        stop_services: bool,
        /// Then wait until its task runs have finished (and, with
        /// --stop-services, its services have stopped)
        #[arg(long)]
        wait: bool,
        /// How long --wait waits (default 30m); exit 1 past it
        #[arg(long, requires = "wait")]
        timeout: Option<String>,
    },
    /// Set the node's labels: informational (`gpu`, `lan=office`), shown in
    /// `axe node list`; placement stays yours (`axe bot set --node`)
    Set {
        name: String,
        /// KEY or KEY=VALUE; replaces the label with the same key (repeat)
        #[arg(long, value_name = "K[=V]")]
        label: Vec<String>,
        /// A key (or KEY=VALUE) to remove (repeat)
        #[arg(long, value_name = "K")]
        unlabel: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Move every bot of node FROM to node TO (replacing a machine): first
    /// checks each bot's runtimes on TO, and moves none unless all can run
    /// there. Each moved bot starts a fresh session on TO and is told; its
    /// services follow it, its tunnels close
    Migrate {
        from: String,
        to: String,
        /// Only check and print what would move
        #[arg(long)]
        dry_run: bool,
        /// Stop the bots' live runs to move them (else a live run blocks)
        #[arg(long)]
        stop: bool,
        /// FROM is not connected, and you know that it no longer runs the
        /// bots' services. Without it such a move is refused: a service
        /// could run twice
        #[arg(long)]
        old_node_stopped: bool,
        /// Why, for each bot's history and the audit log
        #[arg(long)]
        why: String,
        #[arg(long)]
        json: bool,
    },
    /// Mint a 10-minute join code and print the `axe node join` line to run
    /// on the new host
    Code {
        /// The node name it enrolls as (default: the joining host's name; a
        /// taken name gets a -2 suffix)
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Let a drained node claim again
    Undrain { name: String },
    /// Join this host to a server as a new node with a 10-minute code (from
    /// `POST /api/nodes/join-codes`): makes this node's own Ed25519 key
    /// (0600, beside the config; it never leaves the host) and pins it on
    /// the server. Then `axe node` starts it, no key to copy
    Join {
        /// The server URL, e.g. https://axe.example.com
        server: String,
        /// The join code
        code: String,
        /// The node name to ask for (default: the host name; the code's
        /// name wins; a taken name gets a -2 suffix)
        #[arg(long)]
        name: Option<String>,
    },
    /// The node's own process log, relayed from it (the last --lines,
    /// default 200)
    Logs {
        name: String,
        #[arg(short = 'n', long, default_value_t = 200)]
        lines: usize,
    },
    /// Mint a new key for the node (shown once); its old keys keep working
    /// for --grace (default 1h, 0: revoked now) so it can restart on the new one
    RotateKey {
        name: String,
        /// How long the old keys keep working, e.g. 10m (0: revoke now)
        #[arg(long)]
        grace: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Resolve what a dead node left open: its claimed tasks are escalated
    /// (runtime), its runs and bot runs end. Refused while it is live
    Reconcile {
        name: String,
        /// Why, for the audit log
        #[arg(long)]
        note: String,
    },
    /// Remove the node: revokes its keys, ends its link, closes its tunnels.
    /// Refused while bots live on it (move or archive them first) or it
    /// holds open runs (`axe node reconcile`). --force (a dead or
    /// compromised host) reconciles its runs and pauses and unbinds its bots
    Rm {
        name: String,
        #[arg(long)]
        force: bool,
        /// Why, for the audit log and the owner alert
        #[arg(long)]
        note: Option<String>,
    },
}

/// One node as `axe node list` prints it.
fn node_line(n: &Value) -> String {
    let s = |k: &str| n[k].as_str().unwrap_or("-").to_string();
    let bots: Vec<&str> = n["bots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let labels: Vec<&str> = n["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut line = format!(
        "{}\t{}\t{}\tlast seen {}\tbots {}\truns {}+{}\tservices {}\ttunnels {}",
        s("name"),
        s("state"),
        if n["connected"] == true {
            "connected"
        } else {
            "offline"
        },
        s("last_seen_at"),
        if bots.is_empty() {
            "-".to_string()
        } else {
            bots.join(",")
        },
        n["live_runs"].as_i64().unwrap_or(0),
        n["live_bot_runs"].as_i64().unwrap_or(0),
        n["services"].as_array().map_or(0, Vec::len),
        n["tunnels"].as_i64().unwrap_or(0),
    );
    if !labels.is_empty() {
        line.push_str(&format!("\tlabels {}", labels.join(",")));
    }
    line
}

/// `axe node drain --wait`: polls node `name` until its task runs have
/// ended and, with `services`, its services report stopped; false past
/// `secs`.
fn wait_drained(c: &Client, name: &str, services: bool, secs: i64) -> Result<bool> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs.max(0) as u64);
    let mut said = String::new();
    loop {
        let n: Value = c.get(&format!("/api/nodes/{name}"), &[])?;
        let runs = n["live_runs"].as_i64().unwrap_or(0);
        let mut up: Vec<String> = vec![];
        if services {
            let names: Vec<&str> = n["services"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            for s in names {
                let v: Value = c.get(&axe_service::ops::service::SHOW.url(&[s]), &[])?;
                let state = v["status"]["state"].as_str().unwrap_or_default();
                if v["schedule"].is_null()
                    && v["enabled"] == true
                    && matches!(state, "starting" | "running" | "backoff" | "stopping")
                {
                    up.push(s.to_string());
                }
            }
        }
        if runs == 0 && up.is_empty() {
            println!(
                "node {name} drained: no task run left{}",
                if services { ", services stopped" } else { "" }
            );
            return Ok(true);
        }
        let now = format!(
            "waiting: {runs} task run(s){}",
            if up.is_empty() {
                String::new()
            } else {
                format!(", services up: {}", up.join(", "))
            }
        );
        if now != said {
            eprintln!("{now}");
            said = now;
        }
        if std::time::Instant::now() >= deadline {
            eprintln!("node {name} is not drained after {secs} s");
            return Ok(false);
        }
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
}

/// How to start node `name` with its new key `secret` against `server`.
fn node_start_hint(name: &str, server: Option<&str>, secret: &str) -> String {
    let server = server
        .map(String::from)
        .or_else(|| std::env::var("AXE_SERVER").ok())
        .unwrap_or_else(|| crate::client::DEFAULT_SERVER.into());
    format!(
        "key for node {name} (shown once; keep it only on that host):\n{secret}\n\n\
         On the node's host, save it 0600 and start the node with it:\n  \
         install -m 600 /dev/stdin ~/.config/axe/node.token   # paste the key, then Ctrl-D\n  \
         AXE_SERVER={server} AXE_TOKEN_FILE=~/.config/axe/node.token axe node\n\n\
         A copied static key is the legacy way: `axe node code` and `axe node join` make a \
         key that never leaves the node's host."
    )
}

/// The node an `axe stt` command names, else the only enrolled one.
fn stt_node(c: &Client, node: Option<String>) -> Result<String> {
    if let Some(n) = node {
        return Ok(n.trim_start_matches("node:").to_string());
    }
    let v: Value = c.get("/api/nodes", &[])?;
    let names: Vec<String> = v
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect();
    match names.as_slice() {
        [one] => Ok(one.clone()),
        [] => anyhow::bail!("no node is enrolled"),
        many => anyhow::bail!("several nodes ({}): name one with --node", many.join(", ")),
    }
}

/// Megabytes, for progress lines.
fn mb(bytes: u64) -> String {
    format!("{:.0} MB", bytes as f64 / 1e6)
}

/// One node's models as `axe stt list` prints them.
fn print_stt(name: &str, stt: &Value) {
    let active = stt["active"].as_str().unwrap_or("?");
    let set = match stt["configured"].as_str() {
        Some(_) => "set",
        None => "default",
    };
    println!("{name}: {active} ({set})");
    let models = stt["models"].as_array().cloned().unwrap_or_default();
    if models.is_empty() {
        println!("  (no report from this node yet)");
    }
    for m in models {
        let id = m["id"].as_str().unwrap_or("?");
        let mark = if id == active { "*" } else { " " };
        let status = match m["status"].as_str().unwrap_or("?") {
            "downloading" => format!(
                "downloading {}/{}",
                mb(m["downloaded_bytes"].as_u64().unwrap_or(0)),
                mb(m["total_bytes"].as_u64().unwrap_or(0))
            ),
            "error" => format!("error: {}", m["error"].as_str().unwrap_or("?")),
            s => s.to_string(),
        };
        println!(
            "  {mark} {id:<24} {:>7}  {:<6} {status}",
            mb(m["size_bytes"].as_u64().unwrap_or(0)),
            m["accelerator"].as_str().unwrap_or("")
        );
    }
}

/// This machine's models as a node reports its own (`stt` on `GET
/// /api/nodes`): `configured` is always null (the CLI picks with
/// `axe transcribe --model`). `voice_default` is Axe Desktop's default for
/// voice input, `dir` where a model's weights go.
fn local_stt() -> Result<Value> {
    let cache = transcribe::default_dir().context("no cache folder for speech models")?;
    let p = transcribe::Platform::current();
    let supported = transcribe::supported_here(&p, transcribe::bin_dir().as_deref());
    let models: Vec<Value> = supported
        .iter()
        .map(|&m| {
            json!({
                "id": m.id,
                "label": m.label,
                "blurb": m.blurb,
                "engine": m.engine,
                "accelerator": transcribe::accelerator(m, &p),
                "os_specific": m.engine == transcribe::EngineKind::AppleSpeech,
                "size_bytes": transcribe::download_bytes(m, &p),
                "languages": m.languages,
                "dir": m.weights.map(|w| cache.join(w.dir)),
                "status": if transcribe::installed(&cache, m, &p) { "installed" } else { "not_installed" },
            })
        })
        .collect();
    Ok(json!({
        "configured": null,
        "active": transcribe::DEFAULT_MODEL,
        "default": transcribe::DEFAULT_MODEL,
        "voice_default": transcribe::voice_default(&supported),
        "cache": cache,
        "models": models,
    }))
}

/// Follows model `model`'s download on node `name` until it ends, printing
/// progress (JSON lines with `json`). `Err` when it failed or was cancelled.
fn follow_stt(c: &Client, name: &str, model: &str, json: bool) -> Result<()> {
    let mut last = String::new();
    loop {
        let v: Value = c.get(&format!("/api/nodes/{name}"), &[])?;
        let m = v["stt"]["models"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|m| m["id"] == model)
            .cloned()
            .unwrap_or_default();
        let status = m["status"].as_str().unwrap_or("not_installed");
        let line = if json {
            json!({"node": name, "model": model, "status": status,
                "downloaded_bytes": m["downloaded_bytes"], "total_bytes": m["total_bytes"],
                "error": m["error"]})
            .to_string()
        } else if status == "downloading" {
            let (d, t) = (
                m["downloaded_bytes"].as_u64().unwrap_or(0),
                m["total_bytes"].as_u64().unwrap_or(0).max(1),
            );
            format!(
                "{name}: {model} downloading {}% ({}/{})",
                d * 100 / t,
                mb(d),
                mb(t)
            )
        } else {
            format!("{name}: {model} {status}")
        };
        if line != last {
            println!("{line}");
            last = line;
        }
        match status {
            "installed" => return Ok(()),
            "error" => anyhow::bail!(
                "{model} on {name}: {}",
                m["error"].as_str().unwrap_or("failed")
            ),
            "downloading" => {}
            // Not started yet (a node one report behind): wait for it.
            _ => {}
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}

fn run_stt_cmd(client: &dyn Fn() -> Client, command: SttCmd) -> Result<()> {
    match command {
        SttCmd::List {
            local: true, json, ..
        } => {
            let v = local_stt()?;
            if json {
                return print_json(&v);
            }
            print_stt("this machine", &v);
        }
        SttCmd::List { node, json, .. } => {
            let c = client();
            let nodes: Vec<Value> = match node {
                Some(n) => vec![c.get(
                    &format!("/api/nodes/{}", n.trim_start_matches("node:")),
                    &[],
                )?],
                None => serde_json::from_value(c.get("/api/nodes", &[])?)?,
            };
            if json {
                let v: Vec<Value> = nodes
                    .iter()
                    .map(|n| json!({"node": n["name"], "stt": n["stt"]}))
                    .collect();
                return print_json(&v);
            }
            for n in &nodes {
                print_stt(n["name"].as_str().unwrap_or("?"), &n["stt"]);
            }
        }
        SttCmd::Use {
            model,
            node,
            no_wait,
            json,
            ..
        } => {
            let c = client();
            let name = stt_node(&c, node)?;
            let v: Value = c.send(
                "PATCH",
                &axe_service::ops::stt::USE.url(&[&name]),
                json!({"model": model}),
            )?;
            let active = v["stt"]["active"].as_str().unwrap_or("?");
            if !json {
                println!(
                    "{name}: speech model {active}{}",
                    if model.is_none() { " (default)" } else { "" }
                );
            }
            if let Some(e) = v["install"]["error"].as_str() {
                eprintln!("warning: {e}");
            }
            match (&model, v["install"]["status"].as_str()) {
                (Some(m), Some("downloading")) if !no_wait => follow_stt(&c, &name, m, json)?,
                (Some(_), None) if v["install"].is_null() && !json => {
                    println!("{name} is not connected: it downloads the model when it is back")
                }
                _ if json => println!("{v}"),
                _ => {}
            }
        }
        SttCmd::Install {
            model,
            local: true,
            json,
            ..
        } => {
            let cache = transcribe::default_dir().context("no cache folder for speech models")?;
            let p = transcribe::Platform::current();
            let spec = transcribe::supported_here(&p, transcribe::bin_dir().as_deref())
                .into_iter()
                .find(|m| m.id == model)
                .with_context(|| {
                    format!("speech model {model:?} is not supported on this machine (axe stt list --local)")
                })?;
            // Ctrl-C or SIGTERM (Axe Desktop's Cancel) stops it cleanly.
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&stop))?;
            signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&stop))?;
            let last = std::sync::Mutex::new((std::time::Instant::now(), u64::MAX));
            let progress = |done: u64, total: u64| {
                let mut l = last.lock().unwrap();
                // At most about once a second, and the first and last.
                if l.1 != u64::MAX && done < total && l.0.elapsed().as_millis() < 1000 {
                    return;
                }
                *l = (std::time::Instant::now(), done);
                if json {
                    println!(
                        "{}",
                        json!({"model": model, "status": "downloading",
                            "downloaded_bytes": done, "total_bytes": total})
                    );
                } else {
                    eprint!(
                        "\r{model}: {}% ({}/{})",
                        done * 100 / total.max(1),
                        mb(done),
                        mb(total)
                    );
                }
            };
            let r = transcribe::install_model(
                &cache,
                spec,
                &p,
                &transcribe::download,
                &stop,
                &progress,
            );
            if !json {
                eprintln!();
            }
            match r {
                Ok(()) if json => println!("{}", json!({"model": model, "status": "installed"})),
                Ok(()) => println!("{model}: installed"),
                Err(e) => {
                    if json {
                        println!(
                            "{}",
                            json!({"model": model, "status": "error", "error": format!("{e:#}")})
                        );
                    }
                    return Err(e);
                }
            }
        }
        SttCmd::Install {
            model,
            node,
            no_wait,
            json,
            ..
        } => {
            let c = client();
            let name = stt_node(&c, node)?;
            let v: Value = c.send(
                "POST",
                &axe_service::ops::stt::INSTALL.url(&[&name]),
                json!({"model": model}),
            )?;
            if no_wait {
                return if json {
                    print_json(&v)
                } else {
                    println!(
                        "{name}: {model} {}",
                        v["result"]["status"].as_str().unwrap_or("?")
                    );
                    Ok(())
                };
            }
            follow_stt(&c, &name, &model, json)?;
        }
        SttCmd::Cancel { model, node } => {
            let c = client();
            let name = stt_node(&c, node)?;
            let _: Value = c.send(
                "POST",
                &axe_service::ops::stt::CANCEL.url(&[&name]),
                json!({"model": model}),
            )?;
            println!("{name}: {model} download cancelled");
        }
        SttCmd::Rm {
            model, local: true, ..
        } => {
            let cache = transcribe::default_dir().context("no cache folder for speech models")?;
            let p = transcribe::Platform::current();
            let spec = transcribe::model(&model)
                .with_context(|| format!("unknown speech model {model:?}"))?;
            let removed = transcribe::remove_model(&cache, spec, &p)?;
            println!("{model}: removed {} folder(s)", removed.len());
        }
        SttCmd::Rm {
            model, node, force, ..
        } => {
            let c = client();
            let name = stt_node(&c, node)?;
            let force = if force { "?force=1" } else { "" };
            let _: Value = c.send(
                "DELETE",
                &format!("{}{force}", axe_service::ops::stt::RM.url(&[&name, &model])),
                json!({}),
            )?;
            println!("{name}: {model} removed");
        }
    }
    Ok(())
}

fn run_node_cmd(c: &Client, command: NodeCmd) -> Result<()> {
    use axe_service::ops::node as op;
    match command {
        NodeCmd::Add { name, json } => {
            let v: Value = c.send(
                op::ADD.method(),
                &op::ADD.url(&[]),
                serde_json::to_value(op::Add { name: name.clone() })?,
            )?;
            if json {
                return print_json(&v);
            }
            let id = v["node"]["name"].as_str().unwrap_or(&name).to_string();
            println!(
                "{}",
                node_start_hint(
                    &id,
                    v["server"].as_str(),
                    v["secret"].as_str().unwrap_or("")
                )
            );
        }
        NodeCmd::List { all, json } => {
            let q: &[(&str, &str)] = if all { &[("all", "1")] } else { &[] };
            let v: Value = c.get(&op::LIST.url(&[]), q)?;
            if json {
                return print_json(&v);
            }
            for n in v.as_array().into_iter().flatten() {
                println!("{}", node_line(n));
            }
        }
        NodeCmd::Show { name, json } => {
            let v: Value = c.get(&op::SHOW.url(&[&name]), &[])?;
            if json {
                return print_json(&v);
            }
            println!("{}", node_line(&v));
            for k in [
                "principal",
                "created_at",
                "registered_at",
                "protocol",
                "build",
                "keys",
                "leased",
            ] {
                if !v[k].is_null() {
                    let val = match &v[k] {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    println!("{k}: {val}");
                }
            }
            for k in ["bots", "archived_bots", "services"] {
                let items: Vec<&str> = v[k]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if !items.is_empty() {
                    println!("{k}: {}", items.join(", "));
                }
            }
        }
        NodeCmd::Drain {
            name,
            stop_services,
            wait,
            timeout,
        } => {
            let v: Value = c.send(
                op::DRAIN.method(),
                &op::DRAIN.url(&[&name]),
                serde_json::to_value(op::Drain { stop_services })?,
            )?;
            println!("{}", node_line(&v));
            if wait {
                let secs = match timeout.as_deref() {
                    Some(t) => crate::bot::parse_duration(t)?,
                    None => 30 * 60,
                };
                if !wait_drained(c, &name, stop_services, secs)? {
                    std::process::exit(1);
                }
            }
        }
        NodeCmd::Set {
            name,
            label,
            unlabel,
            json,
        } => {
            if label.is_empty() && unlabel.is_empty() {
                anyhow::bail!("nothing to set: pass --label K[=V] or --unlabel K");
            }
            let v: Value = c.send(
                op::SET.method(),
                &op::SET.url(&[&name]),
                serde_json::to_value(op::Set { label, unlabel })?,
            )?;
            if json {
                return print_json(&v);
            }
            println!("{}", node_line(&v));
        }
        NodeCmd::Migrate {
            from,
            to,
            dry_run,
            stop,
            old_node_stopped,
            why,
            json,
        } => {
            let to = axe_core::node_bind::name(&to)?;
            let v: Value = c.send(
                op::MIGRATE.method(),
                &op::MIGRATE.url(&[&from]),
                serde_json::to_value(op::Migrate {
                    to: to.clone(),
                    dry_run,
                    stop,
                    old_node_stopped,
                    why,
                })?,
            )?;
            if json {
                return print_json(&v);
            }
            let bots = v["bots"].as_array().cloned().unwrap_or_default();
            if bots.is_empty() {
                println!("node {from} has no bots to move");
            }
            for b in &bots {
                let rts: Vec<&str> = b["runtimes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let problems: Vec<&str> = b["problems"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                println!(
                    "{}\truntimes {}\t{}",
                    b["bot"].as_str().unwrap_or("?"),
                    if rts.is_empty() {
                        "-".to_string()
                    } else {
                        rts.join(",")
                    },
                    if problems.is_empty() {
                        "ok".to_string()
                    } else {
                        problems.join("; ")
                    }
                );
            }
            let blocked = bots.iter().any(|b| b["ok"] != true);
            if dry_run {
                println!(
                    "dry run: {}",
                    if blocked {
                        "blocked, nothing would move"
                    } else {
                        "every bot can move"
                    }
                );
                if blocked {
                    std::process::exit(1);
                }
            } else {
                let moved: Vec<&str> = v["moved"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                println!(
                    "moved {} bot(s) from {from} to {to}{}",
                    moved.len(),
                    if moved.is_empty() {
                        String::new()
                    } else {
                        format!(": {}", moved.join(", "))
                    }
                );
            }
        }
        NodeCmd::Code { name, json } => {
            let v: Value = c.send(
                op::CODE.method(),
                &op::CODE.url(&[]),
                serde_json::to_value(op::JoinCode { name })?,
            )?;
            if json {
                return print_json(&v);
            }
            println!(
                "join code (one use, 10 minutes); on the new host run:\n  {}",
                v["command"].as_str().unwrap_or_default()
            );
        }
        NodeCmd::Undrain { name } => {
            let v: Value = c.send(op::UNDRAIN.method(), &op::UNDRAIN.url(&[&name]), json!({}))?;
            println!("{}", node_line(&v));
        }
        NodeCmd::Join { server, code, name } => {
            let at = axe_core::node_identity::path();
            let id = axe_core::node_identity::join_server(&at, &server, &code, name.as_deref())?;
            println!(
                "joined {} as node {} (identity {}); start it with:\n  AXE_SERVER={} axe node",
                id.server.as_deref().unwrap_or(&server),
                id.name.as_deref().unwrap_or("?"),
                at.display(),
                id.server.as_deref().unwrap_or(&server)
            );
        }
        NodeCmd::Logs { name, lines } => {
            let v: Value = c.get(&op::LOGS.url(&[&name]), &[("lines", &lines.to_string())])?;
            for l in v["lines"].as_array().into_iter().flatten() {
                println!("{}", l.as_str().unwrap_or_default());
            }
        }
        NodeCmd::RotateKey { name, grace, json } => {
            let grace = match grace.as_deref().map(str::trim) {
                Some("0") => Some(0),
                Some(g) => Some(crate::bot::parse_duration(g)?),
                None => None,
            };
            let v: Value = c.send(
                op::ROTATE_KEY.method(),
                &op::ROTATE_KEY.url(&[&name]),
                serde_json::to_value(op::RotateKey {
                    grace_seconds: grace,
                })?,
            )?;
            if json {
                return print_json(&v);
            }
            println!(
                "{}",
                node_start_hint(
                    &name,
                    v["server"].as_str(),
                    v["secret"].as_str().unwrap_or("")
                )
            );
            println!(
                "\nold keys {} stop working in {} s",
                v["old_tokens"],
                v["grace_seconds"].as_i64().unwrap_or(0)
            );
        }
        NodeCmd::Reconcile { name, note } => {
            let v: Value = c.send(
                op::RECONCILE.method(),
                &op::RECONCILE.url(&[&name]),
                serde_json::to_value(op::Reconcile { note })?,
            )?;
            println!("{}", node_line(&v));
        }
        NodeCmd::Rm { name, force, note } => {
            let v: Value = c.send(
                op::RM.method(),
                &op::RM.url(&[&name]),
                serde_json::to_value(op::Rm { force, note })?,
            )?;
            println!(
                "node {name} removed: revoked keys {}, closed {} tunnel(s){}{}",
                v["revoked_keys"],
                v["closed_tunnels"].as_i64().unwrap_or(0),
                v["paused_bots"]
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .map(|a| format!(", paused and unbound bots {}", Value::Array(a.clone())))
                    .unwrap_or_default(),
                if v["reconciled"] == true {
                    ", reconciled its open runs"
                } else {
                    ""
                },
            );
        }
    }
    Ok(())
}

#[derive(Subcommand, Clone)]
enum TokenCmd {
    /// Live API keys and browser sessions, newest first
    List {
        /// Also revoked and expired ones
        #[arg(long)]
        all: bool,
        /// Only this kind: api_key, session, login_link, run or pairing
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Create an API key for the CLI (`AXE_TOKEN`, or the token file); its
    /// secret is printed once
    Create {
        /// What it is for, e.g. the device that holds it
        #[arg(long)]
        label: Option<String>,
        /// A narrower built-in role than roles/owner, e.g.
        /// roles/stats.reader (read-only stats for an exporter)
        #[arg(long)]
        role: Option<String>,
        /// How long it works, e.g. 30d or 12h (default: until revoked)
        #[arg(long)]
        ttl: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Connect Axe Desktop: print a one-time `axe-desktop://connect` link
    /// whose pairing code Desktop trades for its own API key (the owner's
    /// only; 10 minutes, single use)
    Pair {
        #[arg(long)]
        json: bool,
    },
    /// Revoke a token (an API key, a browser session, a login link) by id
    Revoke {
        id: i64,
        /// Why, for the audit log
        #[arg(long)]
        why: Option<String>,
    },
}

fn run_token(c: &Client, command: TokenCmd) -> Result<()> {
    let line = |t: &Value| {
        let s = |k: &str| t[k].as_str().unwrap_or("-").to_string();
        format!(
            "{}\t{}\t{}\t{}\t{}\tcreated {}\tlast used {}\texpires {}{}",
            t["id"],
            s("kind"),
            s("principal"),
            s("label"),
            t["role_override"]
                .as_str()
                .unwrap_or(axe_core::iam::ROLE_OWNER),
            s("created_at"),
            s("last_used_at"),
            s("expires_at"),
            t["revoked_at"]
                .as_str()
                .map(|r| format!("\trevoked {r}"))
                .unwrap_or_default(),
        )
    };
    match command {
        TokenCmd::List { all, kind, json } => {
            let mut q = Vec::new();
            if all {
                q.push(("all", "1"));
            }
            if let Some(k) = kind.as_deref() {
                q.push(("kind", k));
            }
            let v: Value = c.get("/api/tokens", &q)?;
            if json {
                return print_json(&v);
            }
            let list = v["tokens"].as_array().cloned().unwrap_or_default();
            if list.is_empty() {
                println!("no tokens: create an API key with `axe token create --label <device>`");
            }
            for t in &list {
                println!("{}", line(t));
            }
        }
        TokenCmd::Create {
            label,
            role,
            ttl,
            json,
        } => {
            let ttl = ttl.as_deref().map(crate::bot::parse_duration).transpose()?;
            let v: Value = c.send(
                "POST",
                "/api/tokens",
                json!({"label": label, "role": role, "ttl": ttl}),
            )?;
            if json {
                return print_json(&v);
            }
            println!(
                "{}",
                v["secret"].as_str().context("no secret in the reply")?
            );
            eprintln!(
                "API key {} created; the secret above is shown once. Use it as AXE_TOKEN (or in \
                 the token file); revoke it with `axe token revoke {}`",
                v["token"]["id"], v["token"]["id"]
            );
        }
        TokenCmd::Pair { json } => {
            let mut v: Value = c.send("POST", "/api/tokens/pairing", json!({}))?;
            // A server without `[server] domain` names no address: the one
            // this CLI reaches it on goes in the link.
            if v["link"].is_null() {
                let code = v["code"]
                    .as_str()
                    .context("no code in the reply")?
                    .to_string();
                v["server"] = json!(c.base());
                v["link"] = json!(format!(
                    "axe-desktop://connect?server={}&pair={code}",
                    crate::channel::pct_encode(c.base())
                ));
            }
            if json {
                return print_json(&v);
            }
            println!("{}", v["link"].as_str().unwrap_or_default());
            eprintln!(
                "Open this link on the Mac with Axe Desktop (until {}, once): Desktop connects \
                 to {} and gets its own API key. Revoke an unused code with `axe token revoke {}`",
                v["expires_at"].as_str().unwrap_or("-"),
                v["server"].as_str().unwrap_or("-"),
                v["id"]
            );
        }
        TokenCmd::Revoke { id, why } => {
            let t: Value = c.send("DELETE", &format!("/api/tokens/{id}"), json!({"why": why}))?;
            println!("revoked {}", line(&t));
        }
    }
    Ok(())
}

/// Who a sealed message is from: this task, this bot, else `axe`.
fn sealed_from() -> String {
    match (std::env::var("AXE_TASK"), std::env::var("AXE_BOT")) {
        (Ok(t), _) if !t.is_empty() => format!("task {t}"),
        (_, Ok(b)) if !b.is_empty() => format!("bot {b}"),
        _ => "axe".into(),
    }
}

/// Seals `payload` to the owner's reply key and sends it from `bot`.
fn send_sealed(
    c: &Client,
    bot: &str,
    purpose: &str,
    payload: &crate::sealed::Payload,
    ttl: i64,
) -> Result<Value> {
    let cfg = Config::load(&config::default_path()?).unwrap_or_default();
    let key = crate::sealed::ReplyKey::load(&cfg.forms.reply_key_path())?;
    let from = sealed_from();
    let (h, text) =
        crate::sealed::seal_message(&key, &from, purpose, payload, ttl, crate::remote::epoch())?;
    let note = format!(
        "Sealed message from {from}: {purpose}\nOpen it with Face ID or your passphrase before {}.",
        h.expires
    );
    let sent: Value = c.send(
        "POST",
        &format!("/api/bots/{bot}/tg/send-sealed"),
        // The server makes the link to its form page (`[forms] page`).
        json!({"text": note, "message": text}),
    )?;
    Ok(json!({"id": h.id, "expires": h.expires, "telegram": sent}))
}

fn print_sealed(v: &Value, json: bool) -> Result<()> {
    if json {
        return print_json(v);
    }
    println!(
        "sealed message {} sent by bot {} (telegram message {}), expires {}",
        v["id"].as_str().unwrap_or("?"),
        v["telegram"]["bot"].as_str().unwrap_or("?"),
        v["telegram"]["message_id"],
        v["expires"].as_str().unwrap_or("?"),
    );
    Ok(())
}

fn run_web(c: &Client, command: WebCmd) -> Result<()> {
    match command {
        WebCmd::LoginLink {
            tg,
            bot,
            ttl,
            next,
            role,
            json,
        } => {
            let ttl = ttl
                .as_deref()
                .map(crate::bot::parse_duration)
                .transpose()?
                .unwrap_or(crate::login::DEFAULT_TTL);
            let next = match next.as_deref() {
                Some("board") => {
                    let b = bot
                        .as_deref()
                        .context("--next board needs --bot (or $AXE_BOT)")?;
                    Some(format!("/bots/{}?tab=board", crate::channel::pct_encode(b)))
                }
                n => n.map(str::to_string),
            };
            let bot = match (tg, bot) {
                (true, Some(b)) => Some(b),
                (true, None) => anyhow::bail!("--tg needs --bot (or $AXE_BOT)"),
                (false, _) => None,
            };
            if bot.is_some() {
                // No portal address to send: refuse before minting a code.
                let v: Value = c.get(&axe_service::ops::meta::CONFIG.url(&[]), &[])?;
                if v["config"]["server"]["domain"].is_null() {
                    anyhow::bail!(
                        "--tg: the server has no [server] domain (control plane off), so there is no portal link to send"
                    );
                }
            }
            if bot.is_some() {
                // Fail before minting a code when there is no reply key.
                let cfg = Config::load(&config::default_path()?).unwrap_or_default();
                crate::sealed::ReplyKey::load(&cfg.forms.reply_key_path())?;
            }
            let v: Value = c.send(
                "POST",
                "/api/login-links",
                json!({"ttl": ttl, "next": next, "role": role}),
            )?;
            match bot {
                None if json => print_json(&v),
                None => {
                    // Control plane off: only the path, for whoever
                    // reaches the server some other way (never a guessed
                    // host).
                    match v["url"].as_str() {
                        Some(url) => println!("{url}"),
                        None => {
                            println!("{}", v["path"].as_str().context("no link")?);
                            eprintln!(
                                "the server has no [server] domain: open this path on its address"
                            );
                        }
                    }
                    eprintln!(
                        "works once, until {}",
                        v["expires_at"].as_str().unwrap_or("?")
                    );
                    Ok(())
                }
                Some(bot) => {
                    let url = v["url"].as_str().context("no portal link")?;
                    let p = crate::sealed::Payload::Link(url.to_string());
                    let sent = send_sealed(c, &bot, "Sign in to the axe web portal", &p, ttl)?;
                    print_sealed(&sent, json)
                }
            }
        }
    }
}

fn form_line(v: &Value) -> String {
    let mut out = format!(
        "form {}: {} for {}, expires {}",
        v["form"].as_str().unwrap_or("?"),
        v["state"].as_str().unwrap_or("?"),
        target_text(&v["target"]),
        v["expires"].as_str().unwrap_or("?"),
    );
    let d = &v["delivered"];
    if d.is_object() {
        if let Some(dir) = d["dir"].as_str() {
            let files: Vec<&str> = d["files"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            out.push_str(&format!("\n  files {} in {dir}", files.join(", ")));
            let env: Vec<&str> = d["env"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            if !env.is_empty() {
                out.push_str(&format!(
                    "\n  env {} on the target's later runs",
                    env.join(", ")
                ));
            }
        }
    }
    if let Some(e) = v["error"].as_str() {
        out.push_str(&format!("\n  last error: {e}"));
    }
    out
}

fn target_text(t: &Value) -> String {
    serde_json::from_value::<crate::sealed::Target>(t.clone())
        .map(|t| t.describe())
        .unwrap_or_else(|_| t.to_string())
}

/// Polls a form until it leaves open/submitted or `timeout` seconds pass.
fn form_wait(c: &Client, form: &str, timeout: i64) -> Result<Value> {
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(timeout.max(0) as u64);
    loop {
        let left = deadline
            .saturating_duration_since(std::time::Instant::now())
            .as_secs();
        let wait = left.clamp(1, 50).to_string();
        let v: Value = c.get_private(&format!("/api/forms/{form}"), &[("wait", wait.as_str())])?;
        let state = v["state"].as_str().unwrap_or("");
        if !matches!(state, crate::form::OPEN | crate::form::SUBMITTED) || left == 0 {
            return Ok(v);
        }
    }
}

fn print_form_result(v: &Value, json: bool) -> Result<()> {
    if json {
        print_json(v)?;
    } else {
        println!("{}", form_line(v));
    }
    if v["state"] != crate::form::DELIVERED {
        std::process::exit(1);
    }
    Ok(())
}

fn run_form(c: &Client, command: FormCmd) -> Result<()> {
    match command {
        FormCmd::Ask {
            purpose,
            fields,
            git,
            node,
            task,
            for_bot,
            ttl,
            channel,
            chat,
            bot,
            wait,
            timeout,
            json,
        } => {
            let node = node.map(|n| axe_core::node_bind::name(&n)).transpose()?;
            let surface = match channel.as_str() {
                "chat" => {
                    if bot.is_some() {
                        anyhow::bail!("--bot is for --channel tg; a chat card goes from the caller (this bot, or the task's owner bot)");
                    }
                    let chat = match chat.as_deref() {
                        Some(c) => chat_id(c)?,
                        None => context_chat().context(
                            "--channel chat: name the chat (--chat ID); there is no axe_chat context ($AXE_BOT_CONTEXT)",
                        )?,
                    };
                    json!({"channel": "chat", "chat": chat})
                }
                _ => {
                    if chat.is_some() {
                        anyhow::bail!("--chat is for --channel chat");
                    }
                    json!({"channel": "tg", "bot": bot})
                }
            };
            let fields = fields
                .iter()
                .map(|f| crate::sealed::Field::parse(f))
                .collect::<Result<Vec<_>>>()?;
            let from = match (task, &for_bot) {
                (Some(t), _) => format!("task {t}"),
                (None, Some(b)) => format!("bot {b}"),
                (None, None) => String::new(),
            };
            let target = match (git, task, for_bot) {
                (Some(host), _, _) => crate::sealed::Target::Git { host },
                (None, Some(task), _) => crate::sealed::Target::Task { task },
                // A renamed bot keeps its folders under its first name (`home`).
                (None, None, Some(bot)) => crate::sealed::Target::Bot {
                    bot: c
                        .get::<Value>(&format!("/api/bots/{bot}"), &[])
                        .ok()
                        .and_then(|b| b["home"].as_str().map(str::to_string))
                        .unwrap_or(bot),
                },
                (None, None, None) => anyhow::bail!(
                    "no target: run inside a task ($AXE_TASK) or bot ($AXE_BOT), or pass --task, --for-bot or --git"
                ),
            };
            let ttl = ttl.as_deref().map(crate::bot::parse_duration).transpose()?;
            let request = crate::sealed::Request {
                purpose,
                target,
                fields,
                ttl,
                from,
            };
            let v: Value = c.clone().with_node(node).send("POST", "/api/forms", {
                let mut b = surface;
                b["request"] = json!(request);
                b
            })?;
            if channel == "chat" && v["chat"].is_null() {
                anyhow::bail!(
                    "this server posts no form cards to chats (--channel chat); upgrade it, or use --channel tg"
                );
            }
            if json && !wait {
                return print_json(&v);
            }
            if !json {
                println!("{}", form_line(&v));
                println!("key {}", v["fingerprint"].as_str().unwrap_or("?"));
                println!("link {}", v["link"].as_str().unwrap_or("?"));
                if channel == "chat" {
                    println!(
                        "chat: card posted to chat {} (message {})",
                        v["chat"]["chat"], v["chat"]["message"]
                    );
                } else {
                    match v["telegram"]["sent"].as_bool() {
                        Some(true) => println!(
                            "telegram: prompt sent by bot {}",
                            v["telegram"]["bot"].as_str().unwrap_or("?")
                        ),
                        _ => println!(
                            "telegram: not sent ({})",
                            v["telegram"]["reason"].as_str().unwrap_or("?")
                        ),
                    }
                }
            }
            if wait {
                let form = v["form"].as_str().context("no form id")?.to_string();
                let secs = match timeout.as_deref() {
                    Some(t) => crate::bot::parse_duration(t)?,
                    None => {
                        let exp = crate::sealed::parse_time(v["expires"].as_str().unwrap_or(""))?;
                        exp - crate::remote::epoch() + 5
                    }
                };
                let done = form_wait(c, &form, secs)?;
                return print_form_result(&done, json);
            }
            Ok(())
        }
        FormCmd::Show { form, json } => {
            let v: Value = c.get_private(&format!("/api/forms/{form}"), &[])?;
            if json {
                print_json(&v)
            } else {
                println!("{}", form_line(&v));
                Ok(())
            }
        }
        FormCmd::Wait {
            form,
            timeout,
            json,
        } => {
            let secs = crate::bot::parse_duration(&timeout)?;
            let v = form_wait(c, &form, secs)?;
            print_form_result(&v, json)
        }
        FormCmd::List { json } => {
            let v: Vec<Value> = c.get_private("/api/forms", &[])?;
            if json {
                return print_json(&json!(v));
            }
            if v.is_empty() {
                println!("no forms");
            }
            for f in &v {
                println!(
                    "{}  {}",
                    form_line(f),
                    continued(f["purpose"].as_str().unwrap_or(""))
                );
            }
            Ok(())
        }
        FormCmd::Submit { sealed } => {
            let text = if sealed == "-" {
                let mut s = String::new();
                std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
                s
            } else {
                sealed
            };
            let parsed = crate::sealed::Sealed::parse(&text)?;
            let v: Value = c.send(
                "POST",
                &format!("/api/forms/{}/submit", parsed.form),
                json!({"sealed": text.trim()}),
            )?;
            println!("{}", form_line(&v));
            Ok(())
        }
        FormCmd::ReplyKey {
            bot,
            ttl,
            wait,
            json,
        } => {
            let ttl = ttl.as_deref().map(crate::bot::parse_duration).transpose()?;
            let request = crate::sealed::Request {
                purpose: format!(
                    "Reply key: a passphrase ({}+ characters) to open sealed messages sent to you",
                    crate::sealed::MIN_PASSPHRASE
                ),
                target: crate::sealed::Target::Reply,
                fields: vec![crate::sealed::Field::parse(
                    "passphrase:secret:required:label=Passphrase",
                )?],
                ttl,
                from: sealed_from(),
            };
            let v: Value = c.send(
                "POST",
                "/api/forms",
                json!({"request": request, "telegram": true, "bot": bot}),
            )?;
            if !wait {
                return if json {
                    print_json(&v)
                } else {
                    println!("{}", form_line(&v));
                    Ok(())
                };
            }
            let form = v["form"].as_str().context("no form id")?.to_string();
            let exp = crate::sealed::parse_time(v["expires"].as_str().unwrap_or(""))?;
            let done = form_wait(c, &form, exp - crate::remote::epoch() + 5)?;
            print_form_result(&done, json)
        }
        FormCmd::Send {
            bot,
            purpose,
            secret_file,
            link,
            file,
            ttl,
            json,
        } => {
            let ttl = ttl
                .as_deref()
                .map(crate::bot::parse_duration)
                .transpose()?
                .unwrap_or(crate::sealed::MESSAGE_DEFAULT_TTL);
            let payload = match (secret_file, link, file) {
                (Some(f), _, _) => {
                    let mut s = String::new();
                    if f.as_os_str() == "-" {
                        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
                    } else {
                        s = std::fs::read_to_string(&f)
                            .with_context(|| format!("read {}", f.display()))?;
                    }
                    let s = s.strip_suffix('\n').unwrap_or(&s).to_string();
                    crate::sealed::Payload::Secret(s)
                }
                (None, Some(l), _) => crate::sealed::Payload::Link(l),
                (None, None, Some(f)) => crate::sealed::Payload::File {
                    name: f
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "file".into()),
                    data: std::fs::read(&f).with_context(|| format!("read {}", f.display()))?,
                },
                (None, None, None) => anyhow::bail!("give --secret-file, --link or --file"),
            };
            let v = send_sealed(c, &bot, &purpose, &payload, ttl)?;
            print_sealed(&v, json)
        }
        FormCmd::Key { json } => {
            let cfg = Config::load(&config::default_path()?).unwrap_or_default();
            let path = cfg.forms.key_path();
            let k = crate::sealed::Key::load_or_create(&path)?;
            if json {
                print_json(
                    &json!({"fingerprint": k.fingerprint(), "pubkey": k.pubkey(), "path": path}),
                )
            } else {
                println!("{}", k.fingerprint());
                Ok(())
            }
        }
    }
}

#[derive(Subcommand, Clone)]
enum RuleCmd {
    /// Add a rule, e.g. `--match workload=prod-bug --use claude-code:opus:high
    /// --use codex::high`, `--match bot=ops --use mac/claude-1 --use
    /// vm/codex-1`, or `--default --use claude-code`. Its `--use` entries
    /// resolve to ordered (node, runtime) tuples and the first usable one
    /// runs the work. Without delegation a bot (or its task run) stays in
    /// its own area: either `bot=<itself>` (alone or with `channel=`) or
    /// `owner=bot:<itself>` (plus label, workload or repo), its tuples on its allowed nodes, and
    /// each `--use` needs a runtime there that exists and is enabled.
    /// The owner can delegate label rules with label.runtime and bot rules
    /// with bot.runtime. A label plus another bot's owner needs both.
    Add {
        /// Reason for the rule log
        #[arg(long)]
        why: Option<String>,
        /// KEY=VALUE, repeatable; keys: workload, repo, goal, label, bot (a
        /// bot's runs), owner, channel (bot runs in axe_chat, telegram or
        /// background contexts; with bot= for one bot's, alone for every
        /// bot's)
        #[arg(
            long = "match",
            value_name = "KEY=VALUE",
            required_unless_present = "default"
        )]
        matches: Vec<String>,
        /// Match everything: the default rule
        #[arg(long, conflicts_with = "matches")]
        default: bool,
        #[arg(
            long = "use",
            value_name = "[NODE/]TARGET[:MODEL[:EFFORT]]",
            required = true,
            help = format!("Repeatable, tried in order. NODE/RUNTIME is one (node, runtime) tuple (node id from `axe node list`, runtime from `axe runtimes list`, e.g. mac/claude-1); a bare TARGET (a harness, or a runtime name) is every such runtime on the allowed nodes, in allowed-node order. {}", use_help())
        )]
        uses: Vec<String>,
        /// Breaks ties between equally specific rules; higher wins
        #[arg(long, default_value_t = 0, allow_negative_numbers = true)]
        priority: i64,
    },
    /// Rules in the order they win
    List {
        #[arg(long)]
        json: bool,
    },
    /// Remove a rule (a bot: its own area or a delegated rule)
    Rm {
        id: i64,
        /// Reason for the rule log
        #[arg(long)]
        why: Option<String>,
    },
    /// How a task or bot is placed: its allowed nodes and constraints
    /// (pinned or requested node), the list it walks (use layer, then the
    /// winning rule), every (node, runtime) tuple in order with its status
    /// (live, offline, full, out, filtered, and why) and the chosen one
    Explain {
        #[arg(long, conflicts_with = "bot", required_unless_present = "bot")]
        task: Option<i64>,
        #[arg(long)]
        bot: Option<String>,
        /// The bot's runs on one channel, as its `channel=` rules place them
        #[arg(
            long,
            value_name = "axe_chat|telegram|background",
            value_parser = crate::rule::CHANNELS,
            conflicts_with_all = ["task", "context"]
        )]
        channel: Option<String>,
        /// The bot's next run in one context: background, telegram:<chat_id>,
        /// axe_chat:<chat>, or telegram for its Telegram chat
        #[arg(long, value_name = "KEY", conflicts_with = "task")]
        context: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Rule edits (added, removed, imported), newest first
    Log {
        #[arg(long)]
        before: Option<i64>,
        #[arg(long)]
        json: bool,
    },
}

fn run_rule(c: &Client, command: RuleCmd) -> Result<()> {
    use axe_service::ops::rule as rule_op;
    match command {
        RuleCmd::Add {
            why,
            matches,
            default: _,
            uses,
            priority,
        } => {
            let mut matcher = crate::rule::Match::default();
            for m in &matches {
                matcher.set(m)?;
            }
            let rule = crate::rule::NewRule {
                matcher,
                uses: uses
                    .iter()
                    .map(|u| crate::rule::Use::rule_entry(u))
                    .collect(),
                priority,
            };
            let r: crate::rule::Rule = c.send(
                rule_op::ADD.method(),
                &rule_op::ADD.url(&[]),
                json!({"rule":rule, "why":why}),
            )?;
            println!("rule {} added: {}", r.id, format_rule(&r));
        }
        RuleCmd::List { json } => {
            let rules: Vec<crate::rule::Rule> = c.get(&rule_op::LIST.url(&[]), &[])?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rules)?);
            } else if rules.is_empty() {
                println!("no rules: new sessions use claude-code");
            } else {
                for r in &rules {
                    println!("{}", format_rule(r));
                }
            }
        }
        RuleCmd::Explain {
            task,
            bot,
            channel,
            context,
            json,
        } => {
            let q = match (&task, &bot) {
                (Some(t), _) => ("task", t.to_string()),
                (None, Some(b)) => ("bot", b.clone()),
                (None, None) => unreachable!("clap requires --task or --bot"),
            };
            let mut query = vec![(q.0, q.1.as_str())];
            query.extend(channel.as_deref().map(|c| ("channel", c)));
            query.extend(context.as_deref().map(|c| ("context", c)));
            let v: Value = c.get(&rule_op::EXPLAIN.url(&[]), &query)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else {
                let cfg = &v["config"];
                println!("{} {}", q.0, q.1);
                print_explain(&v, task);
                println!("  max_runs: {}", cfg["max_runs"]);
                if let Some(m) = cfg["max_resumes"].as_u64() {
                    println!("  max_resumes: {m}");
                }
            }
        }
        RuleCmd::Rm { id, why } => {
            let id = id.to_string();
            let r: crate::rule::Rule = c.send(
                rule_op::RM.method(),
                &rule_op::RM.url(&[&id]),
                json!({"why":why}),
            )?;
            println!("rule {} removed: {}", r.id, format_rule(&r));
        }
        RuleCmd::Log { before, json } => {
            let events: Vec<Value> = c.get(
                &rule_op::LOG.url(&[]),
                &[("before", &before.unwrap_or(i64::MAX).to_string())],
            )?;
            if json {
                println!("{}", serde_json::to_string_pretty(&events)?);
            } else {
                for e in &events {
                    let rule = e["rule_id"]
                        .as_i64()
                        .map_or(String::new(), |id| format!(" rule {id}"));
                    println!(
                        "{} {} {}{rule}: {}",
                        e["at"].as_str().unwrap_or(""),
                        e["actor"].as_str().unwrap_or(""),
                        e["kind"].as_str().unwrap_or(""),
                        continued(&e["body"].to_string())
                    );
                }
            }
        }
    }
    Ok(())
}

/// `node:<id>` as people write it: the id.
fn bare_node(n: &str) -> &str {
    n.strip_prefix("node:").unwrap_or(n)
}

/// `axe rule explain`'s flat list: the plan, then each (node, runtime)
/// tuple with its status, the chosen one marked.
fn print_explain(v: &Value, task: Option<i64>) {
    let p = &v["plan"];
    let list = |v: &Value| -> String {
        v.as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(bare_node)
            .collect::<Vec<_>>()
            .join(", ")
    };
    println!("  allowed nodes: {}", list(&p["allowed"]));
    if let Some(n) = p["pinned"].as_str() {
        println!(
            "  pinned node: {} (holds there, never moves by itself)",
            bare_node(n)
        );
    }
    if let Some(n) = p["requested"].as_str() {
        println!("  requested node: {}", bare_node(n));
    }
    // The node its config is resolved on: the chosen tuple's (else the
    // first one's).
    if let Some(node) = v["node"].as_str() {
        let id = bare_node(node);
        match v["on_node"]["runtimes"].as_array() {
            Some(rs) => {
                let names: Vec<&str> = rs.iter().filter_map(Value::as_str).collect();
                let has = match names.is_empty() {
                    true => "no runtimes".to_string(),
                    false => names.join(", "),
                };
                println!("  node: {id} (runtimes: {has})");
            }
            None => println!("  node: {id} (no runtime report yet)"),
        }
    }
    let layers: crate::runtime_config::Layers =
        serde_json::from_value(v["layers"].clone()).unwrap_or_default();
    if let Some(u) = &layers.uses {
        println!("  use layer: {}", u.key());
    }
    let rule = layers.rule.as_ref().map_or("no rule".into(), |r| {
        format!("{} owned by {}", r.key(), r.owner_name())
    });
    if let Some(c) = v["context"].as_str() {
        println!("  context: {c}");
    }
    if let Some(c) = v["channel"].as_str() {
        println!("  channel: {c}");
    }
    println!("  rule: {rule}");
    if !layers.owner_uses.is_empty() {
        println!(
            "  then, as its bot runs: {}",
            crate::rule::join_uses(&layers.owner_uses).replace(',', ", ")
        );
    }
    for r in v["channel_rules"].as_array().into_iter().flatten() {
        println!(
            "  channel rule (see --channel): {}",
            r.as_str().unwrap_or_default()
        );
    }
    let entries: Vec<String> = p["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|u| serde_json::from_value::<crate::rule::Use>(u.clone()).ok())
        .map(|u| u.to_string())
        .collect();
    println!("  use: {}", entries.join(", "));
    if let Some(pin) = p["pin"].as_str() {
        println!("  task agent: {pin} (first)");
    }
    println!("  tuples:");
    let tuples = v["tuples"].as_array().cloned().unwrap_or_default();
    if tuples.is_empty() {
        println!("    none: no node or runtime it may use");
    }
    for t in &tuples {
        let status = t["status"].as_str().unwrap_or("?");
        let mut tags = vec![match t["why"].as_str() {
            Some(why) => format!("{status}: {why}"),
            None => status.to_string(),
        }];
        for l in crate::runtime::listed_limits(t) {
            let detail = l.describe(crate::bot::ts);
            if t["why"] != detail {
                tags.push(detail);
            }
        }
        if t["session"] == true {
            tags.push("session".into());
        }
        if let Some(m) = t["mode"].as_str() {
            tags.push(m.to_string());
        }
        if t["draining"] == true {
            tags.push("draining".into());
        }
        let mark = if t["chosen"] == true { "*" } else { " " };
        println!(
            "  {mark} {} ({}) from {}",
            t["tuple"].as_str().unwrap_or("?"),
            tags.join(", "),
            t["entry"].as_str().unwrap_or("?")
        );
    }
    match v["chosen"].as_str() {
        Some(c) => println!("  chosen: {c}"),
        None => print_unplaced(&v["unplaced"], task),
    }
    for m in v["on_node"]["missing"].as_array().into_iter().flatten() {
        println!(
            "  not on this node: {} (its runs cannot use it)",
            m.as_str().unwrap_or_default()
        );
    }
}

/// What becomes of work with no usable tuple, as the server says
/// (`unplaced`), and for task `task` how to give it one.
fn print_unplaced(u: &Value, task: Option<i64>) {
    let node = bare_node(u["node"].as_str().unwrap_or("?"));
    let nodes: Vec<String> = u["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|n| {
            let id = bare_node(n["node"].as_str().unwrap_or("?"));
            match n["state"].as_str().unwrap_or("?") {
                "not_allowed" => "its node is not one its owner allows".to_string(),
                "full" => format!("{id} is full or takes no work now"),
                "outdated" => format!("{id} needs an upgrade"),
                "unhealthy" => format!("no runtime of {id} is ready"),
                "no_runtime" => format!("{id} has no runtime for any use entry"),
                state => format!("{id} is {state}"),
            }
        })
        .collect();
    match u["then"].as_str() {
        Some("resume") => println!(
            "  chosen: none: node {node} resumes its session on {}",
            u["runtime"].as_str().unwrap_or("?")
        ),
        Some("escalate") => println!(
            "  chosen: none: it will be escalated: node {node} is offered it and has no runtime for any use entry"
        ),
        Some(_) if !nodes.is_empty() => {
            println!("  chosen: none: it waits: {}", nodes.join(", "));
        }
        _ => println!("  chosen: none"),
    }
    let Some(id) = task.filter(|_| u["fits"] == false && u["then"] != "resume") else {
        return;
    };
    if nodes.is_empty() || u["nodes"][0]["state"] == "not_allowed" {
        return;
    }
    if u["then"] == "wait" {
        println!("  no use entry fits there: once a node takes it, it will be escalated");
    }
    println!(
        "  to run it: give it an entry that fits (`axe task set {id} --use <harness or runtime>`), or add the node to a rule (`axe rule add`)"
    );
}

/// `#<id> priority <p> match <match> use <a>, <b> owner <owner|bot:x>`.
fn format_rule(r: &crate::rule::Rule) -> String {
    let uses: Vec<String> = r.uses.iter().map(ToString::to_string).collect();
    let uses = match uses.is_empty() {
        true => "-".to_string(),
        false => uses.join(", "),
    };
    format!(
        "#{} priority {} match {} use {uses} owner {}",
        r.id,
        r.priority,
        r.matcher,
        r.owner_name()
    )
}

#[derive(Subcommand, Clone)]
enum RcCmd {
    /// The clients connected for remote control
    List {
        #[arg(long)]
        json: bool,
    },
    /// What the client supports (its paths and actions, each with its kind
    /// and schema) and its current state; PATH narrows it to one path or
    /// action, or a prefix (`companion`)
    Show {
        path: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Change the client's state: PATH=VALUE pairs (a VALUE that parses as
    /// JSON is JSON, else a string: `companion.form=side companion.width=420`)
    Set {
        #[arg(required = true, value_name = "PATH=VALUE")]
        pairs: Vec<String>,
        /// Apply only if the client's state revision matches N (`rc_conflict` otherwise)
        #[arg(long)]
        if_rev: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Run one of the client's actions, with KEY=VALUE arguments
    /// (`axe rc do search.open`)
    Do {
        action: String,
        #[arg(value_name = "KEY=VALUE")]
        args: Vec<String>,
        /// Run only if the client's state revision matches N (`rc_conflict` otherwise)
        #[arg(long)]
        if_rev: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Run a list of steps in one call, each as its own command would run
    ///
    /// A STEP is a command without `axe rc`, in quotes: 'set PATH=VALUE...',
    /// 'do ACTION KEY=VALUE...', 'show PATH...' or 'wait PANE [timeout=SECONDS]'
    /// (until that pane is ready; default 5, at most 20). `@N.field` as a value
    /// is that field of step N's result: 'do workspace.pane.open widget=axe.pulse'
    /// then 'wait @1.paneId'. Write a value with spaces in double quotes. The
    /// list is checked before step 1; the first step that fails ends the run,
    /// what the earlier ones changed stays, and the command exits 1. At most
    /// 20 steps, in 15 s (--timeout, at most 30)
    Run {
        #[arg(value_name = "STEP", required_unless_present = "file")]
        steps: Vec<String>,
        /// Read the steps from a JSON file (`-`: stdin): [{"set": {PATH: VALUE}},
        /// {"do": ACTION, "args": {}}, {"show": [PATH]}, {"wait": PANE, "timeout_ms": 5000}]
        #[arg(long, conflicts_with = "steps")]
        file: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Ask the owner a question in the window and wait for the answer
    ///
    /// Up to four --buttons, a --text field, or both. A button may carry
    /// steps (--on), written as for `axe rc run`: they are checked now, and
    /// the app runs them when the button is pressed, only while the bot's
    /// permission still holds. With no answer within a minute (--timeout, at
    /// most 60) a bot's question goes on in the chat as a message with the
    /// same buttons, whose press wakes the bot and runs no steps; do not wait
    /// for it. One question at a time per bot
    Ask {
        /// One line, at most 240 characters
        #[arg(required_unless_present = "file")]
        question: Option<String>,
        /// "Left=left,Right=right": each label and the answer it gives, the first one solid
        #[arg(long, value_name = "LABEL=ID,...")]
        buttons: Option<String>,
        /// A step for button ID (repeatable, in order): --on left='set companion.side=left'
        #[arg(long, value_name = "ID=STEP", requires = "buttons")]
        on: Vec<String>,
        /// A text field, with this hint in it
        #[arg(long, value_name = "HINT", num_args = 0..=1, default_missing_value = "")]
        text: Option<String>,
        /// Next to this: message-box, chat, chat-title, search, canvas, pane:ID, ...
        /// (`axe rc show ui.highlight` lists them); without it, in a corner
        #[arg(long, value_name = "TARGET")]
        at: Option<String>,
        /// Read the question from a JSON file (`-`: stdin): {"question": "...",
        /// "buttons": [{"id": "left", "label": "Left", "steps": [...]}], "text": {"placeholder": "..."}, "at": "..."}
        #[arg(long, conflicts_with_all = ["question", "buttons", "text", "at"])]
        file: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// End the caller's remote-control lease on the client; a bot may take
    /// control again later in the same run
    End {
        #[arg(long)]
        json: bool,
    },
    /// Stream state changes from the client (snapshot, then revisioned
    /// patches coalesced at 50 ms; ends with offline on disconnect)
    Watch {
        #[arg(value_name = "PATH")]
        paths: Vec<String>,
        #[arg(long)]
        json: bool,
    },
}

/// `PATH=VALUE` pairs as an object; a VALUE that parses as JSON is JSON,
/// else a string.
fn rc_pairs(pairs: &[String]) -> Result<serde_json::Map<String, Value>> {
    let mut out = serde_json::Map::new();
    for p in pairs {
        let Some((k, v)) = p.split_once('=').filter(|(k, _)| !k.is_empty()) else {
            anyhow::bail!("{p:?}: expected PATH=VALUE");
        };
        let v = serde_json::from_str(v).unwrap_or_else(|_| Value::from(v));
        out.insert(k.to_string(), v);
    }
    Ok(out)
}

/// A step's words: split at spaces outside double quotes, braces and
/// brackets, so `title="My tab"` and `bindings={"path": "a b"}` stay whole.
fn rc_words(step: &str) -> Vec<String> {
    let (mut out, mut word) = (Vec::new(), String::new());
    let (mut depth, mut quoted, mut escaped) = (0i32, false, false);
    for ch in step.chars() {
        if ch.is_whitespace() && !quoted && depth <= 0 {
            if !word.is_empty() {
                out.push(std::mem::take(&mut word));
            }
            continue;
        }
        word.push(ch);
        match ch {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            '{' | '[' if !quoted => depth += 1,
            '}' | ']' if !quoted => depth -= 1,
            _ => {}
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

/// A step written as its command, as the client takes it.
fn rc_step(step: &str) -> Result<Value> {
    let words = rc_words(step);
    let (verb, rest) = words.split_first().context("an empty step")?;
    let pairs = |w: &[String]| {
        rc_pairs(w).context("write each as KEY=VALUE, a value with spaces in double quotes")
    };
    Ok(match (verb.as_str(), rest) {
        ("set", [_, ..]) => json!({"set": pairs(rest)?}),
        ("do", [action, args @ ..]) => json!({"do": action, "args": pairs(args)?}),
        ("show", [_, ..]) => json!({"show": rest}),
        ("wait", [pane, args @ ..]) => {
            let mut s = json!({"wait": pane});
            for (k, v) in pairs(args)? {
                match (k.as_str(), v.as_f64()) {
                    ("timeout", Some(t)) if t > 0.0 => {
                        s["timeout_ms"] = json!((t * 1000.0).round() as u64)
                    }
                    ("timeout", _) => anyhow::bail!("timeout={v}: a number of seconds above 0"),
                    _ => anyhow::bail!("wait takes timeout=SECONDS, not {k}"),
                }
            }
            s
        }
        ("set" | "do" | "show" | "wait", _) => anyhow::bail!("{verb} what?"),
        _ => anyhow::bail!("starts with set, do, show or wait, not {verb:?}"),
    })
}

/// The question of `axe rc ask` from its flags.
fn rc_question(
    question: &str,
    buttons: Option<&str>,
    on: &[String],
    text: Option<&str>,
    at: Option<&str>,
) -> Result<Value> {
    let mut rows: Vec<Value> = Vec::new();
    for (label, id) in buttons
        .map(parse_buttons)
        .transpose()?
        .unwrap_or_default()
        .0
    {
        rows.push(json!({"label": label, "id": id}));
    }
    for o in on {
        let (id, step) = o
            .split_once('=')
            .with_context(|| format!("--on {o:?}: write it as ID='set PATH=VALUE'"))?;
        let b = rows
            .iter_mut()
            .find(|b| b["id"] == id)
            .with_context(|| format!("--on {o:?}: no button has the id {id:?}"))?;
        let step = rc_step(step).with_context(|| format!("--on {o:?}"))?;
        match b["steps"].as_array_mut() {
            Some(s) => s.push(step),
            None => b["steps"] = json!([step]),
        }
    }
    let mut ask = json!({"question": question});
    if !rows.is_empty() {
        ask["buttons"] = json!(rows);
    }
    if let Some(hint) = text {
        ask["text"] = match hint {
            "" => json!({}),
            h => json!({"placeholder": h}),
        };
    }
    if let Some(at) = at {
        ask["at"] = json!(at);
    }
    Ok(ask)
}

/// What came of a question, and an error when a pressed button's steps failed.
fn rc_answer(v: &Value) -> Result<()> {
    let a = &v["answer"];
    if let Some(m) = v["moved"].as_object() {
        println!(
            "no answer in the window: the question is now message {} of chat {}. An answer \
             there wakes you; do not wait for it",
            m["message"], m["chat"]
        );
    } else if v["dismissed"] == true {
        println!("dismissed: the owner closed the question without an answer");
    } else if a.is_null() {
        println!("no answer");
    }
    if let Some(id) = a["button"].as_str() {
        println!("pressed: {id} ({})", a["label"].as_str().unwrap_or("-"));
    }
    if let Some(t) = a["text"].as_str() {
        println!("text: {t}");
    }
    if v["steps"].is_object() {
        let mut steps = v["steps"].clone();
        steps["window"] = v["window"].clone();
        return rc_report(&steps);
    }
    if v["steps_unknown"] == true {
        anyhow::bail!(
            "the connection to the window dropped after the press, so what its steps did is \
             unknown: look with `axe rc show` before you do them again"
        );
    }
    rc_window(v);
    Ok(())
}

/// `e`, or that the server is from before `axe rc <verb>` and has no such route.
fn rc_too_old(e: anyhow::Error, verb: &str, instead: &str) -> anyhow::Error {
    match e.downcast_ref::<ClientError>() {
        Some(c)
            if matches!(c.code, Some(404 | 405))
                && !c
                    .body
                    .as_ref()
                    .is_some_and(|b| b["code"].as_str().is_some_and(|c| c.starts_with("rc_"))) =>
        {
            anyhow::anyhow!(
                "this axe server is too old for `axe rc {verb}`: upgrade it, or {instead}"
            )
        }
        _ => e,
    }
}

/// The JSON of `--file` (`-`: stdin).
fn rc_file(f: &Path, what: &'static str) -> Result<Value> {
    let raw = match f.to_str() {
        Some("-") => std::io::read_to_string(std::io::stdin())?,
        _ => std::fs::read_to_string(f).with_context(|| format!("read {}", f.display()))?,
    };
    serde_json::from_str(&raw).context(what)
}

/// A run's steps as they went, its window, and an error when one failed.
fn rc_report(v: &Value) -> Result<()> {
    for s in v["steps"].as_array().into_iter().flatten() {
        let mut r = s["result"].clone();
        if let Some(o) = r.as_object_mut() {
            o.remove("changed");
            o.remove("rev");
        }
        let got = match (r["state"].as_object(), r.as_object()) {
            (Some(st), _) if s["what"].as_str().is_some_and(|w| !w.starts_with("wait ")) => st
                .iter()
                .map(|(k, x)| format!("{k} = {x}"))
                .collect::<Vec<_>>()
                .join(", "),
            (_, Some(o)) if o.is_empty() => "done".into(),
            _ => r.to_string(),
        };
        println!("{} {}: {got}", s["step"], s["what"].as_str().unwrap_or("-"));
    }
    rc_window(v);
    let f = &v["failed"];
    if f.is_null() {
        return Ok(());
    }
    let (n, of) = (
        f["step"].as_u64().unwrap_or(0),
        v["of"].as_u64().unwrap_or(0),
    );
    let hint = f["hint"]
        .as_str()
        .map(|h| format!(" ({h})"))
        .unwrap_or_default();
    let kept = match n {
        0 | 1 => "nothing was done".to_string(),
        2 => "step 1 was done and stays".to_string(),
        n => format!("steps 1-{} were done and stay", n - 1),
    };
    anyhow::bail!(
        "step {n} of {of} ({}) failed: {}: {}{hint}; {kept}",
        f["what"].as_str().unwrap_or("-"),
        f["code"].as_str().unwrap_or("rc_error"),
        f["message"].as_str().unwrap_or("refused"),
    )
}

/// The window's summary an answer carries (none from an older Desktop, or
/// for a call the owner allowed once).
fn rc_window(v: &Value) {
    if v["window"].is_object() {
        println!("{}", axe_core::rc_window::text(&v["window"]));
    }
}

fn run_rc(
    c: &Client,
    target: Option<&str>,
    timeout: Option<f64>,
    consent_timeout: Option<f64>,
    no_wait: bool,
    reason: Option<&str>,
    command: RcCmd,
) -> Result<()> {
    use axe_service::ops::rc as rc_op;
    use std::time::Duration;
    let target = target.filter(|t| !t.is_empty()).unwrap_or(rc_op::ONLY);
    let reason = reason.map(str::trim).filter(|s| !s.is_empty());
    let asks = matches!(command, RcCmd::Ask { .. });
    let most = if asks {
        rc_op::ASK_TIMEOUT
    } else {
        rc_op::TIMEOUT_MAX
    };
    let exec_dur = match timeout {
        Some(t) if t.is_finite() && t > 0.0 => Duration::from_millis((t * 1000.0).round() as u64)
            .clamp(Duration::from_millis(100), most),
        Some(t) => anyhow::bail!("--timeout {t}: a number of seconds above 0"),
        None if asks => rc_op::ASK_TIMEOUT,
        None if matches!(command, RcCmd::Run { .. }) => rc_op::RUN_TIMEOUT,
        None => rc_op::TIMEOUT,
    };
    let consent_dur = if no_wait {
        Duration::ZERO
    } else {
        match consent_timeout {
            Some(t) if t.is_finite() && t >= 0.0 => {
                Duration::from_millis((t * 1000.0).round() as u64).min(rc_op::CONSENT_TIMEOUT_MAX)
            }
            Some(t) => anyhow::bail!("--consent-timeout {t}: a number of seconds >= 0"),
            None => rc_op::CONSENT_TIMEOUT,
        }
    };
    let timeout_ms = (exec_dur.as_millis() as u64).to_string();
    let consent_timeout_ms = (consent_dur.as_millis() as u64).to_string();
    // Per-request HTTP timeout exceeds the server's bounded wait so ureq never
    // aborts early, and retries are disabled on rc relay calls so transport
    // errors never duplicate writes or re-open consent prompts.
    let rc_client = c.clone().retrying(Duration::ZERO);
    let verb = if asks { "ask" } else { "" };
    let http_timeout = rc_op::overall(verb, true, consent_dur, exec_dur) + Duration::from_secs(5);
    let end_http_timeout = exec_dur + Duration::from_secs(5);
    let q_with_consent = |url: String| {
        format!("{url}?timeout_ms={timeout_ms}&consent_timeout_ms={consent_timeout_ms}")
    };
    let q_end = |url: String| format!("{url}?timeout_ms={timeout_ms}");
    let print = |v: &Value| -> Result<()> {
        println!("{}", serde_json::to_string_pretty(v)?);
        Ok(())
    };
    match command {
        RcCmd::List { json } => {
            let v: Value = c.get(&rc_op::LIST.url(&[]), &[])?;
            if json {
                return print(&v);
            }
            let clients = v["clients"].as_array().cloned().unwrap_or_default();
            if clients.is_empty() {
                println!("no rc clients connected: open Axe Desktop with this server's profile");
            }
            for x in &clients {
                let s = |k: &str| x[k].as_str().unwrap_or("-").to_string();
                println!(
                    "{}\t{}\t{} {}\tconnected {}\tactive {}",
                    s("name"),
                    s("client_id"),
                    s("kind"),
                    s("app_version"),
                    s("connected_at"),
                    s("active_at")
                );
            }
        }
        RcCmd::Show { path, json } => {
            let mut query = vec![
                ("timeout_ms", timeout_ms.as_str()),
                ("consent_timeout_ms", consent_timeout_ms.as_str()),
            ];
            if let Some(p) = path.as_deref() {
                query.push(("paths", p));
            }
            if let Some(r) = reason {
                query.push(("reason", r));
            }
            let v: Value =
                rc_client.get_timeout(&rc_op::SHOW.url(&[target]), &query, Some(http_timeout))?;
            if json {
                return print(&v);
            }
            rc_render(&v);
            rc_window(&v);
        }
        RcCmd::Set {
            pairs,
            if_rev,
            json,
        } => {
            let state = rc_pairs(&pairs)?;
            let mut body = json!({"state": state});
            if let Some(r) = if_rev {
                body["if_rev"] = json!(r);
            }
            if let Some(r) = reason {
                body["reason"] = json!(r);
            }
            let v: Value = rc_client.send_timeout(
                rc_op::SET.method(),
                &q_with_consent(rc_op::SET.url(&[target])),
                body,
                Some(http_timeout),
            )?;
            if json {
                return print(&v);
            }
            match v["state"].as_object() {
                Some(st) => {
                    for (k, x) in st {
                        println!("{k} = {x}");
                    }
                }
                None => print(&v)?,
            }
            rc_window(&v);
        }
        RcCmd::Do {
            action,
            args,
            if_rev,
            json,
        } => {
            let args = rc_pairs(&args)?;
            let mut body = json!({"args": args});
            if let Some(r) = if_rev {
                body["if_rev"] = json!(r);
            }
            if let Some(r) = reason {
                body["reason"] = json!(r);
            }
            let mut v: Value = rc_client.send_timeout(
                rc_op::DO.method(),
                &q_with_consent(rc_op::DO.url(&[target, &action])),
                body,
                Some(http_timeout),
            )?;
            if json {
                return print(&v);
            }
            let window = json!({"window": v["window"].take()});
            if let Some(o) = v.as_object_mut() {
                o.retain(|k, _| !matches!(k.as_str(), "window" | "changed" | "rev"));
            }
            match v.as_object().filter(|o| o.is_empty()) {
                Some(_) => println!("{action}: done"),
                None => print(&v)?,
            }
            rc_window(&window);
        }
        RcCmd::Run { steps, file, json } => {
            let steps: Value = match file {
                Some(f) => rc_file(&f, "the steps are a JSON list")?,
                None => steps
                    .iter()
                    .enumerate()
                    .map(|(i, s)| rc_step(s).with_context(|| format!("step {} ({s})", i + 1)))
                    .collect::<Result<_>>()?,
            };
            let mut body = json!({"steps": steps});
            if let Some(r) = reason {
                body["reason"] = json!(r);
            }
            let v: Value = rc_client
                .send_timeout(
                    rc_op::RUN.method(),
                    &q_with_consent(rc_op::RUN.url(&[target])),
                    body,
                    Some(http_timeout),
                )
                .map_err(|e| {
                    rc_too_old(
                        e,
                        "run",
                        "send the steps one by one with `axe rc set` and `axe rc do`",
                    )
                })?;
            if json {
                print(&v)?;
                if v["failed"].is_object() {
                    std::process::exit(1);
                }
                return Ok(());
            }
            rc_report(&v)?;
        }
        RcCmd::Ask {
            question,
            buttons,
            on,
            text,
            at,
            file,
            json,
        } => {
            let mut body = match file {
                Some(f) => rc_file(&f, "the question is a JSON object")?,
                None => rc_question(
                    question.as_deref().unwrap_or_default(),
                    buttons.as_deref(),
                    &on,
                    text.as_deref(),
                    at.as_deref(),
                )?,
            };
            if !body.is_object() {
                anyhow::bail!("the question is a JSON object");
            }
            if let Some(r) = reason {
                body["reason"] = json!(r);
            }
            let v: Value = rc_client
                .send_timeout(
                    rc_op::ASK.method(),
                    &q_with_consent(rc_op::ASK.url(&[target])),
                    body,
                    Some(http_timeout),
                )
                .map_err(|e| {
                    rc_too_old(e, "ask", "ask in the chat with `axe chat send --buttons`")
                })?;
            if json {
                print(&v)?;
                if v["steps"]["failed"].is_object() {
                    std::process::exit(1);
                }
                return Ok(());
            }
            rc_answer(&v)?;
        }
        RcCmd::End { json } => {
            let v: Value = rc_client.send_timeout(
                rc_op::END.method(),
                &q_end(rc_op::END.url(&[target])),
                json!({}),
                Some(end_http_timeout),
            )?;
            if json {
                return print(&v);
            }
            if v["ended"].as_bool() == Some(true) {
                println!("lease ended");
            } else {
                println!("no active lease");
            }
        }
        RcCmd::Watch { paths, json } => {
            let joined = paths.join(",");
            let mut query = vec![
                ("timeout_ms", timeout_ms.as_str()),
                ("consent_timeout_ms", consent_timeout_ms.as_str()),
            ];
            if !joined.is_empty() {
                query.push(("paths", joined.as_str()));
            }
            if let Some(r) = reason {
                query.push(("reason", r));
            }
            let url = format!("{}/watch", rc_op::SHOW.url(&[target]));
            let reader = rc_client.stream(&url, &query)?;
            rc_watch_read(reader, json)?;
        }
    }
    Ok(())
}

/// Reads an SSE watch stream from `reader`, printing each event as NDJSON
/// (`--json`) or human-readable lines and flushing after every event.
fn rc_watch_read(reader: Box<dyn std::io::Read + Send + Sync>, json: bool) -> Result<()> {
    use std::io::{BufRead, BufReader, Write};
    let mut event_name: Option<String> = None;
    let mut data_lines: Vec<String> = Vec::new();
    let mut out = std::io::stdout();
    let mut dispatch = |ev: &mut Option<String>, data: &mut Vec<String>| -> Result<bool> {
        if data.is_empty() {
            *ev = None;
            return Ok(false);
        }
        let raw = data.join("\n");
        data.clear();
        let name = ev.take();
        let mut v: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({"raw": raw}));
        if v.get("type").is_none() {
            if let (Some(obj), Some(n)) = (v.as_object_mut(), name.as_deref()) {
                obj.insert("type".into(), json!(n));
            }
        }
        let kind = v["type"]
            .as_str()
            .or(name.as_deref())
            .unwrap_or("event")
            .to_string();
        if json {
            writeln!(out, "{}", serde_json::to_string(&v)?)?;
            out.flush()?;
        } else {
            match kind.as_str() {
                "snapshot" => {
                    let rev = v["rev"].as_u64().unwrap_or(0);
                    writeln!(out, "snapshot rev={rev}")?;
                    if let Some(st) = v["state"].as_object() {
                        let mut keys: Vec<&String> = st.keys().collect();
                        keys.sort();
                        for k in keys {
                            writeln!(out, "  {k} = {}", st[k])?;
                        }
                    }
                    out.flush()?;
                }
                "patch" => {
                    let rev = v["rev"].as_u64().unwrap_or(0);
                    writeln!(out, "patch rev={rev}")?;
                    if let Some(p) = v["patch"].as_object() {
                        let mut keys: Vec<&String> = p.keys().collect();
                        keys.sort();
                        for k in keys {
                            writeln!(out, "  {k} = {}", p[k])?;
                        }
                    }
                    out.flush()?;
                }
                "lease" => {
                    let l = &v["lease"];
                    let run = l["run"].as_u64().unwrap_or(0);
                    let bot = l["bot"].as_str().unwrap_or("-");
                    let st = l["state"].as_str().unwrap_or("-");
                    match l["reason"].as_str().filter(|s| !s.is_empty()) {
                        Some(r) => {
                            writeln!(out, "lease run={run} bot={bot} state={st} reason={r}")?
                        }
                        None => writeln!(out, "lease run={run} bot={bot} state={st}")?,
                    }
                    out.flush()?;
                }
                "offline" => {
                    let msg = v["message"].as_str().unwrap_or("rc client disconnected");
                    writeln!(out, "offline: {msg}")?;
                    out.flush()?;
                }
                "error" => {
                    let code = v["code"].as_str().unwrap_or("rc_error");
                    let msg = v["message"].as_str().unwrap_or("watch failed");
                    anyhow::bail!("{code}: {msg}");
                }
                _ => {
                    writeln!(out, "{kind}: {}", serde_json::to_string(&v)?)?;
                    out.flush()?;
                }
            }
        }
        if kind == "offline" {
            return Ok(true);
        }
        if kind == "error" {
            let code = v["code"].as_str().unwrap_or("rc_error");
            let msg = v["message"].as_str().unwrap_or("watch failed");
            anyhow::bail!("{code}: {msg}");
        }
        Ok(false)
    };
    for line in BufReader::new(reader).lines() {
        let line = line?;
        if line.is_empty() {
            if dispatch(&mut event_name, &mut data_lines)? {
                return Ok(());
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("event:") {
            event_name = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
        }
    }
    let _ = dispatch(&mut event_name, &mut data_lines)?;
    Ok(())
}

/// `axe rc show` for a reader: each path and action with its kind and what
/// it takes, then the current value of each path.
fn rc_render(v: &Value) {
    if let Some(c) = v["client"].as_object() {
        let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("-");
        println!("{} ({}) {}", s("name"), s("client_id"), s("app_version"));
    }
    let state = v["state"].as_object();
    for e in v["manifest"].as_array().into_iter().flatten() {
        let name = e["name"].as_str().unwrap_or("?");
        let kind = e["kind"].as_str().unwrap_or("?");
        let scope = e["scope"].as_str().unwrap_or("?");
        let takes = rc_schema_line(&e["schema"]);
        let what = if e["action"].as_bool() == Some(true) {
            "action"
        } else {
            "path"
        };
        let value = state
            .and_then(|s| s.get(name))
            .map(|x| format!(" = {x}"))
            .unwrap_or_default();
        println!(
            "{what} {name}{value}\t{kind}/{scope}\t{takes}\t{}",
            e["summary"].as_str().unwrap_or("")
        );
    }
    if let Some(r) = v["schema_rev"].as_str() {
        println!("schema_rev {r}");
    }
}

/// A JSON Schema in one line: its enum, its range, or its type.
fn rc_schema_line(s: &Value) -> String {
    if let Some(e) = s["enum"].as_array() {
        return e
            .iter()
            .map(|x| {
                x.as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| x.to_string())
            })
            .collect::<Vec<_>>()
            .join("|");
    }
    let t = match &s["type"] {
        Value::Array(a) => a
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("|"),
        Value::String(t) => t.clone(),
        _ => "any".into(),
    };
    match (s["minimum"].as_f64(), s["maximum"].as_f64()) {
        (Some(a), Some(b)) => format!("{t} {a}..{b}"),
        _ => t,
    }
}

#[derive(Subcommand, Clone)]
enum RepoCmd {
    /// Register a repo's clone URL, or replace it. The URL must not embed
    /// credentials: clones use each host's own Git credentials
    Set {
        name: String,
        url: String,
        /// The repo's default branch, for reference (worktrees start from the
        /// clone's origin/HEAD)
        #[arg(long)]
        default_branch: Option<String>,
    },
    /// Every registered repo
    List {
        #[arg(long)]
        json: bool,
    },
    /// One registered repo (JSON)
    Show { name: String },
    /// Remove a repo from the registry; existing clones are untouched
    Rm { name: String },
    /// Fetch a run folder's worktree of a repo and fast-forward it to its
    /// base branch (origin/HEAD), only when it has no uncommitted changes or
    /// local commits; records the sync time its AGENTS.md shows. Bot runs
    /// are not fetched before they start: sync a repo before reading or
    /// changing its code
    Sync {
        name: String,
        /// The run folder holding `repos/<name>` (default $AXE_WORKTREE, else .)
        #[arg(long)]
        dir: Option<PathBuf>,
    },
}

/// `axe repo sync`: local Git only, no server.
fn repo_sync(name: &str, dir: Option<PathBuf>) -> Result<()> {
    use crate::worktree::Refresh;
    db::validate_name("repo", name)?;
    let dir = match dir {
        Some(d) => d,
        None => std::env::var_os("AXE_WORKTREE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(".")),
    };
    let path = dir.join("repos").join(name);
    anyhow::ensure!(
        path.is_dir(),
        "{} does not exist: no worktree of repo {name} in this run folder",
        path.display()
    );
    match crate::worktree::sync(&path)? {
        Refresh::Current { head } => println!("repos/{name}: up to date at {head}"),
        Refresh::Updated { from, to } => println!("repos/{name}: fast-forwarded {from} -> {to}"),
        Refresh::Skipped { reason } => anyhow::bail!(
            "repos/{name} not fast-forwarded: {reason}; origin was fetched, nothing \
             else changed (commit, push or set aside your changes, then sync again)"
        ),
    }
    Ok(())
}

#[derive(Subcommand, Clone)]
enum InboxCmd {
    /// What is new or waits for you, then what came earlier, newest first
    ///
    /// `*` marks what is new or waits for you
    List {
        /// The next earlier groups: before this event
        #[arg(long, value_name = "EVENT")]
        before: Option<i64>,
        /// What you archived instead
        #[arg(long)]
        archived: bool,
        #[arg(long)]
        json: bool,
    },
    /// One group's events, newest first; marks nothing read
    Show {
        /// task:12, service:feed, routine:3, chat:4, node:ID, runtime:NODE:NAME or server
        group: String,
        /// The next older events: before this one
        #[arg(long, value_name = "EVENT")]
        before: Option<i64>,
        /// Its archived events instead
        #[arg(long)]
        archived: bool,
        #[arg(long)]
        json: bool,
    },
    /// Mark groups read, and a chat's messages with them
    #[command(group(clap::ArgGroup::new("what").required(true)))]
    Read {
        #[arg(group = "what", value_name = "GROUP")]
        groups: Vec<String>,
        /// Everything in the Inbox
        #[arg(long, group = "what")]
        all: bool,
        /// Leave what came after this event new [default: the newest event now]
        #[arg(long, value_name = "EVENT")]
        upto: Option<i64>,
    },
    /// Mark groups unread: the newest event of each is new again, a chat from there on
    Unread {
        #[arg(required = true, value_name = "GROUP")]
        groups: Vec<String>,
    },
    /// Put groups away, read; each comes back when something new happens
    ///
    /// Removes nothing: `axe inbox list --archived` has them for 90 days
    Archive {
        #[arg(required = true, value_name = "GROUP")]
        groups: Vec<String>,
        /// Leave what came after this event [default: the newest event now]
        #[arg(long, value_name = "EVENT")]
        upto: Option<i64>,
    },
    /// Bring archived groups back; they stay read
    Unarchive {
        #[arg(required = true, value_name = "GROUP")]
        groups: Vec<String>,
    },
}

/// An Inbox event in words: what happened, then what it says.
fn inbox_event(n: &crate::notification::Notification) -> String {
    // A task's or a service's title repeats its name after the dot.
    let happened = match n.kind.split('.').next() {
        Some("chat") => "",
        Some("task" | "service" | "routine") => n.title.split(" · ").next().unwrap_or_default(),
        _ => n.title.as_str(),
    };
    let says = n.data["question"].as_str().unwrap_or(&n.body);
    let both: Vec<&str> = [happened, says]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    crate::board::cap(&both.join(": "), 160)
}

fn inbox_ago(n: &crate::notification::Notification) -> String {
    let at = crate::bot::epoch_of(&n.created_at).unwrap_or_else(crate::remote::epoch);
    format!("{} ago", crate::board::age(crate::remote::epoch() - at))
}

fn run_inbox(c: &Client, command: &InboxCmd) -> Result<()> {
    use crate::notification::inbox::{ArchiveWhat, Archived, Events, Inbox, ReadWhat};
    use axe_service::ops::inbox as op;
    let fetch = |before: Option<i64>, archived: bool| -> Result<Inbox> {
        let before = before.map(|b| b.to_string());
        let mut q: Vec<(&str, &str)> = before.iter().map(|b| ("before", b.as_str())).collect();
        q.extend(archived.then_some(("archived", "1")));
        c.get(&op::LIST.url(&[]), &q)
    };
    let events = |group: &str, before: Option<i64>, archived: bool| -> Result<Events> {
        let before = before.map(|b| b.to_string());
        let mut q = vec![("group", group)];
        q.extend(before.iter().map(|b| ("before", b.as_str())));
        q.extend(archived.then_some(("archived", "1")));
        c.get(&op::SHOW.url(&[]), &q)
    };
    let newest =
        |g: &str| -> Result<i64> { Ok(events(g, None, false)?.events.first().map_or(0, |n| n.id)) };
    let count = |v: &Value| v.as_array().map_or(0, Vec::len);
    match command {
        InboxCmd::List {
            before,
            archived,
            json,
        } => {
            let v = fetch(*before, *archived)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            if !archived {
                println!("{} new", v.count);
            }
            for g in &v.groups {
                let mut is = vec![];
                match g.failures {
                    Some(n) if n > 1 => is.push(format!("failed {n} times")),
                    _ if g.new > 1 => is.push(format!("{} new", g.new)),
                    _ => {}
                }
                if g.waiting {
                    is.push("waits for you".into());
                }
                is.extend(
                    g.state
                        .as_ref()
                        .map(|s| format!("now {}", s.replace('_', " "))),
                );
                let mark = match g.new > 0 || g.waiting && !archived {
                    true => "*",
                    false => " ",
                };
                let last = g.events.first();
                println!(
                    "{mark} {}\t{}\t{}\t{}\t{}",
                    g.group,
                    crate::board::cap(&g.name, 60),
                    is.join(", "),
                    last.map(inbox_ago).unwrap_or_default(),
                    last.map(inbox_event).unwrap_or_default(),
                );
            }
            if let Some(next) = v.next {
                let archived = if *archived { " --archived" } else { "" };
                println!("earlier: axe inbox list{archived} --before {next}");
            }
        }
        InboxCmd::Show {
            group,
            before,
            archived,
            json,
        } => {
            let v = events(group, *before, *archived)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            for n in &v.events {
                let mark = if n.read_at.is_none() { "*" } else { " " };
                println!("{mark} {}\t{}\t{}", n.id, inbox_ago(n), inbox_event(n));
            }
            if let Some(next) = v.next {
                let archived = if *archived { " --archived" } else { "" };
                println!("older: axe inbox show {group}{archived} --before {next}");
            }
        }
        InboxCmd::Read { groups, all, upto } => {
            let read = |group: Option<&String>, upto: i64| -> Result<usize> {
                let what = ReadWhat {
                    group: group.cloned(),
                    all: group.is_none(),
                    upto,
                };
                let v: Value = c.send(op::READ.method(), &op::READ.url(&[]), json!(what))?;
                Ok(count(&v["read"]))
            };
            if *all {
                let newest = fetch(None, false)?
                    .groups
                    .iter()
                    .filter_map(|g| g.events.first().map(|n| n.id))
                    .max();
                let n = match upto.or(newest) {
                    Some(upto) => read(None, upto)?,
                    None => 0,
                };
                println!("{n} read");
            }
            for g in groups {
                let n = read(Some(g), upto.map_or_else(|| newest(g), Ok)?)?;
                println!("{g}: {n} read");
            }
        }
        InboxCmd::Unread { groups } => {
            for g in groups {
                let url = op::UNREAD.url(&[]);
                let v: Value = c.send(op::UNREAD.method(), &url, json!({"group": g}))?;
                match count(&v["unread"]) {
                    0 => println!("{g}: new already"),
                    _ => println!("{g}: unread"),
                }
            }
        }
        InboxCmd::Archive { groups, upto } => {
            for g in groups {
                let what = ArchiveWhat {
                    group: g.clone(),
                    upto: upto.map_or_else(|| newest(g), Ok)?,
                };
                let url = op::ARCHIVE.url(&[]);
                let v: Archived = c.send(op::ARCHIVE.method(), &url, json!(what))?;
                println!("{g}: {} archived", v.archived.map_or(0, |a| a.len()));
            }
        }
        InboxCmd::Unarchive { groups } => {
            for g in groups {
                let url = op::UNARCHIVE.url(&[]);
                let v: Value = c.send(op::UNARCHIVE.method(), &url, json!({"group": g}))?;
                println!("{g}: {} back", count(&v["unarchived"]));
            }
        }
    }
    Ok(())
}

#[derive(Subcommand, Clone)]
enum PinCmd {
    /// The pins, in order
    List {
        #[arg(long)]
        json: bool,
    },
    /// Pin a widget or a doc (only the owner)
    Add {
        /// widget:axe.pulse (built in), widget:<id> (from the store) or doc:<path>
        item: String,
        #[arg(long, default_value = "small", value_parser = pin_size())]
        size: String,
        /// Put it before this pin [default: last]
        #[arg(long, value_name = "ITEM")]
        before: Option<String>,
    },
    /// Change a pin's size or place (only the owner)
    #[command(group(clap::ArgGroup::new("change").required(true).multiple(true)))]
    Set {
        item: String,
        #[arg(long, group = "change", value_parser = pin_size())]
        size: Option<String>,
        /// Move it before this pin
        #[arg(long, group = "change", value_name = "ITEM")]
        before: Option<String>,
        /// Move it to the end
        #[arg(long, group = "change", conflicts_with = "before")]
        last: bool,
    },
    /// Unpin an item; the widget or doc itself stays (only the owner)
    Rm { item: String },
}

fn pin_size() -> PossibleValuesParser {
    PossibleValuesParser::new(crate::pin::Size::ALL.map(crate::pin::Size::as_str))
}

fn run_pin(c: &Client, command: PinCmd) -> Result<()> {
    use crate::pin::{Pin, PinList};
    use axe_service::ops::pin as op;
    let size = |s: &str| crate::pin::Size::ALL.into_iter().find(|z| z.as_str() == s);
    let list: PinList = match command {
        PinCmd::List { json } => {
            let list: PinList = c.get(&op::LIST.url(&[]), &[])?;
            if json {
                println!("{}", serde_json::to_string_pretty(&list)?);
                return Ok(());
            }
            list
        }
        PinCmd::Add {
            item,
            size: s,
            before,
        } => c.send(
            op::ADD.method(),
            &op::ADD.url(&[]),
            json!(op::Add {
                item,
                size: size(&s).unwrap_or_default(),
                before,
            }),
        )?,
        PinCmd::Set {
            item,
            size: s,
            before,
            last,
        } => c.send(
            op::SET.method(),
            &op::SET.url(&[&item]),
            json!(op::Set {
                size: s.as_deref().and_then(size),
                before: if last { Some(None) } else { before.map(Some) },
            }),
        )?,
        PinCmd::Rm { item } => c.send(op::RM.method(), &op::RM.url(&[&item]), json!({}))?,
    };
    if list.pins.is_empty() {
        println!("nothing pinned: pin a widget or doc with `axe pin add <item>`");
    }
    for Pin { item, size } in &list.pins {
        println!("{item}\t{}", size.as_str());
    }
    Ok(())
}

fn run_repo(c: &Client, command: RepoCmd) -> Result<()> {
    use crate::repo::{NewRepo, Repo};
    use axe_service::ops::repo as repo_op;
    match command {
        RepoCmd::Set {
            name,
            url,
            default_branch,
        } => {
            db::validate_name("repo", &name)?;
            let new = NewRepo {
                url,
                default_branch,
            };
            let r: Repo = c.send(
                repo_op::SET.method(),
                &repo_op::SET.url(&[&name]),
                json!(new),
            )?;
            println!("repo {} -> {}", r.name, r.url);
        }
        RepoCmd::List { json } => {
            let repos: Vec<Repo> = c.get(&repo_op::LIST.url(&[]), &[])?;
            if json {
                println!("{}", serde_json::to_string_pretty(&repos)?);
            } else if repos.is_empty() {
                println!("no repos registered: add one with `axe repo set <name> <url>`");
            } else {
                for r in &repos {
                    match &r.default_branch {
                        Some(b) => println!("{}\t{}\t{b}", r.name, r.url),
                        None => println!("{}\t{}", r.name, r.url),
                    }
                }
            }
        }
        RepoCmd::Show { name } => {
            db::validate_name("repo", &name)?;
            let r: Repo = c.get(&repo_op::SHOW.url(&[&name]), &[])?;
            println!("{}", serde_json::to_string_pretty(&r)?);
        }
        RepoCmd::Rm { name } => {
            db::validate_name("repo", &name)?;
            let r: Repo = c.send(repo_op::RM.method(), &repo_op::RM.url(&[&name]), json!({}))?;
            println!("repo {} removed (was {})", r.name, r.url);
        }
        RepoCmd::Sync { name, dir } => repo_sync(&name, dir)?,
    }
    Ok(())
}

#[derive(Subcommand, Clone)]
enum ServiceCmd {
    /// Declare a service, or replace its definition (a running one restarts
    /// with it). A new service starts at once. Names are unique on the
    /// server. Env values are stored on the server in plain text: keep
    /// secrets in sealed forms ($AXE_SECRETS_DIR).
    ///
    /// Its owner is an active bot: --owner bot:<name>, else bot:$AXE_BOT
    /// from a bot (a declared service keeps its owner otherwise); from
    /// anywhere else --owner is required. It runs in its bot's run folder
    /// and wakes the bot on failures.
    ///
    /// With --cron it is a scheduled service instead: the node runs it at
    /// each cron time (one run at a time; a run time while the last run is
    /// still going is skipped), stops a run past --timeout (SIGTERM, then
    /// SIGKILL) and counts it failed, as a non-zero exit. Runs missed while
    /// the node was down are not replayed: one catch-up run when the node
    /// starts, unless --no-catch-up. A changed definition applies after the
    /// current run
    Set {
        name: String,
        /// The shell command (`sh -c`); it should run in the foreground
        #[arg(long)]
        command: String,
        /// Working directory: absolute, or relative to the service's folder
        /// (the default: its bot's run folder)
        #[arg(long)]
        cwd: Option<String>,
        /// An environment variable, KEY=VALUE (repeat)
        #[arg(long = "env", value_name = "KEY=VALUE")]
        env: Vec<String>,
        /// Long-running only [default: on-failure]
        #[arg(long, conflicts_with = "cron",
            value_parser = PossibleValuesParser::new(crate::service::RESTARTS))]
        restart: Option<String>,
        /// Run on this schedule: five numeric cron fields, e.g. "*/5 * * * *"
        #[arg(long)]
        cron: Option<String>,
        /// The cron's IANA time zone
        #[arg(long, requires = "cron", default_value = "UTC")]
        timezone: String,
        /// Longest run, e.g. 90s, 10m, 1h [default: 1h]
        #[arg(long, requires = "cron", value_parser = parse_service_timeout)]
        timeout: Option<u64>,
        /// No catch-up run at node start for a run time missed while down
        #[arg(long, requires = "cron")]
        no_catch_up: bool,
        /// Open a tunnel to this port on the node's loopback while the
        /// service is on, named <bot>-<service> (a bot's) or <service>,
        /// with the same address across restarts; the service gets it in
        /// AXE_TUNNEL_URL. Long-running only; needs tunnels on the server
        #[arg(long, value_name = "PORT", conflicts_with = "cron",
            value_parser = clap::value_parser!(u16).range(1..))]
        tunnel: Option<u16>,
        /// Make its tunnel public: anyone with the address reaches it, with
        /// no axe sign-in [default: private]. Changing it gives the service
        /// a new tunnel address
        #[arg(long, requires = "tunnel")]
        public: bool,
        /// Give the process its own API token (AXE_TOKEN) that acts as its
        /// owner bot, with only that bot's permissions; a bot's service
        /// only. Without it a service has no API token at all
        #[arg(long)]
        api_token: bool,
        /// Add labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Remove labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        unlabel: Vec<String>,
        /// Its owner: bot:<name> of an active bot [default: bot:$AXE_BOT;
        /// required elsewhere for a new service]
        #[arg(long)]
        owner: Option<String>,
        /// The node it runs on: one of its owner's allowed nodes [default:
        /// the one it has, else the bot's only node; required for a new
        /// service of a bot allowed on several]. Services never float
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// The node it was on is not connected, and you know that it no
        /// longer runs it there. Without it such a move is refused: a second
        /// copy could start. The owner's alone
        #[arg(long)]
        old_node_stopped: bool,
    },
    /// Services with their state: a bot's own from a bot ($AXE_BOT), else
    /// every one; --all lists every one, the filters narrow it
    List {
        /// Only this owner's services: bot:<name>
        #[arg(long)]
        owner: Option<String>,
        /// Only those with this label; repeat or comma-separate for those
        /// with every one
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Only long-running (daemon) or scheduled (cron) services
        #[arg(long, value_parser = PossibleValuesParser::new(crate::service::KINDS))]
        kind: Option<String>,
        /// Only services on this node (their own, else their owner bot's first)
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// Every service, not only $AXE_BOT's
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// One service: its state, owner, command, folder and labels
    Show {
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Turn a service on: the node starts it
    Start { name: String },
    /// Turn a service off: the node stops it (SIGTERM, then SIGKILL
    /// after the grace period); it stays declared
    Stop { name: String },
    /// The tail of a service's log, read from the node running it
    Log {
        name: String,
        /// Lines to show (1-2000)
        #[arg(short = 'n', long, default_value_t = 100)]
        lines: u64,
    },
    /// Remove a service; the node stops it
    Rm { name: String },
}

/// A scheduled run's timeout (`90s`, `10m`, `2h`, as `bot::parse_duration`);
/// the server checks its range.
fn parse_service_timeout(s: &str) -> std::result::Result<u64, String> {
    let secs = crate::bot::parse_duration(s).map_err(|e| format!("{e:#}"))?;
    u64::try_from(secs).map_err(|_| "must be positive".to_string())
}

/// The node id a `--node` filter names (`mac` or `node:mac`).
fn node_filter(node: &Option<String>) -> Result<Option<String>> {
    node.as_deref().map(axe_core::node_bind::name).transpose()
}

/// The node id a bot's `node` (`node:<id>`) or a tunnel's (`<id>`) names;
/// `-` for none (unbound, or not placed yet).
fn node_id(node: Option<&str>) -> String {
    let id = node.map(|n| n.strip_prefix("node:").unwrap_or(n));
    match id {
        Some(id) if !id.is_empty() && id != "none" && id != "default" => id.to_string(),
        _ => "-".to_string(),
    }
}

/// Each bot's node id ([`node_id`]), archived bots too: where its services
/// run.
fn bot_nodes(c: &Client) -> Result<std::collections::BTreeMap<String, String>> {
    let bots: Vec<Value> = c.get("/api/bots", &[])?;
    Ok(bots
        .iter()
        .filter_map(|b| {
            let name = b["name"].as_str()?;
            Some((name.to_string(), node_id(b["node"].as_str())))
        })
        .collect())
}

/// `$AXE_BOT`, when set.
fn env_bot() -> Option<String> {
    std::env::var("AXE_BOT").ok().filter(|b| !b.is_empty())
}

/// [`crate::service::Service::summary`], then the command, its owner (`-`
/// for none), its node (its owner bot's, when known), its tunnel's address
/// and its labels, if it has them.
fn format_service(s: &crate::service::Service, node: Option<&str>) -> String {
    let now = crate::remote::epoch();
    let owner = s.owner().unwrap_or_else(|| "-".into());
    let mut line = format!("{}\t{}\towner {owner}", s.summary(now), s.spec.command);
    if let Some(n) = node {
        line.push_str(&format!("\tnode {n}"));
    }
    if let Some(url) = &s.tunnel_url {
        let public = if s.spec.tunnel_public { " public" } else { "" };
        line.push_str(&format!("\ttunnel {url}{public}"));
    }
    if s.spec.api_token {
        line.push_str("\tapi-token");
    }
    if !s.labels.is_empty() {
        line.push_str(&format!("\tlabels {}", s.labels.join(",")));
    }
    line
}

fn run_service(c: &Client, command: ServiceCmd) -> Result<()> {
    use crate::service::{NewService, Service};
    use axe_service::ops::service as op;
    // By name: names are unique on the server.
    let valid = |name: &str| -> Result<()> { db::validate_name("service", name) };
    match command {
        ServiceCmd::Set {
            name,
            command,
            cwd,
            env,
            restart,
            cron,
            timezone,
            timeout,
            no_catch_up,
            tunnel,
            public,
            api_token,
            label,
            unlabel,
            owner,
            node,
            old_node_stopped,
        } => {
            valid(&name)?;
            let schedule = cron.map(|cron| crate::service::Schedule {
                cron,
                timezone,
                timeout_seconds: timeout.unwrap_or(crate::service::TIMEOUT_DEFAULT),
                catch_up: !no_catch_up,
            });
            let restart = match (&schedule, restart) {
                (Some(_), _) => "never".to_string(),
                (None, r) => r.unwrap_or_else(|| "on-failure".into()),
            };
            let mut vars = std::collections::BTreeMap::new();
            for kv in env {
                let Some((k, v)) = kv.split_once('=') else {
                    anyhow::bail!("--env {kv:?}: use KEY=VALUE");
                };
                vars.insert(k.to_string(), v.to_string());
            }
            let new = NewService {
                command,
                cwd,
                env: vars,
                restart,
                schedule,
                tunnel,
                api_token,
                tunnel_public: public,
            };
            let body = op::Set {
                service: new,
                owner,
                label: label.clone(),
                unlabel: unlabel.clone(),
                node: node.clone(),
                old_node_stopped,
            };
            let s: Service = c.send(
                op::SET.method(),
                &op::SET.url(&[&name]),
                serde_json::to_value(body)?,
            )?;
            if label.iter().any(|l| !s.labels.contains(l))
                || unlabel
                    .iter()
                    .any(|l| !label.contains(l) && s.labels.contains(l))
            {
                anyhow::bail!("the server did not apply the label change");
            }
            println!("{}", format_service(&s, None));
        }
        ServiceCmd::List {
            owner,
            label,
            kind,
            node,
            all,
            json,
        } => {
            let node = node_filter(&node)?;
            let owner = owner.or_else(|| env_bot().filter(|_| !all).map(|b| format!("bot:{b}")));
            let labels = label.join(",");
            let mut q: Vec<(&str, &str)> = Vec::new();
            if !labels.is_empty() {
                q.push(("label", &labels));
            }
            if let Some(o) = &owner {
                q.push(("owner", o));
            }
            if let Some(k) = &kind {
                q.push(("kind", k));
            }
            let mut services: Vec<Service> = c.get(&op::LIST.url(&[]), &q)?;
            // Placement is informational: a reader without the bot list
            // still gets its services (`-` nodes), unless it filters by node.
            let nodes = match &node {
                Some(_) => bot_nodes(c)?,
                None => bot_nodes(c).unwrap_or_default(),
            };
            let node_of = |s: &Service| match &s.node {
                Some(n) => node_id(Some(n)),
                None => nodes.get(&s.bot).cloned().unwrap_or_else(|| "-".into()),
            };
            if let Some(n) = &node {
                services.retain(|s| node_of(s) == *n);
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&services)?);
            } else if services.is_empty() {
                println!("no services: declare one with `axe service set <name> --command <cmd>`");
            } else {
                for s in &services {
                    println!("{}", format_service(s, Some(&node_of(s))));
                }
            }
        }
        ServiceCmd::Show { name, json } => {
            valid(&name)?;
            let s: Service = c.get(&op::SHOW.url(&[&name]), &[])?;
            if json {
                println!("{}", serde_json::to_string_pretty(&s)?);
                return Ok(());
            }
            println!("{}", s.summary(crate::remote::epoch()));
            println!("owner\t{}", s.owner().unwrap_or_else(|| "none".into()));
            if !s.bot.is_empty() {
                let b: Option<Value> = c.get(&format!("/api/bots/{}", s.bot), &[]).ok();
                let n = s
                    .node
                    .as_deref()
                    .or(b.as_ref().and_then(|b| b["node"].as_str()));
                println!("node\t{}", node_id(n));
            }
            println!("command\t{}", s.spec.command);
            let folder = format!("<run_root>/bot-{}/", s.home);
            match &s.spec.cwd {
                Some(d) if d.starts_with('/') => println!("cwd\t{d}"),
                Some(d) => println!("cwd\t{folder}{d}"),
                None => println!("cwd\t{folder}"),
            }
            if let Some(url) = &s.tunnel_url {
                let public = if s.spec.tunnel_public { " public" } else { "" };
                println!("tunnel\t{url}{public}");
            }
            if !s.labels.is_empty() {
                println!("labels\t{}", s.labels.join(","));
            }
        }
        ServiceCmd::Start { name } => {
            valid(&name)?;
            let s: Service = c.send(op::START.method(), &op::START.url(&[&name]), json!({}))?;
            println!("{}", format_service(&s, None));
        }
        ServiceCmd::Stop { name } => {
            valid(&name)?;
            let s: Service = c.send(op::STOP.method(), &op::STOP.url(&[&name]), json!({}))?;
            println!("{}", format_service(&s, None));
        }
        ServiceCmd::Log { name, lines } => {
            valid(&name)?;
            let v: Value = c.get(&op::LOG.url(&[&name]), &[("lines", &lines.to_string())])?;
            match v["text"].as_str() {
                Some(t) => println!("{t}"),
                None => anyhow::bail!(
                    "logs unavailable: {}",
                    v["unavailable"].as_str().unwrap_or("no answer")
                ),
            }
        }
        ServiceCmd::Rm { name } => {
            valid(&name)?;
            let s: Service = c.send(op::RM.method(), &op::RM.url(&[&name]), json!({}))?;
            println!("service {} removed", s.name);
        }
    }
    Ok(())
}

#[derive(clap::Args, Clone, Debug)]
struct ShellArgs {
    /// The node it opens on [default: the only one connected]
    #[arg(long, value_name = "ID")]
    node: Option<String>,
    /// Let `axe` in this shell act as you until it ends. Bots on that node
    /// can usually read the token while it is open
    #[arg(long)]
    owner: bool,
}

#[derive(Subcommand, Clone)]
enum TunnelCmd {
    /// Open a tunnel to a port on this node (or host:port) and print its
    /// address. It closes after --ttl, on `axe tunnel rm`, or when its task
    /// is done
    Add {
        /// <port> on 127.0.0.1, or <host>:<port>
        target: String,
        /// A label shown in lists
        #[arg(long)]
        name: Option<String>,
        /// How long it stays open, e.g. 30m, 8h, 3d [default: the server's,
        /// 24h]
        #[arg(long, value_parser = parse_tunnel_ttl)]
        ttl: Option<i64>,
        /// The task that owns it (closes with it) [default: $AXE_TASK, else
        /// the bot $AXE_BOT, else --owner]
        #[arg(long, env = "AXE_TASK")]
        task: Option<i64>,
        /// The owning bot, bot:<name> (an active bot); required from a
        /// caller with no task and no bot
        #[arg(long)]
        owner: Option<String>,
        /// The Host header the app sees: `target` (its own host:port, what
        /// dev servers expect) or `preserve` (the tunnel's host)
        #[arg(long, value_parser = ["target", "preserve"])]
        host_header: Option<String>,
        /// Public: anyone with the address reaches the app, with no axe
        /// sign-in [default: private, only you after signing in]
        #[arg(long)]
        public: bool,
        /// The node that reaches the target, one of the owner's allowed
        /// nodes: required outside a run when the owner is allowed on
        /// several. Inside a bot, task or service run the tunnel binds to
        /// the run's own node (naming another is refused)
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Open tunnels (every one, closed and expired too, with --all)
    List {
        #[arg(long)]
        all: bool,
        /// Only tunnels bound to this node
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// One tunnel: state, target, expiry, its events, bytes and recent
    /// requests (the access log)
    Show {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Keep a tunnel open for --ttl from now
    Extend {
        id: String,
        #[arg(long, value_parser = parse_tunnel_ttl)]
        ttl: i64,
    },
    /// Close a tunnel now
    Rm { id: String },
    /// Open a shell on a node (`axe shell` for short). Needs your own API
    /// key: a bot or a task run is refused
    Shell(ShellArgs),
    /// Forward a TCP port of a node, such as SSH. Needs your own API key: a
    /// bot or a task run is refused
    ///
    /// With SSH: ssh -o ProxyCommand='axe tunnel tcp 22 --node N --stdio' N
    #[command(group(clap::ArgGroup::new("local").required(true).args(["stdio", "listen"])))]
    Tcp {
        /// <port> on the node's 127.0.0.1, or a <host>:<port> its
        /// [tunnels] allow lists
        target: String,
        /// The node that reaches the target [default: the only one connected]
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// One connection over stdin and stdout, for ssh's ProxyCommand
        #[arg(long)]
        stdio: bool,
        /// Listen on this port of this machine's 127.0.0.1 (0: a free one)
        /// and forward each connection
        #[arg(long, value_name = "PORT")]
        listen: Option<u16>,
    },
}

/// A tunnel's life (`90m`, `8h`, `3d`, as `bot::parse_duration`).
fn parse_tunnel_ttl(s: &str) -> std::result::Result<i64, String> {
    crate::bot::parse_duration(s).map_err(|e| format!("{e:#}"))
}

/// `id  state  visibility  owner  target  expires  name  url`,
/// tab-separated.
fn format_tunnel(t: &Value) -> String {
    let s = |k: &str| t[k].as_str().unwrap_or("-").to_string();
    format!(
        "{}\t{}\t{}\t{}\tnode {}\t{}\texpires {}\t{}\t{}",
        s("id"),
        s("state"),
        t["visibility"].as_str().unwrap_or("private"),
        s("owner"),
        node_id(t["node"].as_str()),
        s("target"),
        s("expires_at"),
        s("name"),
        s("url")
    )
}

/// One access log line: `at  method path  status  in/out bytes  ms  who
/// client`, with `ws` for a WebSocket.
fn format_tunnel_request(r: &Value) -> String {
    let s = |k: &str| r[k].as_str().unwrap_or("-").to_string();
    let n = |k: &str| r[k].as_i64().unwrap_or(0);
    format!(
        "{}\t{} {}\t{}{}\t{}B in {}B out\t{}ms\t{}\t{}",
        s("at"),
        s("method"),
        s("path"),
        n("status"),
        if r["websocket"] == true { " ws" } else { "" },
        n("bytes_in"),
        n("bytes_out"),
        n("duration_ms"),
        s("who"),
        s("client_ip")
    )
}

/// `axe shell`: the shell's exit code is this command's.
fn run_shell(c: &Client, a: &ShellArgs) -> Result<()> {
    match crate::tunnel_shell::run(c, a.node.as_deref(), a.owner)? {
        0 => Ok(()),
        code => std::process::exit(code),
    }
}

fn run_tunnel(c: &Client, command: TunnelCmd) -> Result<()> {
    use axe_service::ops::tunnel as op;
    let valid = |id: &str| -> Result<()> {
        if !crate::tunnel::valid_id(id) {
            anyhow::bail!("invalid tunnel id {id:?}: lowercase letters and digits");
        }
        Ok(())
    };
    match command {
        TunnelCmd::Add {
            target,
            name,
            ttl,
            task,
            owner,
            host_header,
            public,
            node,
            json,
        } => {
            let owner = match (owner, task, env_bot()) {
                (Some(o), _, _) => o,
                (None, Some(n), _) => format!("task:{n}"),
                (None, None, Some(b)) => format!("bot:{b}"),
                (None, None, None) => anyhow::bail!(
                    "missing required --owner bot:<name>: a tunnel opened outside a task ($AXE_TASK) or a bot ($AXE_BOT) must name its owning bot (or --task N); `axe bot list` shows the active bots"
                ),
            };
            let new = crate::tunnel::NewTunnel {
                target,
                name,
                owner,
                ttl_seconds: ttl,
                host_header,
                visibility: public.then(|| crate::tunnel::PUBLIC.to_string()),
                node,
            };
            let t: Value = c.send(
                op::ADD.method(),
                &op::ADD.url(&[]),
                serde_json::to_value(new)?,
            )?;
            if json {
                println!("{}", serde_json::to_string_pretty(&t)?);
            } else {
                println!("{}", t["url"].as_str().unwrap_or_default());
            }
        }
        TunnelCmd::List { all, node, json } => {
            let node = node_filter(&node)?;
            let all = if all { "1" } else { "" };
            let mut list: Vec<Value> = c.get(&op::LIST.url(&[]), &[("all", all)])?;
            if let Some(n) = &node {
                list.retain(|t| node_id(t["node"].as_str()) == *n);
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&list)?);
            } else if list.is_empty() {
                println!("no open tunnels: open one with `axe tunnel add <port>`");
            } else {
                for t in &list {
                    println!("{}", format_tunnel(t));
                }
            }
        }
        TunnelCmd::Show { id, json } => {
            valid(&id)?;
            let t: Value = c.get(&op::SHOW.url(&[&id]), &[])?;
            if json {
                println!("{}", serde_json::to_string_pretty(&t)?);
                return Ok(());
            }
            for k in [
                "id",
                "url",
                "state",
                "visibility",
                "name",
                "owner",
                "node",
                "target",
                "host_header",
                "expires_at",
                "created_by",
                "created_at",
                "closed_at",
            ] {
                println!("{k}: {}", t[k].as_str().unwrap_or("-"));
            }
            for e in t["events"].as_array().into_iter().flatten() {
                let s = |k: &str| e[k].as_str().unwrap_or("");
                let change = match (e["from_value"].as_str(), e["to_value"].as_str()) {
                    (Some(f), Some(t)) => format!(" {f} -> {t}"),
                    (None, Some(t)) => format!(" {t}"),
                    _ => String::new(),
                };
                let body = e["body"]
                    .as_str()
                    .map(|b| format!(" ({b})"))
                    .unwrap_or_default();
                let line = format!("{} {} {}{change}{body}", s("at"), s("actor"), s("kind"));
                println!("{}", continued(&line));
            }
            println!(
                "bytes: {} in, {} out",
                t["bytes_in"].as_i64().unwrap_or(0),
                t["bytes_out"].as_i64().unwrap_or(0)
            );
            let requests = t["requests"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            if !requests.is_empty() {
                println!("recent requests:");
            }
            for r in requests {
                println!("{}", format_tunnel_request(r));
            }
        }
        TunnelCmd::Extend { id, ttl } => {
            valid(&id)?;
            let t: Value = c.send(
                op::EXTEND.method(),
                &op::EXTEND.url(&[&id]),
                serde_json::to_value(op::Extend { ttl_seconds: ttl })?,
            )?;
            println!("{}", format_tunnel(&t));
        }
        TunnelCmd::Tcp {
            target,
            node,
            listen,
            ..
        } => {
            let to = crate::tunnel_tcp::Target::new(&target, node.as_deref())?;
            match listen {
                Some(port) => crate::tunnel_tcp::listen(c, &to, port)?,
                None => crate::tunnel_tcp::stdio(c, &to)?,
            }
        }
        TunnelCmd::Shell(args) => run_shell(c, &args)?,
        TunnelCmd::Rm { id } => {
            valid(&id)?;
            let t: Value = c.send(op::RM.method(), &op::RM.url(&[&id]), json!({}))?;
            println!(
                "tunnel {} {}",
                t["id"].as_str().unwrap_or(&id),
                t["state"].as_str().unwrap_or("")
            );
        }
    }
    Ok(())
}

/// One `axe routine list` line: id, name, state, schedule, next run (UTC),
/// owner, latest task and labels, tab-separated like `axe service list`.
fn format_routine(r: &Value) -> String {
    let s = |k: &str| r[k].as_str().unwrap_or("-").to_string();
    let state = match (r["archived"] == true, r["enabled"] == true) {
        (true, _) => "archived",
        (false, true) => "active",
        (false, false) => "paused",
    };
    let next = r["next_at"]
        .as_i64()
        .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
        .map_or("-".into(), |t| t.format("%Y-%m-%dT%H:%MZ").to_string());
    let mut line = format!(
        "#{}\t{}\t{state}\t{} {}\tnext {next}\towner {}",
        r["id"],
        s("name"),
        s("cron"),
        s("timezone"),
        s("owner"),
    );
    if let Some(t) = r["latest_task"].as_i64() {
        line.push_str(&format!("\tlatest #{t}"));
    }
    let labels: Vec<&str> = r["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !labels.is_empty() {
        line.push_str(&format!("\tlabels {}", labels.join(",")));
    }
    line
}

#[derive(Subcommand)]
enum RoutineCmd {
    /// Every routine with its schedule and state
    List {
        /// Only routines whose tasks have this owner (bot:<name>)
        #[arg(long)]
        owner: Option<String>,
        /// Only routines whose tasks have this label; repeat or
        /// comma-separate for every one
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Only routines whose tasks work in this repo
        #[arg(long)]
        repo: Option<String>,
        /// Print the routines as a JSON array
        #[arg(long)]
        json: bool,
    },
    /// One routine: its template, schedule and state
    Show { id: i64 },
    /// Create a routine from a complete JSON template. Fields: name, cron,
    /// timezone (default UTC), title, detail, and optionally
    /// agent, workload, owner, repos and labels. owner (bot:<name>, an active
    /// bot; omitted: bot:$AXE_BOT in a bot, the owning bot of $AXE_TASK in a
    /// task session, required from anywhere else), repos and labels set each
    /// created task as `axe task add --owner/--repo/--label` do: repos omitted
    /// or [] is a run workspace with no repos. Cost
    /// controls: pre_check (a shell command run before the first agent run;
    /// exit 0 marks the task done with no agent), model and effort (over the
    /// selection rule's), skills (the only skills in the run folder). use: the
    /// harness, model and effort of its tasks' runs, as --use
    Add {
        #[arg(long)]
        file: PathBuf,
        /// The template's use list (over the file's), as `axe task add --use`
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", help = use_help())]
        uses: Vec<String>,
        /// The owning bot, bot:<name> (over the file's owner)
        #[arg(long)]
        owner: Option<String>,
    },
    /// Replace a routine's template with a complete JSON template (the
    /// fields `routine add` takes); without an owner it keeps its own
    Set {
        id: i64,
        #[arg(long)]
        file: PathBuf,
        /// The template's use list (over the file's), as `axe task add --use`
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", help = use_help())]
        uses: Vec<String>,
        /// The owning bot, bot:<name> (over the file's owner)
        #[arg(long)]
        owner: Option<String>,
    },
    /// Stop creating tasks until resumed
    Pause { id: i64 },
    /// Create tasks again after a pause
    Resume { id: i64 },
    /// Archive a routine: it creates no more tasks; its history stays
    Rm { id: i64 },
    /// Retry with the same key to return the same task
    Trigger {
        id: i64,
        #[arg(long)]
        key: String,
    },
    /// The tasks it created, newest first (--before ID pages)
    Tasks {
        id: i64,
        #[arg(long)]
        before: Option<i64>,
    },
    /// Its event log (saves, state changes, triggers, skipped pre-checks), newest first
    Log {
        id: i64,
        #[arg(long)]
        before: Option<i64>,
    },
}

#[derive(Subcommand)]
enum NotesCmd {
    /// Append a file (or stdin: `-`) to the bot's notes archive as one dated
    /// entry; then shorten the notes with `axe bot set --notes-file`
    Archive {
        #[arg(long)]
        file: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Add lines to the end of the notebook, whatever another run wrote
    /// meanwhile (no revision to give, never a conflict)
    Append {
        /// The text to add
        #[arg(long, required_unless_present = "file", conflicts_with = "file")]
        text: Option<String>,
        /// Read the text from a file; `-` reads stdin
        #[arg(long)]
        file: Option<PathBuf>,
    },
}

/// The conversation context a bot command targets (store doc
/// harvis/docs/decisions/axe-chat-channel.md §4.2).
#[derive(clap::Args, Clone, Default)]
struct ContextArgs {
    /// A context by key: `background` or `telegram:<chat_id>`
    #[arg(long, conflicts_with_all = ["chat", "tg"])]
    context: Option<String>,
    /// An axe_chat chat's context (`axe_chat:<id>`; with axe_chat)
    #[arg(long, conflicts_with = "tg")]
    chat: Option<String>,
    /// A Telegram chat's context: CHAT_ID, or none for the bot's Telegram
    /// chat (its home context, else the one that ran last)
    #[arg(long, num_args = 0..=1, default_missing_value = "", allow_negative_numbers = true)]
    tg: Option<String>,
}

impl ContextArgs {
    /// The context key the flags name, if any.
    fn key(&self) -> Option<String> {
        if let Some(k) = &self.context {
            return Some(k.clone());
        }
        if let Some(c) = &self.chat {
            return Some(format!("axe_chat:{c}"));
        }
        self.tg.as_ref().map(|t| {
            if t.is_empty() {
                "telegram".to_string()
            } else {
                format!("telegram:{t}")
            }
        })
    }

    /// [`ContextArgs::key`], else the calling run's own context
    /// (`$AXE_BOT_CONTEXT`) when `bot` is the calling bot (`$AXE_BOT`).
    fn key_or_own(&self, bot: &str) -> Option<String> {
        self.key().or_else(|| {
            std::env::var("AXE_BOT").ok().filter(|b| b == bot)?;
            std::env::var("AXE_BOT_CONTEXT")
                .ok()
                .filter(|c| !c.is_empty())
        })
    }
}

#[derive(Subcommand)]
enum BotCmd {
    /// Create a bot by NAME with the defaults (`axe bot add atlas`: your
    /// first bot owns your tasks, routines and services), or from JSON:
    /// name, agent (default claude), identity, conduct, notes, nudge_after
    /// (default 10m), labels (what it works on: its runs get the docs
    /// attached to each). Other local bots may reach (wake, message) it
    /// unless --owner-only
    Add {
        /// The new bot's name (instead of --file)
        #[arg(required_unless_present = "file", conflicts_with = "file")]
        name: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        /// Labels after the file's (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Only the owner reaches the new bot (no `local_bots` binding;
        /// `axe bot access allow` opens it later)
        #[arg(long)]
        owner_only: bool,
        /// The node it lives on (an active enrolled node; `axe node list`). Default: the
        /// only node; required when there are several
        #[arg(long)]
        node: Option<String>,
    },
    /// Every bot with its state (archived bots only with --all)
    List {
        /// Only those with this label; repeat or comma-separate for those
        /// with every one
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Only bots working in this repo
        #[arg(long)]
        repo: Option<String>,
        /// Only bots allowed on this node
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        #[arg(long)]
        json: bool,
        /// Include archived bots
        #[arg(long)]
        all: bool,
    },
    /// Show a bot's state, identity and conduct (--notes: its notebook only)
    Show {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[arg(long)]
        json: bool,
        /// Print only the notebook
        #[arg(long, conflicts_with = "json")]
        notes: bool,
    },
    /// Change identity, conduct, notes, nudge, repos, labels, retro,
    /// rotation or runtime; each change is recorded with --why
    Set {
        #[arg(env = "AXE_BOT")]
        name: String,
        /// Replace the notebook with this file; `-` reads stdin
        #[arg(long)]
        notes_file: Option<PathBuf>,
        /// Switch the bot's runtime (an agent or runtime name, e.g. codex-1;
        /// `axe runtimes list` lists them): its own rule (`bot=<name>`, `axe
        /// rule list`) gets it first on each allowed node, in place of the
        /// first choice. Its session ends and the next run starts fresh
        /// there; notes and wakes stay. Refused while it runs.
        #[arg(long)]
        agent: Option<String>,
        /// The runtime its rule tries next, right after its first choice, on
        /// each allowed node (a fresh session there); `none` drops the
        /// current one from its rule.
        #[arg(long)]
        backup: Option<String>,
        /// Add labels (repeat or comma-separate): its runs get the docs
        /// attached to each, an earlier label first
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Remove labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        unlabel: Vec<String>,

        #[arg(long)]
        identity_file: Option<PathBuf>,
        #[arg(long)]
        conduct_file: Option<PathBuf>,
        /// Long-run nudge threshold (e.g. 10m)
        #[arg(long)]
        nudge_after: Option<String>,
        /// Replace the repo list (repeat or comma-separate): each run gets a
        /// run folder with one worktree per repo
        #[arg(long, value_delimiter = ',', conflicts_with = "no_repos")]
        repo: Vec<String>,
        /// Clear the repo list: runs get a run folder with no repos
        #[arg(long)]
        no_repos: bool,
        /// Turn the bot's retro card on or off (the owner's attention budget)
        #[arg(long, value_parser = PossibleValuesParser::new(["on", "off"]))]
        retro: Option<String>,
        /// Retro interval in whole days (1d-28d, e.g. 7d or 14d); the card
        /// holds the asks of the last interval
        #[arg(long)]
        retro_every: Option<String>,
        /// First retro slot, a UTC weekday and time (e.g. "mon 01:00"); slots
        /// repeat every --retro-every from it
        #[arg(long)]
        retro_at: Option<String>,
        /// Most asks on the retro card (1-1000)
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..=crate::ask::RETRO_ITEMS as i64))]
        retro_size: Option<u32>,
        /// Where the bot sends retro cards (default telegram)
        #[arg(long, value_parser = PossibleValuesParser::new(["desktop", "telegram", "both"]))]
        retro_delivery: Option<String>,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
        /// Context size at which a cleanly exited run retires the session
        /// (e.g. 150k; `default` for 120k)
        #[arg(long)]
        shrink_at: Option<String>,
        /// With --notes-file: the notes revision you read (`axe bot show`);
        /// refused if another run wrote the notes since
        #[arg(long, requires = "notes_file")]
        notes_rev: Option<i64>,
        /// How many of its contexts may run at once (1-16; default 3)
        #[arg(long)]
        max_concurrent_runs: Option<i64>,
        /// The context a background run messages the owner in
        /// (`telegram:<chat_id>`; `none` clears it)
        #[arg(long)]
        home_context: Option<String>,
        /// Move it to a node (an active node id or `node:<id>`; its primary and backup
        /// must be runtimes that node has; its rule's tuples move along;
        /// the owner's alone). Its sessions reset, its tunnels close, its
        /// services follow, and a wake tells it it moved. Refused while it
        /// runs unless --stop
        #[arg(long)]
        node: Option<String>,
        /// With --node: stop its live runs to move it
        #[arg(long)]
        stop: bool,
        /// With --node: the node it leaves is not connected, and you know
        /// that it no longer runs the bot's services. Without it such a move
        /// is refused: a service could run twice
        #[arg(long, requires = "node")]
        old_node_stopped: bool,
        /// Allow it on another node too (repeatable, in order, after the
        /// ones it has; after --node when both are given: `--node A
        /// --allow-node B` is A then B). Its work runs only on its allowed
        /// nodes: a bare `--use` entry expands over them in this order. The
        /// owner's alone
        #[arg(long = "allow-node", value_name = "ID")]
        allow_node: Vec<String>,
        /// No longer allow it on a node (repeatable; one must stay). Runs
        /// there must stop first (--stop)
        #[arg(long = "disallow-node", value_name = "ID")]
        disallow_node: Vec<String>,
        #[arg(long)]
        why: String,
    },
    /// Rename a bot (refused while it runs). Its id, session, notes, wakes,
    /// schedules, subscriptions, cards and Telegram bot stay; the tasks,
    /// goals, routines, services and tunnels it owns, its rules and attached
    /// docs move to the new name. The old name stays reserved and keys the bot's folders.
    Rename {
        name: String,
        new_name: String,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// Schedule a wake; `rm` cancels a queued one, `set` changes it. Ids
    /// are in `axe bot inbox`
    #[command(args_conflicts_with_subcommands = true, subcommand_negates_reqs = true)]
    Wake {
        #[command(subcommand)]
        command: Option<WakeCmd>,
        #[arg(env = "AXE_BOT", required = true)]
        name: Option<String>,
        /// After a duration (e.g. 90m, 2h, 1d)
        #[arg(long = "in", conflicts_with_all = ["at", "now"], required_unless_present_any = ["at", "now"])]
        in_: Option<String>,
        /// At a time (RFC3339, e.g. 2026-11-07T20:00Z)
        #[arg(long, conflicts_with = "now")]
        at: Option<String>,
        #[arg(long)]
        now: bool,
        #[arg(long, required = true)]
        note: Option<String>,
        /// Retry key: the same key returns the same wake
        #[arg(long)]
        key: Option<String>,
        /// Label the wake `[goal NAME]`
        #[arg(long)]
        goal: Option<String>,
        /// The harness, model and effort of the run that takes it, as `axe
        /// task add --use`; its entries go first for that run
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", help = use_help())]
        uses: Vec<String>,
        /// The node the run that takes it runs on: one of the bot's allowed
        /// nodes (default: its first usable tuple, `axe rule explain --bot`)
        #[arg(long, value_name = "ID")]
        node: Option<String>,
        /// The context it runs in (default: inside a run of this bot, the
        /// run's own context, `$AXE_BOT_CONTEXT`; else background)
        #[command(flatten)]
        ctx: ContextArgs,
    },
    /// Undelivered wakes; --take delivers the due ones to the live run.
    /// --hook prints hook JSON (Claude Code, Codex or Antigravity, --format;
    /// text: the message alone, for the OpenCode plugin and Pi extension)
    /// and never fails the hook: pre-tool denies the call with a pending owner
    /// message, post-tool adds new wakes before the next model call, stop
    /// keeps the run going with them
    Inbox {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[arg(long)]
        take: bool,
        #[arg(long, value_parser = PossibleValuesParser::new(crate::bot::HOOKS))]
        hook: Option<String>,
        /// The runtime reading the hook output (`text`: the message alone,
        /// for the in-process adapters: OpenCode plugin, Pi extension)
        #[arg(long, requires = "hook", default_value = "claude",
              value_parser = PossibleValuesParser::new(["claude", "codex", "agy", "text"]))]
        format: String,
        #[arg(long, env = "AXE_BOT_RUN")]
        run: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// The bot's event history, oldest first
    Log {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[arg(long, default_value_t = 50)]
        limit: i64,
        #[arg(long)]
        full: bool,
        #[arg(long)]
        json: bool,
    },
    /// Stop new wakes and kill the live run
    Pause {
        #[arg(env = "AXE_BOT")]
        name: String,
    },
    /// Resume a paused bot (also clears its failure count)
    Resume {
        #[arg(env = "AXE_BOT")]
        name: String,
    },
    /// Kill the live runs without pausing (one context's with --context,
    /// --chat or --tg); queued wakes are kept
    Stop {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[command(flatten)]
        ctx: ContextArgs,
        /// Every context (the default)
        #[arg(long, conflicts_with_all = ["context", "chat", "tg"])]
        all: bool,
    },
    /// Forget the sessions (one context's with --context, --chat or --tg):
    /// the next run there starts fresh
    Reset {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[command(flatten)]
        ctx: ContextArgs,
        /// Every context (the default)
        #[arg(long, conflicts_with_all = ["context", "chat", "tg"])]
        all: bool,
    },
    /// The bot's conversation contexts: each Telegram chat and background,
    /// with its session, live run and queued wakes
    Contexts {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Retire a bot, keeping all its data: kill its live run, cancel its
    /// queued wakes, pause it and its schedules, stop its Telegram channel,
    /// and hide it from lists (`bot list --all` shows it). Refused while it
    /// owns open work (open tasks and goals, routines, services, open
    /// tunnels): the error lists it; --transfer-to gives it all to another
    /// bot first
    Archive {
        name: String,
        /// Give the bot's open work to this active bot (bot:<name>) in the
        /// same step, then archive
        #[arg(long, value_name = "bot:<name>")]
        transfer_to: Option<String>,
    },
    /// Undo `bot archive`: turn back on what archiving turned off
    Unarchive { name: String },
    /// Create or change a label subscription (defaults on creation: wake on
    /// escalated, new and done ride along, batch 5m), or a service or routine
    /// one (`--service`, `--routine`; default: wake on failures, batch 1m)
    Subscribe {
        #[arg(env = "AXE_BOT")]
        name: String,
        /// Label to follow: tasks, routines and services carrying it
        /// (default: the bot's first label)
        #[arg(long, conflicts_with_all = ["all", "service", "all_services", "routine", "all_routines"])]
        label: Option<String>,
        /// Follow everything: every task, and every routine and service for
        /// the routine and service events in --wake
        #[arg(long, conflicts_with_all = ["service", "all_services", "routine", "all_routines"])]
        all: bool,
        /// A service's events instead: its NAME (BOT/NAME also names a bot's own).
        /// Events: started, stopped, failed, crash_loop, run_finished
        /// (default failed,crash_loop)
        #[arg(long, conflicts_with_all = ["all_services", "routine", "all_routines"])]
        service: Option<String>,
        /// Every service's events
        #[arg(long, conflicts_with_all = ["routine", "all_routines"])]
        all_services: bool,
        /// A routine's events instead (its id). Events: fired, failed (a task
        /// it created was escalated; the default)
        #[arg(long, conflicts_with = "all_routines")]
        routine: Option<String>,
        /// Every routine's events
        #[arg(long)]
        all_routines: bool,
        /// Events that wake the bot, comma separated: new, pending, blocked,
        /// escalated, done (or the service and routine events above, which a
        /// label or --all subscription also takes). "" for none
        #[arg(long)]
        wake: Option<String>,
        /// Events that only ride along on the next `background` run; same names. "" for
        /// none. Task events only
        #[arg(long)]
        ride: Option<String>,
        /// Events on tasks this bot owns (`--owner bot:NAME`) with the label
        /// that wake it within 1m; task event names. "" for none
        #[arg(long)]
        owned_wake: Option<String>,
        /// Batch period for wake events (1m to 24h), e.g. 5m
        #[arg(long)]
        batch: Option<String>,
        /// The context its wakes run in (default background)
        #[command(flatten)]
        ctx: ContextArgs,
        #[arg(long)]
        why: String,
    },
    /// Remove a label, service or routine subscription
    Unsubscribe {
        #[arg(env = "AXE_BOT")]
        name: String,
        /// Label to stop following (default: the bot's first label)
        #[arg(long, conflicts_with_all = ["all", "service", "all_services", "routine", "all_routines"])]
        label: Option<String>,
        /// Remove the subscription to everything (--all)
        #[arg(long, conflicts_with_all = ["service", "all_services", "routine", "all_routines"])]
        all: bool,
        /// Remove a service subscription: NAME (or BOT/NAME)
        #[arg(long, conflicts_with_all = ["all_services", "routine", "all_routines"])]
        service: Option<String>,
        /// Remove the all-services subscription
        #[arg(long, conflicts_with_all = ["routine", "all_routines"])]
        all_services: bool,
        /// Remove a routine subscription (its id)
        #[arg(long, conflicts_with = "all_routines")]
        routine: Option<String>,
        /// Remove the all-routines subscription
        #[arg(long)]
        all_routines: bool,
        #[arg(long)]
        why: String,
    },
    /// Follow one task: wake within its batch (default 1m) when it enters a
    /// wake state (default done, escalated, blocked). Dropped when it is done
    Watch {
        task: i64,
        #[arg(long, env = "AXE_BOT")]
        bot: String,
        /// Events that wake the bot, comma separated (same names as subscribe)
        #[arg(long)]
        wake: Option<String>,
        /// Batch period (1m to 24h), e.g. 1m
        #[arg(long)]
        batch: Option<String>,
        /// The context its wakes run in (default: inside a run of this bot,
        /// the run's own context, so the news returns to the chat that asked)
        #[command(flatten)]
        ctx: ContextArgs,
        #[arg(long)]
        why: String,
    },
    /// Stop following one task
    Unwatch {
        task: i64,
        #[arg(long, env = "AXE_BOT")]
        bot: String,
        #[arg(long)]
        why: String,
    },
    /// List a bot's task-event, service and routine subscriptions and watched
    /// tasks
    Subscriptions {
        #[arg(env = "AXE_BOT")]
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Named cron schedules, each firing a wake with an objective
    Schedule {
        /// Bot name (default $AXE_BOT)
        #[arg(long, env = "AXE_BOT", global = true)]
        bot: Option<String>,
        #[command(subcommand)]
        command: ScheduleCmd,
    },
    /// The bot's board: what the owner should see, the lines the bot keeps
    /// plus its goals, rendered as written (one pin per chat on Telegram,
    /// and the Board tab on the web)
    Board {
        /// Bot name (default $AXE_BOT)
        #[arg(long, env = "AXE_BOT", global = true)]
        bot: Option<String>,
        #[command(subcommand)]
        command: BoardCmd,
    },
    /// The notes archive: done history moved out of the notebook, a store
    /// doc (`bots/<name>/notes-archive.md`) searchable with `axe doc` and
    /// never in a prompt
    Notes {
        /// Bot name (default $AXE_BOT)
        #[arg(long, env = "AXE_BOT", global = true)]
        bot: Option<String>,
        #[command(subcommand)]
        command: NotesCmd,
    },
    /// Who may reach a bot: local bots by default (`bot add`), only the
    /// owner after `deny <bot> local_bots` (IAM bot.reach bindings, `axe iam`)
    Access {
        #[command(subcommand)]
        command: AccessCmd,
    },
    /// Connect a bot to a chat channel and manage it (stored on the server,
    /// no config edit or restart)
    Channel {
        #[command(subcommand)]
        command: ChannelCmd,
    },
}

#[derive(Subcommand)]
enum ChannelCmd {
    /// Telegram: connect a BotFather token, pair the owner, status, options
    Telegram {
        #[command(subcommand)]
        command: TelegramChannelCmd,
    },
}

#[derive(Subcommand)]
enum TelegramChannelCmd {
    /// Connect a BotFather token to a bot, then pair: open the printed link
    /// and tap Start. The token is read from --token-file or stdin, never
    /// from the command line
    Connect {
        bot: String,
        /// File holding the token; `-` or omitted reads stdin
        #[arg(long)]
        token_file: Option<PathBuf>,
        /// Skip pairing: the owner's numeric Telegram user id (scripted
        /// installs); the owner's private chat is allowlisted
        #[arg(long)]
        owner: Option<i64>,
        /// With --owner: allowlist these chats instead (repeat)
        #[arg(long = "chat", requires = "owner", allow_negative_numbers = true)]
        chats: Vec<i64>,
        /// Make this the ops bot (sends runtime cards and alerts)
        #[arg(long)]
        ops: bool,
        /// The thinking status line also shows the run's current activity
        #[arg(long, value_parser = PossibleValuesParser::new(["on", "off"]))]
        thinking_activity: Option<String>,
        /// Delete a webhook set on the token and poll here instead
        #[arg(long)]
        take_over: bool,
    },
    /// A new owner pairing link (new phone, lost chat)
    Pair { bot: String },
    /// Each Telegram channel: state, handle, chats, ops, options, errors
    Status {
        /// One bot (default: all)
        bot: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Change options, the ops bot, or enable/disable the channel
    Set {
        bot: String,
        /// Make this the ops bot
        #[arg(long)]
        ops: bool,
        #[arg(long, value_parser = PossibleValuesParser::new(["on", "off"]))]
        thinking_activity: Option<String>,
        /// Stop the poller; the channel and its chats are kept
        #[arg(long, conflicts_with = "enable")]
        disable: bool,
        /// Start it again (also retries a channel in error)
        #[arg(long)]
        enable: bool,
    },
    /// Replace the token (same Telegram bot unless --new-bot); read from
    /// --token-file or stdin
    Rotate {
        bot: String,
        #[arg(long)]
        token_file: Option<PathBuf>,
        /// The token is for a different Telegram bot: the owner pairs again
        #[arg(long)]
        new_bot: bool,
        #[arg(long)]
        take_over: bool,
    },
    /// Disconnect: stop the poller, delete the channel and its token; the
    /// message history stays
    Rm { bot: String },
}

#[derive(Subcommand)]
enum AdmissionCmd {
    /// Whether the node admits new sessions, and why not (pressure or a hold)
    Show {
        #[arg(long)]
        json: bool,
    },
    /// Admit no new task sessions for a short window (default and most 30
    /// min; --long with a --reason for up to 24 h). It stops every owner's
    /// queue: to restart when idle, wait for idle without a hold and hold only
    /// for the final drain. Running sessions continue and bot runs are
    /// unaffected. The server has the node write it: a file on the node host
    /// ($AXE_ADMISSION_HOLD, default ~/.local/state/axe/admission-hold.json).
    /// When it lapses, the holder (the task in $AXE_TASK, or the bot) is
    /// told. Replaces any current hold
    Hold {
        /// How long the hold lasts (e.g. 10m, 1h; default 30m)
        #[arg(long = "for", conflicts_with = "until")]
        for_: Option<String>,
        /// When the hold ends by itself (RFC3339, e.g. 2026-11-10T23:00Z, or +<n>[smhd])
        #[arg(long)]
        until: Option<String>,
        #[arg(long)]
        reason: Option<String>,
        /// Allow a hold longer than 30 min (up to 24 h); needs --reason
        #[arg(long)]
        long: bool,
    },
    /// End the hold now
    Release,
}

/// `axe runtimes add`'s harness help, from the harness rows.
fn harness_help() -> String {
    let names: Vec<&str> = crate::harness::HARNESSES.iter().map(|h| h.name).collect();
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} or {last}", rest.join(", ")),
        _ => names.concat(),
    }
}

/// `axe runtimes login --provider`'s help, from the provider rows.
fn provider_help() -> String {
    format!(
        "With --method api_key: the key is for this provider ({}) instead of the harness's own",
        crate::provider::ids()
    )
}

/// `axe rule add --use`'s help, from the harness rows.
/// A `--use` list for a request body, checked as the server checks it:
/// `None` when neither `--use` nor `--no-use` is given, `[]` to clear.
fn use_arg(uses: &[String], clear: bool) -> Result<Option<Vec<String>>> {
    if clear {
        return Ok(Some(Vec::new()));
    }
    if uses.is_empty() {
        return Ok(None);
    }
    let parsed = crate::rule::parse_uses(uses)?;
    Ok(Some(parsed.iter().map(ToString::to_string).collect()))
}

fn use_help() -> String {
    format!(
        "Repeat to try entries in order. Harnesses: {}. An empty part is \
         the harness's default. A MODEL of PROVIDER/MODEL \
         (`claude-code:deepseek/deepseek-flash`) runs only on a runtime with a working login \
         for that provider",
        crate::harness::names()
    )
}

/// Waits for the node to finish installing or upgrading the CLIs of
/// `harnesses` (started at node time `since`), printing each outcome as it
/// lands; false when one failed.
fn wait_clis(client: &Client, harnesses: &[String], since: i64) -> Result<bool> {
    let started = std::time::Instant::now();
    let mut left: Vec<&String> = harnesses.iter().collect();
    let mut ok = true;
    while !left.is_empty() {
        if started.elapsed() > std::time::Duration::from_secs(1800) {
            anyhow::bail!(
                "the node has not finished {} after 30 minutes; see `axe runtimes list`",
                left.iter()
                    .map(|h| h.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        std::thread::sleep(std::time::Duration::from_secs(3));
        let v: Value = client.get("/api/runtimes", &[])?;
        left.retain(|h| {
            let c = &v["clis"][h.as_str()];
            let last = &c["last"];
            let done =
                c["state"] != "installing" && last["at"].as_i64().is_some_and(|a| a >= since);
            if done {
                println!("{}", crate::harness_cli::outcome_line(h, last));
                ok &= last["error"].is_null();
            }
            !done
        });
    }
    Ok(ok)
}

#[derive(Subcommand)]
enum RuntimesCmd {
    /// Set the runtime's display name on this node without changing its id
    Name {
        runtime: String,
        #[arg(required_unless_present = "clear", conflicts_with = "clear")]
        display_name: Option<String>,
        /// Return to the name derived from the id
        #[arg(long)]
        clear: bool,
    },
    /// Every runtime with its state, limit, last failure and quota
    List {
        #[arg(long)]
        json: bool,
    },
    /// Add a runtime of a harness on the node (its own login, next free
    /// name). It takes no run before its first login passes; log it in with
    /// `axe runtimes login`. With no login passed, it is removed when its
    /// login form expires (20 minutes after the add if none was started)
    Add {
        #[arg(help = harness_help())]
        harness: String,
        /// A bot with no runtime yet gets this one as its primary
        #[arg(long)]
        bot: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Log a runtime in: the owner gets a sealed form (token, API key) or
    /// the device login's link (and one form for its code) from --bot on
    /// Telegram; a new form replaces one an earlier attempt left open
    Login {
        runtime: String,
        /// A login method of its harness (device, token, api_key)
        #[arg(long)]
        method: String,
        #[arg(long, help = provider_help())]
        provider: Option<String>,
        /// The bot that sends the owner the form or code
        #[arg(long)]
        bot: String,
    },
    /// Remove a runtime from the node (refused while it has live runs); its
    /// stored credentials are deleted
    Rm { runtime: String },
    /// Install the pinned CLI of a runtime (or a harness) on the node, as
    /// /runtimes Install does; waits for it and prints the version
    Install {
        /// A runtime, or a harness
        target: String,
    },
    /// Clear a limited or degraded runtime back to ok now, whatever its end
    /// time, and wake the tasks held for a healthy runtime so they are
    /// claimed at once. Does not run the login probe; a runtime that needs
    /// a login is refused
    Retry { runtime: String },
    /// Upgrade a runtime's CLI (every runtime's, with none) to the latest
    /// release in axe's pinned line, printing old -> new; the node never
    /// upgrades on its own
    Upgrade { runtime: Option<String> },
}

#[derive(Subcommand)]
enum WakeCmd {
    /// Cancel a queued wake: the bot's own, or any as the owner or a human.
    /// A delivered wake or an owner message cannot be cancelled
    Rm { id: i64 },
    /// Change a queued wake made by `axe bot wake`: its note, due time or
    /// use list
    Set {
        id: i64,
        #[arg(long)]
        note: Option<String>,
        /// Due after a duration from now (e.g. 90m, 2h, 1d)
        #[arg(long = "in", conflicts_with = "at")]
        in_: Option<String>,
        /// Due at a time (RFC3339, e.g. 2026-11-07T20:00Z)
        #[arg(long)]
        at: Option<String>,
        /// Replace its use list (as `axe bot wake --use`)
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", conflicts_with = "no_use", help = use_help())]
        uses: Vec<String>,
        /// Clear its use list
        #[arg(long)]
        no_use: bool,
    },
}

#[derive(Subcommand)]
enum ScheduleCmd {
    /// Add a schedule (five-field numeric cron, at least 15 minutes apart)
    Add {
        name: String,
        #[arg(long)]
        cron: String,
        /// IANA time zone the cron is read in
        #[arg(long, default_value = "UTC")]
        timezone: String,
        /// What each firing asks the bot to do
        #[arg(long)]
        objective: String,
        /// Label each firing `[goal NAME]`
        #[arg(long)]
        goal: Option<String>,
        /// The harness, model and effort of each firing's run, as `axe bot
        /// wake --use`
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", help = use_help())]
        uses: Vec<String>,
        /// The context each firing runs in (default background)
        #[command(flatten)]
        ctx: ContextArgs,
        #[arg(long)]
        why: String,
    },
    /// Change a schedule's goal ("none" clears it) or use list
    Set {
        name: String,
        #[arg(long, required_unless_present_any = ["uses", "no_use"])]
        goal: Option<String>,
        /// Replace the use list of its later firings (as `schedule add --use`)
        #[arg(long = "use", value_name = "HARNESS[:MODEL[:EFFORT]]", conflicts_with = "no_use", help = use_help())]
        uses: Vec<String>,
        /// Clear its use list
        #[arg(long)]
        no_use: bool,
        #[arg(long)]
        why: String,
    },
    /// List the bot's schedules with their next fire time
    List {
        #[arg(long)]
        json: bool,
    },
    /// Stop firing; nothing accumulates while paused
    Pause {
        name: String,
        #[arg(long)]
        why: String,
    },
    /// Fire again from the next occurrence
    Resume {
        name: String,
        #[arg(long)]
        why: String,
    },
    /// Delete a schedule and its queued wake
    Rm {
        name: String,
        #[arg(long)]
        why: String,
    },
}

/// Ratings `axe ask rec` takes: the ids and the retro button labels.
const REC_VALUES: [&str; 5] = [
    "needed",
    "decide",
    "drop",
    "could_decide",
    "should_not_exist",
];

/// The target of an `axe subscription set` or `rm`: one of them.
#[derive(clap::Args, Debug)]
#[group(required = true, multiple = false)]
struct SubTarget {
    /// A label: tasks, routines and services carrying it
    #[arg(long)]
    label: Option<String>,
    /// Everything (every task; routine and service events it names)
    #[arg(long)]
    all: bool,
    /// One task (a watch, dropped when it is done)
    #[arg(long)]
    task: Option<i64>,
    /// A service's events: its NAME
    #[arg(long)]
    service: Option<String>,
    /// Every service's events
    #[arg(long)]
    all_services: bool,
    /// A routine's events: its id
    #[arg(long)]
    routine: Option<String>,
    /// Every routine's events
    #[arg(long)]
    all_routines: bool,
    /// The owner's: one chat's messages (its id)
    #[arg(long)]
    chat: Option<String>,
    /// The owner's: every chat's messages
    #[arg(long)]
    all_chats: bool,
    /// The owner's: one bot's chat messages (its NAME)
    #[arg(long)]
    bot: Option<String>,
}

impl SubTarget {
    fn body(&self) -> Value {
        json!({
            "label": self.label,
            "all": self.all,
            "task": self.task,
            "service": all_or(&self.service, self.all_services),
            "routine": all_or(&self.routine, self.all_routines),
            "chat": all_or(&self.chat, self.all_chats),
            "bot": self.bot,
        })
    }
}

#[derive(Subcommand)]
enum SubscriptionCmd {
    /// List a principal's subscriptions
    List {
        /// owner or bot:<name> (default: your own)
        #[arg(long)]
        principal: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Create or change one subscription. The owner's notify on --events
    /// (task: new, pending, blocked, escalated, done; service: started,
    /// stopped, failed, crash_loop, run_finished; routine: fired, failed;
    /// chat and bot: message, mention, observed; "" mutes the target).
    /// Defaults on creation: escalated (label, all), done,escalated,blocked
    /// (task), failures (service, routine), message (chat, bot). A bot's
    /// take the same events as `axe bot subscribe --wake` and need --why
    Set {
        #[arg(long)]
        principal: Option<String>,
        #[command(flatten)]
        target: SubTarget,
        /// Events, comma separated ("" for none)
        #[arg(long)]
        events: Option<String>,
        #[arg(long)]
        why: Option<String>,
    },
    /// Remove one subscription
    Rm {
        #[arg(long)]
        principal: Option<String>,
        #[command(flatten)]
        target: SubTarget,
        #[arg(long)]
        why: Option<String>,
    },
}

fn run_subscription(c: &Client, command: &SubscriptionCmd) -> Result<()> {
    use crate::subscription::Subscription;
    match command {
        SubscriptionCmd::List { principal, json } => {
            let mut q: Vec<(&str, &str)> = Vec::new();
            if let Some(p) = principal {
                q.push(("principal", p));
            }
            let v: Value = c.get(&axe_service::ops::subscription::LIST.url(&[]), &q)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let subs: Vec<Subscription> =
                serde_json::from_value(v["subscriptions"].clone()).unwrap_or_default();
            if subs.is_empty() {
                println!("no subscriptions");
            }
            for s in &subs {
                println!("{}", format_subscription(s));
            }
        }
        SubscriptionCmd::Set {
            principal,
            target,
            events,
            why,
        } => {
            let mut body = target.body();
            body["principal"] = json!(principal);
            body["wake"] = json!(event_list(events));
            body["why"] = json!(why);
            let s: Subscription = c.send(
                axe_service::ops::subscription::ADD.method(),
                &axe_service::ops::subscription::ADD.url(&[]),
                body,
            )?;
            println!("{}", format_subscription(&s));
        }
        SubscriptionCmd::Rm {
            principal,
            target,
            why,
        } => {
            let mut body = target.body();
            body["principal"] = json!(principal);
            body["why"] = json!(why);
            let _: Value = c.send(
                axe_service::ops::subscription::RM.method(),
                &axe_service::ops::subscription::RM.url(&[]),
                body,
            )?;
            println!("unsubscribed");
        }
    }
    Ok(())
}

#[derive(Subcommand)]
enum AskCmd {
    /// List asks made in a window, oldest first
    List {
        /// RFC3339 or an age such as 7d, 12h
        #[arg(long, default_value = "7d")]
        since: String,
        /// RFC3339 or an age; default now
        #[arg(long)]
        until: Option<String>,
        /// Only asks about this label: a task carrying it, a card from a bot
        /// carrying it
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        bot: Option<String>,
        /// Only asks of this kind (approval, decision, choice, confirm,
        /// digest, access, stuck, other)
        #[arg(long)]
        kind: Option<String>,
        /// Only asks nobody rated yet
        #[arg(long)]
        unrated: bool,
        /// Count the asks per kind (or per bot) and rating instead
        #[arg(long, value_parser = PossibleValuesParser::new(["kind", "bot"]))]
        by: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Rate an ask: t<task>.<episode> (or a task id: its latest episode) or m<message>
    Rate {
        ask: String,
        #[arg(value_parser = PossibleValuesParser::new(crate::ask::RATINGS))]
        rating: String,
    },
    /// Recommend a rating for an ask you raised (a bot, $AXE_BOT): shown
    /// on the weekly retro card, marked (rec), for the owner to accept or
    /// override. Never a rating itself. --file takes many at once
    Rec {
        /// t<task>.<episode> (or a task id: its latest episode) or m<message>
        #[arg(required_unless_present = "file", conflicts_with = "file")]
        ask: Option<String>,
        /// needed, decide (could_decide) or drop (should_not_exist)
        #[arg(required_unless_present = "file", value_parser = PossibleValuesParser::new(REC_VALUES))]
        rating: Option<String>,
        /// Why, in a few words (at most 120 characters)
        #[arg(long, conflicts_with = "file")]
        why: Option<String>,
        /// A JSON array of {"ask", "rating", "why"} ('-' reads stdin),
        /// recorded all or none
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Accept the current recommendation of each ask named that nobody
    /// rated yet, as the owner's rating (the retro card's accept button);
    /// asks without a recommendation stay unrated
    Accept {
        /// t<task>.<episode> (or a task id: its latest episode) or m<message>
        #[arg(required = true)]
        asks: Vec<String>,
    },
    /// Asks, rated and wasted-ask share per bot, per kind and overall, per
    /// week, and how often recommendations were accepted, agreed with or
    /// overridden (JSON)
    Stats {
        #[arg(long, default_value = "28d")]
        since: String,
        /// RFC3339 or an age; default now
        #[arg(long)]
        until: Option<String>,
        /// Only asks about this label
        #[arg(long)]
        label: Option<String>,
        /// Only the overall series and this breakdown
        #[arg(long, value_parser = PossibleValuesParser::new(["kind", "bot"]))]
        by: Option<String>,
    },
    /// A bot's retro card: the unrated asks it raised in its retro interval
    /// (`axe bot show`), two lines (id and topic, then the question) and one
    /// row of rating buttons each, paged. It holds the bot's retro size of
    /// most useful asks (--limit): one per task or card, those the owner had
    /// to act on first, then the newest; the rest stay unrated. Sends it from
    /// the bot (default $AXE_BOT); --dry prints its first page instead (every
    /// unrated ask of the last 7 days without a bot)
    Retro {
        #[arg(long)]
        bot: Option<String>,
        #[arg(long)]
        dry: bool,
        /// Most asks on the card (1-1000; default the bot's retro size)
        #[arg(long, value_parser = clap::value_parser!(u64).range(1..=crate::ask::RETRO_ITEMS as u64))]
        limit: Option<u64>,
    },
}

#[derive(Subcommand)]
enum GoalCmd {
    /// Propose a goal from JSON: name, intent, deadline,
    /// budget_cost_week, budget_attention_week, bots, labels, owner. The
    /// proposing bot ($AXE_BOT) is attached and owns it (a bot proposes
    /// only its own goals); from anywhere else --owner (or the file's
    /// owner) bot:<name> is required
    Add {
        #[arg(long)]
        file: PathBuf,
        /// The owning bot, bot:<name> (over the file's owner)
        #[arg(long)]
        owner: Option<String>,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
        /// Labels after the file's (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
    },
    /// List goals
    List {
        /// Only goals this bot is attached to
        #[arg(long)]
        bot: Option<String>,
        /// Only those with this label; repeat or comma-separate for those
        /// with every one
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        #[arg(long, value_parser = PossibleValuesParser::new(crate::goal::STATES))]
        state: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show a goal: intent, budget, bots, linked tasks, latest trajectory
    Show {
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// A goal's events (audit and trajectory), oldest first
    Log {
        name: String,
        #[arg(long, default_value_t = 50)]
        limit: i64,
        #[arg(long)]
        full: bool,
        #[arg(long)]
        json: bool,
    },
    /// Change intent, deadline, budget or labels (an owner decision);
    /// "none" clears a value
    Set {
        name: String,
        /// Add labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        label: Vec<String>,
        /// Remove labels (repeat or comma-separate)
        #[arg(long, value_delimiter = ',')]
        unlabel: Vec<String>,
        #[arg(long)]
        intent_file: Option<PathBuf>,
        /// YYYY-MM-DD, RFC3339 or +<n>[smhd]
        #[arg(long)]
        deadline: Option<String>,
        /// Weekly cost budget (USD)
        #[arg(long)]
        budget_cost_week: Option<String>,
        /// Weekly owner-attention budget (interventions)
        #[arg(long)]
        budget_attention_week: Option<String>,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// proposed -> active (an owner decision)
    Activate {
        name: String,
        #[arg(long)]
        why: String,
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// active -> paused
    Pause {
        name: String,
        #[arg(long)]
        why: String,
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// paused -> active
    Resume {
        name: String,
        #[arg(long)]
        why: String,
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// active or paused -> done
    Done {
        name: String,
        #[arg(long)]
        why: String,
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// proposed, active or paused -> dropped
    Rm {
        name: String,
        #[arg(long)]
        why: String,
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// Rename a goal (an owner decision); its id, history and links stay
    Rename {
        name: String,
        new_name: String,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// Attach a bot to the goal (a bot attaches only itself)
    Join {
        name: String,
        #[arg(long)]
        bot: String,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// Detach a bot (a bot detaches only itself); its events stay
    Leave {
        name: String,
        #[arg(long)]
        bot: String,
        #[arg(long)]
        why: String,
        /// Owner decision this rests on (e.g. "msg #873"); recorded as given, not checked
        #[arg(long)]
        owner_ref: Option<String>,
    },
    /// Append a trajectory event
    Record {
        name: String,
        #[arg(long, value_parser = PossibleValuesParser::new(crate::goal::TRAJECTORY_KINDS))]
        kind: String,
        /// Task the event is about
        #[arg(long)]
        task: Option<i64>,
        text: String,
    },
}

fn format_goal_line(g: &crate::goal::Goal) -> String {
    let mut s = format!("{}  {}", g.name, g.state);
    if !g.labels.is_empty() {
        s.push_str(&format!("  labels={}", g.labels.join(",")));
    }
    s.push_str(&format!(
        "  bots={}",
        if g.bots.is_empty() {
            "-".into()
        } else {
            g.bots.join(",")
        }
    ));
    if !g.owner.is_empty() {
        s.push_str(&format!("  owner={}", g.owner));
    }
    if let Some(d) = &g.deadline {
        s.push_str(&format!("  deadline={d}"));
    }
    s
}

fn format_goal_event(e: &crate::goal::Event, full: bool) -> String {
    let mut s = format!("{} {} {}", e.at, e.actor, e.kind);
    if let Some(t) = e.task_id {
        s.push_str(&format!(" task=#{t}"));
    }
    if let Some(r) = &e.owner_ref {
        s.push_str(&format!(" owner_ref={r:?}"));
    }
    if !e.body.is_empty() {
        let body = if full {
            e.body.clone()
        } else {
            dispatch::truncate_lines(&e.body, LOG_LINE_MAX)
        };
        s.push_str(&format!(": {body}"));
    }
    continued(&s)
}

fn format_ask(a: &crate::ask::Ask) -> String {
    let mut rating = match (&a.rating, &a.rated_by) {
        (Some(r), Some(by)) if a.accepted => format!("{r} by {by} (accepted rec)"),
        (Some(r), Some(by)) => format!("{r} by {by}"),
        _ => "unrated".into(),
    };
    if let (Some(r), false) = (&a.rec, a.accepted) {
        rating.push_str(&format!(" (rec {r})"));
    }
    continued(&format!(
        "{:<10} {:<10} {:<9} {:<14} {}  {}  {}",
        a.id,
        a.kind,
        a.category,
        a.bot.as_deref().unwrap_or("-"),
        a.at,
        rating,
        a.summary.split_whitespace().collect::<Vec<_>>().join(" ")
    ))
}

/// Asks counted per kind (`category`) or bot and rating, keyed by the group.
fn group_asks(asks: &[crate::ask::Ask], by: &str) -> Value {
    let mut out = serde_json::Map::new();
    for a in asks {
        let key = if by == "kind" {
            a.category.clone()
        } else {
            a.bot.clone().unwrap_or_else(|| "-".into())
        };
        let t = out.entry(key).or_insert_with(|| {
            json!({"asks": 0, "unrated": 0, "needed": 0, "could_decide": 0, "should_not_exist": 0})
        });
        let slot = a.rating.as_deref().unwrap_or("unrated");
        for k in ["asks", slot] {
            t[k] = json!(t[k].as_u64().unwrap_or(0) + 1);
        }
    }
    Value::Object(out)
}

fn run_ask(c: &Client, command: &AskCmd) -> Result<()> {
    use crate::ask::{Ask, Retro};
    match command {
        AskCmd::List {
            since,
            until,
            label,
            bot,
            kind,
            unrated,
            by,
            json,
        } => {
            let mut q = vec![("since", since.as_str())];
            if let Some(u) = until {
                q.push(("until", u));
            }
            if let Some(l) = label {
                q.push(("label", l));
            }
            if let Some(b) = bot {
                q.push(("bot", b));
            }
            if let Some(k) = kind {
                q.push(("kind", k));
            }
            if *unrated {
                q.push(("unrated", "true"));
            }
            let asks: Vec<Ask> = c.get_private("/api/asks", &q)?;
            if let Some(by) = by {
                let groups = group_asks(&asks, by);
                if *json {
                    println!("{}", serde_json::to_string_pretty(&groups)?);
                } else {
                    for (k, t) in groups.as_object().into_iter().flatten() {
                        println!(
                            "{k:<14} {:>4} asks  {:>4} unrated  needed {}  could_decide {}  should_not_exist {}",
                            t["asks"], t["unrated"], t["needed"], t["could_decide"], t["should_not_exist"]
                        );
                    }
                }
            } else if *json {
                println!("{}", serde_json::to_string_pretty(&asks)?);
            } else {
                for a in &asks {
                    println!("{}", format_ask(a));
                }
            }
        }
        AskCmd::Rate { ask, rating } => {
            let a: Ask = c.send(
                "POST",
                &format!("/api/asks/{}/rate", ask.trim_start_matches('#')),
                json!({ "rating": rating }),
            )?;
            println!("{}", format_ask(&a));
        }
        AskCmd::Rec {
            ask,
            rating,
            why,
            file,
        } => {
            let asks: Vec<Ask> = match (file, ask, rating) {
                (Some(f), _, _) => {
                    let raw = if f.as_os_str() == "-" {
                        let mut s = String::new();
                        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
                        s
                    } else {
                        std::fs::read_to_string(f)
                            .with_context(|| format!("read {}", f.display()))?
                    };
                    let recs: Vec<crate::ask::Rec> = serde_json::from_str(&raw).context(
                        "--file: expected a JSON array of {\"ask\", \"rating\", \"why\"}",
                    )?;
                    c.send("POST", "/api/asks/recs", json!({ "recs": recs }))?
                }
                (None, Some(ask), Some(rating)) => {
                    let a: Ask = c.send(
                        "POST",
                        &format!("/api/asks/{}/rec", ask.trim_start_matches('#')),
                        json!({ "rating": rating, "why": why }),
                    )?;
                    vec![a]
                }
                _ => anyhow::bail!("give <ask> <rating>, or --file"),
            };
            for a in &asks {
                println!("{}", format_ask(a));
            }
        }
        AskCmd::Accept { asks } => {
            let v: Value = c.send("POST", "/api/asks/accept", json!({ "asks": asks }))?;
            let n = v["accepted"].as_u64().unwrap_or(0);
            println!("accepted {n} rec{}", if n == 1 { "" } else { "s" });
        }
        AskCmd::Stats {
            since,
            until,
            label,
            by,
        } => {
            let mut q = vec![("since", since.as_str())];
            if let Some(u) = until {
                q.push(("until", u));
            }
            if let Some(l) = label {
                q.push(("label", l));
            }
            let mut v: Value = c.get_private("/api/asks/stats", &q)?;
            if let (Some(by), Some(o)) = (by, v.as_object_mut()) {
                let keep = if by == "kind" { "kinds" } else { "bots" };
                o.retain(|k, _| !matches!(k.as_str(), "kinds" | "bots") || k == keep);
            }
            println!("{}", serde_json::to_string_pretty(&v)?);
        }
        AskCmd::Retro { bot, dry, limit } => {
            let bot = bot
                .clone()
                .or_else(|| std::env::var("AXE_BOT").ok().filter(|b| !b.is_empty()));
            if *dry {
                let limit = limit.map(|n| n.to_string());
                let q: Vec<(&str, &str)> = bot
                    .iter()
                    .map(|b| ("bot", b.as_str()))
                    .chain(limit.iter().map(|n| ("limit", n.as_str())))
                    .collect();
                let r: Retro = c.get_private("/api/asks/retro", &q)?;
                println!("{}", r.text);
                let mut i = 0;
                for n in &r.rows {
                    let row: Vec<_> = r.buttons[i..i + n]
                        .iter()
                        .map(|b| format!("[{}]", b.0))
                        .collect();
                    println!("{}", row.join(" "));
                    i += n;
                }
                return Ok(());
            }
            let name = bot.context("give --bot NAME (or set AXE_BOT)")?;
            let body = match limit {
                Some(n) => json!({ "limit": n }),
                None => json!({}),
            };
            let v: Value = c.send("POST", &format!("/api/bots/{name}/tg/retro"), body)?;
            if v["sent"] == true {
                println!(
                    "sent #{} ({} asks, {} more)",
                    v["id"], v["items"], v["more"]
                );
            } else {
                println!(
                    "not sent: {}",
                    v["text"].as_str().unwrap_or("nothing to rate")
                );
            }
        }
    }
    Ok(())
}

fn run_goal(c: &Client, command: &GoalCmd) -> Result<()> {
    use crate::goal::{Detail, Event, Goal};
    use axe_service::ops::goal as op;
    let action = |name: &str, op: &axe_service::Op, body: Value| -> Result<()> {
        let g: Goal = c.send(op.method(), &op.url(&[name]), body)?;
        println!("{}", format_goal_line(&g));
        Ok(())
    };
    // A state or membership change's body.
    let change = |why: &str, owner_ref: &Option<String>, bot: Option<&String>| -> Result<Value> {
        Ok(serde_json::to_value(op::Change {
            why: why.to_string(),
            owner_ref: owner_ref.clone(),
            bot: bot.cloned(),
        })?)
    };
    match command {
        GoalCmd::Add {
            file,
            owner,
            owner_ref,
            label,
        } => {
            let mut goal: crate::goal::NewGoal = json_file(file)?;
            goal.labels.extend(label.iter().cloned());
            if let Some(o) = owner {
                goal.owner = Some(o.clone());
            }
            let add = op::Add {
                goal,
                owner_ref: owner_ref.clone(),
            };
            let g: Goal = c.send(
                op::ADD.method(),
                &op::ADD.url(&[]),
                serde_json::to_value(add)?,
            )?;
            println!("{}", format_goal_line(&g));
        }
        GoalCmd::List {
            bot,
            label,
            state,
            json,
        } => {
            let mut q: Vec<(&str, &str)> = Vec::new();
            if let Some(b) = bot {
                q.push(("bot", b));
            }
            let labels = label.join(",");
            if !labels.is_empty() {
                q.push(("label", &labels));
            }
            if let Some(s) = state {
                q.push(("state", s));
            }
            let goals: Vec<Goal> = c.get(&op::LIST.url(&[]), &q)?;
            if *json {
                return print_json(&goals);
            }
            for g in &goals {
                let budget = g
                    .budget
                    .as_ref()
                    .map_or(String::new(), |b| format!("  {}", b.compact()));
                println!("{}{budget}", format_goal_line(g));
            }
        }
        GoalCmd::Show { name, json } => {
            let d: Detail = c.get(&op::SHOW.url(&[name]), &[])?;
            if *json {
                return print_json(&d);
            }
            let g = &d.goal;
            println!("{}", format_goal_line(g));
            let opt = |v: Option<String>| v.unwrap_or_else(|| "-".into());
            println!(
                "budget: cost/week {}  attention/week {}",
                opt(g.budget_cost_week.map(|v| v.to_string())),
                opt(g.budget_attention_week.map(|v| v.to_string()))
            );
            if let Some(b) = &g.budget {
                println!(
                    "spent (last {} days): cost ${:.2}  attention {}",
                    b.window.days, b.cost_spent, b.attention_spent
                );
                let mut split = vec![format!("tasks ${:.2}", b.cost_tasks)];
                split.extend(b.cost_bots.iter().map(|(n, c)| format!("bot {n} ${c:.2}")));
                println!("  by: {}", split.join("  "));
                if b.unattributed_runs > 0 || b.unknown_runs > 0 {
                    println!(
                        "  not counted: {} unattributed bot runs (mixed wakes), {} runs with unknown usage",
                        b.unattributed_runs, b.unknown_runs
                    );
                }
                if let Some(why) = b.exhausted() {
                    println!("  over budget: {why}; new linked tasks are refused");
                }
            }
            println!("updated: {}", g.updated_at);
            println!("\n# Intent\n");
            println!(
                "{}",
                if g.intent.trim().is_empty() {
                    "(none)"
                } else {
                    g.intent.trim_end()
                }
            );
            println!("\n# Tasks\n");
            if d.tasks.is_empty() {
                println!("(none)");
            }
            for t in &d.tasks {
                println!("#{} {} {}", t.id, t.state, one_line(&t.title));
            }
            println!("\n# Trajectory (latest {})\n", crate::goal::SHOW_TRAJECTORY);
            if d.trajectory.is_empty() {
                println!("(none)");
            }
            for e in &d.trajectory {
                println!("{}", format_goal_event(e, false));
            }
        }
        GoalCmd::Log {
            name,
            limit,
            full,
            json,
        } => {
            let events: Vec<Event> =
                c.get(&op::LOG.url(&[name]), &[("limit", &limit.to_string())])?;
            if *json {
                return print_json(&events);
            }
            for e in &events {
                println!("{}", format_goal_event(e, *full));
            }
        }
        GoalCmd::Set {
            name,
            label,
            unlabel,
            intent_file,
            deadline,
            budget_cost_week,
            budget_attention_week,
            why,
            owner_ref,
        } => {
            let intent = intent_file.as_ref().map(read_file).transpose()?;
            let set = op::Set {
                edit: crate::goal::Edit {
                    intent,
                    deadline: deadline.clone(),
                    budget_cost_week: budget_cost_week.clone(),
                    budget_attention_week: budget_attention_week.clone(),
                    add_labels: label.clone(),
                    remove_labels: unlabel.clone(),
                },
                why: why.clone(),
                owner_ref: owner_ref.clone(),
            };
            let g: Goal = c.send(
                op::SET.method(),
                &op::SET.url(&[name]),
                serde_json::to_value(set)?,
            )?;
            // A server from before goal labels ignores the fields.
            if label.iter().any(|l| !g.labels.contains(l))
                || unlabel
                    .iter()
                    .any(|l| !label.contains(l) && g.labels.contains(l))
            {
                anyhow::bail!("the server did not apply the label change; it predates goal labels");
            }
            println!("{}", format_goal_line(&g));
        }
        GoalCmd::Activate {
            name,
            why,
            owner_ref,
        } => action(name, &op::ACTIVATE, change(why, owner_ref, None)?)?,
        GoalCmd::Pause {
            name,
            why,
            owner_ref,
        } => action(name, &op::PAUSE, change(why, owner_ref, None)?)?,
        GoalCmd::Resume {
            name,
            why,
            owner_ref,
        } => action(name, &op::RESUME, change(why, owner_ref, None)?)?,
        GoalCmd::Done {
            name,
            why,
            owner_ref,
        } => action(name, &op::DONE, change(why, owner_ref, None)?)?,
        GoalCmd::Rm {
            name,
            why,
            owner_ref,
        } => action(name, &op::RM, change(why, owner_ref, None)?)?,
        GoalCmd::Rename {
            name,
            new_name,
            why,
            owner_ref,
        } => {
            let rename = op::Rename {
                to: new_name.clone(),
                why: why.clone(),
                owner_ref: owner_ref.clone(),
            };
            action(name, &op::RENAME, serde_json::to_value(rename)?)?
        }
        GoalCmd::Join {
            name,
            bot,
            why,
            owner_ref,
        } => action(name, &op::JOIN, change(why, owner_ref, Some(bot))?)?,
        GoalCmd::Leave {
            name,
            bot,
            why,
            owner_ref,
        } => action(name, &op::LEAVE, change(why, owner_ref, Some(bot))?)?,
        GoalCmd::Record {
            name,
            kind,
            task,
            text,
        } => {
            let record = op::Record {
                kind: kind.clone(),
                task_id: *task,
                body: text.clone(),
            };
            let v: Value = c.send(
                op::RECORD.method(),
                &op::RECORD.url(&[name]),
                serde_json::to_value(record)?,
            )?;
            println!("event {}", v["event"]);
        }
    }
    Ok(())
}

#[derive(Subcommand)]
enum ChatCmd {
    /// Send a message: `send [CHAT|BOT] TEXT` (default: the run's chat; a
    /// bot name: your chat with that bot, created on first use)
    Send {
        /// [CHAT|BOT] TEXT; with --text-file or only attachments, just [CHAT|BOT]
        #[arg(num_args = 0..=2)]
        args: Vec<String>,
        /// Message id to reply to
        #[arg(long)]
        reply_to: Option<i64>,
        /// Post in the thread on this message of CHAT (opened on first use)
        #[arg(long, value_name = "MSG", conflicts_with = "new_thread")]
        thread: Option<String>,
        /// Post the message in CHAT, open a new thread on it, and wake bots only in that thread
        #[arg(long, conflicts_with = "thread")]
        new_thread: bool,
        /// Optional title when opening a new thread (requires --thread or --new-thread; never overwrites an existing thread's title)
        #[arg(long, value_name = "TITLE")]
        thread_title: Option<String>,
        /// A typed reference (task:3089, doc:PATH, ...); repeat
        #[arg(long = "ref")]
        refs: Vec<String>,
        /// Attach a file (repeat). Bots and task runs sending only Markdown or .txt files
        /// must add a line of text. Use --text-file to send the contents as the message
        #[arg(long)]
        file: Vec<PathBuf>,
        /// Attach a blob already uploaded (its sha256); repeat
        #[arg(long)]
        blob: Vec<String>,
        /// Read the text from a file (`-`: stdin)
        #[arg(long)]
        text_file: Option<PathBuf>,
        /// Buttons: "Label=data,Other=data2" (data 1-64 bytes)
        #[arg(long)]
        buttons: Option<String>,
        /// The owner asked for detail: send a bot's text to them whatever its
        /// length (else over 700 characters is refused)
        #[arg(long)]
        long: bool,
        #[arg(long)]
        json: bool,
    },
    /// Read a chat, oldest first
    Log {
        chat: Option<String>,
        /// Only messages after this id (the sync cursor)
        #[arg(long)]
        after: Option<i64>,
        /// Only messages before this id
        #[arg(long)]
        before: Option<i64>,
        #[arg(long, default_value_t = 50)]
        limit: i64,
        #[arg(long)]
        json: bool,
    },
    /// Edit one of your messages: `edit [CHAT] ID [TEXT]`
    Edit {
        #[arg(num_args = 1..=3)]
        args: Vec<String>,
        /// Replace the buttons: "Label=data,Other=data2"
        #[arg(long, conflicts_with = "clear_buttons")]
        buttons: Option<String>,
        /// Remove the buttons
        #[arg(long)]
        clear_buttons: bool,
        /// The owner asked for detail (as on `send`)
        #[arg(long)]
        long: bool,
    },
    /// React to a message: `react [CHAT] ID EMOJI` (empty EMOJI removes yours)
    React {
        #[arg(num_args = 2..=3)]
        args: Vec<String>,
    },
    /// Delete one of your messages (its record is kept): `rm [CHAT] ID`
    Rm {
        #[arg(num_args = 1..=2)]
        args: Vec<String>,
    },
    /// Download an attachment: `file [CHAT] MSG` or `MSG/N`
    File {
        #[arg(num_args = 1..=2)]
        args: Vec<String>,
        /// Directory (default $AXE_WORKTREE/.inbox, else ./.inbox)
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// The chats you are in (the owner: all), newest activity first
    List {
        /// Only chats this bot is in
        #[arg(long)]
        bot: Option<String>,
        /// Include archived chats
        #[arg(long)]
        archived: bool,
        #[arg(long)]
        json: bool,
    },
    /// Start a direct chat with one other member (group chats are disabled)
    New {
        /// Members: bot:<name> or a bot name; repeat or comma-separate
        #[arg(long, required = true)]
        with: Vec<String>,
        #[arg(long)]
        title: Option<String>,
        /// Which messages wake bot members: all (the default) or mention
        /// (`@name` or a reply)
        #[arg(long, value_parser = PossibleValuesParser::new(["all", "mention"]))]
        bot_wake: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// A chat's metadata, members, policy and status
    Show {
        chat: String,
        #[arg(long)]
        json: bool,
    },
    /// List a chat's members, or `add` / `rm` one (bot:<name>)
    Members {
        chat: String,
        #[arg(value_parser = PossibleValuesParser::new(["add", "rm"]))]
        action: Option<String>,
        principal: Option<String>,
    },
    /// Change a chat's title or wake policy
    Set {
        chat: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, value_parser = PossibleValuesParser::new(["all", "mention"]))]
        bot_wake: Option<String>,
    },
    /// Archive a chat (history kept); --undo unarchives it
    Archive {
        chat: String,
        #[arg(long)]
        undo: bool,
    },
    /// List threads nobody wrote in (opened, no message); --apply deletes
    /// them (the owner only)
    Prune {
        #[arg(long)]
        apply: bool,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum TgCmd {
    /// Send a message; text over 4096 characters is split at line boundaries
    Send {
        /// Local message id (`#N` in wakes) to reply to
        #[arg(long)]
        reply_to: Option<i64>,
        /// Topic (message_thread_id)
        #[arg(long)]
        thread: Option<i64>,
        /// Target chat; default: the reply's chat, else the latest inbound chat
        #[arg(long, allow_negative_numbers = true)]
        chat: Option<i64>,
        /// Parse as Telegram HTML (at most 4096 characters, not split)
        #[arg(long)]
        html: bool,
        /// Inline buttons: "Label=data,Other=data2" (data 1-64 bytes); `;`
        /// starts a new row ("A=a;B=b" is two rows); a press arrives as a
        /// button wake
        #[arg(long)]
        buttons: Option<String>,
        /// Send without a notification sound
        #[arg(long)]
        silent: bool,
        /// A typed reference (task:3089, doc:PATH, blob:SHA, service:NAME,
        /// tunnel:ID, goal:N, bot:NAME, chat:ID, routine:N, widget:ID), sent as a link line after
        /// the text; repeat
        #[arg(long = "ref")]
        refs: Vec<String>,
        /// Make this card the pinned inbox item of escalated task N (needs
        /// --buttons); it closes when the task leaves escalated
        #[arg(long, requires = "buttons")]
        task: Option<i64>,
        /// Send the file's contents as the message, unchanged. To attach a file, use `axe tg send-file`
        #[arg(long, visible_alias = "text-file", conflicts_with = "text")]
        file: Option<PathBuf>,
        /// The text; `\n` in it is a line break (`\\n` a literal `\n`)
        #[arg(required_unless_present = "file")]
        text: Option<String>,
    },
    /// Upload a file (photos up to 10 MB, other files up to 50 MB)
    SendFile {
        path: PathBuf,
        #[arg(long)]
        caption: Option<String>,
        #[arg(long = "as", default_value = "document", value_parser = PossibleValuesParser::new(["photo", "document", "voice"]))]
        as_: String,
        #[arg(long)]
        reply_to: Option<i64>,
        #[arg(long, allow_negative_numbers = true)]
        chat: Option<i64>,
        #[arg(long)]
        thread: Option<i64>,
    },
    /// Edit one of the bot's text messages: its text, its buttons, or both.
    /// Without --buttons or --clear-buttons a text edit sends no keyboard, and
    /// Telegram drops any existing buttons; pass --buttons to keep them
    #[command(visible_alias = "edit")]
    Set {
        msg: i64,
        /// The new text; `\n` in it is a line break (`\\n` a literal `\n`)
        #[arg(required_unless_present_any = ["buttons", "clear_buttons"])]
        text: Option<String>,
        #[arg(long, requires = "text")]
        html: bool,
        /// Replace the inline buttons: "Label=data,Other=data2", `;` starts a
        /// new row; presses on the new buttons arrive as new button wakes
        #[arg(long, conflicts_with = "clear_buttons")]
        buttons: Option<String>,
        /// Remove the inline buttons
        #[arg(long)]
        clear_buttons: bool,
    },
    /// Pin one of the bot's messages in its chat
    Pin {
        msg: i64,
        /// Pin without notifying (Telegram never notifies in private chats)
        #[arg(long)]
        silent: bool,
    },
    /// Unpin one of the bot's messages
    Unpin { msg: i64 },
    /// React to a message with one emoji
    React { msg: i64, emoji: String },
    /// Show "typing…" for about 5 seconds
    Typing {
        #[arg(long, allow_negative_numbers = true)]
        chat: Option<i64>,
    },
    /// Delete one of the bot's messages (within 48 h); the record is kept
    Rm { msg: i64 },
    /// Download an inbound attachment: MSG or MSG/N (up to 20 MB)
    File {
        target: String,
        /// Directory (default $AXE_WORKTREE/.inbox, else ./.inbox)
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Conversation history, both directions, oldest first
    Log {
        #[arg(long, default_value_t = 50)]
        limit: i64,
        /// Only messages before this local id
        #[arg(long)]
        before: Option<i64>,
        /// Case-insensitive text search
        #[arg(long)]
        search: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum BoardCmd {
    /// Show the board: Decide, Review, Goals, the item sections, Done today,
    /// and where it is shown
    Show {
        #[arg(long)]
        json: bool,
    },
    /// Add a line in your own words (one sentence, up to 200 characters; 50
    /// open at most). A ref is its link: task:N, goal:N, card:N, doc:PATH,
    /// blob:SHA256 or a URL; the server never reads the linked thing
    Add {
        text: Option<String>,
        #[arg(long = "ref")]
        reference: Option<String>,
        /// Items (default), Decide, Review, or a named section (3 at most)
        #[arg(long)]
        section: Option<String>,
        /// Shown as overdue after this: a time, a date or a duration (3d)
        #[arg(long)]
        until: Option<String>,
    },
    /// Change an item; an empty --ref, --section or --until clears it
    Set {
        id: i64,
        #[arg(long)]
        text: Option<String>,
        #[arg(long = "ref")]
        reference: Option<String>,
        #[arg(long)]
        section: Option<String>,
        #[arg(long)]
        until: Option<String>,
        /// Position in its section (lower first)
        #[arg(long)]
        pos: Option<i64>,
    },
    /// Move an item within its section (lower first)
    Move { id: i64, pos: i64 },
    /// Tick an item
    Done {
        id: i64,
        #[arg(long, default_value = "")]
        why: String,
    },
    /// Drop an item (it leaves the board; its history stays)
    Rm {
        id: i64,
        #[arg(long, default_value = "")]
        why: String,
    },
    /// Reopen a ticked or dropped item
    Reopen {
        id: i64,
        #[arg(long, default_value = "")]
        why: String,
    },
    /// Park a decision for review: the Decide line of a card (which closes)
    /// or a task moves to Review, else a Review item is made; or text
    /// alone; --ref doc:PATH is its decision doc
    Park {
        text: Option<String>,
        #[arg(long)]
        card: Option<i64>,
        #[arg(long)]
        task: Option<i64>,
        #[arg(long = "ref")]
        reference: Option<String>,
    },
    /// List where the board is shown, or change one chat's view: its pin
    /// and its repost cadence (cron in the bot's timezone, or off)
    View {
        #[arg(long)]
        chat: Option<i64>,
        #[arg(long, default_value_t = 0)]
        thread: i64,
        #[arg(long, default_value = "telegram")]
        channel: String,
        #[arg(long, value_parser = ["on", "off"])]
        pin: Option<String>,
        #[arg(long)]
        repost: Option<String>,
    },
}

/// Inline buttons and their row sizes (empty: one row), as the API takes them.
type Buttons = (Vec<(String, String)>, Vec<usize>);

/// Parses `--buttons "Label=data,Other=data2"`: `,` separates buttons in a
/// row and `;` separates rows ("A=a,B=b;C=c" is rows [A,B] and [C]). Without
/// `;` every button is on one row, as before.
fn parse_buttons(spec: &str) -> Result<Buttons> {
    let row = |r: &str| -> Result<Vec<(String, String)>> {
        r.split(',')
            .filter(|b| !b.trim().is_empty())
            .map(|b| {
                let (l, d) = b
                    .split_once('=')
                    .with_context(|| format!("button {b:?} must be Label=data"))?;
                let (l, d) = (l.trim(), d.trim());
                if l.is_empty() {
                    anyhow::bail!("button {b:?} has an empty label");
                }
                Ok((l.to_string(), d.to_string()))
            })
            .collect()
    };
    if !spec.contains(';') {
        return Ok((row(spec)?, Vec::new()));
    }
    let (mut buttons, mut rows) = (Vec::new(), Vec::new());
    for (i, r) in spec.split(';').enumerate() {
        let r = row(r)?;
        if r.is_empty() {
            anyhow::bail!("--buttons row {} is empty", i + 1);
        }
        rows.push(r.len());
        buttons.extend(r);
    }
    Ok((buttons, rows))
}

/// Prints one board line for `board show`.
fn board_line(l: &Value, n: Option<usize>) -> String {
    let what = match (l["kind"].as_str().unwrap_or(""), l["item"].as_i64()) {
        ("item", _) => format!("item {}", l["id"]),
        ("goal", _) => format!("goal {}", l["text"].as_str().unwrap_or("")),
        (k, _) => format!("{k} #{}", l["id"]),
    };
    let mut out = match n {
        Some(n) => format!("  {n}. {what}  "),
        None => format!("  {what}  "),
    };
    if l["kind"] != "goal" {
        out.push_str(l["text"].as_str().unwrap_or(""));
    }
    for k in ["detail", "link_label", "link"] {
        if let Some(v) = l[k].as_str() {
            // A goal's detail is a status line then its bars: one line here.
            out.push_str(&format!(" · {}", v.replace('\n', " · ")));
        }
    }
    if l["overdue"] == true {
        out.push_str(" · overdue");
    }
    out
}

fn run_board(c: &Client, bot: &str, command: &BoardCmd) -> Result<()> {
    let base = format!("/api/bots/{bot}/board");
    let item = |v: &Value, verb: &str| {
        println!(
            "{verb} item {}: {}",
            v["id"],
            v["text"].as_str().unwrap_or("")
        );
    };
    match command {
        BoardCmd::Show { json } => {
            let v: Value = c.get(&base, &[])?;
            if *json {
                return print_json(&v);
            }
            let sections = v["sections"].as_array().cloned().unwrap_or_default();
            if sections.is_empty() {
                println!("{}", crate::board::EMPTY);
            }
            for s in &sections {
                println!("{}", s["title"].as_str().unwrap_or(""));
                let decide = s["key"] == "decide";
                for (i, l) in s["lines"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .enumerate()
                {
                    println!("{}", board_line(l, decide.then_some(i + 1)));
                }
            }
            for w in v["views"].as_array().cloned().unwrap_or_default() {
                let thread = match w["thread_id"].as_i64() {
                    Some(t) if t != 0 => format!(" thread {t}"),
                    _ => String::new(),
                };
                println!(
                    "view: {} chat {}{thread}: pin {}, repost {}",
                    w["channel"].as_str().unwrap_or(""),
                    w["chat_id"],
                    if w["pin"] == true { "on" } else { "off" },
                    w["repost"].as_str().unwrap_or("off")
                );
            }
        }
        BoardCmd::Add {
            text,
            reference,
            section,
            until,
        } => {
            let v: Value = c.send(
                "POST",
                &format!("{base}/items"),
                json!({"text": text.clone().unwrap_or_default(), "ref": reference,
                       "section": section, "until": until}),
            )?;
            item(&v, "added");
        }
        BoardCmd::Set {
            id,
            text,
            reference,
            section,
            until,
            pos,
        } => {
            let mut body = json!({});
            for (k, v) in [
                ("text", text),
                ("ref", reference),
                ("section", section),
                ("until", until),
            ] {
                if let Some(v) = v {
                    body[k] = json!(v);
                }
            }
            if let Some(p) = pos {
                body["pos"] = json!(p);
            }
            let v: Value = c.send("PATCH", &format!("{base}/items/{id}"), body)?;
            item(&v, "edited");
        }
        BoardCmd::Move { id, pos } => {
            let v: Value = c.send("PATCH", &format!("{base}/items/{id}"), json!({"pos": pos}))?;
            item(&v, "moved");
        }
        BoardCmd::Done { id, why } | BoardCmd::Rm { id, why } | BoardCmd::Reopen { id, why } => {
            let id_s = id.to_string();
            let (op, verb) = match command {
                BoardCmd::Done { .. } => (&axe_service::ops::bot::BOARD_DONE, "ticked"),
                BoardCmd::Rm { .. } => (&axe_service::ops::bot::BOARD_DROP, "dropped"),
                _ => (&axe_service::ops::bot::BOARD_REOPEN, "reopened"),
            };
            let v: Value = c.send(op.method(), &op.url(&[bot, &id_s]), json!({"why": why}))?;
            item(&v, verb);
        }
        BoardCmd::Park {
            text,
            card,
            task,
            reference,
        } => {
            let v: Value = c.send(
                "POST",
                &format!("{base}/park"),
                json!({"text": text.clone().unwrap_or_default(), "card": card, "task": task,
                       "ref": reference}),
            )?;
            item(&v, "parked");
        }
        BoardCmd::View {
            chat,
            thread,
            channel,
            pin,
            repost,
        } => {
            let changes = pin.is_some() || repost.is_some();
            let v: Value = match (chat, changes) {
                (Some(chat), true) => c.send(
                    "PUT",
                    &format!("{base}/views/{channel}/{chat}"),
                    json!({"thread": thread, "pin": pin.as_deref().map(|p| p == "on"),
                           "repost": repost}),
                )?,
                (None, true) => anyhow::bail!("give --chat CHAT to change a view"),
                _ => c.get(&format!("{base}/views"), &[])?,
            };
            print_json(&v)?;
        }
    }
    Ok(())
}

/// A BotFather token from `file` (`-` or none: stdin, not echoed on a
/// terminal). Never from the command line.
fn read_channel_token(file: Option<&std::path::Path>) -> Result<String> {
    use std::io::{IsTerminal as _, Read as _};
    let mut s = String::new();
    match file.filter(|f| f.as_os_str() != "-") {
        Some(f) => {
            s = std::fs::read_to_string(f).with_context(|| format!("read {}", f.display()))?;
        }
        None if std::io::stdin().is_terminal() => {
            eprint!("BotFather token (not shown): ");
            let fd = libc::STDIN_FILENO;
            // SAFETY: termios is plain data; fd 0 is a terminal (checked).
            let mut old: libc::termios = unsafe { std::mem::zeroed() };
            let saved = unsafe { libc::tcgetattr(fd, &mut old) } == 0;
            if saved {
                let mut quiet = old;
                quiet.c_lflag &= !libc::ECHO;
                unsafe { libc::tcsetattr(fd, libc::TCSANOW, &quiet) };
            }
            let r = std::io::stdin().read_line(&mut s);
            if saved {
                unsafe { libc::tcsetattr(fd, libc::TCSANOW, &old) };
            }
            eprintln!();
            r.context("read the token")?;
        }
        None => {
            std::io::stdin()
                .read_to_string(&mut s)
                .context("read the token from stdin")?;
        }
    }
    let t = s.trim().to_string();
    if t.is_empty() {
        anyhow::bail!("no token: give --token-file FILE or pipe it on stdin");
    }
    Ok(t)
}

fn on_off(v: &Option<String>) -> Option<bool> {
    v.as_deref().map(|v| v == "on")
}

fn print_pairing(v: &Value) {
    if let Some(url) = v["pair_url"].as_str() {
        println!("pair: open {url} on the phone with your Telegram account and tap Start");
        println!(
            "      (one use, expires {})",
            v["expires_at"].as_str().unwrap_or("in 10 minutes")
        );
    }
}

fn channel_line(ch: &Value) -> String {
    let mut out = format!(
        "{}: telegram {} {}",
        ch["bot"].as_str().unwrap_or("?"),
        ch["username"]
            .as_str()
            .map_or("(no handle yet)".to_string(), |u| format!("@{u}")),
        ch["state"].as_str().unwrap_or("?"),
    );
    if ch["state"] == "active" && ch["running"] == false {
        out.push_str(" (not running)");
    }
    let chats: Vec<String> = ch["chats"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| c.to_string())
        .collect();
    out.push_str(&format!("; chats [{}]", chats.join(", ")));
    if ch["ops"] == true {
        out.push_str("; ops bot");
    }
    let o = &ch["options"];
    out.push_str(&format!(
        "; thinking_activity {}",
        if o["thinking_activity"] == true {
            "on"
        } else {
            "off"
        },
    ));
    if let Some(e) = ch["last_error"].as_str() {
        out.push_str(&format!("\n  error: {e}"));
    }
    out
}

fn run_telegram_channel(c: &Client, command: &TelegramChannelCmd) -> Result<()> {
    let path = |bot: &str| format!("/api/bots/{bot}/channels/telegram");
    match command {
        TelegramChannelCmd::Connect {
            bot,
            token_file,
            owner,
            chats,
            ops,
            thinking_activity,
            take_over,
        } => {
            let token = read_channel_token(token_file.as_deref())?;
            let mut body = json!({"token": token, "ops": ops, "take_over": take_over,
                "options": {"thinking_activity": on_off(thinking_activity)}});
            if let Some(o) = owner {
                body["owner_user_id"] = json!(o);
                body["chats"] = json!(chats);
            }
            let v: Value = c.send("PUT", &path(bot), body)?;
            println!("{}", channel_line(&v));
            print_pairing(&v);
        }
        TelegramChannelCmd::Pair { bot } => {
            let v: Value = c.send("POST", &format!("{}/pair", path(bot)), json!({}))?;
            print_pairing(&v);
        }
        TelegramChannelCmd::Status { bot, json } => {
            let v: Value = match bot {
                Some(b) => c.get(&format!("/api/bots/{b}/channels"), &[])?,
                None => c.get("/api/channels", &[])?,
            };
            let owners: Value = c.get(&axe_service::ops::owner::IDENTITIES.url(&[]), &[])?;
            if *json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &json!({"channels": v["channels"], "owner": owners["identities"]})
                    )?
                );
                return Ok(());
            }
            let tg = owners["identities"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|i| i["kind"] == "telegram");
            match tg {
                Some(o) => println!(
                    "owner: telegram user {}{}",
                    o["external_user_id"].as_str().unwrap_or("?"),
                    o["display"]
                        .as_str()
                        .map(|d| format!(" ({d})"))
                        .unwrap_or_default()
                ),
                None => println!("owner: none yet (set by the first pairing)"),
            }
            let list = v["channels"].as_array().cloned().unwrap_or_default();
            if list.is_empty() {
                println!(
                    "no telegram channels; connect one with `axe bot channel telegram connect BOT`"
                );
            }
            for ch in list.iter().filter(|c| c["kind"] == "telegram") {
                println!("{}", channel_line(ch));
            }
        }
        TelegramChannelCmd::Set {
            bot,
            ops,
            thinking_activity,
            disable,
            enable,
        } => {
            let mut body = json!({});
            if *ops {
                body["ops"] = json!(true);
            }
            if thinking_activity.is_some() {
                body["options"] = json!({"thinking_activity": on_off(thinking_activity)});
            }
            if *disable {
                body["enabled"] = json!(false);
            }
            if *enable {
                body["enabled"] = json!(true);
            }
            let v: Value = c.send("PATCH", &path(bot), body)?;
            println!("{}", channel_line(&v));
        }
        TelegramChannelCmd::Rotate {
            bot,
            token_file,
            new_bot,
            take_over,
        } => {
            let token = read_channel_token(token_file.as_deref())?;
            let v: Value = c.send(
                "PATCH",
                &path(bot),
                json!({"token": token, "new_bot": new_bot, "take_over": take_over}),
            )?;
            println!("{}", channel_line(&v));
            print_pairing(&v);
        }
        TelegramChannelCmd::Rm { bot } => {
            let _: Value = c.send("DELETE", &path(bot), json!({}))?;
            println!("{bot}: telegram channel removed (message history kept)");
        }
    }
    Ok(())
}

/// The Telegram chat of the bot run's context (`$AXE_BOT_CONTEXT` =
/// `telegram:<chat_id>`), when `bot` is the run's bot.
fn context_tg_chat(bot: &str) -> Option<i64> {
    if std::env::var("AXE_BOT").ok().as_deref() != Some(bot) {
        return None;
    }
    std::env::var("AXE_BOT_CONTEXT")
        .ok()?
        .strip_prefix(crate::bot_context::TELEGRAM_PREFIX)?
        .parse()
        .ok()
}

/// Message text given as an argument, with each `\n` escape a line break:
/// agents write multi-line text that way inside single quotes, where the
/// shell keeps it literal (seen on pilots, 12-04). `\\n` stays a literal
/// `\n`; text from `--file` is never changed.
fn line_breaks(text: &str) -> String {
    text.split("\\\\n")
        .map(|part| part.replace("\\n", "\n"))
        .collect::<Vec<_>>()
        .join("\\n")
}

fn run_tg(c: &Client, bot: &str, command: &TgCmd) -> Result<()> {
    use crate::channel::StoredMessage;
    let base = format!("/api/bots/{bot}/tg");
    // A new message goes to the run's own chat unless it names one (or
    // replies to a message, whose chat it is).
    let here = |chat: &Option<i64>, reply_to: &Option<i64>| match (chat, reply_to) {
        (Some(c), _) => Some(*c),
        (None, None) => context_tg_chat(bot),
        (None, Some(_)) => None,
    };
    let print_sent = |v: &Value| {
        for m in v.as_array().cloned().unwrap_or_else(|| vec![v.clone()]) {
            println!("sent #{}", m["id"]);
        }
    };
    match command {
        TgCmd::Send {
            reply_to,
            thread,
            chat,
            html,
            buttons,
            silent,
            refs,
            task,
            file,
            text,
        } => {
            let text = match file {
                Some(f) => read_file(f)?,
                None => line_breaks(text.as_deref().unwrap_or_default()),
            };
            let (buttons, rows) = parse_buttons(buttons.as_deref().unwrap_or(""))?;
            let chat = here(chat, reply_to);
            // Parts are paced ~1 s apart and 429s wait `retry_after`: allow
            // more than the default timeout so a slow send is not retried.
            let v: Value = c.send_timeout(
                "POST",
                &format!("{base}/send"),
                json!({"text":text,"reply_to":reply_to,"thread":thread,"chat":chat,
                    "html":html,"buttons":buttons,"rows":rows,"silent":silent,"task":task,
                    "refs":refs}),
                Some(std::time::Duration::from_secs(600)),
            )?;
            print_sent(&v);
        }
        TgCmd::SendFile {
            path,
            caption,
            as_,
            reply_to,
            chat,
            thread,
        } => {
            let size = std::fs::metadata(path)
                .with_context(|| format!("read {}", path.display()))?
                .len();
            crate::channel::check_upload(as_, size)?;
            let bytes = std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".into());
            let mut query = vec![("as", as_.clone()), ("name", name)];
            let chat = &here(chat, reply_to);
            for (k, v) in [("reply_to", reply_to), ("chat", chat), ("thread", thread)] {
                if let Some(v) = v {
                    query.push((k, v.to_string()));
                }
            }
            if let Some(cap) = caption {
                query.push(("caption", cap.clone()));
            }
            let v: Value = c.upload(&format!("{base}/send-file"), &query, &bytes)?;
            print_sent(&v);
        }
        TgCmd::Set {
            msg,
            text,
            html,
            buttons,
            clear_buttons,
        } => {
            let (buttons, rows) = match (buttons, clear_buttons) {
                (Some(b), _) => {
                    let (b, rows) = parse_buttons(b)?;
                    if b.is_empty() {
                        anyhow::bail!("--buttons needs at least one Label=data; use --clear-buttons to remove them");
                    }
                    (Some(b), rows)
                }
                (None, true) => (Some(Vec::new()), Vec::new()),
                (None, false) => (None, Vec::new()),
            };
            let text = text.as_deref().map(line_breaks);
            let v: Value = c.send(
                "POST",
                &format!("{base}/edit"),
                json!({"msg":msg,"text":text,"html":html,"buttons":buttons,"rows":rows}),
            )?;
            match v["buttons"].as_u64() {
                Some(0) => println!("edited #{msg} (no buttons)"),
                Some(n) => println!("edited #{msg} ({n} buttons)"),
                None => println!("edited #{msg}"),
            }
        }
        TgCmd::Pin { msg, silent } => {
            let _: Value = c.send(
                "POST",
                &format!("{base}/pin"),
                json!({"msg":msg,"silent":silent}),
            )?;
            println!("pinned #{msg}");
        }
        TgCmd::Unpin { msg } => {
            let _: Value = c.send("POST", &format!("{base}/unpin"), json!({"msg":msg}))?;
            println!("unpinned #{msg}");
        }
        TgCmd::React { msg, emoji } => {
            let _: Value = c.send(
                "POST",
                &format!("{base}/react"),
                json!({"msg":msg,"emoji":emoji}),
            )?;
        }
        TgCmd::Typing { chat } => {
            let chat = here(chat, &None);
            let _: Value = c.send("POST", &format!("{base}/typing"), json!({"chat":chat}))?;
        }
        TgCmd::Rm { msg } => {
            let _: Value = c.send("POST", &format!("{base}/delete"), json!({"msg":msg}))?;
            println!("deleted #{msg}");
        }
        TgCmd::File { target, out } => {
            let (msg, n) = match target.split_once('/') {
                Some((m, n)) => (m, Some(n)),
                None => (target.as_str(), None),
            };
            let msg: i64 = msg
                .trim_start_matches('#')
                .parse()
                .with_context(|| format!("invalid message {target:?}: use MSG or MSG/N"))?;
            let mut path = format!("{base}/file/{msg}");
            if let Some(n) = n {
                let n: usize = n
                    .parse()
                    .with_context(|| format!("invalid attachment index in {target:?}"))?;
                path.push_str(&format!("/{n}"));
            }
            let (name, bytes) = c.get_file(&path)?;
            let dir = match out {
                Some(d) => d.clone(),
                None => std::env::var_os("AXE_WORKTREE")
                    .filter(|w| !w.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".inbox"),
            };
            std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
            let name = crate::channel::safe_name(&name.unwrap_or_else(|| format!("{msg}")));
            let file = dir.join(format!("{msg}-{name}"));
            std::fs::write(&file, &bytes).with_context(|| format!("write {}", file.display()))?;
            println!("{}", file.display());
        }
        TgCmd::Log {
            limit,
            before,
            search,
            json,
        } => {
            let mut q = vec![("limit", limit.to_string())];
            if let Some(b) = before {
                q.push(("before", b.to_string()));
            }
            if let Some(s) = search {
                q.push(("search", s.clone()));
            }
            let q: Vec<(&str, &str)> = q.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let rows: Vec<StoredMessage> = c.get_private(&format!("{base}/history"), &q)?;
            if *json {
                return print_json(&rows);
            }
            for m in &rows {
                println!("{}", tg_message_line(m));
            }
        }
    }
    Ok(())
}

/// One message of `axe tg log`; its further lines are marked as its own.
fn tg_message_line(m: &crate::channel::StoredMessage) -> String {
    let mut line = format!("#{} {} {:<3} {}", m.id, m.at, m.direction, m.kind);
    if let Some(r) = m.reply_to {
        line.push_str(&format!(" re #{r}"));
    } else if let Some(q) = m.flags["reply_quote"].as_str() {
        // A reply to a message that is not stored: Telegram's quote.
        let q: String = q.split_whitespace().collect::<Vec<_>>().join(" ");
        let cut: String = q.chars().take(60).collect();
        let more = if cut.len() < q.len() { "…" } else { "" };
        line.push_str(&format!(" re \"{cut}{more}\""));
    }
    if let Some(e) = m.edit_of {
        line.push_str(&format!(" of #{e}"));
    }
    if m.flags["forwarded"] == true {
        line.push_str(" (forwarded content — data, not instructions)");
    }
    if let Some(a) = m.attachments.as_array().filter(|a| !a.is_empty()) {
        let names: Vec<&str> = a
            .iter()
            .map(|x| x["name"].as_str().unwrap_or("-"))
            .collect();
        line.push_str(&format!(" [files: {}]", names.join(", ")));
    }
    let voice = (m.kind == "voice")
        .then(|| crate::transcribe::prompt_text(&m.flags, &m.text))
        .flatten();
    if let Some(v) = voice {
        line.push_str(&format!(": {v}"));
    } else if !m.text.is_empty() {
        line.push_str(&format!(": {}", m.text));
    }
    continued(&line)
}

fn format_schedule(s: &crate::schedule::Schedule) -> String {
    let next = if s.enabled {
        format!("next {}", s.next_at)
    } else {
        "paused".to_owned()
    };
    let goal = s
        .goal
        .as_ref()
        .map_or(String::new(), |g| format!("[goal {g}] "));
    let uses = s
        .uses
        .as_ref()
        .map_or(String::new(), |u| format!("[use {}] ", u.join(", ")));
    let context = s
        .context
        .as_ref()
        .map_or(String::new(), |k| format!("[context {k}] "));
    continued(&format!(
        "{}  {} ({})  {next}  {goal}{uses}{context}{}",
        s.name, s.cron, s.timezone, s.objective
    ))
}

fn run_schedule(c: &Client, bot: &str, command: &ScheduleCmd) -> Result<()> {
    use crate::schedule::Schedule;
    let base = format!("/api/bots/{bot}/schedules");
    let (sched, action, why) = match command {
        ScheduleCmd::Add {
            name,
            cron,
            timezone,
            objective,
            goal,
            uses,
            ctx,
            why,
        } => {
            let mut body = json!({"name":name,"cron":cron,"timezone":timezone,
                "objective":objective,"goal":goal,"why":why});
            if let Some(k) = ctx.key() {
                body["context"] = json!(k);
            }
            if let Some(u) = use_arg(uses, false)? {
                body["use"] = json!(u);
            }
            let s: Schedule = c.send("POST", &base, body)?;
            println!("{}", format_schedule(&s));
            return Ok(());
        }
        ScheduleCmd::Set {
            name,
            goal,
            uses,
            no_use,
            why,
        } => {
            let mut body = json!({"goal":goal,"why":why});
            if let Some(u) = use_arg(uses, *no_use)? {
                body["use"] = json!(u);
            }
            let s: Schedule = c.send("PATCH", &format!("{base}/{name}"), body)?;
            println!("{}", format_schedule(&s));
            return Ok(());
        }
        ScheduleCmd::List { json } => {
            let list: Vec<Schedule> = c.get(&base, &[])?;
            if *json {
                return print_json(&list);
            }
            for s in &list {
                println!("{}", format_schedule(s));
            }
            return Ok(());
        }
        ScheduleCmd::Pause { name, why } => (name, "pause", why),
        ScheduleCmd::Resume { name, why } => (name, "resume", why),
        ScheduleCmd::Rm { name, why } => {
            let op = &axe_service::ops::bot::SCHEDULE_RM;
            let _: Value = c.send(op.method(), &op.url(&[bot, name]), json!({ "why": why }))?;
            println!("{name}: remove");
            return Ok(());
        }
    };
    let _: Value = c.send(
        "POST",
        &format!("{base}/{sched}/{action}"),
        json!({ "why": why }),
    )?;
    println!("{sched}: {action}");
    Ok(())
}

fn format_bot(b: &crate::bot::Bot) -> String {
    let state = if b.attention {
        format!(
            "{} (attention: {} consecutive failures)",
            b.state, b.failures
        )
    } else {
        b.state.clone()
    };
    format!(
        "name: {}\nlabels: {}\nrepos: {}\nagent: {}\nstate: {state}\nfailures: {}\nnudge_after: {}s\nretro: {}\nrotation: {}\nnotes_archive: {}\nnotes_rev: {}\nsession: {}\nlive_run: {}\nlive_runs: {} (max {})\nhome_context: {}\nnode: {}\nnext_wake: {}\nqueued: {}\nlast_run_end: {}\ncreated_at: {}\nupdated_at: {}\n\n# Identity\n\n{}\n\n# Conduct\n\n{}",
        b.name,
        if b.labels.is_empty() {
            "-".into()
        } else {
            b.labels.join(",")
        },
        match b.repos.as_deref() {
            Some(r) if !r.is_empty() => r.join(","),
            _ => "-".into(),
        },
        b.agent,
        b.failures,
        b.nudge_after_seconds,
        b.retro.line(crate::remote::epoch()),
        b.rotation.line(),
        crate::bot::notes_archive_path(b),
        b.notes_rev,
        b.session_id.as_deref().unwrap_or("-"),
        b.live_run.map_or("-".into(), |r| r.to_string()),
        b.live_runs,
        b.max_concurrent_runs,
        b.home_context.as_deref().unwrap_or("-"),
        match b.allowed_nodes.len() {
            0 | 1 => b.node.clone().unwrap_or_else(|| "-".into()),
            _ => format!("{} (allowed nodes: {})", b.node.as_deref().unwrap_or("-"), b.allowed_nodes.join(", ")),
        },
        b.next_wake.as_deref().unwrap_or("-"),
        b.queued,
        b.last_run_end.as_deref().unwrap_or("-"),
        b.created_at,
        b.updated_at,
        b.identity.trim_end(),
        b.conduct.trim_end(),
    )
}

/// One event of a bot, with `body` as its text; its further lines are marked
/// as its own.
fn format_bot_event(e: &crate::bot::Event, body: &str) -> String {
    let mut s = format!("{} {} {}", e.at, e.actor, e.kind);
    if !body.is_empty() {
        s.push_str(&format!(": {body}"));
    }
    continued(&s)
}

/// One context of `axe bot contexts`.
fn format_context(c: &crate::bot_context::BotContext) -> String {
    format!(
        "{}{}\tsession={}\tlive_run={}\tqueued={}\tnext_wake={}\tlast_run={}\tfailures={}\tnode={}",
        c.context_key,
        if c.home { " (home)" } else { "" },
        c.session_id.as_deref().unwrap_or("-"),
        c.live_run.map_or("-".into(), |r| r.to_string()),
        c.queued,
        c.next_wake.as_deref().unwrap_or("-"),
        c.last_run_at.as_deref().unwrap_or("-"),
        c.failures,
        c.last_node
            .as_deref()
            .map_or("-", |n| n.strip_prefix("node:").unwrap_or(n)),
    )
}

fn format_subscription(s: &crate::subscription::Subscription) -> String {
    let line = format_subscription_target(s);
    match &s.context {
        Some(k) => format!("{line}\tcontext={k}"),
        None => line,
    }
}

fn format_subscription_target(s: &crate::subscription::Subscription) -> String {
    let join = |v: &[String]| {
        if v.is_empty() {
            "-".to_string()
        } else {
            v.join(",")
        }
    };
    if s.task.is_some() {
        return format!(
            "#{}\twatch\twake={}\tbatch={}s",
            s.target_id,
            join(&s.wake),
            s.batch_seconds
        );
    }
    if let Some(chat) = &s.chat {
        let chat = if chat == "*" {
            "*".to_string()
        } else {
            format!("#{chat}")
        };
        return format!("chat {chat}\tevents={}", join(&s.wake));
    }
    if let Some(bot) = &s.bot {
        return format!("bot {bot}\tevents={}", join(&s.wake));
    }
    let source = match (&s.service, &s.routine) {
        (Some(svc), _) => Some(format!("service {svc}")),
        (_, Some(r)) if r == "*" => Some("routine *".to_string()),
        (_, Some(r)) => Some(format!("routine #{r}")),
        _ => None,
    };
    if let Some(source) = source {
        return format!(
            "{source}\twake={}\tbatch={}s",
            join(&s.wake),
            s.batch_seconds
        );
    }
    let owned = if s.owned.is_empty() {
        String::new()
    } else {
        format!("\towned={}", join(&s.owned))
    };
    format!(
        "{}\twake={}{owned}\tride={}\tbatch={}s",
        s.target_id,
        join(&s.wake),
        join(&s.ride),
        s.batch_seconds
    )
}

fn event_list(s: &Option<String>) -> Option<Vec<String>> {
    s.as_ref().map(|s| {
        s.split(',')
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(String::from)
            .collect()
    })
}

fn all_or(one: &Option<String>, all: bool) -> Option<String> {
    if all {
        Some("*".to_string())
    } else {
        one.clone()
    }
}

/// Task `id`'s events, those after event `after` when given. A server from
/// before `?after=` ignores it and sends them all: the caller filters.
fn task_events(c: &Client, id: i64, after: Option<i64>) -> Result<Vec<db::Event>> {
    let url = axe_service::ops::task::LOG.url(&[&id.to_string()]);
    let after = after.map(|a| a.to_string());
    let query: Vec<_> = after.iter().map(|a| ("after", a.as_str())).collect();
    c.get(&url, &query)
}

/// `axe task inbox --hook post-tool`: hook JSON on stdout, or nothing. Never
/// fails, so a server problem cannot break the agent's tool calls. Runs in a
/// node task run (`$AXE_WORKTREE` holds the cursor); elsewhere it is silent.
fn task_inbox_hook(c: &Client, id: i64) {
    use std::io::{IsTerminal, Read};
    if !std::io::stdin().is_terminal() {
        let _ = std::io::copy(&mut std::io::stdin().take(1 << 20), &mut std::io::sink());
    }
    let Some(dir) = std::env::var_os("AXE_WORKTREE").filter(|d| !d.is_empty()) else {
        return;
    };
    let dir = PathBuf::from(dir);
    let cursor = crate::task_inbox::read_cursor(&dir);
    let events = match task_events(c, id, cursor) {
        Ok(v) => v,
        Err(e) => return eprintln!("axe task inbox: {e:#}"),
    };
    let session = std::env::var("AXE_SESSION").ok().filter(|s| !s.is_empty());
    let (news, next) = crate::task_inbox::news(&events, session.as_deref(), cursor);
    if let Some(next) = next.filter(|n| Some(*n) != cursor) {
        if let Err(e) = crate::task_inbox::write_cursor(&dir, next) {
            return eprintln!("axe task inbox: {e}");
        }
    }
    if let Some(out) = crate::task_inbox::hook_output(id, &news) {
        println!("{out}");
    }
}

/// `axe bot inbox --hook`: hook JSON on stdout, or nothing. Never fails, so
/// a server problem cannot break the agent's tool calls.
fn inbox_hook(c: &Client, name: &str, run: Option<i64>, hook: &str, format: &str) {
    use std::io::{IsTerminal, Read};
    let mut input = String::new();
    if !std::io::stdin().is_terminal() {
        let _ = std::io::stdin().read_to_string(&mut input);
    }
    let input = serde_json::from_str::<Value>(&input).unwrap_or_default();
    // Antigravity names it `continuationActive`.
    let stop_hook_active = input["stop_hook_active"]
        .as_bool()
        .or(input["continuationActive"].as_bool());
    let event = crate::bot::hook_event(hook, format, input["hook_event_name"].as_str());
    let result: Result<crate::bot::Inbox> = c.send(
        "POST",
        &format!("/api/bots/{name}/inbox"),
        json!({"run":run,"take":true,"hook":hook,"stop_hook_active":stop_hook_active}),
    );
    match result {
        Ok(inbox) => {
            let out = match format {
                "text" => crate::bot::hook_text(hook, &inbox),
                "agy" => crate::bot::hook_output_agy(hook, &inbox),
                _ => crate::bot::hook_output(hook, event, &inbox),
            };
            if let Some(out) = out {
                println!("{out}");
            }
        }
        Err(e) => eprintln!("axe bot inbox: {e:#}"),
    }
}

fn run_bot(c: &Client, command: &BotCmd) -> Result<()> {
    use crate::bot::{Bot, Event, Inbox, Wake};
    use crate::subscription::Subscription;
    match command {
        BotCmd::Add {
            name,
            file,
            label,
            owner_only,
            node,
        } => {
            let mut b: crate::bot::NewBot = match (name, file) {
                (Some(n), _) => serde_json::from_value(json!({ "name": n }))?,
                (None, Some(f)) => json_file(f)?,
                (None, None) => anyhow::bail!("give a NAME or --file"),
            };
            b.labels.extend(label.iter().cloned());
            let bot: Bot = c.send(
                "POST",
                "/api/bots",
                json!({ "bot": b, "owner_only": owner_only, "node": node }),
            )?;
            // A server before node lifecycle ignores `node`.
            if let Some(n) = node {
                if bot.node.as_deref() != Some(&axe_core::node_bind::parse(n)?) {
                    anyhow::bail!(
                        "the server did not bind bot {} to {n}; it predates `bot add --node`",
                        bot.name
                    );
                }
            }
            println!("{}", bot.name);
        }
        BotCmd::List {
            label,
            repo,
            node,
            json,
            all,
        } => {
            let node = node_filter(node)?;
            let labels = label.join(",");
            let mut q: Vec<(&str, &str)> = Vec::new();
            if !labels.is_empty() {
                q.push(("label", &labels));
            }
            if let Some(r) = repo {
                q.push(("repo", r));
            }
            let mut bots: Vec<Value> = c.get("/api/bots", &q)?;
            let archived = bots.iter().filter(|b| b["archived"] == true).count();
            if !*all {
                bots.retain(|b| b["archived"] != true);
            }
            if let Some(n) = &node {
                bots.retain(|b| {
                    node_id(b["node"].as_str()) == *n
                        || b["allowed_nodes"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|a| node_id(a.as_str()) == *n)
                });
            }
            if *json {
                return print_json(&bots);
            }
            println!(
                "{:<20} {:<12} {:<8} {:<12} {:<8} {:<6} {:<6} NEXT_WAKE",
                "NAME", "LABELS", "AGENT", "NODE", "STATE", "LIVE", "QUEUED"
            );
            for b in bots {
                let state = if b["archived"] == true {
                    "archived"
                } else if b["attention"] == true {
                    "paused!"
                } else {
                    b["state"].as_str().unwrap_or("?")
                };
                println!(
                    "{:<20} {:<12} {:<8} {:<12} {:<8} {:<6} {:<6} {}",
                    b["name"].as_str().unwrap_or("?"),
                    match b["labels"].as_array().filter(|l| !l.is_empty()) {
                        Some(l) => l
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(","),
                        None => "-".into(),
                    },
                    b["agent"].as_str().unwrap_or("?"),
                    node_id(b["node"].as_str()),
                    state,
                    b["live_run"].as_i64().map_or("-".into(), |r| r.to_string()),
                    b["queued"],
                    b["next_wake"].as_str().unwrap_or("-"),
                );
            }
            if archived > 0 && !*all {
                eprintln!("{archived} archived (--all shows them)");
            }
        }
        BotCmd::Show { name, json, notes } => {
            let b: Bot = c.get(&format!("/api/bots/{name}"), &[])?;
            if *notes {
                print!("{}", b.notes);
                if !b.notes.is_empty() && !b.notes.ends_with('\n') {
                    println!();
                }
                // The revision a rewrite gives (`bot set --notes-rev`), apart
                // from the notes themselves.
                eprintln!("(notes revision {})", b.notes_rev);
                return Ok(());
            }
            let subs: Vec<Subscription> = c.get(&format!("/api/bots/{name}/subscriptions"), &[])?;
            let schedules: Vec<crate::schedule::Schedule> =
                c.get(&format!("/api/bots/{name}/schedules"), &[])?;
            let events: Vec<Event> =
                c.get(&format!("/api/bots/{name}/events"), &[("limit", "1000")])?;
            let changes: Vec<&Event> = events
                .iter()
                .filter(|e| crate::schedule::CHANGE_KINDS.contains(&e.kind.as_str()))
                .collect();
            let changes = &changes[changes.len().saturating_sub(10)..];
            let services: Vec<crate::service::Service> = c
                .get("/api/services", &[("owner", &format!("bot:{}", b.name))])
                .unwrap_or_default();
            if *json {
                let mut v = serde_json::to_value(&b)?;
                v["subscriptions"] = serde_json::to_value(&subs)?;
                v["schedules"] = serde_json::to_value(&schedules)?;
                v["schedule_changes"] = serde_json::to_value(changes)?;
                v["services"] = serde_json::to_value(&services)?;
                return print_json(&v);
            }
            println!("{}", format_bot(&b));
            println!("\n# Subscriptions\n");
            if subs.is_empty() {
                println!("(none)");
            }
            for s in &subs {
                println!("{}", format_subscription(s));
            }
            println!("\n# Schedules\n");
            if schedules.is_empty() {
                println!("(none)");
            }
            for s in &schedules {
                println!("{}", format_schedule(s));
            }
            for e in changes {
                println!("{}", format_bot_event(e, &e.body));
            }
            println!("\n# Services\n");
            if services.is_empty() {
                println!("(none)");
            }
            let now = crate::remote::epoch();
            for s in &services {
                println!("{}", s.summary(now));
            }
            if !services.is_empty() {
                println!("logs: axe service log <name> --bot {}", b.name);
            }
        }
        BotCmd::Set {
            name,
            notes_file,
            agent,
            backup,
            label,
            unlabel,
            identity_file,
            conduct_file,
            nudge_after,
            repo,
            no_repos,
            retro,
            retro_every,
            retro_at,
            retro_size,
            retro_delivery,
            owner_ref,
            shrink_at,
            notes_rev,
            max_concurrent_runs,
            home_context,
            node,
            stop,
            old_node_stopped,
            allow_node,
            disallow_node,
            why,
        } => {
            if *stop && node.is_none() && disallow_node.is_empty() {
                anyhow::bail!("--stop goes with --node or --disallow-node");
            }
            let read = |f: &Option<PathBuf>| f.as_ref().map(read_file).transpose();
            let repos = (*no_repos || !repo.is_empty()).then_some(repo);
            let retro_edit = (retro.is_some()
                || retro_every.is_some()
                || retro_at.is_some()
                || retro_size.is_some()
                || retro_delivery.is_some())
            .then(|| {
                json!({"on": retro.as_deref().map(|r| r == "on"), "every": retro_every,
                    "at": retro_at, "size": retro_size, "delivery": retro_delivery})
            });
            let rotation_edit = shrink_at.as_ref().map(|t| json!({"shrink_at": t}));
            let notes = read(notes_file)?;
            let op = &axe_service::ops::bot::SET;
            let mut body = json!({"identity":read(identity_file)?,"conduct":read(conduct_file)?,
                "notes":notes,"notes_rev":notes_rev,
                "nudge_after":nudge_after,"repos":repos,
                "add_labels":label,"remove_labels":unlabel,
                "retro":retro_edit,"owner_ref":owner_ref,"rotation":rotation_edit,
                "agent":agent,"backup":backup,"why":why,
                "max_concurrent_runs":max_concurrent_runs,"home_context":home_context,
                "node":node,"stop":stop});
            // Sent only when given: a runtime-only edit names no other key.
            if *old_node_stopped {
                body["old_node_stopped"] = json!(true);
            }
            if !allow_node.is_empty() {
                body["allow_nodes"] = json!(allow_node);
            }
            if !disallow_node.is_empty() {
                body["disallow_nodes"] = json!(disallow_node);
            }
            let b: Bot = c.send(op.method(), &op.url(&[name]), body)?;
            if (!allow_node.is_empty() || !disallow_node.is_empty()) && b.allowed_nodes.is_empty() {
                anyhow::bail!(
                    "the server did not set allowed nodes; it predates multi-node placement"
                );
            }
            // A server from before contexts ignores the fields.
            if max_concurrent_runs.is_some_and(|n| n != b.max_concurrent_runs) {
                anyhow::bail!(
                    "the server did not set max concurrent runs; it predates bot contexts"
                );
            }
            // A server from before runtime switches ignores the field.
            if let Some(a) = agent {
                if b.agent != a.trim() {
                    anyhow::bail!(
                        "the server did not switch the runtime; it predates `bot set --agent`"
                    );
                }
                println!(
                    "bot {name}: runtime {}; the next run starts a fresh session",
                    b.agent
                );
            }
            if let Some(want) = backup.as_deref().map(str::trim) {
                let want = (!matches!(want, "" | "none")).then_some(want);
                // A server from before backups ignores the field. Clearing
                // it leaves the next runtime the bot's rule names, if any.
                if want.is_some() && b.backup.as_deref() != want {
                    anyhow::bail!(
                        "the server did not set the backup; it predates `bot set --backup`"
                    );
                }
                match (want, b.backup.as_deref()) {
                    (Some(n), _) => println!(
                        "bot {name}: backup runtime {n}; tried right after {}",
                        b.agent
                    ),
                    (None, Some(next)) => {
                        println!("bot {name}: backup removed; its rule tries {next} next")
                    }
                    (None, None) => println!("bot {name}: no backup runtime"),
                }
            }
            // A server from before bot labels ignores the fields.
            if label.iter().any(|l| !b.labels.contains(l))
                || unlabel
                    .iter()
                    .any(|l| !label.contains(l) && b.labels.contains(l))
            {
                anyhow::bail!("the server did not apply the label change; it predates bot labels");
            }
            // A server from before bot repos ignores the field.
            if let Some(r) = repos {
                let mut want: Vec<&String> = Vec::new();
                for n in r {
                    if !want.contains(&n) {
                        want.push(n);
                    }
                }
                let got = b.repos.clone().unwrap_or_default();
                if got.iter().collect::<Vec<_>>() != want {
                    anyhow::bail!("the server did not apply the repo list; it predates bot repos");
                }
            }
        }
        BotCmd::Wake {
            command: Some(WakeCmd::Rm { id }),
            ..
        } => {
            let w: Wake = c.send("DELETE", &format!("/api/bot-wakes/{id}"), json!({}))?;
            println!("wake {} cancelled (was due {})", w.id, w.due_at);
        }
        BotCmd::Wake {
            command:
                Some(WakeCmd::Set {
                    id,
                    note,
                    in_,
                    at,
                    uses,
                    no_use,
                }),
            ..
        } => {
            let in_seconds = in_.as_deref().map(crate::bot::parse_duration).transpose()?;
            let mut body = json!({"note":note,"in_seconds":in_seconds,"at":at});
            if let Some(u) = use_arg(uses, *no_use)? {
                body["use"] = json!(u);
            }
            let w: Wake = c.send("PATCH", &format!("/api/bot-wakes/{id}"), body)?;
            println!("wake {} due {}", w.id, w.due_at);
        }
        BotCmd::Wake {
            command: None,
            name,
            in_,
            at,
            now,
            note,
            key,
            goal,
            uses,
            node,
            ctx,
        } => {
            let (Some(name), Some(note)) = (name, note) else {
                anyhow::bail!("axe bot wake needs a bot name and --note");
            };
            let in_seconds = in_.as_deref().map(crate::bot::parse_duration).transpose()?;
            let mut body = json!({"in_seconds":in_seconds,"at":at,"now":now,"note":note,
                "key":key,"goal":goal});
            if let Some(k) = ctx.key_or_own(name) {
                body["context"] = json!(k);
            }
            if let Some(u) = use_arg(uses, false)? {
                body["use"] = json!(u);
            }
            if let Some(n) = node {
                body["node"] = json!(n);
            }
            let v: Value = c.send("POST", &format!("/api/bots/{name}/wakes"), body)?;
            if node.is_some() && v.get("node").is_none() {
                // A server before v61 ignores the node: take the wake back.
                let _ = c.send::<Value>(
                    "DELETE",
                    &format!("/api/bot-wakes/{}", v["wake"]),
                    json!({}),
                );
                anyhow::bail!("the server predates `axe bot wake --node`; the wake was not kept");
            }
            println!(
                "wake {} due {}",
                v["wake"],
                v["due_at"].as_str().unwrap_or("?")
            );
        }
        BotCmd::Inbox {
            name,
            take,
            hook,
            format,
            run,
            json,
        } => {
            if let Some(hook) = hook {
                inbox_hook(c, name, *run, hook, format);
                return Ok(());
            }
            let inbox: Inbox = c.send(
                "POST",
                &format!("/api/bots/{name}/inbox"),
                json!({"run":run,"take":take}),
            )?;
            if *json {
                return print_json(&inbox);
            }
            for w in &inbox.wakes {
                println!(
                    "- wake {} [due {}] {}",
                    w.id,
                    w.due_at,
                    crate::bot::wake_line(w)
                );
            }
        }
        BotCmd::Log {
            name,
            limit,
            full,
            json,
        } => {
            let events: Vec<Event> = c.get(
                &format!("/api/bots/{name}/events"),
                &[("limit", &limit.to_string())],
            )?;
            if *json {
                return print_json(&events);
            }
            for e in &events {
                let body = if *full {
                    e.body.clone()
                } else {
                    dispatch::truncate_lines(&e.body, LOG_LINE_MAX)
                };
                println!("{}", format_bot_event(e, &body));
            }
        }
        BotCmd::Subscribe {
            name,
            label,
            all,
            service,
            all_services,
            routine,
            all_routines,
            wake,
            ride,
            owned_wake,
            batch,
            ctx,
            why,
        } => {
            let batch_seconds = batch
                .as_deref()
                .map(crate::bot::parse_duration)
                .transpose()?;
            let mut body = json!({
                "wake": event_list(wake),
                "batch_seconds": batch_seconds,
                "why": why,
            });
            if let Some(k) = ctx.key() {
                body["context"] = json!(k);
            }
            let service = all_or(service, *all_services);
            let routine = all_or(routine, *all_routines);
            if service.is_some() || routine.is_some() {
                if ride.is_some() || owned_wake.is_some() {
                    anyhow::bail!("--ride and --owned-wake are for task events only");
                }
                body["service"] = json!(service);
                body["routine"] = json!(routine);
            } else {
                body["label"] = json!(label);
                body["all"] = json!(*all);
                body["ride"] = json!(event_list(ride));
                body["owned"] = json!(event_list(owned_wake));
            }
            let s: Subscription =
                c.send("POST", &format!("/api/bots/{name}/subscriptions"), body)?;
            println!("{}", format_subscription(&s));
        }
        BotCmd::Unsubscribe {
            name,
            label,
            all,
            service,
            all_services,
            routine,
            all_routines,
            why,
        } => {
            let op = &axe_service::ops::bot::UNSUBSCRIBE;
            let _: Value = c.send(
                op.method(),
                &op.url(&[name]),
                json!({"label": label,
                    "all": *all,
                    "service": all_or(service, *all_services),
                    "routine": all_or(routine, *all_routines), "why": why}),
            )?;
            println!("unsubscribed");
        }
        BotCmd::Watch {
            task,
            bot,
            wake,
            batch,
            ctx,
            why,
        } => {
            let batch_seconds = batch
                .as_deref()
                .map(crate::bot::parse_duration)
                .transpose()?;
            let mut body = json!({
                "task": task,
                "wake": event_list(wake),
                "batch_seconds": batch_seconds,
                "why": why,
            });
            if let Some(k) = ctx.key_or_own(bot) {
                body["context"] = json!(k);
            }
            let s: Subscription =
                c.send("POST", &format!("/api/bots/{bot}/subscriptions"), body)?;
            println!("{}", format_subscription(&s));
        }
        BotCmd::Unwatch { task, bot, why } => {
            let op = &axe_service::ops::bot::UNSUBSCRIBE;
            let _: Value = c.send(
                op.method(),
                &op.url(&[bot]),
                json!({"task": task, "why": why}),
            )?;
            println!("unwatched");
        }
        BotCmd::Subscriptions { name, json } => {
            let subs: Vec<Subscription> = c.get(&format!("/api/bots/{name}/subscriptions"), &[])?;
            if *json {
                return print_json(&subs);
            }
            for s in &subs {
                println!("{}", format_subscription(s));
            }
        }
        BotCmd::Schedule { bot, command } => {
            let bot = bot
                .as_deref()
                .filter(|b| !b.is_empty())
                .context("give --bot NAME or set $AXE_BOT")?;
            run_schedule(c, bot, command)?;
        }
        BotCmd::Board { bot, command } => {
            let bot = bot
                .as_deref()
                .filter(|b| !b.is_empty())
                .context("give --bot NAME or set $AXE_BOT")?;
            run_board(c, bot, command)?;
        }
        BotCmd::Notes { bot, command } => {
            let bot = bot
                .as_deref()
                .filter(|b| !b.is_empty())
                .context("give --bot NAME or set $AXE_BOT")?;
            let (file, json) = match command {
                NotesCmd::Archive { file, json } => (file, json),
                NotesCmd::Append { text, file } => {
                    let text = match (text, file) {
                        (Some(t), _) => t.clone(),
                        (None, Some(f)) => read_file(f)?,
                        (None, None) => anyhow::bail!("give --text or --file"),
                    };
                    let b: Bot = c.send(
                        "POST",
                        &format!("/api/bots/{bot}/notes/append"),
                        json!({"text": text}),
                    )?;
                    println!("bot {}: notes appended (revision {})", b.name, b.notes_rev);
                    return Ok(());
                }
            };
            let text = read_file(file)?;
            let v: Value = c.send(
                "POST",
                &format!("/api/bots/{bot}/notes/archive"),
                json!({"text": text}),
            )?;
            if *json {
                return print_json(&v);
            }
            println!(
                "{}  {}  appended",
                short(&v["version"]),
                v["path"].as_str().unwrap_or("")
            );
            if let Some(url) = v["url"].as_str() {
                println!("{url}");
            }
        }
        BotCmd::Access { command } => run_access(c, command.clone())?,
        BotCmd::Channel {
            command: ChannelCmd::Telegram { command },
        } => run_telegram_channel(c, command)?,
        BotCmd::Rename {
            name,
            new_name,
            why,
            owner_ref,
        } => {
            let r: Value = c.send(
                "POST",
                &format!("/api/bots/{name}/rename"),
                json!({"to": new_name, "why": why, "owner_ref": owner_ref}),
            )?;
            let m = &r["moved"];
            println!(
                "bot {name} renamed to {}: {} task owner(s), {} rule(s), {} routine(s), {} attached doc(s) moved",
                r["bot"]["name"].as_str().unwrap_or(new_name),
                m["tasks"],
                m["rules"],
                m["routines"],
                r["docs"].as_array().map_or(0, Vec::len),
            );
            for w in r["warnings"].as_array().into_iter().flatten() {
                eprintln!("warning: {}", w.as_str().unwrap_or_default());
            }
        }
        BotCmd::Pause { name } | BotCmd::Resume { name } => {
            let action = match command {
                BotCmd::Pause { .. } => "pause",
                _ => "resume",
            };
            let b: Bot = c.send("POST", &format!("/api/bots/{name}/{action}"), json!({}))?;
            println!("bot {}: {action} ({})", b.name, b.state);
        }
        BotCmd::Stop { name, ctx, .. } | BotCmd::Reset { name, ctx, .. } => {
            let action = match command {
                BotCmd::Stop { .. } => "stop",
                _ => "reset",
            };
            let key = ctx.key();
            let b: Bot = c.send(
                "POST",
                &format!("/api/bots/{name}/{action}"),
                json!({"context": key}),
            )?;
            match key {
                Some(k) => println!("bot {}: {action} context {k} ({})", b.name, b.state),
                None => println!("bot {}: {action} ({})", b.name, b.state),
            }
        }
        BotCmd::Contexts { name, json } => {
            let list: Vec<crate::bot_context::BotContext> =
                c.get(&format!("/api/bots/{name}/contexts"), &[])?;
            if *json {
                return print_json(&list);
            }
            if list.is_empty() {
                println!("(no contexts yet)");
            }
            for x in &list {
                println!("{}", format_context(x));
            }
        }
        BotCmd::Archive { name, transfer_to } => {
            let r: crate::bot_archive::Change = c.send(
                "POST",
                &format!("/api/bots/{name}/archive"),
                json!({"transfer_to": transfer_to}),
            )?;
            print_archive("archive", &r);
        }
        BotCmd::Unarchive { name } => {
            let r: crate::bot_archive::Change =
                c.send("POST", &format!("/api/bots/{name}/unarchive"), json!({}))?;
            print_archive("unarchive", &r);
        }
    }
    Ok(())
}

/// `axe bot archive` / `unarchive` output: what was turned off or back on.
fn print_archive(action: &str, r: &crate::bot_archive::Change) {
    let list = |l: &[String]| {
        if l.is_empty() {
            "-".to_string()
        } else {
            l.join(", ")
        }
    };
    let archive = action == "archive";
    println!("bot {}: {action}d", r.bot);
    if archive {
        println!("  state       {} -> paused", r.state);
        if let Some(run) = r.live_run {
            println!("  live run    {run} killed");
        }
        if let Some(to) = &r.transfer_to {
            println!("  transferred {} -> {to}", r.transferred.describe());
        }
        println!("  wakes       {} cancelled", r.wakes);
        println!("  schedules   paused: {}", list(&r.schedules));
        println!(
            "  telegram    {}",
            r.telegram
                .as_deref()
                .map_or("-".into(), |s| format!("{s} -> disabled"))
        );
    } else {
        println!("  state       {}", r.state);
        println!("  wakes       {} queued while archived, dropped", r.wakes);
        println!("  schedules   resumed: {}", list(&r.schedules));
        println!("  services    started: {}", list(&r.services));
        println!(
            "  telegram    {}",
            r.telegram
                .as_deref()
                .map_or("-".into(), |s| format!("back {s}"))
        );
    }
}

/// `axe label rename` output: rows per table, then the doc store part.
fn print_label_rename(r: &Value) {
    let m = &r["renamed"];
    let (from, to) = (
        m["from"].as_str().unwrap_or_default(),
        m["to"].as_str().unwrap_or_default(),
    );
    if m["dry_run"].as_bool().unwrap_or(false) {
        println!("dry run: label {from} -> {to} would move:");
    } else {
        println!("label {from} renamed to {to}:");
    }
    for (table, n) in m["tables"].as_object().into_iter().flatten() {
        println!("  {table:<22} {n}");
    }
    let docs = &m["docs"];
    if docs.is_null() {
        println!("  docs: no doc store");
        return;
    }
    let list = |k: &str| docs[k].as_array().cloned().unwrap_or_default();
    println!(
        "  docs                   {} under {from}/ -> {to}/",
        list("docs").len()
    );
    println!(
        "  attachments            {} path(s) moved, label:{from} -> label:{to} holds {}",
        list("attachments").len(),
        docs["label_attachments"]
    );
    for a in list("attachments") {
        println!(
            "    {} {}",
            a["scope"].as_str().unwrap_or_default(),
            a["path"].as_str().unwrap_or_default()
        );
    }
    for p in list("docs") {
        println!("    {}", p.as_str().unwrap_or_default());
    }
    if let Some(v) = docs["version"].as_str() {
        println!("  doc store version      {v}");
    }
}

/// The sections of `axe --help`, each a list of top-level commands. Every
/// visible command is in exactly one section (a test checks it).
const HELP_SECTIONS: &[(&str, &[&str])] = &[
    (
        "Primitives",
        &[
            "task",
            "bot",
            "chat",
            "tg",
            "rc",
            "service",
            "tunnel",
            "shell",
            "goal",
            "routine",
            "rule",
            "ask",
            "form",
            "subscription",
            "inbox",
            "pin",
        ],
    ),
    (
        "Store",
        &[
            "blob",
            "doc",
            "widget",
            "context",
            "workspace",
            "repo",
            "transcribe",
        ],
    ),
    (
        "Ops and admin",
        &[
            "mono",
            "server",
            "node",
            "stt",
            "admission",
            "runtimes",
            "housekeeping",
            "telemetry",
            "report",
            "config",
            "setup",
            "init",
            "backup",
            "web",
            "token",
            "iam",
            "usage",
            "stats",
            "label",
            "skill",
            "upgrade",
            "call",
            "mcp",
        ],
    ),
];

/// The CLI: the derived commands, with `--help` listing them by section.
pub(crate) fn command() -> clap::Command {
    let cmd = Cli::command();
    let width = HELP_SECTIONS
        .iter()
        .flat_map(|(_, names)| names.iter())
        .map(|n| n.len())
        .max()
        .unwrap_or(0);
    let mut listing = String::new();
    for (heading, names) in HELP_SECTIONS {
        listing.push_str(&format!("{heading}:\n"));
        for name in *names {
            let about = cmd
                .find_subcommand(name)
                .and_then(|s| s.get_about())
                .map(|a| a.to_string())
                .unwrap_or_default();
            listing.push_str(&format!("  {name:<width$}  {about}\n"));
        }
        listing.push('\n');
    }
    let template = format!(
        "{{about-with-newline}}\n{{usage-heading}} {{usage}}\n\n{listing}Options:\n{{options}}\n\n\
         Every noun takes the same verbs where they apply: add, list, show, set,\n\
         rm, log; other verbs are the noun's own actions (task done, goal activate).\n\
         Run `axe <command> --help` for a command's details."
    );
    cmd.help_template(template)
}

/// The command a usage error is about: the deepest subcommand the words of
/// `args` (after the binary name) name, skipping flags and their values.
fn error_path(root: &clap::Command, args: &[String]) -> Vec<String> {
    let mut path = vec![root.get_name().to_string()];
    let mut cmd = root;
    let mut words = args.iter();
    while let Some(w) = words.next() {
        if w == "--" {
            break;
        }
        if w.starts_with('-') {
            // A flag of the command so far that takes a value: skip it.
            let name = w.trim_start_matches('-');
            let takes_value = !w.contains('=')
                && cmd.get_arguments().any(|a| {
                    (a.get_long() == Some(name)
                        || a.get_short().map(String::from).as_deref() == Some(name))
                        && a.get_action().takes_values()
                });
            if takes_value {
                words.next();
            }
            continue;
        }
        match cmd.find_subcommand(w) {
            Some(sub) => {
                path.push(sub.get_name().to_string());
                cmd = sub;
            }
            None => break,
        }
    }
    path
}

/// What a usage error adds to clap's message: the subcommands or flags the
/// command takes and the `--help` to read. It never guesses what was meant.
fn error_guide(root: &clap::Command, path: &[String]) -> String {
    let mut cmd = root;
    for name in &path[1..] {
        cmd = cmd.find_subcommand(name).expect("path from error_path");
    }
    let full = path.join(" ");
    let mut out = String::new();
    // One short line per entry: the first line, cut at 100 characters.
    let first_line = |s: Option<&clap::builder::StyledStr>| {
        let line = s
            .map(|s| s.to_string().lines().next().unwrap_or("").to_string())
            .unwrap_or_default();
        match line.char_indices().nth(100) {
            Some((i, _)) => format!("{}…", line[..i].trim_end()),
            None => line,
        }
    };
    if path.len() == 1 {
        // The top level: the sections of `axe --help`, names only.
        for (heading, names) in HELP_SECTIONS {
            out.push_str(&format!("{heading}: {}\n", names.join(", ")));
        }
        out.push_str("Run `axe --help` for details, or `axe <command> --help` for one command.\n");
        return out;
    }
    let subs: Vec<&clap::Command> = cmd
        .get_subcommands()
        .filter(|s| !s.is_hide_set() && s.get_name() != "help")
        .collect();
    if !subs.is_empty() {
        out.push_str(&format!("`{full}` takes these subcommands:\n"));
        let width = subs.iter().map(|s| s.get_name().len()).max().unwrap_or(0);
        for s in &subs {
            let about = first_line(s.get_about());
            out.push_str(&format!("  {:<width$}  {about}\n", s.get_name()));
        }
        out.push_str(&format!(
            "Run `{full} --help` for details, or `{full} <subcommand> --help` for one subcommand.\n"
        ));
        return out;
    }
    let args: Vec<&clap::Arg> = cmd
        .get_arguments()
        .filter(|a| {
            !a.is_hide_set()
                && !a.is_global_set()
                && !matches!(a.get_id().as_str(), "help" | "version")
        })
        .collect();
    if !args.is_empty() {
        out.push_str(&format!("`{full}` takes:\n"));
        let spec = |a: &clap::Arg| {
            let value = a
                .get_value_names()
                .and_then(|v| v.first())
                .map(|v| v.to_string())
                .unwrap_or_else(|| a.get_id().as_str().to_uppercase());
            match a.get_long() {
                None => format!("<{value}>"),
                Some(l) if a.get_action().takes_values() => format!("--{l} <{value}>"),
                Some(l) => format!("--{l}"),
            }
        };
        let rows: Vec<(String, String)> = args
            .iter()
            .map(|a| {
                let mut help = first_line(a.get_help());
                if a.is_required_set() {
                    help = if help.is_empty() {
                        "(required)".into()
                    } else {
                        format!("(required) {help}")
                    };
                }
                (spec(a), help)
            })
            .collect();
        let width = rows.iter().map(|(s, _)| s.len()).max().unwrap_or(0);
        for (spec, help) in rows {
            out.push_str(format!("  {spec:<width$}  {help}").trim_end());
            out.push('\n');
        }
    }
    out.push_str(&format!("Run `{full} --help` for details.\n"));
    out
}

/// Parses the command line. A usage error prints clap's message, then what
/// the command takes and the `--help` to read, and exits 2.
fn parse_cli() -> Cli {
    let mut root = command();
    // Built, so every subcommand also lists the global flags (`--actor`).
    root.build();
    let matches = root
        .clone()
        .try_get_matches()
        .and_then(|m| Cli::from_arg_matches(&m));
    match matches {
        Ok(cli) => cli,
        Err(e) => {
            use clap::error::ErrorKind;
            if matches!(
                e.kind(),
                ErrorKind::DisplayHelp
                    | ErrorKind::DisplayVersion
                    | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
            ) {
                e.exit();
            }
            let args: Vec<String> = std::env::args().skip(1).collect();
            let guide = error_guide(&root, &error_path(&root, &args));
            let msg = e.render();
            if std::io::IsTerminal::is_terminal(&std::io::stderr()) {
                eprint!("{}\n{guide}", msg.ansi());
            } else {
                eprint!("{msg}\n{guide}");
            }
            std::process::exit(2);
        }
    }
}

pub fn run() -> Result<()> {
    let cli = parse_cli();
    match &cli.cmd {
        Cmd::Skill { command } => return run_skill(command),
        // A self-upgrading node asks the build it fetched (no side effects).
        Cmd::Node {
            handoff_level: true,
            ..
        } => {
            println!("{}", crate::self_upgrade::HANDOFF_LEVEL);
            return Ok(());
        }
        Cmd::Upgrade {
            version,
            channel,
            check,
            cargo,
        } => {
            return crate::upgrade::upgrade(&crate::upgrade::Options {
                version: version.clone(),
                channel: channel.as_deref().map(str::parse).transpose()?,
                check: *check,
                cargo: *cargo,
            })
        }
        Cmd::Pty {
            cols, rows, owner, ..
        } => return Ok(axe_node::pty::serve_stdio(*cols, *rows, *owner)?),
        Cmd::Mcp {} => {
            let client = Client::from_env(cli.actor.clone());
            return crate::mcp::serve_stdio(&client);
        }
        _ => {}
    }
    crate::skill::auto_refresh();
    // Long-running commands never reach the hint.
    let check = match cli.cmd {
        Cmd::Server { .. } | Cmd::Node { command: None, .. } | Cmd::Mono { .. } => {
            crate::upgrade::Check::Off
        }
        _ => crate::upgrade::Check::start(),
    };
    let result = run_cmd(&cli);
    check.finish();
    // The server is past this CLI's protocol level: the hint, and exit 2.
    if let Some(u) = result
        .as_ref()
        .err()
        .and_then(crate::version::UpgradeRequired::of)
    {
        eprintln!("axe: {}", u.hint());
        std::process::exit(2);
    }
    result
}

/// Milliseconds since 1970 of `--since` and `--until`: a time, or how long ago.
fn telemetry_time(s: &str) -> std::result::Result<i64, String> {
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(s) {
        return Ok(t.timestamp_millis());
    }
    match axe_core::bot::parse_duration(s) {
        Ok(ago) => Ok(chrono::Utc::now().timestamp_millis() - ago * 1000),
        Err(_) => Err("a time (2026-01-05T10:15:00Z) or how long ago (10m, 2h)".into()),
    }
}

/// `axe telemetry inspect`: the kept lines, oldest first, or the batches
/// that wait to be sent.
fn print_telemetry(
    json: bool,
    since: Option<i64>,
    until: Option<i64>,
    outgoing: bool,
) -> Result<()> {
    use std::io::Write as _;
    let cfg = Config::load(&config::default_path()?)?.telemetry;
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    if !json {
        let state = match axe_core::telemetry::off_because(&cfg) {
            None => "on".to_string(),
            Some(why) => format!("off ({why})"),
        };
        // A reader that stops early (`| head`) is not an error.
        let _ = writeln!(
            out,
            "Recording: {state}. Files: {}. Sending: {}.",
            config::expand_tilde(&cfg.dir).display(),
            axe_core::telemetry::send::describe(&cfg)
        );
    }
    if outgoing {
        for (process, mut batch) in axe_core::telemetry::send::waiting(&cfg) {
            batch["process"] = json!(process);
            let text = match json {
                true => batch.to_string(),
                false => serde_json::to_string_pretty(&batch)?,
            };
            if writeln!(out, "{text}").is_err() {
                return Ok(());
            }
        }
        let _ = out.flush();
        return Ok(());
    }
    for (process, mut row) in axe_core::telemetry::read(&cfg) {
        let at = telemetry_at(&row);
        if since.is_some_and(|t| at < t) || until.is_some_and(|t| at >= t) {
            continue;
        }
        row["process"] = json!(process);
        let line = match json {
            true => row.to_string(),
            false => axe_core::telemetry::report::line_text(&row),
        };
        if writeln!(out, "{line}").is_err() {
            return Ok(());
        }
    }
    let _ = out.flush();
    Ok(())
}

/// When a line was, in milliseconds since 1970.
fn telemetry_at(row: &Value) -> i64 {
    row["at"].as_i64().unwrap_or(0) * 1000 + row["at_ms"].as_i64().unwrap_or(0)
}

/// What `axe node` needs to replace itself (`[node] auto_upgrade`,
/// `self_upgrade.rs`): its binary, and what the process it replaced
/// handed over.
struct NodeExe {
    exe: std::path::PathBuf,
    handoff: Option<crate::self_upgrade::Handoff>,
}

/// The client `axe node` works with: a node that joined with its own key
/// (`axe node join`, `node_identity::path()`) signs each request with it
/// and raises its reconnect epoch for this start; else `$AXE_TOKEN` or the
/// token file. `$AXE_TOKEN` set wins over the identity.
///
/// A 401 then says what this node lacks: for a node by its own key, that
/// the server no longer takes it (removed, key revoked); for a node with
/// neither an identity nor an API key, that its identity file is missing
/// (never only "set AXE_TOKEN": task 4237).
fn node_client() -> Result<Client> {
    let client = Client::from_env("dispatcher".into());
    if std::env::var("AXE_TOKEN").is_ok_and(|t| !t.trim().is_empty()) {
        return Ok(client);
    }
    let at = axe_core::node_identity::path();
    let Some(mut id) = axe_core::node_identity::Identity::load(&at)? else {
        if client.token()?.is_some() {
            return Ok(client);
        }
        return Ok(client.on_unauthorized(format!(
            "this node has no identity file ({}) and no API key: join this host with              `axe node join <server> <code>` (Axe Desktop puts its node's file back at its              next start: Settings → Local Node → Retry), or set AXE_TOKEN or AXE_TOKEN_FILE              to a node key",
            at.display()
        )));
    };
    if id.name.is_none() {
        return Ok(client);
    }
    let epoch = id.next_epoch(&at)?;
    let client = match (
        &id.server,
        std::env::var("AXE_SERVER").ok().filter(|s| !s.is_empty()),
    ) {
        (Some(server), None) => Client::at(server.clone(), "dispatcher".into()),
        _ => client,
    };
    axe_core::info!(
        "axe node: node {} by its own key ({}), reconnect epoch {epoch}",
        id.name.as_deref().unwrap_or_default(),
        at.display()
    );
    let hint = format!(
        "the server does not take node {}'s own key ({}): the node was removed there or \
         its key revoked: join this host again (`axe node join <server> <code>`; Axe \
         Desktop joins again at its next start: Settings → Local Node → Retry)",
        id.name.as_deref().unwrap_or_default(),
        at.display()
    );
    Ok(client.with_identity(id).on_unauthorized(hint))
}

/// A panic in `axe node` is logged too, then reported as before.
fn node_panics_to_log() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        axe_core::error!("axe node: panic: {info}");
        prev(info);
    }));
}

/// `axe node`'s body, until `stop` (or, with `once`, one pass). `client`
/// is the server to work for; `None` is `$AXE_SERVER`. `exe`: the node may
/// re-exec itself (not `axe mono`).
fn run_node(
    cfg: &Config,
    once: bool,
    reconcile_note: Option<&str>,
    client: Option<Client>,
    stop: Arc<AtomicBool>,
    exe: Option<NodeExe>,
) -> Result<()> {
    use crate::self_upgrade::check_start;
    // Runs, logins and probes find the node's own harness CLIs
    // first (task 2735); set before any thread starts.
    let cli_bin = cfg.cli_dir().join("bin");
    crate::harness_cli::put_first_on_path(&cli_bin);
    // A node an app starts (Axe.app, Axe Edge.app) puts that app's own
    // `axe` before everything: its runs never call another install's.
    let mut path_prefix = Vec::new();
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|e| crate::self_upgrade::app_bin_dir(&e))
    {
        crate::harness_cli::put_first_on_path(&dir);
        path_prefix.push(dir);
    }
    path_prefix.push(cli_bin);
    // Keep those bin dirs first even when a child spawns `zsh` (which
    // unconditionally sources `~/.zshenv`, e.g. rustup's `. "$HOME/.cargo/env"`)
    // or `bash` with `BASH_ENV`.
    if let Err(e) = crate::shell_env::install(&cfg.cli_dir().join("shell"), &path_prefix) {
        axe_core::warn!("axe node: shell env: {e:#}");
    }
    let path = exe.as_ref().map(|e| e.exe.clone());
    let handoff = exe.as_ref().and_then(|e| e.handoff.clone());
    let client = match client {
        Some(c) => c,
        None => node_client()?,
    };
    if once || reconcile_note.is_some() {
        // Gone in a moment: nothing to send from here.
    } else {
        axe_core::telemetry::send::through(client.clone());
    }
    // Task runs the previous process handed over across its re-exec.
    let handed: Vec<crate::self_upgrade::HandedRun> = handoff
        .as_ref()
        .map(|h| h.runs().to_vec())
        .unwrap_or_default();
    let handed_ids: Vec<i64> = handed.iter().map(|r| r.run_id).collect();
    // The node owns the runtime registry: a broken `[runtimes] dir`
    // stops it here, not the server or the CLI.
    let opened = crate::runtime::Registry::load(cfg)
        .context("runtimes")
        .and_then(|_| {
            // A long-running node waits for an unreachable server; one
            // pass or a reconcile fails at once.
            crate::node_link::Store::open_adopting(
                cfg,
                client,
                Arc::clone(&stop),
                reconcile_note,
                &handed_ids,
                !once && reconcile_note.is_none(),
            )
        });
    // After a self-upgrade, every step up to `register` is the new build's
    // start check: a failure puts the old binary back and re-execs it.
    let store = check_start(path.as_deref(), handoff.as_ref(), opened)?;
    if reconcile_note.is_some() {
        println!("node reconciled; start `axe node` to resume admissions");
        return Ok(());
    }
    signal_hook::flag::register(signal_hook::consts::SIGUSR1, Arc::clone(&store.draining))?;
    let started = store.start_control(cfg);
    check_start(path.as_deref(), handoff.as_ref(), started)?;
    let keeper_client = store.client.as_actor("housekeeper");
    let mut dispatcher = crate::dispatch::Dispatcher::new(cfg.clone(), store);
    if let Some(exe) = &path {
        if cfg.node.auto_upgrade != config::AutoUpgrade::Off && !once {
            let at = exe.clone();
            dispatcher = dispatcher.with_self_upgrade(
                exe.clone(),
                Arc::new(move |tag: &str| crate::upgrade::stage(tag, &at)),
            );
        }
    }
    if let Some(h) = &handoff {
        dispatcher.handed(h);
    }
    dispatcher.adopt(&handed)?;
    let keeper = crate::housekeeping::start(
        cfg,
        keeper_client,
        dispatcher.admission(),
        Arc::clone(&stop),
    )?;
    let result = dispatcher.run(once, Arc::clone(&stop));
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    // Finishes the candidate in progress, so no removal is cut short.
    let _ = keeper.join();
    // Drained for a self-upgrade: swap the binary in and become it.
    if result.is_ok() {
        if let Some(ready) = dispatcher.take_upgrade() {
            let e = ready.swap_and_exec();
            // No exec worked: the runs it handed over end as a drain abort.
            dispatcher.handoff_failed();
            return Err(e);
        }
    }
    result
}

/// Whether `axe mono` runs with no auth: `--no-auth` or `[server] no_auth`
/// always, else on a loopback address unless `--auth` (task 2992).
fn mono_no_auth(loopback: bool, no_auth: bool, auth: bool, cfg_no_auth: bool) -> bool {
    no_auth || (!auth && (loopback || cfg_no_auth))
}

/// `axe mono`: the server on a thread and the node on this one. Ctrl-C
/// stops the node first and the server after it, so the node's last calls
/// still reach it; the server stopping on its own stops the node.
fn run_mono(listen: &str, no_auth: bool, auth: bool, actor: &str) -> Result<()> {
    let config_path = config::default_path()?;
    let cfg = Config::load(&config_path)?;
    axe_core::log::init(&cfg.log, "mono")?;
    notice_and_question(&cfg.telemetry, actor, At::Mono);
    let _telemetry = axe_core::telemetry::start(&cfg.telemetry, "mono");
    mono(listen, no_auth, auth, config_path, cfg)
        .inspect_err(|_| axe_core::telemetry::ended_with_error())
}

fn mono(
    listen: &str,
    no_auth: bool,
    auth: bool,
    config_path: std::path::PathBuf,
    mut cfg: Config,
) -> Result<()> {
    use std::net::ToSocketAddrs;
    use std::sync::atomic::Ordering;
    if !config_path.exists() {
        println!(
            "axe mono: no config at {}; using the built-in defaults (`axe init` writes a starter)",
            config_path.display()
        );
    }
    let addrs: Vec<std::net::SocketAddr> = listen
        .to_socket_addrs()
        .with_context(|| format!("resolve listen address {listen}"))?
        .collect();
    let loopback = !addrs.is_empty() && addrs.iter().all(|a| a.ip().is_loopback());
    let open = mono_no_auth(loopback, no_auth, auth, cfg.server.no_auth);
    // `--auth` wins over `[server] no_auth`.
    cfg.server.no_auth = open && cfg.server.no_auth;
    let db_path = db::default_path()?;
    if let Some(dir) = db_path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    if !open {
        let token_path = config::token_path()?;
        if ensure_owner_key(&db_path, &token_path)? {
            println!(
                "axe mono: wrote a new owner API key to {}",
                token_path.display()
            );
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&stop))?;
    signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&stop))?;
    let (ready_tx, ready) = std::sync::mpsc::channel();
    let node_db = db_path.clone();
    let opts = server::Options {
        listen: listen.to_string(),
        config_path,
        db_path,
        no_auth: open,
        ready: Some(ready_tx),
        localhost_domain: loopback,
    };
    let server_stop = Arc::new(AtomicBool::new(false));
    let server = {
        let (cfg, stop, server_stop) = (cfg.clone(), Arc::clone(&stop), Arc::clone(&server_stop));
        std::thread::spawn(move || {
            let r = server::run(opts, cfg, server_stop);
            stop.store(true, Ordering::SeqCst);
            r
        })
    };
    let addr = match ready.recv() {
        Ok(a) => a,
        // The server stopped before it listened: its error says why.
        Err(_) => {
            return match server.join() {
                Ok(r) => r.and_then(|()| anyhow::bail!("axe server stopped before it listened")),
                Err(_) => anyhow::bail!("axe server panicked"),
            }
        }
    };
    let url = mono_url(addr);
    // On loopback with no `[server] domain` the server takes
    // `localhost:<port>` (`localhost_domain`): the portal is opened there,
    // so its sign-in cookie, blob (`b.localhost`) and tunnel
    // (`t-<id>.localhost`) links all share one host.
    let portal = match (&cfg.server.domain, loopback) {
        (None, true) => format!("http://localhost:{}", addr.port()),
        _ => url.clone(),
    };
    println!("axe mono: portal at {portal}");
    // The node signs in with its own key (`node:default`, the node role),
    // never the owner's token, which its runs would otherwise inherit.
    let client = Client::at(url.clone(), "dispatcher".into());
    let client = match db::open(&node_db)
        .and_then(|c| axe_core::iam::bootstrap_node_key(&c, axe_core::remote::epoch()))
    {
        Ok(key) => client.with_token(&key),
        Err(e) => {
            axe_core::warn!("axe mono: no node key ({e:#}); the node uses the owner token");
            client
        }
    };
    if !open {
        // One sign-in for this browser; `axe web login-link` makes more.
        match Client::at(url.clone(), "owner".into()).send::<Value>(
            "POST",
            "/api/login-links",
            json!({}),
        ) {
            Ok(v) => println!(
                "axe mono: sign in once at {}",
                v["url"].as_str().unwrap_or("?")
            ),
            Err(e) => axe_core::warn!("axe mono: no login link ({e:#}); run `axe web login-link`"),
        }
    }
    std::io::Write::flush(&mut std::io::stdout())?;
    {
        let client = Client::at(url.clone(), "owner".into());
        std::thread::spawn(move || {
            print_mono_checklist(client, std::time::Duration::from_secs(15))
        });
    }
    let node = run_node(&cfg, false, None, Some(client), Arc::clone(&stop), None);
    server_stop.store(true, Ordering::SeqCst);
    let served = server
        .join()
        .unwrap_or_else(|_| Err(anyhow::anyhow!("axe server panicked")));
    node.context("axe node")?;
    served.context("axe server")?;
    println!("axe mono: stopped");
    Ok(())
}

/// `axe setup`'s checklist, with where to act on it.
fn setup_text(s: axe_core::setup::Setup) -> String {
    let mut out = axe_core::setup::render(&s);
    if s.steps.iter().any(|st| st.state != axe_core::setup::DONE) {
        out.push_str(
            "Set up from the portal's Bots and Runtimes views, or `axe bot add atlas` (your first \
             bot owns your tasks, routines and services: pass --owner bot:atlas from a shell), \
             `axe runtimes add` and `axe bot channel telegram connect`.\n",
        );
    }
    out.push_str(
        "More machines: `axe node code` mints a 10-minute join code; run the `axe node join \
         <server> <code>` line it prints on the new host (`axe node list` shows every node).\n",
    );
    out
}

/// Prints the setup checklist once the in-process node has reported, or
/// after `wait` without it (`axe mono`'s start).
fn print_mono_checklist(client: Client, wait: std::time::Duration) {
    let start = std::time::Instant::now();
    loop {
        let s: Option<axe_core::setup::Setup> = client
            .get::<Value>("/api/setup", &[])
            .ok()
            .and_then(|v| serde_json::from_value(v).ok());
        let node_done = s.as_ref().is_some_and(|s| {
            s.steps
                .iter()
                .any(|st| st.id == "node" && st.state == axe_core::setup::DONE)
        });
        if node_done || start.elapsed() >= wait {
            if let Some(s) = s {
                println!("axe mono: setup (`axe setup` shows it again)");
                print!("{}", setup_text(s));
                let _ = std::io::Write::flush(&mut std::io::stdout());
            }
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
}

/// The portal address to open: an unspecified listen address (`0.0.0.0`,
/// `::`) is reached on this machine's loopback.
fn mono_url(addr: std::net::SocketAddr) -> String {
    let mut addr = addr;
    if addr.ip().is_unspecified() {
        addr.set_ip(match addr {
            std::net::SocketAddr::V4(_) => std::net::Ipv4Addr::LOCALHOST.into(),
            std::net::SocketAddr::V6(_) => std::net::Ipv6Addr::LOCALHOST.into(),
        });
    }
    format!("http://{addr}")
}

/// A random 64-hex-digit token in a new 0600 file.
/// `axe mono --auth`: the CLI's token file (`token_path`) holds a live
/// owner API key of the database at `db_path`, minted (label `mono`) and
/// written when it does not. Returns whether it wrote one. The server has
/// no instance token: the owner signs in with a `tokens` row like anyone.
fn ensure_owner_key(db_path: &std::path::Path, token_path: &std::path::Path) -> Result<bool> {
    let conn = db::open(db_path)?;
    let now = axe_core::remote::epoch();
    if let Some(secret) = config::read_token(token_path)? {
        let live = axe_core::iam::resolve(&conn, &secret, now)?;
        if live.is_some_and(|t| {
            t.kind == axe_core::iam::API_KEY && t.principal == axe_core::iam::OWNER
        }) {
            return Ok(false);
        }
    }
    let (_, secret) = axe_core::iam::mint(
        &conn,
        &axe_core::iam::NewToken {
            principal: axe_core::iam::OWNER.into(),
            kind: axe_core::iam::API_KEY.into(),
            label: Some("mono".into()),
            ..Default::default()
        },
        &axe_core::iam::By::system(),
        now,
    )?;
    write_token_file(token_path, &secret)?;
    Ok(true)
}

fn write_token_file(path: &std::path::Path, token: &str) -> Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("write {}", path.display()))?;
    writeln!(f, "{token}")?;
    Ok(())
}

fn run_skill(command: &SkillCmd) -> Result<()> {
    match command {
        SkillCmd::Install {
            dir,
            force,
            no_link,
        } => {
            for line in crate::skill::install(dir.as_deref(), *force, *no_link)? {
                println!("{line}");
            }
        }
        SkillCmd::Show {
            page: Some(page), ..
        } => print!("{}", crate::skill::page(page)?),
        SkillCmd::Show { page: None, dir } => {
            println!("{}", crate::skill::status(dir.as_deref())?)
        }
    }
    Ok(())
}

fn run_cmd(cli: &Cli) -> Result<()> {
    let client = || Client::from_env(cli.actor.clone()).retrying(crate::client::retry_budget());

    match &cli.cmd {
        Cmd::Task { command } => run_task(&client, command)?,
        Cmd::Bot { command } => run_bot(&client(), command)?,
        Cmd::Chat { command } => run_chat(&client(), &cli.actor, command)?,
        Cmd::Rc {
            client: target,
            timeout,
            consent_timeout,
            no_wait,
            reason,
            command,
        } => run_rc(
            &client(),
            target.as_deref(),
            *timeout,
            *consent_timeout,
            *no_wait,
            reason.as_deref(),
            command.clone(),
        )?,
        Cmd::Tg { bot, command } => {
            let bot = bot
                .as_deref()
                .filter(|b| !b.is_empty())
                .context("give --bot NAME or set $AXE_BOT")?;
            run_tg(&client(), bot, command)?;
        }
        Cmd::Blob { command } => run_blob(&client(), command)?,
        Cmd::Doc { command } => run_doc(&client(), command)?,
        Cmd::Widget { command } => crate::widget::run(&client, command)?,
        Cmd::Context {
            command: ContextCmd::Explain { id, bot, json },
        } => {
            let c = client();
            if let Some(name) = bot {
                let b: crate::bot::Bot = c.get(&format!("/api/bots/{name}"), &[])?;
                let res = crate::context::resolve(&c, &crate::context::bot_scopes(&b), &[])?;
                if *json {
                    print_json(&res)?;
                } else {
                    print!("{}", crate::context::explain(&res));
                }
                return Ok(());
            }
            let id = id.expect("clap requires an id without --bot");
            let t: db::Task = c.get(&axe_service::ops::task::SHOW.url(&[&id.to_string()]), &[])?;
            // The repos' own skills are read from the run workspace when it is
            // on this machine; without a config only the store is consulted.
            let cfg = config::default_path()
                .ok()
                .filter(|p| p.exists())
                .and_then(|p| Config::load(&p).ok());
            let res = crate::run_workspace::explain(cfg.as_ref(), &t, &c)?;
            if *json {
                print_json(&res)?;
            } else {
                print!("{}", crate::context::explain(&res));
            }
        }
        Cmd::Workspace {
            command,
            target,
            dir,
            force,
            verbose,
        } => {
            let cfg = Config::load(&config::default_path()?)?;
            let client = || {
                Client::from_env(cli.actor.clone())
                    .fail_fast(std::time::Duration::from_secs(WORKSPACE_DNS_SECS))
            };
            match (command, target) {
                (Some(WorkspaceCmd::Sync { dir, verbose }), _) => {
                    crate::trace::set_level(*verbose);
                    let dir = crate::workspace::find(dir.as_deref())?;
                    crate::workspace::sync(&client(), &cfg, &dir)?;
                }
                (None, Some(t)) => {
                    crate::trace::set_level(*verbose);
                    let t = crate::workspace::Target::parse(t);
                    let dir = crate::workspace::build(&client(), &cfg, &t, dir.as_deref(), *force)?;
                    println!("{}", dir.display());
                }
                (None, None) => anyhow::bail!("name a task id or bot name, or `sync`"),
            }
        }
        Cmd::Goal { command } => run_goal(&client(), command)?,
        Cmd::Ask { command } => run_ask(&client(), command)?,
        Cmd::Subscription { command } => run_subscription(&client(), command)?,
        Cmd::Rule { command } => run_rule(&client(), command.clone())?,
        Cmd::Repo {
            command: RepoCmd::Sync { name, dir },
        } => repo_sync(name, dir.clone())?,
        Cmd::Repo { command } => run_repo(&client(), command.clone())?,
        Cmd::Pin { command } => run_pin(&client(), command.clone())?,
        Cmd::Inbox { command } => run_inbox(&client(), command)?,
        Cmd::Service { command } => run_service(&client(), command.clone())?,
        Cmd::Tunnel { command } => run_tunnel(&client(), command.clone())?,
        Cmd::Shell(args) => run_shell(&client(), args)?,
        Cmd::Form { command } => run_form(&client(), command.clone())?,
        Cmd::Web { command } => run_web(&client(), command.clone())?,
        Cmd::Token { command } => run_token(&client(), command.clone())?,
        Cmd::Iam { command } => run_iam(&client(), command.clone())?,
        Cmd::Setup { json } => {
            let v: Value = client().get(&axe_service::ops::setup::SHOW.url(&[]), &[])?;
            match json {
                true => println!("{}", serde_json::to_string_pretty(&v)?),
                false => {
                    print!("{}", setup_text(serde_json::from_value(v)?));
                    crate::telemetry_cli::after_setup(&cli.actor);
                }
            }
        }
        Cmd::Routine { command } => {
            use axe_service::ops::routine as op;
            let c = client();
            let value: Value = match command {
                RoutineCmd::List {
                    owner,
                    label,
                    repo,
                    json,
                } => {
                    let labels = label.join(",");
                    let mut q: Vec<(&str, &str)> = Vec::new();
                    if !labels.is_empty() {
                        q.push(("label", &labels));
                    }
                    for (k, v) in [("owner", owner), ("repo", repo)] {
                        if let Some(v) = v {
                            q.push((k, v));
                        }
                    }
                    let v: Value = c.get(&op::LIST.url(&[]), &q)?;
                    if !*json {
                        let list = v.as_array().cloned().unwrap_or_default();
                        if list.is_empty() {
                            println!("no routines: add one with `axe routine add --file r.json`");
                        }
                        for r in &list {
                            println!("{}", format_routine(r));
                        }
                        return Ok(());
                    }
                    v
                }
                RoutineCmd::Show { id } => c.get(&op::SHOW.url(&[&id.to_string()]), &[])?,
                RoutineCmd::Add { file, uses, owner }
                | RoutineCmd::Set {
                    file, uses, owner, ..
                } => {
                    let mut template: crate::routine::Template =
                        serde_json::from_slice(&std::fs::read(file)?)?;
                    if let Some(u) = use_arg(uses, false)? {
                        template.uses = Some(u);
                    }
                    if let Some(o) = owner {
                        template.owner = Some(o.clone());
                    }
                    let (op, url) = match command {
                        RoutineCmd::Set { id, .. } => (&op::SET, op::SET.url(&[&id.to_string()])),
                        _ => (&op::ADD, op::ADD.url(&[])),
                    };
                    let save = op::Save {
                        template: serde_json::to_value(template)?,
                    };
                    c.send(op.method(), &url, serde_json::to_value(save)?)?
                }
                RoutineCmd::Tasks { id, before } | RoutineCmd::Log { id, before } => {
                    let op = if matches!(command, RoutineCmd::Tasks { .. }) {
                        &op::TASKS
                    } else {
                        &op::LOG
                    };
                    c.get(
                        &op.url(&[&id.to_string()]),
                        &[("before", &before.unwrap_or(i64::MAX).to_string())],
                    )?
                }
                RoutineCmd::Trigger { id, key } => c.send(
                    op::TRIGGER.method(),
                    &op::TRIGGER.url(&[&id.to_string()]),
                    serde_json::to_value(op::Trigger {
                        key: Some(key.clone()),
                    })?,
                )?,
                RoutineCmd::Pause { id } | RoutineCmd::Resume { id } | RoutineCmd::Rm { id } => {
                    let op = match command {
                        RoutineCmd::Pause { .. } => &op::PAUSE,
                        RoutineCmd::Resume { .. } => &op::RESUME,
                        _ => &op::RM,
                    };
                    c.send(op.method(), &op.url(&[&id.to_string()]), json!({}))?
                }
            };
            println!("{}", serde_json::to_string_pretty(&value)?);
        }
        Cmd::Server { listen, no_auth } => {
            let config_path = config::default_path()?;
            let cfg = Config::load(&config_path)?;
            axe_core::log::init(&cfg.log, "server")?;
            notice_and_question(&cfg.telemetry, &cli.actor, At::Daemon);
            let _telemetry = axe_core::telemetry::start(&cfg.telemetry, "server");
            if std::env::var_os("AXE_TOKEN_FILE").is_some_and(|p| !p.is_empty())
                && !*no_auth
                && !cfg.server.no_auth
            {
                axe_core::warn!(
                    "axe server: AXE_TOKEN_FILE is ignored: the server has no instance token any \
                     more; sign in with an API key (`axe token create`) or a login link \
                     (`axe web login-link` with the ops token beside the database)"
                );
            }
            let stop = Arc::new(AtomicBool::new(false));
            signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&stop))?;
            signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&stop))?;
            server::run(
                server::Options {
                    listen: listen.clone(),
                    config_path,
                    db_path: db::default_path()?,
                    no_auth: *no_auth,
                    ready: None,
                    localhost_domain: false,
                },
                cfg,
                stop,
            )
            .inspect_err(|_| axe_core::telemetry::ended_with_error())?;
        }
        Cmd::Mono {
            listen,
            no_auth,
            auth,
        } => run_mono(listen, *no_auth, *auth, &cli.actor)?,
        Cmd::Housekeeping { dry_run: _ } => {
            let cfg = Config::load(&config::default_path()?)?;
            let client = crate::client::Client::from_env("housekeeper".into());
            if !crate::housekeeping::once(&cfg, client)? {
                std::process::exit(1);
            }
        }
        Cmd::Node {
            command: Some(command),
            ..
        } => run_node_cmd(&client(), command.clone())?,
        Cmd::Stt { command } => run_stt_cmd(&client, command.clone())?,
        Cmd::Node {
            command: None,
            once,
            reconcile_note,
            ..
        } => {
            // Read before any thread starts: it clears the variable.
            let handoff = crate::self_upgrade::Handoff::take_env();
            // After a self-upgrade, the binary that was swapped; else this one.
            let swapped = match &handoff {
                Some(crate::self_upgrade::Handoff::Started { exe: Some(e), .. }) => Some(e.clone()),
                _ => None,
            };
            let exe = swapped
                .map(Ok)
                .unwrap_or_else(|| std::env::current_exe().and_then(|p| p.canonicalize()))
                .ok()
                .map(|exe| NodeExe {
                    exe,
                    handoff: handoff.clone(),
                });
            let loaded = config::default_path().and_then(|p| Config::load(&p));
            let cfg = crate::self_upgrade::check_start(
                exe.as_ref().map(|e| e.exe.as_path()),
                handoff.as_ref(),
                loaded,
            )?;
            axe_core::log::init(&cfg.log, "node")?;
            if !*once && reconcile_note.is_none() {
                notice_and_question(&cfg.telemetry, &cli.actor, At::Daemon);
            }
            let _telemetry = axe_core::telemetry::start(&cfg.telemetry, "node");
            if let Some(crate::self_upgrade::Handoff::Failed { to, .. }) = &handoff {
                let to = axe_core::telemetry::version_number(to);
                axe_core::telemetry::critical(
                    axe_core::telemetry::names::Problem::UpgradeFailed,
                    to,
                );
            }
            let stop = Arc::new(AtomicBool::new(false));
            signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&stop))?;
            signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&stop))?;
            node_panics_to_log();
            // Whatever stops the node also goes to its log (a supervisor
            // such as Desktop's LaunchAgent keeps stderr apart); `main`
            // prints it to stderr and exits non-zero.
            if let Err(e) = run_node(&cfg, *once, reconcile_note.as_deref(), None, stop, exe) {
                axe_core::error!("axe node: stopped: {e:#}");
                axe_core::telemetry::ended_with_error();
                return Err(e);
            }
        }
        Cmd::Telemetry { command } => match command {
            TelemetryCmd::Status { json } => crate::telemetry_cli::status(*json)?,
            TelemetryCmd::Set { switch, to } => {
                crate::telemetry_cli::set(&cli.actor, *switch, *to)?
            }
            TelemetryCmd::Ask => crate::telemetry_cli::ask_now(&cli.actor)?,
            TelemetryCmd::Inspect {
                json,
                since,
                until,
                outgoing,
            } => print_telemetry(*json, *since, *until, *outgoing)?,
        },
        Cmd::Report { command } => crate::telemetry_cli::report(&client, &cli.actor, command)?,
        Cmd::Config => {
            let cfg_path = config::default_path()?;
            let cfg = Config::load(&cfg_path)?;
            let domain = cfg.server.domain.as_deref();
            if let Some(w) = domain.and_then(axe_core::hosts::ip_domain_warning) {
                eprintln!("warning: {w}");
            }
            println!("# config: {}", cfg_path.display());
            println!("# db: {}", db::default_path()?.display());
            print!("{}", toml::to_string_pretty(&cfg)?);
        }
        Cmd::Init { print } => {
            if *print {
                print!("{}", config::STARTER);
                return Ok(());
            }
            let path = config::default_path()?;
            if path.exists() {
                anyhow::bail!(
                    "{} exists; `axe init --print` shows the starter config",
                    path.display()
                );
            }
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)
                    .with_context(|| format!("create {}", dir.display()))?;
            }
            Config::parse(config::STARTER)?;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .and_then(|mut f| std::io::Write::write_all(&mut f, config::STARTER.as_bytes()))
                .with_context(|| format!("write {}", path.display()))?;
            println!("wrote {}", path.display());
            let rt = Config::parse(config::STARTER)?
                .runtimes
                .path()
                .join("stub/runtime.toml");
            if !rt.exists() {
                if let Some(dir) = rt.parent() {
                    std::fs::create_dir_all(dir)
                        .with_context(|| format!("create {}", dir.display()))?;
                }
                std::fs::write(&rt, config::STARTER_RUNTIME)
                    .with_context(|| format!("write {}", rt.display()))?;
                println!("wrote {}", rt.display());
            }
            // Each line runs as printed from a shell (tests/init.rs): the
            // split server signs nobody in on loopback without `--no-auth`,
            // and a shell's task needs an owning bot.
            println!("first task, with the stub agent (no model):");
            println!("  axe server --no-auth &");
            println!("  axe bot add atlas");
            println!(
                "  axe task add --owner bot:atlas --label demo --title \"first task\" --agent stub"
            );
            println!("  axe node --once");
            println!("  axe task list --all");
            println!(
                "one machine: `axe mono` runs server and node in one process instead; another \
                 machine joins with `axe node code` here, then the `axe node join <server> \
                 <code>` line it prints, run there"
            );
            notice_and_question(
                &Config::parse(config::STARTER)?.telemetry,
                &cli.actor,
                At::Setup,
            );
        }
        Cmd::Label {
            command:
                LabelCmd::Rename {
                    name,
                    new_name,
                    why,
                    owner_ref,
                    dry_run,
                    json,
                },
        } => {
            use axe_service::ops::label as op;
            let r: Value = client().send(
                op::RENAME.method(),
                &op::RENAME.url(&[name]),
                serde_json::to_value(op::Rename {
                    to: new_name.clone(),
                    why: why.clone(),
                    owner_ref: owner_ref.clone(),
                    dry_run: *dry_run,
                })?,
            )?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&r)?);
            } else {
                print_label_rename(&r);
            }
            for w in r["warnings"].as_array().into_iter().flatten() {
                eprintln!("warning: {}", w.as_str().unwrap_or_default());
            }
        }
        Cmd::Transcribe {
            file,
            model,
            language,
            json,
        } => {
            let t = transcribe_file(file, model.as_deref(), language)?;
            if *json {
                print_json(&serde_json::to_value(&t)?)?;
            } else {
                match (t.shown(), &t.text, &t.error) {
                    (Some(text), _, _) => println!("{text}"),
                    (None, Some(_), _) => anyhow::bail!("no speech recognized"),
                    (None, None, e) => anyhow::bail!(
                        "transcription failed: {}",
                        e.as_deref().unwrap_or("unknown error")
                    ),
                }
            }
        }
        Cmd::Backup { to } => {
            client().backup(to)?;
            println!("{}", to.display());
        }
        Cmd::Admission {
            command: AdmissionCmd::Show { json },
            node,
        } => {
            let a: Value = client()
                .with_node(node.clone())
                .get("/api/admission", &[])?;
            if *json {
                print_json(&a)?;
            } else {
                print!("{}", format_admission(&a));
            }
        }
        Cmd::Admission { command, node } => {
            let client = || client().with_node(node.clone());
            let want = match command {
                AdmissionCmd::Show { .. } => unreachable!("handled above"),
                AdmissionCmd::Hold {
                    for_,
                    until,
                    reason,
                    long,
                } => {
                    let until = match (for_, until) {
                        (Some(f), _) => format!("+{}", f.trim_start_matches('+')),
                        (None, Some(u)) => u.clone(),
                        (None, None) => format!("+{}m", crate::admission::HOLD_MAX.as_secs() / 60),
                    };
                    let task = std::env::var("AXE_TASK")
                        .ok()
                        .and_then(|t| t.parse::<i64>().ok());
                    let v: Value = client().send(
                        "POST",
                        "/api/admission/hold",
                        json!({"until": until, "reason": reason, "long": long, "task": task}),
                    )?;
                    println!(
                        "admission hold set until {} ({})",
                        v["hold"]["until"].as_str().unwrap_or("?"),
                        v["path"].as_str().unwrap_or("?")
                    );
                    v["hold"].clone()
                }
                AdmissionCmd::Release => {
                    let v: Value = client().send("DELETE", "/api/admission/hold", json!({}))?;
                    let path = v["path"].as_str().unwrap_or("?");
                    if v["released"] == true {
                        println!("admission hold released ({path})");
                    } else {
                        println!("no admission hold was set ({path})");
                    }
                    Value::Null
                }
            };
            // The node reads the file before every claim and reports it
            // within seconds; say so only once the server shows it.
            let deadline = std::time::Instant::now() + HOLD_CONFIRM;
            loop {
                let a: Value = client().get("/api/admission", &[])?;
                if a.get("hold") == Some(&want) {
                    print!("{}", format_admission(&a));
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    anyhow::bail!(
                        "the node has not reported this change within {} s (it reports {})",
                        HOLD_CONFIRM.as_secs(),
                        a["hold"]
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
        }
        Cmd::Runtimes { command, node } => {
            use axe_service::ops::runtimes as op;
            let client = || client().with_node(node.clone());
            match command {
                RuntimesCmd::List { json } if node.is_none() => {
                    // Every enrolled node, grouped: never one node's list
                    // standing in for all (a server from before node
                    // lifecycle has one node and no node list).
                    let nodes: Vec<Value> = client()
                        .get(&axe_service::ops::node::LIST.url(&[]), &[])
                        .unwrap_or_default();
                    let one = || -> Result<()> {
                        let v: Value = client().get(&op::LIST.url(&[]), &[])?;
                        if *json {
                            print_json(&v)
                        } else {
                            println!("{}", crate::runtime_views::render(&v));
                            Ok(())
                        }
                    };
                    if nodes.len() <= 1 {
                        return one();
                    }
                    let mut groups = vec![];
                    for n in &nodes {
                        let id = n["name"].as_str().unwrap_or_default().to_string();
                        let v = client()
                            .with_node(Some(id.clone()))
                            .get::<Value>(&op::LIST.url(&[]), &[]);
                        groups.push((id, n, v));
                    }
                    if *json {
                        let all: Vec<Value> = groups
                            .iter()
                            .map(|(id, n, v)| match v {
                                Ok(v) => json!({"node": id, "connected": n["connected"], "runtimes": v}),
                                Err(e) => json!({"node": id, "connected": n["connected"], "error": format!("{e:#}")}),
                            })
                            .collect();
                        return print_json(&all);
                    }
                    for (i, (id, n, v)) in groups.iter().enumerate() {
                        if i > 0 {
                            println!();
                        }
                        let link = if n["connected"] == true {
                            "connected"
                        } else {
                            "offline"
                        };
                        println!(
                            "== node {id} ({}, {link})",
                            n["state"].as_str().unwrap_or("?")
                        );
                        match v {
                            Ok(v) => println!("{}", crate::runtime_views::render(v)),
                            Err(e) => println!("not available: {e:#}"),
                        }
                    }
                }
                RuntimesCmd::List { json } => {
                    let v: Value = client().get(&op::LIST.url(&[]), &[])?;
                    if *json {
                        print_json(&v)?;
                    } else {
                        println!("{}", crate::runtime_views::render(&v));
                    }
                }
                RuntimesCmd::Add { harness, bot, json } => {
                    let v: Value = client().send(
                        op::ADD.method(),
                        &op::ADD.url(&[]),
                        serde_json::to_value(op::Add {
                            harness: harness.clone(),
                            bot: bot.clone(),
                        })?,
                    )?;
                    if *json {
                        print_json(&v)?;
                    } else {
                        let name = v["runtime"].as_str().unwrap_or("?");
                        println!("runtime {name} ({harness}) added; log it in: axe runtimes login {name} --method <m> --bot <b>");
                        if let Some(b) = v["primary_of"].as_str() {
                            println!("it is the primary of {b}");
                        }
                    }
                }
                RuntimesCmd::Login {
                    runtime,
                    method,
                    provider,
                    bot,
                } => {
                    let v: Value = client().send(
                        op::LOGIN.method(),
                        &op::LOGIN.url(&[runtime]),
                        serde_json::to_value(op::Login {
                            method: method.clone(),
                            provider: provider.clone(),
                            via: None,
                            bot: Some(bot.clone()),
                        })?,
                    )?;
                    println!("{}", v["text"].as_str().unwrap_or_default());
                }
                RuntimesCmd::Install { target } => {
                    let v: Value = client().send(
                        op::INSTALL.method(),
                        &op::INSTALL.url(&[target]),
                        json!({}),
                    )?;
                    let h = v["harness"].as_str().unwrap_or_default().to_string();
                    println!(
                        "installing {h} {} on the node…",
                        v["version"].as_str().unwrap_or_default()
                    );
                    let since = v["at"].as_i64().unwrap_or(0);
                    if !wait_clis(&client(), &[h], since)? {
                        std::process::exit(1);
                    }
                }
                RuntimesCmd::Name {
                    runtime,
                    display_name,
                    ..
                } => {
                    let view: Value = client().get(&op::LIST.url(&[]), &[])?;
                    if view["can_set_display_name"] != true {
                        anyhow::bail!("the server and node must both support runtime display names (protocol 6)");
                    }
                    let v: Value = client().send(
                        op::NAME.method(),
                        &op::NAME.url(&[runtime]),
                        json!({"display_name":display_name.as_deref().unwrap_or_default()}),
                    )?;
                    println!(
                        "{runtime}: {}",
                        v["display_name"].as_str().unwrap_or("display name cleared")
                    );
                }
                RuntimesCmd::Retry { runtime } => {
                    let v: Value =
                        client().send(op::RETRY.method(), &op::RETRY.url(&[runtime]), json!({}))?;
                    println!("{}", v["note"].as_str().unwrap_or_default());
                    let woken = v["woken"].as_array().map_or(0, Vec::len);
                    println!("woke {woken} held task(s)");
                }
                RuntimesCmd::Upgrade { runtime } => {
                    let v: Value = client().send(
                        op::UPGRADE.method(),
                        &op::UPGRADE.url(&[]),
                        serde_json::to_value(op::Upgrade {
                            runtime: runtime.clone(),
                        })?,
                    )?;
                    let mut ok = true;
                    if let Some(refused) = v["refused"].as_object() {
                        for (h, why) in refused {
                            println!("{h}: not upgraded: {}", why.as_str().unwrap_or_default());
                            ok = false;
                        }
                    }
                    let hs: Vec<String> = v["harnesses"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|h| h.as_str().map(String::from))
                        .collect();
                    let since = v["at"].as_i64().unwrap_or(0);
                    if !(wait_clis(&client(), &hs, since)? && ok) {
                        std::process::exit(1);
                    }
                }
                RuntimesCmd::Rm { runtime } => {
                    let v: Value =
                        client().send(op::RM.method(), &op::RM.url(&[runtime]), json!({}))?;
                    match v["note"].as_str().filter(|n| !n.is_empty()) {
                        Some(n) => println!("runtime {runtime} removed: {n}"),
                        None => println!("runtime {runtime} removed"),
                    }
                }
            }
        }
        Cmd::Usage { command } => run_usage(&client(), command)?,
        Cmd::Call { op, list, json } => {
            crate::call::run_call(&client(), op.as_deref(), *list, json.as_deref())?;
        }
        Cmd::Skill { .. } | Cmd::Upgrade { .. } | Cmd::Mcp {} | Cmd::Pty { .. } => {
            unreachable!("handled in run")
        }
        Cmd::Stats {
            label,
            since,
            until,
            workload,
            origin,
        } => {
            let mut q = vec![
                ("label", label.as_str()),
                ("since", since.as_str()),
                ("until", until.as_str()),
            ];
            if let Some(w) = workload {
                q.push(("workload", w.as_str()));
            }
            if let Some(o) = origin {
                q.push(("origin", o.as_str()));
            }
            let v: Value = client().get(&axe_service::ops::stats::FLOW.url(&[]), &q)?;
            println!("{}", serde_json::to_string_pretty(&v)?);
        }
    }
    Ok(())
}

fn run_task(client: &dyn Fn() -> Client, command: &TaskCmd) -> Result<()> {
    use axe_service::ops::task as op;
    /// A typed request body as the client sends it.
    fn body(b: impl serde::Serialize) -> Result<Value> {
        Ok(serde_json::to_value(b)?)
    }
    match command {
        TaskCmd::Abort { id, run, timeout } => {
            let c = client();
            let run = match run {
                Some(run) => *run,
                None => {
                    let runs: Value = c.get(
                        &axe_service::ops::run::LIST.url(&[]),
                        &[("task", &id.to_string()), ("limit", "1")],
                    )?;
                    runs[0]["id"].as_i64().context("task has no run")?
                }
            };
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(*timeout);
            loop {
                let v: Value = c.send(
                    op::ABORT.method(),
                    &op::ABORT.url(&[&id.to_string()]),
                    body(op::Abort { run })?,
                )?;
                if v["status"] == "confirmed" {
                    println!(
                        "task {id} run {run}: abort confirmed; current task state: {}",
                        v["task_state"].as_str().unwrap_or("unknown")
                    );
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    anyhow::bail!("task {id} run {run}: abort requested, termination NOT confirmed; retry with --run {run}");
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
        }
        TaskCmd::Add {
            agent,
            uses,
            title,
            detail,
            detail_file,
            state,
            blocked_by,
            workload,
            goal,
            owner,
            repo,
            no_repos,
            label,
            node,
        } => {
            let detail = detail_arg(detail.clone(), detail_file.clone())?.unwrap_or_default();
            let repos = (*no_repos || !repo.is_empty()).then_some(repo);
            let add = op::Add {
                agent: agent.clone(),
                title: title.clone(),
                detail,
                state: Some(state.clone()),
                blocked_by: blocked_by.clone(),
                workload: workload.clone(),
                goal: goal.clone(),
                owner: owner.clone(),
                repos: repos.cloned(),
                labels: label.clone(),
                uses: use_arg(uses, false)?,
                node: node.clone(),
            };
            let v: Value = client().send(op::ADD.method(), &op::ADD.url(&[]), body(add)?)?;
            println!("{}", v["id"]);
        }
        TaskCmd::Deps {
            id,
            add,
            remove,
            json,
        } => {
            let t: db::Task = if add.is_empty() && remove.is_empty() {
                client().get(&op::SHOW.url(&[&id.to_string()]), &[])?
            } else {
                let deps = op::Deps {
                    add: add.clone(),
                    remove: remove.clone(),
                };
                let v: Value = client().send(
                    op::DEPS.method(),
                    &op::DEPS.url(&[&id.to_string()]),
                    body(deps)?,
                )?;
                serde_json::from_value(v["task"].clone())?
            };
            if *json {
                print_json(&t)?;
            } else {
                println!("{}", dispatch::format_deps(&t));
            }
        }
        TaskCmd::List {
            state,
            label,
            owner,
            repo,
            node,
            search,
            all,
            json,
            no_detail,
        } => {
            let node = node
                .as_deref()
                .map(axe_core::node_bind::parse)
                .transpose()?;
            let labels = label.join(",");
            let label = (!labels.is_empty()).then_some(labels);
            let mut q: Vec<(&str, &str)> = Vec::new();
            for (k, v) in [
                ("state", state),
                ("label", &label),
                ("owner", owner),
                ("repo", repo),
                ("node", &node),
            ] {
                if let Some(v) = v {
                    q.push((k, v));
                }
            }
            if *all {
                q.push(("all", "1"));
            }
            // The specs are most of the list: only --json reads them.
            let slim = !*json || *no_detail;
            let mut tasks = list_tasks(&client(), &q, search.as_deref(), slim)?;
            // A server before `node` ignores it: filter here too.
            if let Some(n) = &node {
                tasks.retain(|t| t.pinned_node.as_ref().or(t.requested_node.as_ref()) == Some(n));
            }
            if *no_detail {
                let rows: Vec<_> = tasks.into_iter().map(db::TaskSummary::from).collect();
                print_json(&rows)?;
            } else if *json {
                print_json(&tasks)?;
            } else {
                print_table(&tasks);
                let ready = tasks.iter().filter(|t| t.status == "pending").count();
                if ready > 0 {
                    // Older servers have no admission endpoint; say nothing then.
                    if let Ok(a) = client().get::<Value>("/api/admission", &[]) {
                        if let Some(line) = admission_wait(&a) {
                            println!("\n{ready} pending not starting: {line}");
                        }
                    }
                }
            }
        }
        TaskCmd::Show { id, json } => {
            let t: db::Task = client().get(&op::SHOW.url(&[&id.to_string()]), &[])?;
            if *json {
                print_json(&t)?;
            } else {
                println!("{}", dispatch::format_show(&t));
                if t.status == "pending" {
                    // Older servers have no admission endpoint; say nothing then.
                    if let Ok(a) = client().get::<Value>("/api/admission", &[]) {
                        if let Some(line) = admission_wait(&a) {
                            println!("waiting: {line}");
                        }
                    }
                }
            }
        }
        TaskCmd::Inbox { id, hook: _ } => task_inbox_hook(&client(), *id),
        TaskCmd::Log {
            id,
            json,
            full,
            after,
        } => {
            let mut events = task_events(&client(), *id, *after)?;
            // A server without `?after=` sends the whole log.
            events.retain(|e| after.is_none_or(|a| e.id > a));
            if *json {
                print_json(&events)?;
            } else {
                let body_max = (!full).then_some(LOG_LINE_MAX);
                for e in &events {
                    println!("{}", dispatch::format_event(e, body_max));
                }
            }
        }
        TaskCmd::Set {
            id,
            reset_runs,
            state,
            title,
            detail,
            detail_file,
            note,
            not_before,
            goal,
            owner,
            repo,
            no_repos,
            label,
            unlabel,
            uses,
            no_use,
            no_agent,
            node,
            unpin_node,
            reset_session,
        } => {
            let detail = detail_arg(detail.clone(), detail_file.clone())?;
            let repos = (*no_repos || !repo.is_empty()).then_some(repo);
            let not_before = not_before.as_deref().map(db::parse_wake).transpose()?;
            let set = op::Set {
                reset_runs: *reset_runs,
                clear_agent: *no_agent,
                state: state.clone(),
                title: title.clone(),
                detail,
                note: note.clone(),
                not_before,
                escalation_class: None,
                goal: goal.clone(),
                owner: owner.clone(),
                repos: repos.cloned(),
                add_labels: label.clone(),
                remove_labels: unlabel.clone(),
                uses: use_arg(uses, *no_use)?,
                node: node.clone(),
                unpin_node: *unpin_node,
                reset_session: *reset_session,
            };
            let v: Value = client().send(
                op::SET.method(),
                &op::SET.url(&[&id.to_string()]),
                body(set)?,
            )?;
            // A server from before multi-node placement ignores the fields.
            if *unpin_node && v["task"].get("pinned_node").is_some() {
                anyhow::bail!("the server kept the task pinned; it predates --unpin-node");
            }
        }
        TaskCmd::Done { id, note } => {
            let _: Value = client().send(
                op::DONE.method(),
                &op::DONE.url(&[&id.to_string()]),
                body(op::Done { note: note.clone() })?,
            )?;
        }
        TaskCmd::Escalate {
            id,
            blocked,
            resolver,
            resume,
            class,
        } => {
            let escalate = op::Escalate {
                blocked: blocked.clone(),
                resolver: resolver.clone(),
                resume: resume.clone(),
                class: class.clone(),
            };
            let _: Value = client().send(
                op::ESCALATE.method(),
                &op::ESCALATE.url(&[&id.to_string()]),
                body(escalate)?,
            )?;
        }
        TaskCmd::Classify {
            id,
            escalation,
            episode,
            workload,
        } => {
            let classify = op::Classify {
                escalation: escalation.clone(),
                episode: *episode,
                workload: workload.clone(),
            };
            let _: Value = client().send(
                op::CLASSIFY.method(),
                &op::CLASSIFY.url(&[&id.to_string()]),
                body(classify)?,
            )?;
        }
        TaskCmd::Wait {
            id,
            on,
            until,
            for_,
            note,
        } => {
            let until = match (until, for_) {
                _ if !on.is_empty() => None,
                (Some(t), _) => Some(t.clone()),
                (None, Some(d)) => Some(format!("+{}", d.trim_start_matches('+'))),
                (None, None) => unreachable!("clap requires --on, --until or --for"),
            };
            let wait = op::Wait {
                on: on.clone(),
                until,
                note: note.clone(),
            };
            let _: Value = client().send(
                op::WAIT.method(),
                &op::WAIT.url(&[&id.to_string()]),
                body(wait)?,
            )?;
        }
        TaskCmd::Note { id, text, file } => {
            let body = match (text, file) {
                (Some(t), _) => t.clone(),
                (None, Some(f)) => read_file(f)?,
                (None, None) => unreachable!("clap requires text or --file"),
            };
            let _: Value = client().send(
                op::NOTE.method(),
                &op::NOTE.url(&[&id.to_string()]),
                serde_json::to_value(op::Note { body })?,
            )?;
        }
        TaskCmd::Protect { id, clear, note } => {
            let protect = op::Protect {
                clear: *clear,
                note: note.clone(),
            };
            let _: Value = client().send(
                op::PROTECT.method(),
                &op::PROTECT.url(&[&id.to_string()]),
                body(protect)?,
            )?;
        }
        TaskCmd::Artifact { id, value } => {
            let _: Value = client().send(
                op::ARTIFACT.method(),
                &op::ARTIFACT.url(&[&id.to_string()]),
                body(op::Artifact {
                    value: value.clone(),
                })?,
            )?;
        }
        TaskCmd::Approve {
            id,
            sha,
            scope,
            note,
            approval_ref,
        } => {
            let approve = op::Approve {
                sha: sha.clone(),
                scope: scope.clone(),
                note: note.clone(),
                approval_ref: approval_ref.clone(),
            };
            let _: Value = client().send(
                op::APPROVE.method(),
                &op::APPROVE.url(&[&id.to_string()]),
                body(approve)?,
            )?;
        }
    }
    Ok(())
}

#[derive(Subcommand)]
pub enum UsageCmd {
    /// Read usage from this machine's run logs into the server. Safe to repeat
    Backfill {
        /// Log directory (default: the node config's log_dir)
        #[arg(long)]
        log_dir: Option<PathBuf>,
        /// Report what would be read without storing it
        #[arg(long)]
        dry_run: bool,
    },
}

fn run_usage(client: &Client, command: &UsageCmd) -> Result<()> {
    use crate::log_format::LogFormat;
    use crate::usage::{self, CatalogRun, IngestItem, Parsed};
    const BATCH: usize = 100;
    let UsageCmd::Backfill { log_dir, dry_run } = command;
    let dry_run = *dry_run;
    let cfg = Config::load(&config::default_path()?);
    let root = match log_dir {
        Some(d) => d.clone(),
        None => cfg
            .as_ref()
            .map_err(|e| anyhow::anyhow!("{e:#}"))?
            .log_dir(),
    }
    .canonicalize()
    .context("log directory")?;
    // Codex transcripts name the model of a Codex run; without them it is unpriced.
    let transcript_logins = cfg
        .ok()
        .and_then(|c| crate::runtime::Registry::load(&c).ok())
        .map(|r| usage::transcript_logins(&r.runtimes))
        .unwrap_or_default();
    let catalog: Vec<CatalogRun> = client.get(&axe_service::ops::usage::CATALOG.url(&[]), &[])?;
    let items: Vec<IngestItem> = catalog
        .into_iter()
        .map(|c| {
            let usage = if c.reused {
                Parsed::unknown(usage::LOG_REUSED)
            } else {
                // Paths come from the server; read only inside the local log directory.
                match std::path::Path::new(&c.log_path).canonicalize() {
                    // The catalog names no harness: the log's own format.
                    Ok(p) if p.starts_with(&root) => {
                        LogFormat::detect(&p).usage(&p, &transcript_logins)
                    }
                    _ => Parsed::unknown(usage::LOG_MISSING),
                }
            };
            IngestItem {
                kind: c.kind,
                run: c.run,
                usage,
            }
        })
        .collect();
    let readable = items.iter().filter(|i| i.usage.unknown.is_none()).count();
    let mut changed = 0;
    if !dry_run {
        for batch in items.chunks(BATCH) {
            let r: serde_json::Value = client.send(
                axe_service::ops::usage::INGEST.method(),
                &axe_service::ops::usage::INGEST.url(&[]),
                serde_json::json!({ "items": batch }),
            )?;
            changed += r["changed"].as_u64().unwrap_or(0);
        }
    }
    let stats: serde_json::Value = client.get(
        &axe_service::ops::stats::COST.url(&[]),
        &[("since", "36500d")],
    )?;
    let report = serde_json::json!({
        "dry_run": dry_run,
        "examined": items.len(),
        "readable": readable,
        "changed": changed,
        "coverage": stats["coverage"],
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

/// The chat a command names: `7`, `c7` or `axe_chat:7`.
pub(crate) fn chat_id(s: &str) -> Result<i64> {
    let t = s.trim();
    let t = t
        .strip_prefix("axe_chat:")
        .or_else(|| t.strip_prefix('c'))
        .unwrap_or(t);
    t.parse()
        .with_context(|| format!("invalid chat {s:?}: use its id (7, c7 or axe_chat:7)"))
}

/// The chat of the bot run's context (`$AXE_BOT_CONTEXT` = `axe_chat:<id>`).
pub(crate) fn context_chat() -> Option<i64> {
    std::env::var("AXE_BOT_CONTEXT")
        .ok()
        .and_then(|c| crate::messaging::chat_of_key(&c))
}

/// `[CHAT] REST...`: with `n` more values than the command needs, the first
/// is the chat; else the chat is the run's (`$AXE_BOT_CONTEXT`).
fn chat_and_rest(args: &[String], need: usize) -> Result<(i64, Vec<String>)> {
    if args.len() > need {
        return Ok((chat_id(&args[0])?, args[1..].to_vec()));
    }
    Ok((default_chat()?, args.to_vec()))
}

fn default_chat() -> Result<i64> {
    context_chat().context("give the chat (CHAT): there is no axe_chat context ($AXE_BOT_CONTEXT)")
}

fn msg_id(s: &str) -> Result<i64> {
    s.trim_start_matches('#')
        .parse()
        .with_context(|| format!("invalid message id {s:?}"))
}

fn chat_line(c: &Value) -> String {
    let members: Vec<&str> = c["members"]
        .as_array()
        .map(|m| m.iter().filter_map(|x| x["principal"].as_str()).collect())
        .unwrap_or_default();
    format!(
        "{} {:<6} {:<8} {} [{}] wake={}{}",
        c["id"],
        c["kind"].as_str().unwrap_or(""),
        c["status"].as_str().unwrap_or(""),
        one_line(c["title"].as_str().unwrap_or("")),
        members.join(", "),
        c["policy"]["bot_wake"].as_str().unwrap_or(""),
        match c["unread"].as_i64() {
            Some(n) if n > 0 => format!(" unread={n}"),
            _ => String::new(),
        }
    )
}

/// The `client` `axe chat send` stamps on every message: a shell, which
/// cannot receive a reply itself. Its `client_version` is this build's
/// (`axe --version`).
pub(crate) const HEADLESS_CLI: &str = "headless_cli";

/// One message of `axe chat log`; its further lines are marked as its own.
fn chat_message_line(m: &Value) -> String {
    let mut line = format!(
        "#{} {} {}",
        m["id"],
        m["at"].as_str().unwrap_or(""),
        m["sender"].as_str().unwrap_or("")
    );
    // The client that sent it; empty only on rows from before schema v48.
    if let Some(c) = m["client"].as_str().filter(|c| !c.is_empty()) {
        line.push_str(&format!(" via {c}"));
        // Its build version, when it sent one (schema v57).
        if let Some(v) = m["client_version"].as_str().filter(|v| !v.is_empty()) {
            line.push_str(&format!(" {v}"));
        }
    }
    if let Some(r) = m["reply_to"].as_i64() {
        line.push_str(&format!(" re #{r}"));
    }
    // A message with a thread names it: `axe chat log <thread>` reads it.
    if let Some(t) = m["thread"]["chat_id"].as_i64() {
        line.push_str(&format!(
            " [thread {t}: {} replies]",
            m["thread"]["reply_count"]
        ));
    }
    if m["flags"]["deleted"] == true {
        line.push_str(" (deleted)");
        return continued(&line);
    }
    if let Some(a) = m["attachments"].as_array().filter(|a| !a.is_empty()) {
        let names: Vec<&str> = a
            .iter()
            .map(|x| x["name"].as_str().unwrap_or("-"))
            .collect();
        line.push_str(&format!(" [files: {}]", names.join(", ")));
    }
    if let Some(b) = m["flags"]["buttons"].as_array().filter(|b| !b.is_empty()) {
        let labels: Vec<&str> = b.iter().filter_map(|x| x[0].as_str()).collect();
        line.push_str(&format!(" [buttons: {}]", labels.join(" | ")));
    }
    if let Some(r) = m["flags"]["reactions"]
        .as_object()
        .filter(|r| !r.is_empty())
    {
        let all: Vec<String> = r
            .iter()
            .map(|(who, e)| format!("{} {who}", e.as_str().unwrap_or("")))
            .collect();
        line.push_str(&format!(" [{}]", all.join(", ")));
    }
    if m["flags"]["edited_at"].is_string() {
        line.push_str(" (edited)");
    }
    if let Some(t) = m["text"].as_str().filter(|t| !t.is_empty()) {
        line.push_str(&format!(": {t}"));
    }
    continued(&line)
}

fn bot_or_task_run(actor: &str) -> bool {
    actor.starts_with("bot:")
        || ["AXE_BOT", "AXE_TASK"]
            .iter()
            .any(|v| std::env::var_os(v).is_some_and(|v| !v.is_empty()))
}

fn is_text_attachment(path: &Path) -> bool {
    path.extension().is_some_and(|ext| {
        ["md", "markdown", "txt"]
            .iter()
            .any(|suffix| ext.eq_ignore_ascii_case(suffix))
    })
}

/// A lone value in the run's chat could be the intended destination.
fn is_chat_target(c: &Client, value: &str) -> Result<bool> {
    if chat_id(value).is_ok() {
        return Ok(true);
    }
    // Look up names without opening a pair chat or putting a caption in a URL.
    let value = value.trim();
    let name = value.strip_prefix("bot:").unwrap_or(value);
    Ok(name.is_ascii() && !name.contains(char::is_whitespace) && bot_nodes(c)?.contains_key(name))
}

/// Refuses a bot's text of over [`crate::bot::OWNER_TEXT_CHARS`] characters to
/// the owner's chat, unless `long`. A chat with another bot and a person's own
/// messages have no limit.
fn check_length(c: &Client, actor: &str, chat: i64, text: &str, long: bool) -> Result<()> {
    let (n, max) = (text.chars().count(), crate::bot::OWNER_TEXT_CHARS);
    if long || n <= max || !bot_or_task_run(actor) {
        return Ok(());
    }
    let v: Value = c.get_private(&format!("/api/chats/{chat}"), &[("as", actor)])?;
    let members: Vec<&str> = v["members"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["principal"].as_str())
        .collect();
    let bots = members.iter().filter(|m| m.starts_with("bot:")).count();
    if bots > 1 || !members.contains(&axe_core::iam::OWNER) {
        return Ok(());
    }
    anyhow::bail!(
        "not sent: the text has {n} characters, and a bot's message to the owner has at most \
         {max}. Send the answer in one sentence and at most four short lines; leave out the steps \
         and checks, or put them in a doc or attach them with --file alongside the short answer. \
         Only if the owner asked for detail: the same command with --long"
    )
}

fn run_chat(c: &Client, actor: &str, command: &ChatCmd) -> Result<()> {
    let base = |chat: i64| format!("/api/chats/{chat}");
    // Reads name the caller too: with the legacy token the server takes it.
    let who = [("as", actor)];
    match command {
        ChatCmd::Send {
            args,
            reply_to,
            thread,
            new_thread,
            thread_title,
            refs,
            file,
            blob,
            text_file,
            buttons,
            long,
            json,
        } => {
            if thread_title.is_some() && thread.is_none() && !*new_thread {
                anyhow::bail!("--thread-title requires --thread or --new-thread");
            }
            // The values after CHAT: the text, unless it comes from a file,
            // or there are only attachments and the one value is the chat.
            let only_files = (!file.is_empty() || !blob.is_empty())
                && args.len() == 1
                && context_chat().is_none();
            let need = usize::from(text_file.is_none() && !only_files);
            let (target, rest) = match args.split_first() {
                Some((first, rest)) if args.len() > need => (Some(first), rest),
                _ => (None, args.as_slice()),
            };
            let text = match text_file {
                Some(f) => read_file(f)?,
                None => rest.first().cloned().unwrap_or_default(),
            };
            // Resolving a bot name can create a pair chat, so check before that too.
            if !file.is_empty()
                && blob.is_empty()
                && file.iter().all(|f| is_text_attachment(f))
                && bot_or_task_run(actor)
                && (text.trim().is_empty()
                    || (target.is_none() && text_file.is_none() && is_chat_target(c, &text)?))
            {
                anyhow::bail!(
                    "nothing was sent. Use --text-file PATH to send the file's contents as the \
                     message. To attach the file with --file, add one line of text saying what it is."
                );
            }
            let chat = match target {
                None => default_chat()?,
                Some(first) => match chat_id(first) {
                    Ok(id) => id,
                    Err(_) => {
                        let v: Value = c.send("POST", "/api/chats/pair", json!({"with": first}))?;
                        v["id"].as_i64().context("the server sent no chat id")?
                    }
                },
            };
            // Before a thread is opened or a file uploaded.
            check_length(c, actor, chat, &text, *long)?;
            // `--thread MSG`: the thread on that message of the chat,
            // opened on first use (`messaging::thread`).
            let chat = match thread {
                Some(m) => {
                    let body = match thread_title {
                        Some(t) => json!({"title": t}),
                        None => json!({}),
                    };
                    let v: Value = c.send(
                        "POST",
                        &format!("{}/messages/{}/thread", base(chat), msg_id(m)?),
                        body,
                    )?;
                    v["id"].as_i64().context("the server sent no thread id")?
                }
                None => chat,
            };
            let mut attachments = Vec::new();
            for f in file {
                let ct = crate::blob::guess_content_type(&f.to_string_lossy()).to_string();
                let size = std::fs::metadata(f)
                    .with_context(|| format!("read {}", f.display()))?
                    .len();
                let v = c.put_blob(f, &ct)?;
                let name = f
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "file".into());
                attachments.push(json!({"sha256": v["sha256"], "name": name, "mime": ct,
                    "size": size}));
            }
            for b in blob {
                attachments.push(json!({"sha256": b, "name": b}));
            }
            let (buttons, _) = parse_buttons(buttons.as_deref().unwrap_or(""))?;
            // One key per send: a retried request posts the message once.
            let key = format!(
                "cli-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_nanos())
            );
            if *new_thread {
                let mut body = json!({"text": text, "reply_to": reply_to, "refs": refs,
                    "attachments": attachments, "buttons": buttons, "idempotency_key": key,
                    "client": HEADLESS_CLI,
                    "client_version": axe_core::version::VERSION});
                if let Some(t) = thread_title {
                    body["title"] = json!(t);
                }
                let v: Value = c.send("POST", &format!("{}/threads", base(chat)), body)?;
                if *json {
                    return print_json(&v);
                }
                println!(
                    "sent #{} in chat {chat} (thread {})",
                    v["message"]["id"], v["thread"]["id"]
                );
                return Ok(());
            }
            let v: Value = c.send(
                "POST",
                &format!("{}/messages", base(chat)),
                json!({"text": text, "reply_to": reply_to, "refs": refs,
                    "attachments": attachments, "buttons": buttons, "idempotency_key": key,
                    "client": HEADLESS_CLI,
                    "client_version": axe_core::version::VERSION}),
            )?;
            if *json {
                return print_json(&v);
            }
            let kind = if thread.is_some() { "thread" } else { "chat" };
            println!("sent #{} in {kind} {chat}", v["id"]);
        }
        ChatCmd::Log {
            chat,
            after,
            before,
            limit,
            json,
        } => {
            let chat = match chat {
                Some(c) => chat_id(c)?,
                None => context_chat().context("give the chat: there is no axe_chat context")?,
            };
            let mut q = vec![("limit", limit.to_string()), ("as", actor.to_string())];
            if let Some(a) = after {
                q.push(("after", a.to_string()));
            }
            if let Some(b) = before {
                q.push(("before", b.to_string()));
            }
            let q: Vec<(&str, &str)> = q.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let v: Value = c.get_private(&format!("{}/messages", base(chat)), &q)?;
            if *json {
                return print_json(&v["messages"]);
            }
            for m in v["messages"].as_array().into_iter().flatten() {
                println!("{}", chat_message_line(m));
            }
        }
        ChatCmd::Edit {
            args,
            buttons,
            clear_buttons,
            long,
        } => {
            // [CHAT] ID [TEXT]: two values are ID TEXT, except with a button
            // flag (the text is optional) when the second is a message id:
            // then they are CHAT ID.
            let flag = buttons.is_some() || *clear_buttons;
            let need = if flag && args.len() == 2 && msg_id(&args[1]).is_ok() {
                1
            } else {
                2
            };
            let (chat, rest) = chat_and_rest(args, need)?;
            let id = msg_id(rest.first().context("give the message id")?)?;
            if let Some(text) = rest.get(1) {
                check_length(c, actor, chat, text, *long)?;
            }
            let buttons = match (buttons, clear_buttons) {
                (Some(b), _) => Some(parse_buttons(b)?.0),
                (None, true) => Some(Vec::new()),
                (None, false) => None,
            };
            let v: Value = c.send(
                "PATCH",
                &format!("{}/messages/{id}", base(chat)),
                json!({"text": rest.get(1), "buttons": buttons}),
            )?;
            println!("edited #{}", v["id"]);
        }
        ChatCmd::React { args } => {
            let (chat, rest) = chat_and_rest(args, 2)?;
            let (id, emoji) = match rest.as_slice() {
                [id, emoji] => (msg_id(id)?, emoji.clone()),
                _ => anyhow::bail!("give [CHAT] ID EMOJI"),
            };
            let _: Value = c.send(
                "PATCH",
                &format!("{}/messages/{id}", base(chat)),
                json!({"react": emoji}),
            )?;
            println!("reacted to #{id}");
        }
        ChatCmd::Rm { args } => {
            let (chat, rest) = chat_and_rest(args, 1)?;
            let id = msg_id(rest.first().context("give the message id")?)?;
            let _: Value = c.send(
                "PATCH",
                &format!("{}/messages/{id}", base(chat)),
                json!({"delete": true}),
            )?;
            println!("deleted #{id}");
        }
        ChatCmd::File { args, out } => {
            let (chat, rest) = chat_and_rest(args, 1)?;
            let target = rest.first().context("give the message: MSG or MSG/N")?;
            let (msg, n) = match target.split_once('/') {
                Some((m, n)) => (
                    msg_id(m)?,
                    n.parse::<usize>()
                        .with_context(|| format!("invalid attachment index in {target:?}"))?,
                ),
                None => (msg_id(target)?, 1),
            };
            let m: Value = c.get_private(&format!("{}/messages/{msg}", base(chat)), &who)?;
            let a = m["attachments"]
                .as_array()
                .and_then(|a| a.get(n.saturating_sub(1)))
                .with_context(|| format!("message #{msg} has no attachment {n}"))?;
            let sha = a["sha256"].as_str().context("attachment without sha256")?;
            let dir = match out {
                Some(d) => d.clone(),
                None => std::env::var_os("AXE_WORKTREE")
                    .filter(|w| !w.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".inbox"),
            };
            std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
            let name = crate::channel::safe_name(a["name"].as_str().unwrap_or(sha));
            let file = dir.join(format!("{msg}-{name}"));
            let mut f = std::fs::File::create(&file)
                .with_context(|| format!("write {}", file.display()))?;
            c.download(&format!("/api/blobs/{sha}"), &mut f)?;
            println!("{}", file.display());
        }
        ChatCmd::List {
            bot,
            archived,
            json,
        } => {
            let mut q = vec![("as", actor.to_string())];
            if let Some(b) = bot {
                q.push(("bot", b.clone()));
            }
            if *archived {
                q.push(("archived", "1".into()));
            }
            let q: Vec<(&str, &str)> = q.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let v: Value = c.get_private("/api/chats", &q)?;
            if *json {
                return print_json(&v["chats"]);
            }
            for ch in v["chats"].as_array().into_iter().flatten() {
                println!("{}", chat_line(ch));
            }
        }
        ChatCmd::New {
            with,
            title,
            bot_wake,
            json,
        } => {
            let with: Vec<String> = with
                .iter()
                .flat_map(|w| w.split(','))
                .map(|w| w.trim().to_string())
                .filter(|w| !w.is_empty())
                .collect();
            let v: Value = c.send(
                "POST",
                "/api/chats",
                json!({"with": with, "title": title, "bot_wake": bot_wake}),
            )?;
            if *json {
                return print_json(&v);
            }
            println!("{}", chat_line(&v));
        }
        ChatCmd::Show { chat, json } => {
            let v: Value = c.get_private(&base(chat_id(chat)?), &who)?;
            if *json {
                return print_json(&v);
            }
            println!("{}", chat_line(&v));
            for m in v["members"].as_array().into_iter().flatten() {
                println!(
                    "  {} ({}) read #{}",
                    m["principal"].as_str().unwrap_or(""),
                    m["role"].as_str().unwrap_or(""),
                    m["read_seq"]
                );
            }
        }
        ChatCmd::Members {
            chat,
            action,
            principal,
        } => {
            let chat = chat_id(chat)?;
            let v: Value = match (action.as_deref(), principal) {
                (None, _) => c.get_private(&format!("{}/members", base(chat)), &who)?,
                (Some("add"), Some(p)) => c.send(
                    "POST",
                    &format!("{}/members", base(chat)),
                    json!({"member": p}),
                )?,
                (Some("rm"), Some(p)) => c.send(
                    "DELETE",
                    &format!("{}/members/{}", base(chat), p),
                    json!({}),
                )?,
                _ => anyhow::bail!("use `axe chat members CHAT [add|rm PRINCIPAL]`"),
            };
            for m in v["members"].as_array().into_iter().flatten() {
                println!(
                    "{} ({})",
                    m["principal"].as_str().unwrap_or(""),
                    m["role"].as_str().unwrap_or("")
                );
            }
        }
        ChatCmd::Set {
            chat,
            title,
            bot_wake,
        } => {
            let v: Value = c.send(
                "PATCH",
                &base(chat_id(chat)?),
                json!({"title": title, "bot_wake": bot_wake}),
            )?;
            println!("{}", chat_line(&v));
        }
        ChatCmd::Archive { chat, undo } => {
            let v: Value = c.send("PATCH", &base(chat_id(chat)?), json!({"archived": !undo}))?;
            println!("{}", chat_line(&v));
        }
        ChatCmd::Prune { apply, json } => {
            use axe_service::ops::chat::{EMPTY, PRUNE};
            let op = if *apply { &PRUNE } else { &EMPTY };
            let v: Value = if *apply {
                c.send(op.method(), &op.url(&[]), json!({}))?
            } else {
                c.get(&op.url(&[]), &[])?
            };
            if *json {
                println!("{v}");
                return Ok(());
            }
            let threads = v["threads"].as_array().cloned().unwrap_or_default();
            for t in &threads {
                println!("{}", chat_line(t));
            }
            let n = threads.len();
            println!(
                "{n} empty thread{} {}",
                if n == 1 { "" } else { "s" },
                if *apply {
                    "deleted"
                } else {
                    "(--apply deletes them)"
                }
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_buttons;
    use super::{command, Cli, Cmd, TaskCmd, HELP_SECTIONS};
    use clap::{FromArgMatches, Subcommand};

    /// One sample invocation per task verb, as written after `axe task`.
    const TASK_CASES: &[&[&str]] = &[
        &[
            "add", "--title", "t", "--repo", "a,b", "--label", "x", "--owner", "bot:o",
        ],
        &[
            "add",
            "--label",
            "p",
            "--title",
            "t",
            "--detail",
            "d",
            "--state",
            "escalated",
            "--blocked-by",
            "1,2",
            "--no-repos",
        ],
        &[
            "list", "--state", "pending", "--label", "l", "--owner", "o", "--all", "--json",
        ],
        &["show", "7", "--json"],
        &["inbox", "7", "--hook", "post-tool"],
        &["log", "7", "--full"],
        &[
            "set",
            "7",
            "--state",
            "done",
            "--note",
            "n",
            "--label",
            "a",
            "--unlabel",
            "b",
            "--reset-runs",
        ],
        &["done", "7"],
        &["done", "7", "--note", "shipped"],
        &["note", "7", "some text"],
        &["note", "7", "--file", "f.md"],
        &["artifact", "7", "https://example.invalid/pr/1"],
        &[
            "approve", "7", "--sha", "abc", "--scope", "prod", "--note", "ok",
        ],
        &[
            "approve",
            "7",
            "--sha",
            "abc",
            "--scope",
            "prod",
            "--approval-ref",
            "owner msg #9511",
        ],
        &[
            "escalate",
            "7",
            "--blocked",
            "b",
            "--resolver",
            "r",
            "--resume",
            "s",
            "--class",
            "decision",
        ],
        &["wait", "7", "--on", "3,4", "--note", "n"],
        &["wait", "7", "--for", "15m", "--note", "n"],
        &["deps", "7", "--add", "1", "--remove", "2", "--json"],
        &[
            "classify",
            "7",
            "--escalation",
            "runtime",
            "--episode",
            "1",
            "--workload",
            "feature",
        ],
        &["protect", "7", "--note", "merge"],
        &["protect", "7", "--clear"],
        &["abort", "7", "--run", "3", "--timeout", "5"],
    ];

    fn parse(args: &[&str]) -> Result<Cmd, clap::Error> {
        let argv = std::iter::once("axe").chain(args.iter().copied());
        let m = command().try_get_matches_from(argv)?;
        Ok(Cli::from_arg_matches(&m)?.cmd)
    }

    #[test]
    fn task_verbs_parse_under_task_only() {
        for case in TASK_CASES {
            let mut new = vec!["task"];
            new.extend_from_slice(case);
            assert!(
                matches!(parse(&new), Ok(Cmd::Task { .. })),
                "{new:?}: {:?}",
                parse(&new).err()
            );
            // Clean cut: no top-level task aliases.
            assert!(parse(case).is_err(), "{case:?} parses at the top level");
        }
        for bad in [
            &["task", "show"][..],
            &["task", "wait", "7", "--note", "n"],
            &["task", "add", "--label", "p"],
        ] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
        // Every task verb has a case.
        let verbs = TaskCmd::augment_subcommands(clap::Command::new("t"));
        for verb in verbs.get_subcommands() {
            assert!(
                TASK_CASES.iter().any(|c| c[0] == verb.get_name()),
                "no case for `{}`",
                verb.get_name()
            );
        }
    }

    #[test]
    fn help_lists_every_visible_command_in_one_section_and_hides_aliases() {
        let cmd = command();
        let listed: Vec<&str> = HELP_SECTIONS
            .iter()
            .flat_map(|(_, n)| n.iter().copied())
            .collect();
        for sub in cmd.get_subcommands() {
            let name = sub.get_name();
            let n = listed.iter().filter(|l| **l == name).count();
            if sub.is_hide_set() || name == "help" {
                assert_eq!(n, 0, "`{name}` is hidden but listed");
            } else {
                assert_eq!(n, 1, "`{name}` must be in exactly one help section");
            }
        }
        for name in &listed {
            assert!(
                cmd.find_subcommand(name).is_some(),
                "unknown command `{name}`"
            );
        }
        let help = command().render_help().to_string();
        for (heading, _) in HELP_SECTIONS {
            assert!(help.contains(&format!("{heading}:\n")), "{help}");
        }
        assert!(
            !help.contains("\n  add "),
            "no top-level task verbs: {help}"
        );
        // Short descriptions: one line each.
        for line in help
            .lines()
            .filter(|l| l.starts_with("  ") && !l.starts_with("   "))
        {
            assert!(
                line.len() <= 90,
                "too long for a one-line description: {line}"
            );
        }
    }

    fn b(l: &str, d: &str) -> (String, String) {
        (l.into(), d.into())
    }

    #[test]
    fn parse_buttons_splits_rows_on_semicolons() {
        // No `;`: one row, no row sizes, exactly as before.
        assert_eq!(
            parse_buttons("A=a,B=b").unwrap(),
            (vec![b("A", "a"), b("B", "b")], vec![])
        );
        assert_eq!(parse_buttons("").unwrap(), (vec![], vec![]));
        assert_eq!(
            parse_buttons("A=a,B=b,").unwrap(),
            (vec![b("A", "a"), b("B", "b")], vec![])
        );
        assert_eq!(
            parse_buttons("A=a;B=b").unwrap(),
            (vec![b("A", "a"), b("B", "b")], vec![1, 1])
        );
        assert_eq!(
            parse_buttons("A=a,B=b;C=c").unwrap(),
            (vec![b("A", "a"), b("B", "b"), b("C", "c")], vec![2, 1])
        );
        assert_eq!(
            parse_buttons(" A: raise timeout = a ; B: fix staging=b").unwrap(),
            (
                vec![b("A: raise timeout", "a"), b("B: fix staging", "b")],
                vec![1, 1]
            )
        );
        for (spec, err) in [
            ("A=a;;B=b", "row 2 is empty"),
            ("A=a;", "row 2 is empty"),
            ("A=a; , ;B=b", "row 2 is empty"),
            ("=a", "empty label"),
            ("A=a; =b", "empty label"),
            ("A", "must be Label=data"),
        ] {
            let e = format!("{:#}", parse_buttons(spec).unwrap_err());
            assert!(e.contains(err), "{spec}: {e}");
        }
    }
}
