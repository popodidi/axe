//! Two nodes and a server with tasks, bots and services on them: a
//! [`Holder`] for each piece of work, a [`Link`] for each node, the thin
//! parts of the primitives, and what each node believes it runs.
//!
//! A test takes [`Step`]s, does the same to the real program, and passes in
//! what it saw where the program may choose. The system says what must have
//! come of it, or why what it saw is wrong.
//!
//! Joins happen only through what a model announces ([`System::announced`],
//! [`System::spoke`], [`System::heed`]).
//!
//! With tasks only ([`System::of_tasks`]) more is done with them, and so with
//! services only ([`System::of_services`]): those parts are in
//! [`crate::tasks`] and [`crate::services`].
//!
//! It leaves out: which node is best for a piece of work; the tasks and bots
//! that a removed node still runs (it is told nothing of them any more).
use crate::coverage::{Coverage, Declared};
use crate::holder::{Event, Holder, State as Hold};
use crate::link::{Got, Link, State as Conn};
use crate::parts::{Bot, End, Kind, Open, Run, Work};
use crate::routine::Routine;
use crate::service::{Alert, Care, Doing, Event as Word, How, Seen, Service, Spec};
use crate::services::Met;
use crate::task::{State as TaskState, Task};
use crate::tasks::{By, Ending};
use crate::{Node, Secs};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

pub const NODES: usize = 2;
pub const TASKS: usize = 3;
pub const BOTS: usize = 2;
pub const SERVICES: usize = 2;
/// Whose queue each task is in: two share one, so that one of them held
/// must not keep the other back.
pub const QUEUES: [usize; TASKS] = [0, 0, 1];

/// A message unanswered this long ends the link; a quiet link gets a sign of
/// life this often; an offer waits this long.
pub const PATIENCE: Secs = 10;
/// A node that heard nothing for this long stops what may be taken from it.
pub const SELF_FENCE: Secs = 45;
/// The server takes nothing away this soon after its own start.
pub const GRACE: Secs = 60;
/// A run younger than this, or whose node got a key for it later than this
/// ago, may be missing from what the node says it runs.
pub const UNREPORTED: Secs = 120;
/// A node may be kept from work it refused for this long.
const REFUSED: Secs = 121;
/// A sequence is over by then: a task waiting longer for its node is
/// escalated, which is no rule of these models.
pub const LAST: Secs = 800;
/// A task that ran this often is not started again: its owner looks first.
pub const MAX_RUNS: u32 = 6;
/// Longer than this on its way is late.
pub(crate) const LATE: Secs = 5;

pub fn works() -> impl Iterator<Item = Work> {
    let of = |k: Kind, n: usize| (0..n).map(move |i| Work(k, i));
    of(Kind::Task, TASKS)
        .chain(of(Kind::Bot, BOTS))
        .chain(of(Kind::Service, SERVICES))
}

/// A service as a node is told of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Told {
    pub service: usize,
    pub on: bool,
    /// The number of its hold; none when no other node may ever hold it.
    pub number: Option<i64>,
    /// How it reads and when its owner last said so, with services only.
    pub reads: Option<(Spec, Secs)>,
}

/// What a node says of its services.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Report {
    /// The last list it was told, by its place on this connection.
    pub seq: u64,
    pub runs: BTreeMap<usize, Process>,
    /// Those it still lists but does not run, each under the number it had.
    pub stopped: BTreeMap<usize, Option<i64>>,
    /// All it says of each, with services only.
    pub doing: BTreeMap<usize, Doing>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Process {
    pub process: u64,
    pub number: Option<i64>,
    pub stopping: bool,
}

/// Why a node is told to end a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Why {
    /// The run is no longer the node's.
    Fenced,
    /// The owner wants it to end.
    Asked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Msg {
    // To the node.
    Beat,
    Offer {
        work: Work,
        number: i64,
    },
    Cancel {
        work: Work,
        run: Run,
        why: Why,
    },
    Services {
        seq: u64,
        list: Vec<Told>,
        /// What the server had heard of each, with services only.
        was: BTreeMap<usize, Doing>,
    },
    // From the node.
    /// It read an urgent message.
    Read,
    Answer {
        work: Work,
        number: i64,
        yes: bool,
        /// Whether it takes no more tasks, and no more bots; one that stops
        /// may not say.
        full: Option<(bool, bool)>,
    },
    Room,
    /// It takes no task any more; `bots`: but bots.
    Full {
        bots: bool,
    },
    Runs(Vec<Listed>, Vec<Run>),
    Report(Report),
}

/// A run a node says it has, under a number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Listed {
    pub work: Work,
    pub run: Run,
    pub number: i64,
}

impl Msg {
    fn about(&self) -> Vec<Work> {
        match self {
            Msg::Offer { work, .. } | Msg::Cancel { work, .. } | Msg::Answer { work, .. } => {
                vec![*work]
            }
            Msg::Runs(l, _) => l.iter().map(|l| l.work).collect(),
            Msg::Services { list, .. } => {
                let of = |t: &Told| Work(Kind::Service, t.service);
                list.iter().map(of).collect()
            }
            Msg::Report(r) => {
                let all = r.runs.keys().chain(r.stopped.keys());
                all.map(|s| Work(Kind::Service, *s)).collect()
            }
            Msg::Beat | Msg::Read | Msg::Room | Msg::Full { .. } => vec![],
        }
    }
}

/// What a node asks of the server in a request of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    /// The work it was offered.
    Claim,
    /// A run for the task it claimed.
    Start,
    /// The run's key; the process starts with it.
    Key,
    /// A sign of what the run does.
    Activity,
    /// May it cut the run, for a drain?
    Cut,
    Finish(End),
    /// It has nothing to run the task it claimed with.
    GiveBack,
    /// It cannot start the task it claimed: its owner has to look.
    Block,
    /// The task it claimed needs no run: its routine's check says so.
    Skip,
    /// Its bot should know of a service.
    Notice,
}

impl Ask {
    /// The server keeps `answer`, and gives it again. It keeps no refusal.
    fn kept(self, answer: Reply) -> bool {
        !matches!(self, Ask::Key | Ask::Activity | Ask::Notice)
            && !matches!(answer, Reply::Stale | Reply::Refused)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reply {
    /// The number is not the current one.
    Stale,
    /// Refused for another reason.
    Refused,
    /// The node is not heard of for too long: ask again.
    Unknown,
    /// Claimed; a bot's run starts with it.
    Claimed(Option<Run>),
    NotClaimed,
    Started(Run),
    Said(bool),
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub id: u64,
    pub work: Work,
    pub number: Option<i64>,
    pub run: Option<Run>,
    pub ask: Ask,
    /// The connection the work came on.
    conn: u64,
    pub(crate) at: Secs,
    /// The server did it; the answer was lost.
    pub answered: Option<Reply>,
    /// It says that a task's run ended: how, and what it met since.
    pub(crate) ending: Option<Ending>,
    /// What a notice is about, with services only.
    pub alert: Option<Alert>,
    /// Other services named in the same notice, in order, with their fences.
    pub also: Vec<(Work, Option<i64>)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Asked,
    Claimed,
    Starting,
    Running,
    /// Its process ended; the server is not told yet.
    Over,
    /// The node lost its process, and knows.
    Dead,
}

/// What a node believes of a task or bot it was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Proc {
    pub number: i64,
    pub run: Option<Run>,
    pub stage: Stage,
}

/// What the server knows of one connection.
#[derive(Debug, Clone, Default)]
struct Side {
    room: bool,
    /// It takes no task, or no bot, although it has room.
    full: (bool, bool),
    /// What it said of its room in the instant the server stopped waiting:
    /// the server may go by any of these too.
    maybe: Vec<(bool, (bool, bool))>,
    report: Option<Report>,
    /// It said something of its services since they were last looked at.
    news: bool,
    sent: Option<Vec<Told>>,
    /// How often the owner had changed a service of this node by then.
    changes: u64,
    seq: u64,
    asked: BTreeMap<Work, (i64, Secs)>,
    cancels: BTreeSet<(Work, Run)>,
    refused: BTreeMap<Work, Secs>,
}

#[derive(Debug, Clone)]
pub struct Peer {
    pub link: Link<Msg>,
    /// Which connection this is.
    pub conn: u64,
    side: Side,
    pub(crate) dialled: Secs,
    pub draining: bool,
    /// When the owner last said so, or ended it.
    pub(crate) drained: Secs,
    pub removed: bool,
    /// Its machine sleeps, since then: it does nothing. Its clock goes on.
    pub asleep: Option<Secs>,
    /// The server takes its requests until then, at the least and at most.
    known: (Secs, Secs),
    /// Its owner settled what it ran: it has to dial before it gets work.
    void: bool,
    /// Its connection is older than that, or than its new sign-on: what it
    /// says of its services does not count.
    stale: bool,
    /// Or until then: the server crashed, and one it knew gets 60 s.
    spared: Secs,
    /// Services it holds from before its owner said that nothing of it is
    /// alive, and was not given since: its program never had them.
    past: BTreeSet<usize>,
    pub runs: BTreeMap<Work, Proc>,
    pub services: BTreeMap<usize, Process>,
    /// With services only: what it does for each, `services` and `stopped`
    /// being what comes of that, and the number each has.
    pub care: BTreeMap<usize, (Care, Option<i64>)>,
    /// The last list it followed, whether it drains as far as it knows (and
    /// stopped its services for that), and the alerts it still has to send.
    pub listed: Vec<Told>,
    pub holds: Option<bool>,
    pub halted: bool,
    /// What its last list said that the server had heard of each service.
    pub was: BTreeMap<usize, crate::service::Doing>,
    /// Its drain is to stop its services.
    pub halts: bool,
    pub alerts: Vec<(usize, Alert)>,
    /// Services it was told of and does not run, by the number they had.
    pub stopped: BTreeMap<usize, Option<i64>>,
    /// Services the last list said are off.
    off: BTreeSet<usize>,
    /// The last list applied, and the last report made, on this connection.
    pub(crate) applied: u64,
    told: Option<Report>,
    /// When it last heard the server.
    heard: Secs,
    pub calls: Vec<Call>,
    /// Runs it was told to end and does not know yet.
    doomed: BTreeSet<Run>,
    /// The last thing it said on the connection before this one, still to
    /// be heard.
    pub old: Option<Msg>,
}

impl Peer {
    /// With services only: it may start `s` without another word from the
    /// server, as it waits to, or holds it back while it drains.
    fn starts(&self, s: usize) -> bool {
        let over = |c: &Care| c.doing.state == crate::service::State::Exited;
        self.listed.iter().any(|t| t.service == s && t.on)
            && !self.care.get(&s).is_some_and(|c| over(&c.0))
    }

    /// What it last said of its services is still to be heard, or to be
    /// looked at.
    pub(crate) fn unheard(&self) -> bool {
        let report = |m: &Msg| matches!(m, Msg::Report(_));
        self.side.news || self.link.up.iter().any(|s| report(&s.message))
    }
}

/// What happens in a second in which nothing else does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tick {
    /// The time is one second later.
    Second,
    /// The server sends the node a sign of life; `answered`: and has its
    /// answer at once.
    Beat { node: Node, answered: bool },
    /// The node did not answer in time: the link ends.
    Cut { node: Node },
    /// It did not answer an offer in time.
    Unanswered { node: Node, work: Work, number: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The server looks at everything and does what is due.
    Pass,
    Later(Secs),
    /// The server stops and starts again.
    Restart,
    /// Nothing gets through between the server and the node.
    Silent(Node),
    /// The node's machine goes to sleep.
    Sleep(Node),
    /// It can be reached (and is awake) again.
    Back(Node),
    Dial(Node),
    Connect(Node),
    /// The node reads a message; `take`: it says yes to an offer.
    Read(Node, bool),
    Hear(Node),
    /// The server hears the last thing said on the connection before.
    HearOld(Node),
    /// A request arrives; `lost`: its answer does not.
    Arrive(Node, u64, bool),
    /// The node starts a run of what it claimed.
    Start(Node, Work),
    /// It says yes to an offer before its claim is through.
    SayYes(Node, Work),
    /// It claims again what it has.
    ClaimAgain(Node, Work),
    GiveBack(Node, Work),
    Activity(Node, Work),
    Cut(Node, Work),
    /// The process ends.
    Exit(Node, Work, End),
    /// The node's process dies, with all it runs.
    Crash(Node),
    /// The node has no memory of a run it lost.
    Forget(Node, Work),
    /// It says again which task runs it has.
    Relist(Node),
    /// A service told to stop has stopped.
    Stopped(Node, usize),
    ServiceKey(Node, usize),
    Notice(Node, usize),
    // With services only.
    /// The process of a service ends by itself; `true`: well.
    Ends(Node, usize, bool),
    /// The node sends its oldest alert.
    Tell(Node),
    /// The owner declares a service, as one of [`crate::services::KINDS`],
    /// on this node.
    Declare(usize, usize, Node),
    /// They say again what they said of it.
    Same(usize),
    Delete(usize),
    /// A drain that stops its services too.
    Halt(Node),
    /// The agent (`true`) or the owner puts the task somewhere.
    Put(usize, TaskState, bool),
    Protect(usize, bool),
    Abort(usize),
    Wake(usize),
    StopBot(usize),
    Move(usize, Node),
    Turn(usize, bool),
    Drain(Node, bool),
    Remove(Node, bool),
    // With tasks only.
    /// The node cannot start what it claimed.
    Block(Node, Work),
    /// It needs no run.
    Skip(Node, Work),
    /// The first task follows the other, or (`false`) does not any more.
    Follow(usize, usize, bool),
    /// Its agent puts the task off until the other one is done.
    WaitOn(usize, usize),
    Approve(usize, By),
    /// Someone changes what the task is about.
    Edit(usize),
    /// Its runs count anew.
    Reset(usize),
    Tunnel(usize),
    /// A new task of this queue, in this state, maybe after another.
    Add(usize, TaskState, Option<usize>),
    /// A new routine that makes a task every so many seconds.
    Routine(Secs),
    /// A routine is saved again.
    Save(usize, Secs),
    /// It goes on, or (`false`) is paused.
    Resume(usize, bool),
    Archive(usize),
    /// A task by hand, under this key.
    Trigger(usize, u32),
    /// The server looks which routines are due.
    Routines,
    /// The bot that owns the services may use every node from now on
    /// ([`System::alone_on`]).
    Allow,
    /// It begins with a bot that owns the services and may use this node only.
    Alone(Node),
    /// As [`Step::Move`], and the owner says, rightly, that the node it was
    /// on runs it no more.
    MoveSure(usize, Node),
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let who = |agent: bool| if agent { "its agent" } else { "the owner" };
        match *self {
            Step::Pass => write!(f, "the server makes a pass"),
            Step::Later(s) => write!(f, "{s} s go by"),
            Step::Restart => write!(f, "the server restarts"),
            Step::Silent(n) => write!(f, "node {n} is cut off"),
            Step::Sleep(n) => write!(f, "node {n} goes to sleep"),
            Step::Back(n) => write!(f, "node {n} is awake and can be reached again"),
            Step::Dial(n) => write!(f, "node {n} dials"),
            Step::Connect(n) => write!(f, "node {n} is connected"),
            Step::Read(n, true) => write!(f, "node {n} reads a message"),
            Step::Read(n, false) => write!(f, "node {n} reads a message, and takes no work"),
            Step::Hear(n) => write!(f, "the server hears a message of node {n}"),
            Step::HearOld(n) => write!(f, "the server hears node {n} on its old connection"),
            Step::Arrive(n, c, false) => write!(f, "request {c} of node {n} arrives"),
            Step::Arrive(n, c, true) => {
                write!(f, "request {c} of node {n} arrives, its answer is lost")
            }
            Step::Start(n, w) => write!(f, "node {n} starts {w}"),
            Step::SayYes(n, w) => write!(f, "node {n} says yes to {w}, its claim still out"),
            Step::ClaimAgain(n, w) => write!(f, "node {n} claims {w} again"),
            Step::GiveBack(n, w) => write!(f, "node {n} gives {w} back"),
            Step::Activity(n, w) => write!(f, "node {n} says what {w} does"),
            Step::Cut(n, w) => write!(f, "node {n} asks to cut {w} for a drain"),
            Step::Exit(n, w, e) => write!(f, "{w} ends on node {n}: {}", e.name()),
            Step::Crash(n) => write!(f, "node {n} dies with all it runs"),
            Step::Forget(n, w) => write!(f, "node {n} forgets {w}"),
            Step::Relist(n) => write!(f, "node {n} lists its task runs again"),
            Step::Stopped(n, s) => write!(f, "service {s} has stopped on node {n}"),
            Step::ServiceKey(n, s) => write!(f, "node {n} asks for a key for service {s}"),
            Step::Notice(n, s) => write!(f, "node {n} tells of service {s}"),
            Step::Ends(n, s, true) => write!(f, "service {s} ends well on node {n}"),
            Step::Ends(n, s, false) => write!(f, "service {s} fails on node {n}"),
            Step::Tell(n) => write!(f, "node {n} sends an alert"),
            Step::Declare(s, k, n) => write!(
                f,
                "the owner declares service {s} on node {n}: {}",
                crate::services::KINDS[k].0
            ),
            Step::Same(s) => write!(f, "the owner declares service {s} as it is"),
            Step::Delete(s) => write!(f, "the owner deletes service {s}"),
            Step::Halt(n) => write!(f, "the owner drains node {n}, and stops its services"),
            Step::Put(t, to, a) => write!(f, "{} puts task {t} to {}", who(a), to.name()),
            Step::Protect(t, true) => write!(f, "task {t} starts a step that must not be cut"),
            Step::Protect(t, false) => write!(f, "task {t} is past that step"),
            Step::Abort(t) => write!(f, "the owner aborts task {t}"),
            Step::Wake(b) => write!(f, "bot {b} is woken"),
            Step::StopBot(b) => write!(f, "the owner stops bot {b}"),
            Step::Move(s, n) => write!(f, "the owner moves service {s} to node {n}"),
            Step::MoveSure(s, n) => write!(
                f,
                "the owner moves service {s}, sure that it stopped, to node {n}"
            ),
            Step::Turn(s, on) => {
                write!(
                    f,
                    "the owner turns service {s} {}",
                    if on { "on" } else { "off" }
                )
            }
            Step::Drain(n, true) => write!(f, "the owner drains node {n}"),
            Step::Drain(n, false) => write!(f, "the owner ends the drain of node {n}"),
            Step::Remove(n, false) => write!(f, "the owner removes node {n}"),
            Step::Remove(n, true) => write!(f, "the owner removes node {n} by force"),
            Step::Block(n, w) => write!(f, "node {n} cannot start {w}"),
            Step::Skip(n, w) => write!(f, "node {n} finds that {w} needs no run"),
            Step::Follow(t, of, true) => write!(f, "task {t} is to follow task {of}"),
            Step::Follow(t, of, false) => write!(f, "task {t} does not follow task {of}"),
            Step::WaitOn(t, of) => write!(f, "task {t} is put off until task {of} is done"),
            Step::Approve(t, by) => write!(f, "{} approves task {t}", by.name()),
            Step::Edit(t) => write!(f, "task {t} gets another text"),
            Step::Reset(t) => write!(f, "the runs of task {t} count anew"),
            Step::Tunnel(t) => write!(f, "task {t} opens a tunnel"),
            Step::Add(q, to, None) => write!(f, "a new task of queue {q}, {}", to.name()),
            Step::Add(q, to, Some(of)) => {
                write!(f, "a new task of queue {q}, {}, after task {of}", to.name())
            }
            Step::Routine(s) => write!(f, "a new routine, every {s} s"),
            Step::Save(r, s) => write!(f, "routine {r} is saved again, every {s} s"),
            Step::Resume(r, true) => write!(f, "routine {r} goes on"),
            Step::Resume(r, false) => write!(f, "routine {r} is paused"),
            Step::Archive(r) => write!(f, "routine {r} is archived"),
            Step::Trigger(r, k) => write!(f, "routine {r} is to make a task now (request {k})"),
            Step::Routines => write!(f, "the server looks which routines are due"),
            Step::Allow => write!(f, "the owner lets bot 0 use every node"),
            Step::Alone(n) => write!(f, "bot 0 may use node {n} only, and its services are there"),
        }
    }
}

impl Step {
    /// Its kind, for the report.
    pub fn kind(&self) -> String {
        let s = format!("{self:?}");
        s.split('(').next().unwrap_or_default().to_string()
    }
}

/// What a pass of the server was seen to do.
#[derive(Debug, Clone, Default)]
pub struct Passed {
    /// What went out to each node, in order.
    pub sent: [Vec<Msg>; NODES],
    /// Who holds each service now, under which number, until when, and
    /// whether that node may keep it.
    pub services: [Option<(Node, i64, Secs, bool)>; SERVICES],
    /// What it now takes each service to do.
    pub known: [Option<Seen>; SERVICES],
    /// What those who follow the services heard so far, if that was looked
    /// at, as [`System::words`].
    pub words: Option<BTreeMap<(usize, Word), u64>>,
    /// `services` was read when the messages had gone out, which makes the
    /// holds of their nodes last longer.
    pub after: bool,
}

#[derive(Debug, Clone)]
pub struct System {
    pub now: Secs,
    /// The nodes are real programs: what they do is passed in
    /// (`node.rs`), and so is what the server's side of a link does.
    pub real: bool,
    /// A task that ran this often is not started again: its node says so.
    pub most: Option<u32>,
    /// Tasks and no bots or services: see [`crate::tasks`].
    pub only_tasks: bool,
    /// Services and no tasks or bots: see [`crate::services`].
    pub only_services: bool,
    /// With services only, what this sequence goes for.
    pub(crate) aim: Option<usize>,
    /// How often those who follow each service heard of each event, and the
    /// alerts its bot was woken with.
    pub words: BTreeMap<(usize, Word), u64>,
    /// What they may have heard once more.
    pub(crate) perhaps: Vec<(usize, Word)>,
    pub alerts: BTreeSet<(usize, Alert)>,
    /// What the server had heard of each when it last looked at a node's.
    before: Vec<Option<Doing>>,
    /// What happened to each service, and what it did then.
    pub(crate) met: Met,
    pub routines: Vec<Routine>,
    /// How many tunnels each task has open.
    pub tunnels: Vec<u32>,
    /// The state each task was in, for the report.
    pub(crate) was: Vec<&'static str>,
    /// Runs their node lost and forgot, by task.
    pub(crate) gone: BTreeMap<usize, Ending>,
    /// How long the message now read was on its way.
    pub(crate) took: Secs,
    /// The only node bot 0, which owns the services, may use.
    pub alone: Option<Node>,
    /// A node dialled: it is late for [`Step::Alone`].
    dialled: bool,
    started: Secs,
    pub hold: BTreeMap<Work, Holder>,
    pub tasks: Vec<Task>,
    pub bots: Vec<Bot>,
    pub services: Vec<Service>,
    pub nodes: Vec<Peer>,
    /// The highest number given out.
    pub last: i64,
    /// What it was when this pass looked at the services.
    floor: i64,
    ids: u64,
    /// Something changed that the next pass must look at, and what it may
    /// have seen when it last looked.
    pub(crate) look: bool,
    looked: Vec<Placement>,
    /// How often the owner changed a service of each node.
    pub(crate) changes: [u64; NODES],
    /// Answers to offers, on their connection: they count at the next pass.
    said: Vec<(Node, u64, Work, i64, bool, bool)>,
    /// What was known of connections that ended, for the next pass.
    ended: Vec<(Node, Side)>,
    /// The node that last held each work it does not hold any more, and
    /// whether the work was taken from it.
    left: BTreeMap<Work, (Node, bool)>,
    /// Runs whose hold ran out, and all runs lost to the work's own account:
    /// what a bot's run had been woken for waits again.
    pub fenced: Vec<Run>,
    pub undone: Vec<Run>,
    pub cov: Coverage,
}

type Res<T = ()> = Result<T, String>;
const MOVES: &str = "a service moves: its node is not away with it";
pub(crate) const SURE: &str =
    "its node is away with it, and the owner is sure that it stopped: it moves";

/// Where each service should run, and the number of its hold.
type Placement = Vec<(bool, Option<Node>, Option<i64>, Option<(bool, Spec, Secs)>)>;

macro_rules! need {
    ($cond:expr, $($why:tt)+) => {
        if !$cond {
            return Err(format!($($why)+));
        }
    };
}

impl Default for System {
    fn default() -> System {
        System::new()
    }
}

impl System {
    pub fn new() -> System {
        let peer = Peer {
            link: Link::new(PATIENCE),
            conn: 0,
            side: Side::default(),
            dialled: 0,
            draining: false,
            drained: 0,
            removed: false,
            asleep: None,
            known: (0, 0),
            void: false,
            stale: false,
            spared: 0,
            past: BTreeSet::new(),
            runs: BTreeMap::new(),
            services: BTreeMap::new(),
            care: BTreeMap::new(),
            listed: vec![],
            holds: None,
            halted: false,
            was: BTreeMap::new(),
            halts: false,
            alerts: vec![],
            stopped: BTreeMap::new(),
            off: BTreeSet::new(),
            applied: 0,
            told: None,
            heard: 0,
            calls: vec![],
            doomed: BTreeSet::new(),
            old: None,
        };
        System {
            now: 0,
            alone: None,
            dialled: false,
            real: false,
            most: None,
            only_tasks: false,
            only_services: false,
            aim: None,
            words: BTreeMap::new(),
            perhaps: vec![],
            alerts: BTreeSet::new(),
            before: vec![],
            met: Met::default(),
            routines: vec![],
            tunnels: vec![0; TASKS],
            was: vec!["pending"; TASKS],
            gone: BTreeMap::new(),
            took: 0,
            started: 0,
            hold: works().map(|w| (w, Holder::new(w.0.policy()))).collect(),
            tasks: QUEUES
                .map(|queue| Task::new(queue, TaskState::Pending(0)))
                .to_vec(),
            // A new bot is woken.
            bots: vec![
                Bot {
                    woken: true,
                    open: None,
                    failed: 0,
                };
                BOTS
            ],
            services: (0..SERVICES)
                .map(|i| Service {
                    there: true,
                    on: true,
                    spec: Spec::PLAIN,
                    asked: 0,
                    begun: 0,
                    on_node: Some(i % NODES),
                    seen: None,
                    key: None,
                })
                .collect(),
            nodes: vec![peer; NODES],
            last: 0,
            floor: 0,
            ids: 0,
            look: true,
            looked: vec![],
            said: vec![],
            ended: vec![],
            changes: [0; NODES],
            left: BTreeMap::new(),
            fenced: vec![],
            undone: vec![],
            cov: Coverage {
                sequences: 1,
                ..Coverage::default()
            },
        }
    }

    /// One whose nodes are real programs (`node.rs`).
    pub fn of_real_nodes() -> System {
        System {
            real: true,
            most: Some(MAX_RUNS),
            ..System::new()
        }
    }

    /// All the work there is now.
    pub fn works(&self) -> impl Iterator<Item = Work> + use<> {
        let of = |k: Kind, n: usize| (0..n).map(move |i| Work(k, i));
        of(Kind::Task, self.tasks.len())
            .chain(of(Kind::Bot, self.bots.len()))
            .chain(of(Kind::Service, self.services.len()))
    }

    pub(crate) fn id(&mut self) -> u64 {
        self.ids += 1;
        self.ids
    }

    pub fn open(&self, w: Work) -> Option<Open> {
        match w.0 {
            Kind::Task => self.tasks[w.1].open,
            Kind::Bot => self.bots[w.1].open,
            Kind::Service => None,
        }
    }

    /// All of it but the time and the report: a step that leaves this as it
    /// was changed nothing.
    pub fn shape(&self) -> String {
        let mut nodes = self.nodes.clone();
        // How long the server knows a node is no change by itself.
        nodes
            .iter_mut()
            .for_each(|p| (p.known, p.spared) = ((0, 0), 0));
        format!(
            "{:?}{:?}{:?}{:?}{:?}{:?}{:?}{:?}",
            self.hold,
            self.tasks,
            self.bots,
            self.services,
            nodes,
            self.routines,
            self.tunnels,
            self.alerts
        )
    }

    /// The nodes the services' owner may use.
    pub(crate) fn several(&self) -> bool {
        self.alone.is_none() && self.two()
    }

    /// Neither node was removed.
    pub(crate) fn two(&self) -> bool {
        self.nodes.iter().all(|n| !n.removed)
    }

    /// Whether the owner of `w` may use node `n`.
    pub(crate) fn allowed(&self, w: Work, n: Node) -> bool {
        let owner = match w.0 {
            Kind::Task => self.tasks[w.1].queue,
            Kind::Bot => w.1,
            Kind::Service => 0,
        };
        owner != 0 || self.alone.is_none_or(|a| a == n)
    }

    /// The node that may still run service `s` for as long as it is away, and
    /// nobody knows: the service does not go to `to`.
    pub fn may_still_run(&self, s: usize, to: Node) -> Option<Node> {
        let held = self.hold[&Work(Kind::Service, s)].kept_by();
        held.filter(|n| *n != to && !self.nodes[*n].link.connected())
    }

    /// The bot that owns the services may use node `n` only, and they are
    /// there: at the very start, before anything else.
    pub fn alone_on(&mut self, n: Node) {
        self.alone = Some(n);
        self.services.iter_mut().for_each(|s| s.on_node = Some(n));
    }

    // --- The joins: what one model announces, and who reacts.

    /// Does `f` to the holder of `w`, and passes on what it announces.
    pub(crate) fn holder<T>(
        &mut self,
        w: Work,
        action: &str,
        f: impl FnOnce(&mut Holder) -> T,
    ) -> T {
        let h = self.hold.get_mut(&w).expect("every work has a holder");
        let from = h.name();
        let out = f(h);
        let to = h.name();
        self.cov.moved("holder", from, action, to);
        out
    }

    /// Holder announced `e` of `w`: the primitive decides what comes next.
    fn announced(&mut self, w: Work, e: Option<Event>) {
        let k = w.0.name();
        match e {
            Some(Event::Taken { node }) => {
                if let Some((_, taken)) = self.left.remove(&w).filter(|(n, _)| *n != node) {
                    let how = if taken { "taken away" } else { "given up" };
                    self.cov
                        .join(format!("{how}, taken by the other node: {k}"));
                }
            }
            Some(Event::GivenUp { node }) => {
                self.left.insert(w, (node, false));
                if w.0 == Kind::Service {
                    self.services[w.1].key = None;
                }
            }
            Some(Event::TakenAway { node }) => {
                self.left.insert(w, (node, true));
                match w.0 {
                    Kind::Task => self.lost(w.1),
                    Kind::Bot => {
                        if let Some(o) = self.bots[w.1].open {
                            self.undone.push(o.run);
                            self.cov.join("taken away, its wake waits again: bot");
                            self.bots[w.1].ended(End::NodeStopped);
                        }
                    }
                    Kind::Service => {
                        if self.services[w.1].key.is_some() && self.several() {
                            self.cov.join("taken away, its key ends: service");
                            self.services[w.1].key = None;
                        }
                    }
                }
            }
            None => {}
        }
    }

    /// Link announced that the server is about to speak to `n`: what `n`
    /// holds lasts longer.
    fn spoke(&mut self, n: Node) {
        let now = self.now;
        for h in self.hold.values_mut() {
            h.heard(n, now);
        }
    }

    /// Link announced that the connection of `n` is over.
    fn link_lost(&mut self, n: Node, lost: Vec<Msg>) {
        for k in kinds(&lost) {
            self.cov.fault(format!("lost: {}", k.name()));
        }
        if lost.iter().any(|m| matches!(m, Msg::Runs(..))) {
            self.list_lost(n);
        }
        self.given_up(n);
        let p = &mut self.nodes[n];
        p.side = Side::default();
        p.old = None;
        self.look = true;
    }

    pub(crate) fn cut(&mut self, n: Node, action: &str) {
        let l = &mut self.nodes[n].link;
        let from = l.name();
        let lost = l.cut();
        self.cov.moved("link", from, action, l.name());
        // A last word on its services still counts.
        if self.nodes[n].side.report.is_some() {
            let side = self.nodes[n].side.clone();
            self.ended.push((n, side));
        }
        self.link_lost(n, lost);
    }

    // --- What the server does by itself.

    /// One second of quiet: what happens in it, in order.
    pub fn second(&mut self) -> Vec<Tick> {
        self.now += 1;
        let now = self.now;
        let mut out = vec![Tick::Second];
        for node in 0..NODES {
            if !self.real
                && self.nodes[node].link.state == Conn::Connecting
                && self.nodes[node].dialled + PATIENCE <= now
            {
                self.cut(node, "gives up");
            }
            if self.real {
                self.unanswered(node, 1);
                continue;
            }
            if self.nodes[node].link.overdue(now) {
                self.cut(node, "no answer");
                out.push(Tick::Cut { node });
            }
            for (work, number) in self.unanswered(node, 0) {
                out.push(Tick::Unanswered { node, work, number });
            }
            if self.nodes[node].link.quiet(now) {
                self.spoke(node);
                let p = &mut self.nodes[node];
                let answered = p.link.idle() && !p.link.silent;
                match answered {
                    true => {
                        p.link.spoke = now;
                        p.heard = now;
                        p.known = (now + 60, now + 60);
                    }
                    false => p.link.tell(Msg::Beat, now, true),
                }
                out.push(Tick::Beat { node, answered });
            }
            if self.nodes[node].asleep.is_none() && self.nodes[node].heard + SELF_FENCE <= now {
                self.self_fence(node);
            }
            if self.only_services && self.nodes[node].asleep.is_none() {
                self.tend(node);
                self.report(node);
            }
        }
        out
    }

    /// Offers `n` did not answer in time (and `more` seconds) count as a no.
    fn unanswered(&mut self, n: Node, more: Secs) -> Vec<(Work, i64)> {
        let (now, conn) = (self.now, self.nodes[n].conn);
        let asked = &mut self.nodes[n].side.asked;
        let due = |at: &Secs| at + PATIENCE + more <= now;
        let late: Vec<(Work, i64)> = asked
            .iter()
            .filter(|(_, (_, at))| due(at))
            .map(|(w, (number, _))| (*w, *number))
            .collect();
        for (work, number) in &late {
            asked.remove(work);
            self.said.push((n, conn, *work, *number, false, true));
        }
        late
    }

    /// The node heard nothing for too long: it stops what may be taken.
    fn self_fence(&mut self, n: Node) {
        let bots: Vec<Work> = self.nodes[n]
            .runs
            .iter()
            .filter(|(w, p)| w.0 == Kind::Bot && p.stage == Stage::Running)
            .map(|(w, _)| *w)
            .collect();
        for w in bots {
            self.exit(n, w, End::NodeStopped);
            self.cov.join("link lost, the node stops it: bot");
        }
        let p = &mut self.nodes[n];
        let care = p.care.len();
        // One it runs without a number goes on if its last list says so too.
        let own = |s| {
            p.listed
                .iter()
                .any(|t| t.service == s && t.on && t.number.is_none())
        };
        p.care.retain(|s, c| c.1.is_none() && own(*s));
        p.listed.retain(|t| t.number.is_none());
        let before = p.services.len();
        p.services.retain(|_, s| s.number.is_none());
        // With services only, it forgets its last list, whatever that named.
        let forgets = self.only_services && (p.applied != 0 || p.care.len() < care);
        if p.services.len() < before || forgets {
            self.cov.join("link lost, the node stops it: service");
            p.applied = 0;
            p.told = None;
            self.tend(n);
            self.report(n);
        }
    }

    /// The answers to offers count, each by its number.
    fn answers(&mut self) {
        let now = self.now;
        for (n, conn, w, number, yes, sure) in std::mem::take(&mut self.said) {
            if yes {
                self.holder(w, "the node says yes", |h| h.accept(number, now));
            } else {
                let e = self.holder(w, "the node says no", |h| h.refuse(number));
                self.announced(w, e);
            }
            let p = &mut self.nodes[n];
            if p.conn == conn {
                match yes && sure {
                    true => p.side.refused.remove(&w),
                    false => p.side.refused.insert(w, now),
                };
            }
        }
    }

    /// A pass of the server, and what it was `seen` to do.
    pub fn passed(&mut self, seen: &Passed) -> Res {
        let now = self.now;
        let take = now - self.started >= GRACE;
        let mut must: [Vec<Msg>; NODES] = Default::default();
        self.answers();
        for w in self.works() {
            let due = matches!(self.hold[&w].state,
                Hold::Held { open: true, keeps: false, until, .. } if until <= now);
            if due {
                match w.0 {
                    Kind::Task => {
                        let node = self.hold[&w].node();
                        if node.is_some_and(|n| !self.nodes[n].link.connected()) {
                            self.cov.join("link lost, its hold stays: task");
                        }
                    }
                    k => self
                        .cov
                        .guard(format!("taken from a silent node: {}", k.name()), take),
                }
            }
            let open = self.open(w);
            let left = matches!(self.hold[&w].state, Hold::Left { until, .. } if until <= now);
            if left {
                self.cov
                    .guard("a removed node's service is free: the server was up", take);
                self.look = true;
            }
            let e = self.holder(w, "time runs out", |h| h.pass(now, take));
            if let (Some(Event::TakenAway { node }), Some(o)) = (e, open) {
                must[node].extend(self.cancel(node, w, o.run, Why::Fenced));
                self.fenced.push(o.run);
            }
            self.announced(w, e);
        }
        self.sync(seen, &mut must)?;
        let held = seen.services.iter().flatten().map(|s| s.1);
        let new: Vec<i64> = held.filter(|f| *f > self.floor).collect();
        need!(
            new.iter().collect::<BTreeSet<_>>().len() == new.len(),
            "two services got the same number: {new:?}"
        );
        for (n, must) in must.iter_mut().enumerate() {
            must.extend(self.cancels(n));
        }
        self.offers(seen)?;
        for (n, must) in must.iter().enumerate() {
            let not_offer = |m: &&Msg| !matches!(m, Msg::Offer { .. });
            let sorted = |mut l: Vec<String>| {
                l.sort();
                l
            };
            let text = |m: &Msg| format!("{m:?}");
            let got = sorted(seen.sent[n].iter().filter(not_offer).map(text).collect());
            let want = sorted(must.iter().map(text).collect());
            need!(got == want, "node {n} was told {got:?}, not {want:?}");
            for m in &seen.sent[n] {
                // A dispatch may take the node longer to answer.
                let urgent = !matches!(m, Msg::Offer { .. });
                self.nodes[n].link.tell(m.clone(), now, urgent);
                self.spoke(n);
            }
        }
        self.heed();
        self.came_right();
        Ok(())
    }

    /// Tells `n` to end `run`, once.
    fn cancel(&mut self, n: Node, work: Work, run: Run, why: Why) -> Option<Msg> {
        let p = &mut self.nodes[n];
        let new = p.link.connected() && p.side.cancels.insert((work, run));
        new.then_some(Msg::Cancel { work, run, why })
    }

    /// The runs of `n` the owner wants ended, each told once a connection.
    fn cancels(&mut self, n: Node) -> Vec<Msg> {
        let wanted: BTreeSet<(Work, Run)> = self
            .works()
            .filter_map(|w| Some((w, self.open(w)?)))
            .filter(|(_, o)| o.node == n && o.stopping)
            .map(|(w, o)| (w, o.run))
            .collect();
        self.nodes[n].side.cancels.retain(|k| wanted.contains(k));
        wanted
            .into_iter()
            .filter_map(|(w, run)| self.cancel(n, w, run, Why::Asked))
            .collect()
    }

    /// The services' part of a pass. The server looks at a node's services
    /// at once when the node or the owner said something new, and now and
    /// then by itself: either may be seen.
    fn sync(&mut self, seen: &Passed, must: &mut [Vec<Msg>; NODES]) -> Res {
        self.floor = self.last;
        let gone = self.ended.len();
        let cov = std::mem::take(&mut self.cov);
        let mut wrong = String::new();
        let mut fits: Option<(System, [Vec<Msg>; NODES])> = None;
        let reported = (0..NODES).filter(|n| self.nodes[*n].side.report.is_some());
        let maybe: Vec<Node> = reported.chain(self.ended.iter().map(|e| e.0)).collect();
        // Connections of real nodes may end in the same second, and nobody
        // knows which one the server saw first.
        let turns = self.real && self.ended.iter().any(|e| e.0 != self.ended[0].0);
        let tries = 1u32 << (gone + NODES);
        for some in 0..tries << u32::from(turns) {
            let mut s = self.clone();
            if some >= tries {
                s.ended.sort_by_key(|e| std::cmp::Reverse(e.0));
            }
            let mut told: [Vec<Msg>; NODES] = Default::default();
            for (i, (n, side)) in std::mem::take(&mut s.ended).into_iter().enumerate() {
                if side.news || some & (1 << i) != 0 {
                    // What the connection after it said is still to be read.
                    let news = s.nodes[n].side.news;
                    s.sync_node(n, &side, seen);
                    s.nodes[n].side.news = news;
                }
            }
            let found = s.placement();
            let any = s.nodes.iter().any(|p| p.link.connected());
            let changed = any && s.look && !s.looked.contains(&found);
            // It may have looked by itself: what it saw then is not new.
            if any {
                (s.look, s.looked) = (false, vec![found]);
            }
            for (n, told) in told.iter_mut().enumerate() {
                let side = s.nodes[n].side.clone();
                let surely = side.news || changed;
                if side.report.is_some() && (surely || some & (1 << (gone + n)) != 0) {
                    let list = s.sync_node(n, &side, seen);
                    // Another node may wait for what this one gave up.
                    s.look = true;
                    told.extend(list.and_then(|l| s.push(n, l, seen)));
                }
            }
            match s.synced(seen, &told) {
                Ok(()) => match &mut fits {
                    // What a look at an ended connection did can also be
                    // the work of the look after it.
                    Some((first, _)) => {
                        s.looked.retain(|l| !first.looked.contains(l));
                        first.looked.extend(s.looked);
                    }
                    None => fits = Some((s, told)),
                },
                // The least the server may do says it best.
                Err(e) if wrong.is_empty() => wrong = e,
                Err(_) => {}
            }
            if gone == 0 && fits.is_some() {
                break;
            }
        }
        let Some((s, told)) = fits else {
            return Err(wrong);
        };
        *self = s;
        self.cov.merge(&cov);
        // A look that changed nothing is not seen, but the server knows the
        // node by it.
        for n in maybe {
            self.nodes[n].known.1 = self.now + 60;
        }
        for (m, t) in must.iter_mut().zip(told) {
            m.extend(t);
        }
        Ok(())
    }

    /// Where each service should run, and who holds it.
    fn placement(&self) -> Placement {
        let of = |(i, v): (usize, &Service)| {
            let h = &self.hold[&Work(Kind::Service, i)];
            // What one that is not there was says nothing.
            if !v.there {
                return (false, None, h.number(), None);
            }
            let reads = (v.there, v.spec, v.asked);
            let reads = self.only_services.then_some(reads);
            (v.on, v.on_node, h.number(), reads)
        };
        let nodes = (self.alone.is_some(), self.alone, None, None);
        let all = self.services.iter().enumerate().map(of);
        all.chain([nodes]).collect()
    }

    /// Whether what `seen` shows of the services is what this system has.
    fn synced(&mut self, seen: &Passed, told: &[Vec<Msg>; NODES]) -> Res {
        for i in 0..self.services.len() {
            let got = &seen.services[i];
            let mut h = self.hold[&Work(Kind::Service, i)].clone();
            if let Some(n) = h.node().filter(|n| seen.after && !seen.sent[*n].is_empty()) {
                h.heard(n, self.now);
            }
            let want = match h.state {
                Hold::Held {
                    node,
                    number,
                    until,
                    keeps,
                    ..
                } => Some((node, number, until, keeps)),
                Hold::Left {
                    node,
                    number,
                    until,
                } => Some((node, number, until, false)),
                _ => None,
            };
            need!(
                *got == want,
                "service {i} is held by (node, number, until, may keep it) {got:?}, not {want:?}"
            );
            let (got, want) = (seen.known[i], self.services[i].seen);
            need!(
                got == want,
                "the server takes service {i} to do {got:?}, not {want:?}"
            );
        }
        for w in std::mem::take(&mut self.perhaps) {
            let count = self.words.get(&w).copied().unwrap_or(0);
            let words = seen.words.as_ref();
            if words.is_some_and(|all| all.get(&w).is_some_and(|got| *got > count)) {
                self.words.insert(w, count + 1);
            }
        }
        if let Some(words) = &seen.words {
            need!(
                *words == self.words,
                "what those who follow the services heard is {words:?}, not {:?}",
                self.words
            );
        }
        for (n, told) in told.iter().enumerate() {
            let list = |m: &&Msg| matches!(m, Msg::Services { .. });
            let got: Vec<&Msg> = seen.sent[n].iter().filter(list).collect();
            need!(
                got == told.iter().collect::<Vec<_>>(),
                "node {n} was told of its services {got:?}, not {told:?}"
            );
        }
        Ok(())
    }

    /// The server takes what `n` last said of its services, gives up what
    /// stopped, and hands `n` what is its own and free.
    fn sync_node(&mut self, n: Node, side: &Side, seen: &Passed) -> Option<Vec<Told>> {
        let now = self.now;
        let report = side.report.clone()?;
        let doing = |s: &Service| s.seen.and_then(|s| s.doing);
        self.before = self.services.iter().map(doing).collect();
        // Nothing said under a sign-on that is void counts.
        if self.nodes[n].removed || self.nodes[n].stale {
            return None;
        }
        let settled = side.sent.is_some() && report.seq == side.seq;
        self.nodes[n].side.news = false;
        self.nodes[n].known.1 = now + 60;
        let runs = report.runs.iter();
        let runs = runs.map(|(i, p)| (*i, p.number, Some(p.process), p.stopping));
        let rest = report.stopped.iter().map(|(i, f)| (*i, *f, None, false));
        for (i, number, process, stopping) in runs.chain(rest) {
            let h = &self.hold[&Work(Kind::Service, i)];
            let counts = match h.number() {
                Some(_) => h.node() == Some(n) && number.is_none_or(|f| h.number() == Some(f)),
                None => self.services[i].on_node == Some(n),
            };
            let counts = counts
                && self.services[i].there
                && (self.services[i].on_node == Some(n) || self.services[i].seen.is_some());
            self.cov.guard("a report counts: service", counts);
            if counts {
                let doing = report.doing.get(&i).copied();
                self.heard_of(i, doing);
                self.services[i].seen = Some(Seen {
                    node: n,
                    process,
                    stopping,
                    doing,
                });
            }
        }
        let mut list = Vec::new();
        for i in 0..self.services.len() {
            let w = Work(Kind::Service, i);
            let s = &self.services[i];
            let here = s.there && s.on_node == Some(n);
            let runs = s.on && here;
            if self.hold[&w].node() == Some(n) && !runs {
                let stopped = !report.runs.contains_key(&i);
                // Told to run it, it may start it again at any moment.
                let last = side.sent.iter().flatten();
                let told = last.clone().any(|t| t.service == i && t.on);
                if stopped {
                    self.cov
                        .guard("a service is given up: its last list was read", settled);
                    self.cov
                        .guard("a service is given up: that list is without it", !told);
                    let settled = settled && !told;
                    if settled && report.stopped.contains_key(&i) {
                        self.cov.join("said to be stopped, it is given up: service");
                    }
                }
                if stopped && settled && !told {
                    let number = self.hold[&w].number().unwrap_or_default();
                    let e = self.holder(w, "ends", |h| h.close(n, number));
                    self.announced(w, e);
                } else {
                    self.hold.get_mut(&w)?.heard(n, now);
                }
            }
            // The last list it read says whether it may run it on alone.
            let own = |t: &Told| t.service == i && t.on && t.number.is_none();
            if settled && !side.sent.iter().flatten().any(own) && self.hold[&w].node() == Some(n) {
                self.hold.get_mut(&w)?.keep(false);
            }
        }
        for i in 0..self.services.len() {
            let w = Work(Kind::Service, i);
            let s = &self.services[i];
            if !s.there || s.on_node != Some(n) {
                continue;
            }
            if !s.on {
                list.push(Told {
                    service: i,
                    on: false,
                    number: None,
                    reads: self.only_services.then_some((s.spec, s.asked)),
                });
                continue;
            }
            match self.hold[&w].node() {
                Some(m) if m == n => self.hold.get_mut(&w)?.heard(n, now),
                Some(_) => {
                    self.cov.guard("a service goes to its node", false);
                    continue;
                }
                None => {
                    // Which number is the server's to choose, above all before.
                    let number = seen.services[i]
                        .map(|(_, f, ..)| f)
                        .filter(|f| *f > self.floor)?;
                    self.last = self.last.max(number);
                    self.cov.guard("a service goes to its node", true);
                    let e = self.holder(w, "is taken", |h| h.take(n, number, now));
                    self.announced(w, e);
                }
            }
            if !self.several() {
                self.hold.get_mut(&w)?.keep(true);
            }
            self.nodes[n].past.remove(&i);
            list.push(Told {
                service: i,
                on: true,
                number: self.hold[&w].number().filter(|_| self.several()),
                reads: self
                    .only_services
                    .then_some((self.services[i].spec, self.services[i].asked)),
            });
        }
        Some(list)
    }

    /// Sends `n` its services when they are not what it was last sent.
    fn push(&mut self, n: Node, list: Vec<Told>, seen: &Passed) -> Option<Msg> {
        let side = &mut self.nodes[n].side;
        let seq = side.seq + 1;
        let same = side.sent.as_ref() == Some(&list);
        let again = side.changes != self.changes[n];
        let was = match self.only_services {
            true => list
                .iter()
                .filter_map(|t| Some((t.service, self.before[t.service]?)))
                .collect(),
            false => BTreeMap::new(),
        };
        let m = Msg::Services { seq, list, was };
        // The owner may have said the same again: it goes out again.
        if same && !(again && seen.sent[n].contains(&m)) {
            return None;
        }
        side.seq = seq;
        if let Msg::Services { list, .. } = &m {
            side.sent = Some(list.clone());
            side.changes = self.changes[n];
        }
        Some(m)
    }

    /// Whether `w` waits for a node.
    fn waits(&self, w: Work) -> bool {
        self.hold[&w].free()
            && match w.0 {
                Kind::Task => self.tasks[w.1].ready(self.now),
                Kind::Bot => self.bots[w.1].ready(),
                Kind::Service => false,
            }
    }

    /// `n` said what room it has: the server knows it for `sure`, or may
    /// not have looked.
    fn room(&mut self, n: Node, full: (bool, bool), sure: bool) {
        let side = &mut self.nodes[n].side;
        match sure {
            true => side.maybe.clear(),
            false => side.maybe.push((side.room, side.full)),
        }
        (side.room, side.full) = (true, full);
    }

    /// Whether `w` may (`sure`: must be able to) go to `n` now.
    fn may_go(&self, w: Work, n: Node, sure: bool) -> bool {
        let p = &self.nodes[n];
        let its_own =
            w.0 != Kind::Task || (!p.draining && self.tasks[w.1].pinned.is_none_or(|to| to == n));
        let has = |(room, full): &(bool, (bool, bool))| match w.0 {
            Kind::Task => *room && !full.0,
            _ => *room && !full.1,
        };
        let last = (p.side.room, p.side.full);
        let mut said = p.side.maybe.iter().chain([&last]);
        let room = if sure { said.all(has) } else { said.any(has) };
        // At the last moment, the server may have given an offer up.
        let last = |at: Secs| self.real && !sure && at + PATIENCE <= self.now;
        let asked = p.side.asked.get(&w).is_some_and(|(_, at)| !last(*at));
        p.link.connected() && !p.void && room && !asked && its_own && self.allowed(w, n)
    }

    /// Whether `w` must go out: a node is there for it that did not refuse
    /// it lately.
    fn must_go(&self, w: Work) -> bool {
        // One whose owner said it starts anew, on a connection the server
        // still takes for good: it may be chosen, and gets nothing.
        let gone = |p: &Peer| p.void && p.link.connected();
        !self.nodes.iter().any(gone)
            && (0..NODES).any(|n| {
                let refused = self.nodes[n].side.refused.get(&w);
                self.may_go(w, n, true) && refused.is_none_or(|at| at + REFUSED <= self.now)
            })
    }

    /// The offers of a pass: only what waits, only to a node that may have
    /// it, and nothing that could go stays behind.
    fn offers(&mut self, seen: &Passed) -> Res {
        let mut out: Vec<(Work, Node, i64)> = Vec::new();
        for (n, sent) in seen.sent.iter().enumerate() {
            for m in sent {
                if let Msg::Offer { work, number } = m {
                    out.push((*work, n, *number));
                }
            }
        }
        out.sort_by_key(|(_, _, number)| *number);
        // One of a queue goes out in a pass: the oldest that can.
        let queues: BTreeSet<usize> = self.tasks.iter().map(|t| t.queue).collect();
        for q in queues {
            let queue: Vec<Work> = (0..self.tasks.len())
                .filter(|t| self.tasks[*t].queue == q)
                .map(|t| Work(Kind::Task, t))
                .collect();
            let gone: Vec<Work> = queue
                .iter()
                .filter(|w| out.iter().any(|(o, _, _)| o == *w))
                .copied()
                .collect();
            need!(gone.len() < 2, "one queue sent out {gone:?} in one pass");
            for w in &queue {
                if gone.contains(w) {
                    break;
                }
                need!(
                    !(self.waits(*w) && self.must_go(*w)),
                    "{w} waits, a node is there for it, and it was not offered"
                );
                if !self.hold[w].free() && self.tasks[w.1].ready(self.now) && !gone.is_empty() {
                    self.cov
                        .join("held though ready again, the next of its queue goes: task");
                }
            }
        }
        for b in 0..self.bots.len() {
            let w = Work(Kind::Bot, b);
            need!(
                out.iter().any(|(o, _, _)| *o == w) || !(self.waits(w) && self.must_go(w)),
                "{w} waits, a node is there for it, and it was not offered"
            );
        }
        for (w, n, number) in out {
            need!(
                self.waits(w),
                "{w} was offered to node {n}, but it is {}, or not ready",
                self.hold[&w].name()
            );
            need!(
                self.may_go(w, n, false),
                "{w} was offered to node {n}, which may not have it"
            );
            need!(
                number > self.last,
                "{w} was offered under number {number}, not above {}",
                self.last
            );
            self.last = number;
            let now = self.now;
            self.holder(w, "is offered", |h| h.offer(n, number, now));
            self.nodes[n].side.asked.insert(w, (number, now));
        }
        Ok(())
    }

    // --- The node's side.

    pub(crate) fn call(
        &mut self,
        n: Node,
        work: Work,
        number: Option<i64>,
        run: Option<Run>,
        ask: Ask,
    ) {
        let id = self.id();
        let p = &mut self.nodes[n];
        p.calls.push(Call {
            id,
            work,
            number,
            run,
            ask,
            conn: p.conn,
            at: self.now,
            answered: None,
            ending: None,
            alert: None,
            also: Vec::new(),
        });
    }

    /// The process of `w` on `n` is over: the server is to know.
    fn exit(&mut self, n: Node, w: Work, end: End) {
        let Some(p) = self.nodes[n].runs.get_mut(&w) else {
            return;
        };
        p.stage = Stage::Over;
        let (number, run) = (p.number, p.run);
        // What it asked and nobody heard is of no use any more.
        self.nodes[n].calls.retain(|c| c.work != w);
        self.call(n, w, Some(number), run, Ask::Finish(end));
        self.ends(n, w, end);
    }

    /// The node says what its services do, when that changed.
    pub(crate) fn report(&mut self, n: Node) {
        let now = self.now;
        let p = &mut self.nodes[n];
        if !p.link.open() {
            return;
        }
        let r = Report {
            seq: p.applied,
            runs: p.services.clone(),
            stopped: p.stopped.clone(),
            doing: p.care.iter().map(|(s, c)| (*s, c.0.doing)).collect(),
        };
        if p.told.as_ref() != Some(&r) {
            p.link.say(Msg::Report(r.clone()), now, false);
            p.told = Some(r);
        }
    }

    fn list_runs(&mut self, n: Node, holds: bool) {
        let p = &mut self.nodes[n];
        let has = |s: Stage| matches!(s, Stage::Running | Stage::Over | Stage::Dead);
        let runs = || {
            p.runs
                .iter()
                .filter(|(_, p)| has(p.stage))
                .filter_map(|(w, p)| Some((*w, p.run?, p.number)))
        };
        let listed = runs()
            .filter(|_| holds)
            .map(|(work, run, number)| Listed { work, run, number })
            .collect();
        // A run it just asked for is one it knows of.
        let open = p
            .runs
            .iter()
            .filter(|(w, _)| w.0 == Kind::Task)
            .filter_map(|(_, p)| p.run)
            .collect();
        p.link.say(Msg::Runs(listed, open), self.now, false);
    }

    /// The node reads its oldest message.
    fn read(&mut self, n: Node, take: bool) {
        let now = self.now;
        let Some(got) = self.nodes[n].link.read(now) else {
            return;
        };
        self.arrived(n, &got);
        self.nodes[n].heard = now;
        if self.real {
            return;
        }
        match got.message {
            Msg::Beat => {}
            Msg::Offer { work, number } => {
                let p = &mut self.nodes[n];
                if take && !p.removed && !p.runs.contains_key(&work) {
                    let p0 = Proc {
                        number,
                        run: None,
                        stage: Stage::Asked,
                    };
                    p.runs.insert(work, p0);
                    self.call(n, work, Some(number), None, Ask::Claim);
                } else {
                    let yes = false;
                    p.link.say(
                        Msg::Answer {
                            work,
                            number,
                            yes,
                            full: Some((false, false)),
                        },
                        now,
                        false,
                    );
                }
                return;
            }
            Msg::Cancel { work, run, why } => {
                let p = self.nodes[n].runs.get(&work).copied();
                if p.is_some_and(|p| p.run.is_none()) && why == Why::Asked {
                    self.nodes[n].doomed.insert(run);
                }
                if let Some(p) = p.filter(|p| p.run == Some(run)) {
                    match (why, p.stage) {
                        (Why::Fenced, _) => self.forget(n, work),
                        (Why::Asked, Stage::Over) => {}
                        (Why::Asked, _) => self.exit(n, work, End::Stopped),
                    }
                }
            }
            Msg::Services { seq, list, was } => match self.only_services {
                true => self.obeys(n, seq, list, Some(&was)),
                false => self.apply(n, seq, &list),
            },
            _ => unreachable!("not a message to a node"),
        }
        self.nodes[n].link.say(Msg::Read, now, true);
        self.report(n);
    }

    fn forget(&mut self, n: Node, w: Work) {
        self.nodes[n].runs.remove(&w);
        self.nodes[n].calls.retain(|c| c.work != w);
    }

    fn apply(&mut self, n: Node, seq: u64, list: &[Told]) {
        self.nodes[n].applied = seq;
        let off = list.iter().filter(|t| !t.on);
        self.nodes[n].off = off.map(|t| t.service).collect();
        for i in 0..self.services.len() {
            let told = list.iter().find(|t| t.service == i);
            let want = told.filter(|t| t.on);
            let process = self.id();
            let runs = self.nodes[n].services.contains_key(&i);
            let rest = &mut self.nodes[n].stopped;
            match told {
                Some(t) if !t.on && !runs => drop(rest.entry(i).or_insert(None)),
                Some(t) if !t.on => {}
                _ => drop(rest.remove(&i)),
            }
            let s = &mut self.nodes[n].services;
            match (want, s.get(&i).copied()) {
                // Under another number it is started again.
                (Some(t), old) => {
                    let same = |p: &Process| t.number.is_none() || p.number == t.number;
                    let new = Process {
                        process: old.filter(same).map_or(process, |p| p.process),
                        number: t.number,
                        stopping: false,
                    };
                    s.insert(i, new);
                }
                (None, Some(p)) => {
                    let stopping = true;
                    s.insert(i, Process { stopping, ..p });
                }
                (None, None) => {}
            }
        }
    }

    /// Records how a message arrived.
    fn arrived(&mut self, n: Node, got: &Got<Msg>) {
        let about = got.message.about();
        let took = got.took;
        self.took = took;
        let mut against: BTreeSet<Work> = got.against.iter().flat_map(|m| m.about()).collect();
        if matches!(got.message, Msg::Offer { .. } | Msg::Cancel { .. }) {
            against.extend(self.nodes[n].calls.iter().map(|c| c.work));
        }
        self.how(&about, took, &against);
    }

    fn how(&mut self, about: &[Work], took: Secs, against: &BTreeSet<Work>) {
        let kinds: BTreeSet<Kind> = about.iter().map(|w| w.0).collect();
        for k in kinds.iter().filter(|_| took >= LATE) {
            self.cov.fault(format!("late: {}", k.name()));
        }
        let crossed: BTreeSet<Kind> = about
            .iter()
            .filter(|w| against.contains(w))
            .map(|w| w.0)
            .collect();
        for k in crossed {
            self.cov.fault(format!("crossed: {}", k.name()));
        }
    }

    // --- What the server hears.

    /// The server hears `m` of `n`; the messages it sends at once.
    fn heard(&mut self, n: Node, m: Msg, old: bool) -> Vec<Msg> {
        let now = self.now;
        let mut out = vec![];
        if self.nodes[n].removed {
            if let Msg::Report(r) = m {
                self.last_word(n, &r);
            }
            return out;
        }
        match m {
            Msg::Read if !old => self.nodes[n].known = (now + 60, now + 60),
            Msg::Answer {
                work,
                number,
                yes,
                full,
            } if !old => {
                let asked = self.nodes[n].side.asked.get(&work);
                if let Some((_, at)) = asked.filter(|a| a.0 == number) {
                    // At the last moment, the server may have given it up.
                    let sure = !self.real || now < at + PATIENCE;
                    self.nodes[n].side.asked.remove(&work);
                    if let Some(full) = full {
                        self.room(n, full, sure);
                    }
                    self.nodes[n].known = (now + 60, now + 60);
                    let conn = self.nodes[n].conn;
                    self.said.push((n, conn, work, number, yes, sure));
                }
            }
            Msg::Room if !old => self.room(n, (false, false), true),
            Msg::Full { bots } if !old => self.room(n, (true, !bots), true),
            Msg::Report(r) if !old => {
                let side = &mut self.nodes[n].side;
                if r.seq == 0 {
                    side.sent = None;
                }
                if side.report.is_none() {
                    self.look = true;
                }
                side.report = Some(r);
                side.news = true;
            }
            Msg::Runs(listed, open) => {
                for l in listed {
                    let counts = self.hold[&l.work].counts(n, l.number);
                    self.cov.guard(
                        format!("a run goes on after a new connection: {}", l.work.0.name()),
                        counts,
                    );
                    match counts {
                        true => {
                            self.hold.get_mut(&l.work).expect("held").heard(n, now);
                        }
                        false => {
                            out.extend(self.cancel(n, l.work, l.run, Why::Fenced));
                        }
                    }
                }
                for t in 0..self.tasks.len() {
                    let Some(o) = self.tasks[t].open.filter(|o| o.node == n) else {
                        continue;
                    };
                    if open.contains(&o.run) {
                        continue;
                    }
                    let gone = o.keyed.unwrap_or(o.since) + UNREPORTED <= now;
                    self.missed(t, gone);
                    if self.only_tasks && !gone && o.since + UNREPORTED <= now {
                        self.cov.join("its key is new: it is not ended yet");
                    }
                    self.cov
                        .guard("a run its node does not know ends: task", gone);
                    if gone {
                        let w = Work(Kind::Task, t);
                        let mine = self.nodes[n].runs.get(&w);
                        if mine.is_some_and(|p| p.run == Some(o.run)) {
                            // It was told of the run after it made this list,
                            // and gets no key for it.
                            self.cov.join("told of the run too late, it is ended: task");
                        }
                        self.lost(t);
                        self.cov
                            .join("node back without it, its hold is given up: task");
                        self.settle(Work(Kind::Task, t), n, o.number);
                    }
                }
            }
            _ => {}
        }
        for m in &out {
            self.nodes[n].link.tell(m.clone(), now, true);
            self.spoke(n);
        }
        let p = &mut self.nodes[n];
        if !old && p.side.room && p.side.report.is_some() && p.link.state == Conn::CatchingUp {
            p.link.spoken();
            self.cov
                .moved("link", "catching up", "said where it stands", "live");
        }
        out
    }

    /// The removed node `n` says what it still runs. Once it has read that no
    /// service is its own, what it does not run is free for the other node. It
    /// speaks for its own program: what one before it held runs out.
    fn last_word(&mut self, n: Node, r: &Report) {
        let read = r.seq == self.nodes[n].side.seq;
        self.cov
            .guard("a removed node's word counts: it read its last list", read);
        if !read {
            return;
        }
        let past = self.nodes[n].past.clone();
        let may = |i: &usize| !r.runs.contains_key(i) && !past.contains(i);
        for i in (0..self.services.len()).filter(may) {
            let w = Work(Kind::Service, i);
            if self.hold[&w].left_by(n) {
                self.holder(w, "its removed node stopped", |h| h.stopped(n));
                self.look = true;
            }
        }
        if r.runs.is_empty() {
            self.cut(n, "it runs no service any more");
        }
    }

    /// The task or bot ended something: its hold goes with it, unless
    /// something still stands behind it.
    fn settle(&mut self, w: Work, n: Node, number: i64) {
        let open = match w.0 {
            Kind::Task => self.tasks[w.1].open(),
            _ => self.open(w).is_some(),
        };
        if !open {
            let e = self.holder(w, "ends", |h| h.close(n, number));
            self.announced(w, e);
        }
    }

    /// The server took something of `n` that says nothing but that it is
    /// there.
    pub fn is_there(&mut self, n: Node) {
        self.nodes[n].known = (self.now + 60, self.now + 60);
    }

    /// Request `id` of `n` arrives. What must be answered. `unknown`: the
    /// server said it had not heard of the node for too long.
    pub fn arrive(&mut self, n: Node, id: u64, lost: bool, unknown: bool) -> Res<Reply> {
        let now = self.now;
        let at = self.nodes[n].calls.iter().position(|c| c.id == id);
        let at = at.ok_or("no such request")?;
        let call = self.nodes[n].calls[at].clone();
        let (min, max) = self.nodes[n].known;
        if unknown {
            need!(
                min <= now,
                "node {n} was heard {} s ago, and refused as unknown",
                now + 60 - min
            );
            return Ok(Reply::Unknown);
        }
        // A notice does not say who it is from; the hold decides.
        let checked = !matches!(call.ask, Ask::Notice)
            && call.work.0 != Kind::Service
            && !self.nodes[n].removed;
        need!(
            !checked || now < max.max(self.nodes[n].spared),
            "node {n} was not heard for 60 s, and its request was taken"
        );
        let about = [call.work];
        let against = self.nodes[n]
            .link
            .down
            .iter()
            .flat_map(|m| m.message.about())
            .collect();
        self.how(&about, now - call.at, &against);
        let k = call.work.0.name();
        let reply = match call.answered.filter(|r| call.ask.kept(*r)) {
            _ if self.nodes[n].removed && call.work.0 != Kind::Service => Reply::Stale,
            Some(r) => r,
            None => self.answer(n, &call),
        };
        if call.answered.is_some() {
            self.cov.fault(format!("repeated: {k}"));
        }
        self.reported(n, &call, lost);
        if lost {
            self.cov.fault(format!("lost: {k}"));
            self.nodes[n].calls[at].answered = Some(reply);
            return Ok(reply);
        }
        self.nodes[n].calls.remove(at);
        if !self.real {
            self.replied(n, &call, reply);
        }
        Ok(reply)
    }

    /// What the server does on `call`, and answers.
    fn answer(&mut self, n: Node, call: &Call) -> Reply {
        let reply = self.acts(n, call);
        self.heed();
        reply
    }

    fn acts(&mut self, n: Node, call: &Call) -> Reply {
        let now = self.now;
        let w = call.work;
        let k = w.0.name();
        if w.0 == Kind::Service {
            return self.service_call(n, call);
        }
        let number = call.number.unwrap_or_default();
        let counts = self.hold[&w].counts(n, number);
        self.cov.guard(format!("a number counts: {k}"), counts);
        if call.ask == Ask::Claim {
            let may = match w.0 {
                Kind::Task => self.tasks[w.1].ready(now) && !self.nodes[n].draining,
                _ => self.bots[w.1].ready(),
            };
            if !counts {
                return Reply::NotClaimed;
            }
            self.cov.guard(format!("a claim is let in: {k}"), may);
            if !may {
                if w.0 == Kind::Task && self.only_tasks {
                    let t = &self.tasks[w.1];
                    if !t.clear() {
                        self.cov
                            .join("offered, then one before it is not done: no claim");
                    } else if matches!(t.state, TaskState::Pending(at) if at > now) {
                        self.cov.join("offered, then put off: no claim");
                    }
                }
                let e = self.holder(w, "a claim is turned down", |h| {
                    h.turned_down(n, number, now)
                });
                self.announced(w, e);
                return Reply::NotClaimed;
            }
            if w.0 == Kind::Task && self.most.is_some_and(|m| self.tasks[w.1].runs >= m) {
                self.tasks[w.1].put(TaskState::Escalated);
                let e = self.holder(w, "a claim is turned down", |h| {
                    h.turned_down(n, number, now)
                });
                self.announced(w, e);
                self.cov
                    .join("ran too often, it is not claimed: task escalated");
                return Reply::NotClaimed;
            }
            let e = self.holder(w, "is claimed", |h| h.open(n, number, now));
            self.announced(w, e);
            if w.0 == Kind::Task {
                let t = &mut self.tasks[w.1];
                if self.only_tasks && !t.after.is_empty() {
                    self.cov.join("those before it are done, it starts");
                }
                t.runs += 1;
                t.put(TaskState::InProgress);
                t.claim = Some((n, number));
                t.pinned = Some(n);
                return Reply::Claimed(None);
            }
            let run = self.begin(w, n, number);
            self.bots[w.1].woken = false;
            return Reply::Claimed(Some(run));
        }
        if !counts {
            return Reply::Stale;
        }
        match call.ask {
            Ask::Start => {
                if self.tasks[w.1].claim != Some((n, number)) {
                    return Reply::Refused;
                }
                Reply::Started(self.begin(w, n, number))
            }
            Ask::Key => {
                if let Some(o) = self.tasks.get_mut(w.1).filter(|_| w.0 == Kind::Task) {
                    o.open.iter_mut().for_each(|o| o.keyed = Some(now));
                }
                Reply::Done
            }
            Ask::Activity => Reply::Done,
            Ask::Cut => {
                let o = self.open(w);
                let may = o.is_some_and(|o| !o.stopping && !o.protected);
                self.cov.guard("a drain cuts a run: task", may);
                if let Some(o) = self.tasks[w.1].open.as_mut().filter(|_| may) {
                    o.cut = true;
                }
                Reply::Said(may)
            }
            Ask::Finish(end) => {
                let mut again = false;
                match w.0 {
                    Kind::Task => {
                        let t = &self.tasks[w.1];
                        let has = t.open.is_some_and(|o| t.claim == Some((o.node, o.number)));
                        let how = match self.tasks[w.1].open {
                            Some(o) if o.stopping && end != End::Stopped => {
                                "aborted, but it ended first"
                            }
                            Some(o) if o.stopping => "aborted",
                            Some(o) if end == End::ResumeCrash && o.touched => {
                                "crash on resume, after a change"
                            }
                            _ => end.name(),
                        };
                        let put_off = t.open.is_some_and(|o| o.put_off && !o.stopping);
                        let put_off = put_off && matches!(t.state, TaskState::Pending(_));
                        if self.only_tasks && put_off && end == End::Crash {
                            self.cov.join("put off, then it crashed: the run counts");
                        }
                        again = self.tasks[w.1].ended(end, now);
                        let twice = end == End::NoLogin && self.tasks[w.1].outages == 2;
                        if twice && has && self.only_tasks {
                            self.cov.join("no login again: it waits twice as long");
                        }
                        let to = self.tasks[w.1].state.name();
                        // Aborted: the task waits for its owner whatever it was.
                        match has || how.starts_with("aborted") {
                            true => self.cov.join(format!("run ended ({how}): task {to}")),
                            false => self
                                .cov
                                .join(format!("run ended, its task had moved on: task {to}")),
                        }
                    }
                    _ => {
                        if let Some(o) = self.bots[w.1].open.filter(|_| end == End::NodeStopped) {
                            self.undone.push(o.run);
                        }
                        self.bots[w.1].ended(end);
                        self.cov.join(format!(
                            "run ended ({}), its hold is given up: bot",
                            end.name()
                        ));
                    }
                }
                self.settle(w, n, number);
                Reply::Said(again)
            }
            Ask::GiveBack => {
                let had = self.tasks[w.1].claim == Some((n, number));
                if had {
                    let t = &mut self.tasks[w.1];
                    t.put(TaskState::Pending(now + 1));
                    t.runs = t.runs.saturating_sub(1);
                }
                self.settle(w, n, number);
                Reply::Said(had)
            }
            Ask::Block => {
                let had = self.tasks[w.1].claim == Some((n, number));
                if had {
                    self.tasks[w.1].put(TaskState::Escalated);
                }
                self.settle(w, n, number);
                Reply::Said(had)
            }
            Ask::Skip => {
                let had = self.tasks[w.1].claim == Some((n, number));
                if had {
                    self.tasks[w.1].put(TaskState::Done);
                    self.cov
                        .join("its routine's check says it needs no run: done");
                }
                self.settle(w, n, number);
                Reply::Said(had)
            }
            Ask::Claim | Ask::Notice => unreachable!("answered above"),
        }
    }

    fn service_call(&mut self, n: Node, call: &Call) -> Reply {
        if call.ask == Ask::Notice && !call.also.is_empty() {
            for (work, number) in
                std::iter::once((call.work, call.number)).chain(call.also.iter().copied())
            {
                let h = &self.hold[&work];
                let s = &self.services[work.1];
                if !s.there {
                    return Reply::Refused;
                }
                let here = s.on_node == Some(n);
                let holds = match (number, h.node()) {
                    (Some(f), Some(_)) => h.counts(n, f),
                    (None, Some(m)) => m == n,
                    (_, None) => here,
                } && !h.left_by(n);
                if !holds {
                    self.cov.guard("a number counts: service", false);
                    return match h.node().is_some() {
                        true => Reply::Stale,
                        false => Reply::Refused,
                    };
                }
            }
            self.cov.guard("a number counts: service", true);
            if !self.only_services && call.answered != Some(Reply::Done) {
                self.bots[0].woken = true;
                self.cov.join("a service's trouble, its bot is woken");
            }
            return Reply::Done;
        }
        let h = &self.hold[&call.work];
        let s = &self.services[call.work.1];
        if !s.there {
            return Reply::Refused;
        }
        let here = s.on_node == Some(n);
        let holds = match (call.number, h.node()) {
            (Some(f), _) if call.ask == Ask::Key => h.counts(n, f),
            (Some(f), Some(_)) => h.counts(n, f),
            (None, Some(m)) => m == n,
            (_, None) => call.ask == Ask::Key || here,
        };
        let stale = match call.ask {
            Ask::Key => here && s.on,
            _ => h.node().is_some(),
        };
        let old = call.number.is_some() && here && s.on && h.node() == Some(n);
        // A removed node's word of it does not count any more.
        let holds = holds && !h.left_by(n);
        let ok = match call.ask {
            Ask::Key => holds && here && s.on && !self.nodes[n].removed,
            _ => holds,
        };
        self.cov.guard("a number counts: service", holds);
        if ok && call.ask == Ask::Key {
            self.services[call.work.1].key = Some(n);
        }
        if call.ask == Ask::Key && !ok && old {
            self.cov.join(crate::services::OLD);
        }
        if call.alert.is_some() && !ok && h.node() == Some(n) {
            self.cov.join(crate::services::LATE);
        }
        if let Some(a) = call.alert.filter(|_| ok) {
            self.alerted(call.work.1, a);
        }
        // Said again, it wakes nobody again.
        if ok
            && !self.only_services
            && call.ask == Ask::Notice
            && call.answered != Some(Reply::Done)
        {
            self.bots[0].woken = true;
            self.cov.join("a service's trouble, its bot is woken");
        }
        match ok {
            true => Reply::Done,
            false if stale => Reply::Stale,
            false => Reply::Refused,
        }
    }

    fn begin(&mut self, w: Work, node: Node, number: i64) -> Run {
        let open = Open {
            run: self.id(),
            node,
            number,
            since: self.now,
            keyed: None,
            stopping: false,
            protected: false,
            cut: false,
            touched: false,
            put_off: false,
        };
        match w.0 {
            Kind::Task => self.tasks[w.1].open = Some(open),
            _ => self.bots[w.1].open = Some(open),
        }
        open.run
    }

    /// The node has the server's answer to `call`.
    fn replied(&mut self, n: Node, call: &Call, reply: Reply) {
        let (w, now) = (call.work, self.now);
        let Some(mut p) = self.nodes[n].runs.get(&w).copied() else {
            return;
        };
        if w.0 == Kind::Service || Some(p.number) != call.number {
            return;
        }
        let stage = match (call.ask, reply) {
            (Ask::Claim, r) => {
                let yes = matches!(r, Reply::Claimed(_)) || p.stage != Stage::Asked;
                let peer = &mut self.nodes[n];
                if p.stage == Stage::Asked && peer.conn == call.conn && peer.link.connected() {
                    let number = p.number;
                    let work = w;
                    peer.link.say(
                        Msg::Answer {
                            work,
                            number,
                            yes,
                            full: Some((false, false)),
                        },
                        now,
                        false,
                    );
                }
                match r {
                    Reply::Claimed(run) => {
                        p.run = run;
                        Some(Stage::Claimed)
                    }
                    // Asked again for what it has.
                    _ if yes => Some(p.stage),
                    _ => None,
                }
            }
            (Ask::Start, Reply::Started(run)) => {
                p.run = Some(run);
                self.call(n, w, Some(p.number), p.run, Ask::Key);
                Some(Stage::Starting)
            }
            (Ask::Key, Reply::Done) => Some(Stage::Running),
            (Ask::Activity, Reply::Done) | (Ask::Cut, Reply::Said(false)) => Some(p.stage),
            (Ask::Cut, Reply::Said(true)) => {
                self.exit(n, w, End::Drained);
                return;
            }
            (Ask::Finish(_), Reply::Said(true)) => {
                p.run = None;
                Some(Stage::Claimed)
            }
            _ => None,
        };
        match stage {
            Some(s) => {
                p.stage = s;
                self.nodes[n].runs.insert(w, p);
                if p.run.is_some_and(|r| self.nodes[n].doomed.remove(&r)) {
                    self.exit(n, w, End::Stopped);
                }
                // It may not have heard the server for too long already.
                if s == Stage::Running && self.nodes[n].heard + SELF_FENCE <= now {
                    self.self_fence(n);
                }
            }
            None => self.forget(n, w),
        }
    }

    // --- What real nodes and the server's real loops were seen to do.

    /// `n` says `m` on its connection.
    pub fn says(&mut self, n: Node, m: Msg) {
        let answer = m == Msg::Read;
        self.nodes[n].link.say(m, self.now, answer);
    }

    /// `n` makes a request; its number here.
    pub fn asks(
        &mut self,
        n: Node,
        work: Work,
        number: Option<i64>,
        run: Option<Run>,
        ask: Ask,
    ) -> u64 {
        self.call(n, work, number, run, ask);
        self.ids
    }

    /// `n` does not make request `id` again.
    pub fn drops(&mut self, n: Node, id: u64) {
        self.nodes[n].calls.retain(|c| c.id != id);
    }

    /// Notice `id` of `n` tells of a trouble that another node told of, by the
    /// same name: it wakes nobody again.
    pub fn told_before(&mut self, n: Node, id: u64) {
        let mut calls = self.nodes[n].calls.iter_mut();
        if let Some(c) = calls.find(|c| c.id == id) {
            c.answered = Some(Reply::Done);
        }
    }

    /// Other services named in notice `id` of `n`, in order, with their fences.
    /// Every named service must hold when the notice arrives.
    pub fn notice_also(&mut self, n: Node, id: u64, also: Vec<(Work, Option<i64>)>) {
        let mut calls = self.nodes[n].calls.iter_mut();
        if let Some(c) = calls.find(|c| c.id == id) {
            c.also = also;
        }
    }

    /// The server sent `n` a sign of life by itself: only to a quiet link.
    pub fn beats(&mut self, n: Node) -> Res {
        let now = self.now;
        // It may come within the second that is not over yet.
        need!(
            self.nodes[n].link.quiet(now + 1),
            "node {n} got a sign of life, {} s after the last word to it",
            now - self.nodes[n].link.spoke
        );
        self.nodes[n].link.tell(Msg::Beat, now, true);
        self.spoke(n);
        Ok(())
    }

    /// The server ended the connection of `n` by itself: only one that owes
    /// it an answer for too long, or of a node it does not know any more, or
    /// one from before the owner said that nothing of `n` is alive.
    pub fn hangs_up(&mut self, n: Node) -> Res {
        let p = &self.nodes[n];
        need!(
            p.link.overdue(self.now + 1) || p.stale || !p.link.open(),
            "the server ended the connection of node {n}, which owed it no answer"
        );
        if p.link.open() {
            self.cut(n, "no answer");
        }
        Ok(())
    }

    /// The server's side of a link, whatever its loop does: it is never
    /// quiet for long, and does not wait for an answer for long. Its loop
    /// may need up to `slack` seconds more.
    pub fn attends(&self, slack: Secs) -> Res {
        for (n, p) in self.nodes.iter().enumerate() {
            let late = self.now.saturating_sub(slack + 1);
            need!(
                !p.link.overdue(late),
                "the server still waits for an answer of node {n}"
            );
            need!(
                !p.link.quiet(late) || p.link.overdue(self.now),
                "the server does not speak to node {n} any more"
            );
        }
        Ok(())
    }

    /// The connection of `n` broke, and both sides know.
    pub fn broken(&mut self, n: Node) {
        self.cut(n, "breaks");
    }

    /// The owner said so on the machine of `n`, whose program is gone: the one
    /// that starts next never had the services that `n` holds.
    pub fn anew(&mut self, n: Node) {
        let held = |i: &usize| self.hold[&Work(Kind::Service, *i)].node() == Some(n);
        self.nodes[n].past = (0..self.services.len()).filter(held).collect();
        self.reconciled(n);
    }

    /// The owner said that nothing of what `n` ran is alive: every run it held
    /// is free, its tasks wait for the owner. Its services stay held: nobody
    /// asked about them.
    pub fn reconciled(&mut self, n: Node) {
        for w in self.works().filter(|w| w.0 != Kind::Service) {
            if self.hold[&w].node() != Some(n) {
                continue;
            }
            let e = self.holder(w, "its node starts anew", |h| h.removed(n));
            if e.is_some() {
                self.cov
                    .join(format!("node starts anew, taken away: {}", w.0.name()));
            }
            self.announced(w, e);
        }
        // Whether or not another node may hold the service.
        for s in self.services.iter_mut().filter(|s| s.key == Some(n)) {
            s.key = None;
        }
        for t in 0..self.tasks.len() {
            let v = &self.tasks[t];
            if v.claim.is_some_and(|c| c.0 == n) || v.open.is_some_and(|o| o.node == n) {
                self.lost(t);
            }
        }
        self.nodes[n].calls.clear();
        (self.nodes[n].known, self.nodes[n].void) = ((0, 0), true);
        self.nodes[n].stale = true;
        // What it said of its services last may not be looked at any more.
        for (_, side) in self.ended.iter_mut().filter(|(m, _)| *m == n) {
            side.news = false;
        }
        self.look = true;
        self.heed();
    }

    // --- The steps.

    /// Takes any step but a pass, an arrival and time going by (their own
    /// methods); the messages the server sends at once, and to whom.
    pub fn take(&mut self, step: &Step) -> Vec<(Node, Msg)> {
        let now = self.now;
        let refused = self.refuses(step).is_some();
        if self.only_services {
            if self.misses(step) {
                self.cov.join("asked for one that is not there: refused");
                return vec![];
            }
            self.meets(step);
        }
        self.dialled |= matches!(step, Step::Dial(_));
        match *step {
            Step::Pass | Step::Later(_) | Step::Arrive(..) => unreachable!("has its own method"),
            Step::Restart => {
                for n in 0..NODES {
                    // It stopped without a word, so when it last heard a node
                    // it still knew is lost. Another crash adds nothing.
                    let p = &mut self.nodes[n];
                    if now < p.known.1 {
                        (p.known.1, p.spared) = (now, now + 60);
                    }
                    if self.nodes[n].link.open() || self.nodes[n].link.state == Conn::Connecting {
                        self.cut(n, "the server restarts");
                    }
                    self.nodes[n].old = None;
                }
                self.said.clear();
                self.ended.clear();
                self.started = now;
                self.look = true;
                self.looked = vec![];
            }
            Step::Silent(n) => self.nodes[n].link.silent = true,
            Step::Sleep(n) => {
                self.nodes[n].link.silent = true;
                self.nodes[n].asleep = Some(now);
            }
            Step::Back(n) => self.back(n),
            Step::Dial(n) => {
                let p = &mut self.nodes[n];
                let from = p.link.name();
                self.cov.guard("a node may connect", !p.removed);
                if p.removed {
                    return vec![];
                }
                p.dialled = now;
                (p.known, p.void) = ((now + 60, now + 60), false);
                if !p.link.connected() {
                    p.link.state = Conn::Connecting;
                    self.cov.moved("link", from, "dials", "connecting");
                }
                self.spoke(n);
            }
            Step::Connect(n) => {
                let p = &mut self.nodes[n];
                let from = p.link.name();
                let old = p.link.up.front().map(|s| s.message.clone());
                let again = p.link.connected();
                p.stale = false;
                let lost = p.link.connect(now);
                self.cov.moved("link", from, "connects", "catching up");
                if again {
                    self.cov.fault("a new connection over a live one");
                }
                self.link_lost(n, lost);
                let p = &mut self.nodes[n];
                let unasked = |m: &Msg| matches!(m, Msg::Room | Msg::Runs(..) | Msg::Report(_));
                p.old = old.filter(|m| again && unasked(m));
                p.conn += 1;
                p.heard = now;
                (p.applied, p.told) = (0, None);
                if self.real {
                    return vec![];
                }
                p.link.say(Msg::Room, now, false);
                self.list_runs(n, true);
                self.report(n);
            }
            Step::Read(n, take) => self.read(n, take),
            Step::Hear(n) => {
                if let Some(got) = self.nodes[n].link.hear(now) {
                    self.arrived(n, &got);
                    let out = self.heard(n, got.message, false);
                    self.heed();
                    return out.into_iter().map(|m| (n, m)).collect();
                }
            }
            Step::HearOld(n) => {
                if let Some(m) = self.nodes[n].old.take() {
                    self.cov.fault("heard on an old connection");
                    self.took = 0;
                    let out = self.heard(n, m, true);
                    self.heed();
                    return out.into_iter().map(|m| (n, m)).collect();
                }
            }
            Step::Start(n, w) => {
                let p = self.nodes[n].runs.get_mut(&w).expect("claimed");
                p.stage = Stage::Starting;
                let (number, run) = (p.number, p.run);
                let ask = if w.0 == Kind::Task {
                    Ask::Start
                } else {
                    Ask::Key
                };
                self.call(n, w, Some(number), run, ask);
            }
            Step::SayYes(n, work) => {
                let p = &mut self.nodes[n];
                let number = p.runs[&work].number;
                let yes = true;
                p.link.say(
                    Msg::Answer {
                        work,
                        number,
                        yes,
                        full: Some((false, false)),
                    },
                    now,
                    false,
                );
            }
            Step::ClaimAgain(n, w) => self.ask(n, w, Ask::Claim),
            Step::GiveBack(n, w) => self.ask(n, w, Ask::GiveBack),
            Step::Block(n, w) => self.ask(n, w, Ask::Block),
            Step::Skip(n, w) => self.ask(n, w, Ask::Skip),
            Step::Activity(n, w) => self.ask(n, w, Ask::Activity),
            Step::Cut(n, w) => self.ask(n, w, Ask::Cut),
            Step::Exit(n, w, end) => self.exit(n, w, end),
            Step::Crash(n) => {
                if self.nodes[n].link.connected() || self.nodes[n].link.state == Conn::Connecting {
                    self.cut(n, "the node dies");
                }
                let works = self.works();
                let p = &mut self.nodes[n];
                p.services.clear();
                p.stopped.clear();
                p.care.clear();
                p.listed.clear();
                p.was.clear();
                p.alerts.clear();
                (p.holds, p.halted) = (None, false);
                for r in p.runs.values_mut().filter(|r| r.stage == Stage::Running) {
                    r.stage = Stage::Dead;
                }
                let dead: Vec<Work> = works
                    .filter(|w| p.runs.get(w).is_some_and(|r| r.stage == Stage::Dead))
                    .collect();
                p.calls
                    .retain(|c| !dead.contains(&c.work) && c.work.0 != Kind::Service);
            }
            Step::Forget(n, w) => {
                self.forgets(n, w);
                self.forget(n, w);
            }
            Step::Relist(n) => self.list_runs(n, false),
            Step::Stopped(n, s) if self.only_services => self.ended(n, s, How::Told),
            Step::Stopped(n, s) => {
                let was = self.nodes[n].services.remove(&s);
                // It goes on listing one it was told is off, not one that
                // is no longer its own.
                if self.nodes[n].off.contains(&s) {
                    let number = was.and_then(|p| p.number);
                    self.nodes[n].stopped.insert(s, number);
                }
                self.report(n);
            }
            Step::ServiceKey(n, s) | Step::Notice(n, s) => {
                let ask = match step {
                    Step::Notice(..) => Ask::Notice,
                    _ => Ask::Key,
                };
                let number = self.nodes[n].services[&s].number;
                self.call(n, Work(Kind::Service, s), number, None, ask);
            }
            Step::Tell(n) => self.tells(n),
            Step::Put(t, to, _) => {
                if self.allows(step) {
                    self.tasks[t].put_by_hand(to, now);
                    self.idle(t);
                }
            }
            Step::Protect(t, on) => {
                let may = self.protects(t, on);
                self.cov
                    .guard("a step that must not be cut starts: no end waits", may);
                if let Some(o) = self.tasks[t].open.as_mut().filter(|_| may) {
                    (o.protected, o.touched) = (on, true);
                }
            }
            Step::Abort(t) => {
                self.tasks[t].put(TaskState::Escalated);
                if let Some(o) = &mut self.tasks[t].open {
                    o.stopping = true;
                }
            }
            Step::Wake(b) => self.bots[b].woken = true,
            Step::StopBot(b) => {
                if let Some(o) = &mut self.bots[b].open {
                    o.stopping = true;
                }
            }
            Step::Move(s, n) | Step::MoveSure(s, n) => {
                let w = Work(Kind::Service, s);
                if self.may_still_run(s, n).is_some() {
                    let sure = matches!(step, Step::MoveSure(..));
                    self.cov.guard(MOVES, sure);
                    if !sure {
                        return vec![];
                    }
                    self.cov.join(SURE);
                    let e = self.holder(w, "is said to have stopped", |h| h.disowned());
                    self.announced(w, e);
                } else {
                    self.cov.guard(MOVES, true);
                }
                let from = self.services[s].on_node.replace(n);
                self.services[s].key = None;
                self.services[s].asked = now;
                from.into_iter()
                    .chain([n])
                    .for_each(|n| self.changes[n] += 1);
                self.look = true;
            }
            Step::Turn(s, on) => {
                self.services[s].on = on;
                self.services[s].asked = now;
                if on {
                    self.services[s].begun = now;
                }
                self.services[s].key = self.services[s].key.filter(|_| on);
                if let Some(n) = self.services[s].on_node {
                    self.changes[n] += 1;
                }
                self.look = true;
            }
            Step::Drain(n, on) => {
                self.nodes[n].draining = on;
                self.nodes[n].halts = false;
                self.nodes[n].drained = now;
                // The bots that may use it are told.
                for b in 0..self.bots.len() {
                    let told = on && self.allowed(Work(Kind::Bot, b), n);
                    self.bots[b].woken |= told;
                }
            }
            Step::Remove(n, force) => {
                let last = self.remove(n, force);
                return last.into_iter().map(|m| (n, m)).collect();
            }
            Step::Alone(n) => self.alone_on(n),
            Step::Allow => {
                self.alone = None;
                self.look = true;
            }
            _ if self.only_services => self.take_service(step),
            _ => self.take_task(step),
        }
        if !refused {
            self.acted(step);
        }
        self.heed();
        vec![]
    }

    fn back(&mut self, n: Node) {
        let p = &mut self.nodes[n];
        p.link.silent = false;
        if p.asleep.take().is_some() && p.heard + SELF_FENCE <= self.now {
            self.cov.join("slept too long, it stops what may be taken");
            self.self_fence(n);
        }
    }

    fn ask(&mut self, n: Node, w: Work, ask: Ask) {
        let p = self.nodes[n].runs[&w];
        self.call(n, w, Some(p.number), p.run, ask);
    }

    /// Whether `n` has something open on the server.
    pub fn unresolved(&self, n: Node) -> bool {
        self.tasks.iter().any(|t| t.claim.is_some_and(|c| c.0 == n))
            || self
                .works()
                .any(|w| self.open(w).is_some_and(|o| o.node == n))
    }

    /// Whether task `t` may start (or end) a step that must not be cut.
    pub fn protects(&self, t: usize, on: bool) -> bool {
        self.tasks[t]
            .open
            .is_some_and(|o| !on || !(o.stopping || o.cut))
    }

    /// Whether the owner may remove `n`: not as easily while a bot has no
    /// other node.
    pub fn removes(&self, n: Node, force: bool) -> bool {
        force || !(self.unresolved(n) || self.alone == Some(n))
    }

    /// What the server still tells `n`: to stop its services.
    fn remove(&mut self, n: Node, force: bool) -> Option<Msg> {
        let may = self.removes(n, force);
        self.cov.guard("a node is removed", may);
        if !may {
            return None;
        }
        self.removing(n);
        if self.nodes[n]
            .link
            .up
            .iter()
            .any(|m| matches!(m.message, Msg::Runs(..)))
        {
            // Nobody heeds it any more.
            self.list_lost(n);
        }
        let now = self.now;
        let told = self.nodes[n].link.connected().then_some(now);
        // That word is for its program, and for what that one may run.
        let past = self.nodes[n].past.clone();
        // Only what is open is settled at once; an offer runs out.
        let all = self.unresolved(n);
        for w in self.works().filter(|w| all || w.0 == Kind::Service) {
            let e = self.holder(w, "its node is removed", |h| match w.0 {
                Kind::Service => h.leaves(n, told.filter(|_| !past.contains(&w.1))),
                _ => h.removed(n),
            });
            if e.is_some() {
                self.cov
                    .join(format!("node removed, taken away: {}", w.0.name()));
            }
            self.announced(w, e);
        }
        // The key goes whether or not another node may hold the service.
        for s in &mut self.services {
            if s.on_node == Some(n) {
                (s.on_node, s.key) = (None, None);
                // The bot is told its service has no node.
                self.bots.iter_mut().take(1).for_each(|b| b.woken = true);
            }
        }
        for t in 0..self.tasks.len() {
            if self.tasks[t].claim.is_some_and(|c| c.0 == n) {
                self.lost(t);
            }
        }
        self.ended.retain(|(m, _)| *m != n);
        let p = &mut self.nodes[n];
        let from = p.link.name();
        // Later than that, no word of it frees anything.
        p.link.part(now + GRACE);
        self.cov
            .moved("link", from, "the node is removed", p.link.name());
        p.removed = true;
        p.runs.clear();
        match self.only_tasks {
            // What it says of a run that ended may still be on its way.
            true => p.calls.retain(|c| c.ending.is_some()),
            false => p.calls.clear(),
        }
        p.old = None;
        // Nothing but its answer to this counts any more.
        p.side = Side {
            seq: p.side.seq + 1,
            ..Side::default()
        };
        self.look = true;
        told?;
        let last = Msg::Services {
            seq: p.side.seq,
            list: vec![],
            was: BTreeMap::new(),
        };
        p.link.tell(last.clone(), now, true);
        Some(last)
    }

    /// Whether `step` can be taken now.
    pub fn can(&self, step: &Step) -> bool {
        let peer = |n: Node| &self.nodes[n];
        let reach = |n: Node| {
            let p = peer(n);
            !p.link.silent && (!p.removed || p.link.open())
        };
        let awake = |n: Node| peer(n).asleep.is_none();
        // What a sleeping node runs does nothing.
        let stage = |n: Node, w: &Work| {
            let p = peer(n).runs.get(w).filter(|_| awake(n));
            p.map(|p| p.stage)
        };
        let quiet = |n: Node, w: Work| !peer(n).calls.iter().any(|c| c.work == w);
        let running = |n: Node, w: Work| stage(n, &w) == Some(Stage::Running) && quiet(n, w);
        if self.misses(step) {
            return true;
        }
        if let Step::Turn(s, _) | Step::Move(s, _) | Step::MoveSure(s, _) = *step {
            if !self.services[s].there {
                return false;
            }
        }
        // The step that made the task may be cut away.
        if let Step::Put(t, ..) | Step::Protect(t, _) | Step::Abort(t) = *step {
            if t >= self.tasks.len() {
                return false;
            }
        }
        match *step {
            Step::Pass => true,
            Step::Later(s) => self.now + s <= LAST,
            Step::Restart => true,
            Step::Silent(n) | Step::Sleep(n) => reach(n),
            Step::Back(n) => peer(n).link.silent && !peer(n).removed,
            Step::Dial(n) => match peer(n).link.state {
                Conn::Down => reach(n),
                Conn::Connecting => false,
                Conn::Refused => true,
                _ => reach(n) && peer(n).dialled < self.now,
            },
            Step::Connect(n) => {
                let l = &peer(n).link;
                reach(n)
                    && (l.state == Conn::Connecting
                        || (l.connected() && peer(n).dialled == self.now && l.spoke < self.now))
            }
            Step::Read(n, take) => {
                let offer = matches!(
                    peer(n).link.down.front().map(|s| &s.message),
                    Some(Msg::Offer { .. })
                );
                reach(n) && !peer(n).link.down.is_empty() && (take || offer)
            }
            Step::Hear(n) => reach(n) && !peer(n).link.up.is_empty(),
            Step::HearOld(n) => reach(n) && peer(n).old.is_some(),
            Step::Arrive(n, id, _) => {
                (reach(n) || (peer(n).removed && !peer(n).link.silent))
                    && peer(n).calls.iter().any(|c| c.id == id)
            }
            Step::Start(n, w) => stage(n, &w) == Some(Stage::Claimed) && quiet(n, w),
            Step::SayYes(n, w) => {
                let said = |m: &Msg| matches!(m, Msg::Answer { work, .. } if *work == w);
                stage(n, &w) == Some(Stage::Asked)
                    && peer(n).link.connected()
                    && !peer(n).link.up.iter().any(|m| said(&m.message))
            }
            Step::ClaimAgain(n, w) => stage(n, &w) == Some(Stage::Claimed) && quiet(n, w),
            Step::GiveBack(n, w) => {
                w.0 == Kind::Task && stage(n, &w) == Some(Stage::Claimed) && quiet(n, w)
            }
            Step::Activity(n, w) => running(n, w),
            Step::Cut(n, w) => w.0 == Kind::Task && running(n, w) && peer(n).draining,
            Step::Exit(n, w, end) => match end {
                End::NodeStopped if stage(n, &w) == Some(Stage::Dead) => true,
                End::Drained | End::Stopped => false,
                End::Clean | End::NodeStopped => running(n, w),
                _ => w.0 == Kind::Task && running(n, w),
            },
            Step::Crash(n) => !peer(n).removed && awake(n),
            Step::Forget(n, w) => w.0 == Kind::Task && stage(n, &w) == Some(Stage::Dead),
            Step::Relist(n) => reach(n) && peer(n).link.state == Conn::Live,
            Step::Stopped(n, s) => awake(n) && peer(n).services.get(&s).is_some_and(|p| p.stopping),
            Step::ServiceKey(n, s) | Step::Notice(n, s) => {
                let on = peer(n).services.contains_key(&s) && !peer(n).removed;
                awake(n) && on && quiet(n, Work(Kind::Service, s))
            }
            Step::Put(t, to, agent) => {
                let v = &self.tasks[t];
                let w = Work(Kind::Task, t);
                let runs = (0..NODES).any(|n| running(n, w) && v.open.is_some_and(|o| o.node == n));
                let same = match (v.state, to) {
                    // With tasks only, its owner may put it off further.
                    (TaskState::Pending(was), TaskState::Pending(at)) => {
                        !self.only_tasks || agent || at <= self.now || at == was
                    }
                    (a, b) => a == b,
                };
                !same && (!agent || (runs && v.claim.is_some()))
            }
            Step::Protect(t, on) => self.tasks[t].open.is_some_and(|o| o.protected != on),
            Step::Abort(t) => self.tasks[t].open.is_some_and(|o| !o.stopping),
            Step::Wake(b) => !self.bots[b].woken,
            Step::StopBot(b) => self.bots[b].open.is_some_and(|o| !o.stopping),
            Step::Move(s, n) => {
                let w = Work(Kind::Service, s);
                self.services[s].on_node != Some(n) && !peer(n).removed && self.allowed(w, n)
            }
            // The owner does not lie: that node runs it no more, and will not.
            Step::MoveSure(s, n) => {
                let held = self.may_still_run(s, n);
                self.can(&Step::Move(s, n))
                    && held
                        .is_some_and(|m| !peer(m).services.contains_key(&s) && !peer(m).starts(s))
            }
            // There must be another one to allow, and it takes new work.
            Step::Allow => self.alone.is_some_and(|a| {
                let busy = |(n, p): (Node, &Peer)| n != a && !p.removed && p.draining;
                (self.two() || peer(a).removed) && !self.nodes.iter().enumerate().any(busy)
            }),
            Step::Alone(_) => self.now == 0 && self.alone.is_none() && !self.dialled,
            Step::Turn(s, on) => self.services[s].on != on,
            Step::Drain(n, on) => {
                let p = peer(n);
                p.draining != on && !p.removed && p.drained < self.now
            }
            Step::Remove(..) => self.two(),
            Step::Block(n, w) => stage(n, &w) == Some(Stage::Claimed) && quiet(n, w),
            Step::Skip(n, w) => {
                let claimed = stage(n, &w) == Some(Stage::Claimed) && quiet(n, w);
                claimed && w.0 == Kind::Task && self.tasks[w.1].made.is_some()
            }
            _ if self.only_services => self.can_service(step),
            _ => self.can_task(step),
        }
    }

    /// Every step that can be taken now, with its weight.
    pub fn steps(&self) -> Vec<(u64, Step)> {
        if self.only_tasks {
            return self.task_steps();
        }
        if self.only_services {
            return self.service_steps();
        }
        // With something unread, a long time ends the link.
        let unread = |p: &Peer| !p.link.idle() && !p.link.silent;
        let long = if self.nodes.iter().any(unread) { 1 } else { 6 };
        // A run its node lost and forgot: the server is to find out.
        let forgotten = |n: Node| {
            (0..self.tasks.len()).any(|t| {
                let run = self.tasks[t].open.filter(|o| o.node == n);
                run.is_some() && !self.nodes[n].runs.contains_key(&Work(Kind::Task, t))
            })
        };
        let forgot = (0..NODES).any(forgotten);
        let runs = |n: Node| {
            let mut on = self.nodes[n].runs.iter();
            on.any(|(w, p)| w.0 == Kind::Task && p.stage == Stage::Running)
        };
        // The server restarts while a removed node's services wait, or while a
        // node is away whose work is taken from it in time.
        let left = self.hold.values().any(|h| h.name() == "left");
        let away = self.hold.iter().any(|(w, h)| {
            let of = h.node().filter(|_| h.is_open() && h.kept_by().is_none());
            w.0 != Kind::Task && of.is_some_and(|n| !self.nodes[n].link.connected())
        });
        // A node is removed with work it said yes to and did not claim.
        let held = |n: Node| {
            let mut all = self.hold.values();
            all.any(|h| h.name() == "held" && h.node() == Some(n))
        };
        let mut all: Vec<(u64, Step)> = vec![
            (30, Step::Pass),
            (8, Step::Later(1)),
            (6, Step::Later(6)),
            (long, Step::Later(15)),
            (long, Step::Later(47)),
            (if forgot { 12 } else { long / 3 }, Step::Later(125)),
            (
                if away {
                    6
                } else if left {
                    3
                } else {
                    1
                },
                Step::Restart,
            ),
        ];
        for n in 0..NODES {
            let dial = match self.nodes[n].link.state {
                Conn::Down => 40,
                _ => 2,
            };
            all.extend([
                (2, Step::Silent(n)),
                (2, Step::Sleep(n)),
                (5, Step::Back(n)),
                (dial, Step::Dial(n)),
                (60, Step::Connect(n)),
                (40, Step::Read(n, true)),
                (3, Step::Read(n, false)),
                (40, Step::Hear(n)),
                (60, Step::HearOld(n)),
                (if runs(n) { 4 } else { 1 }, Step::Crash(n)),
                (if forgotten(n) { 20 } else { 1 }, Step::Relist(n)),
                (if runs(n) { 20 } else { 1 }, Step::Drain(n, true)),
                (2, Step::Drain(n, false)),
            ]);
            for c in &self.nodes[n].calls {
                all.push((24, Step::Arrive(n, c.id, false)));
                all.push((4, Step::Arrive(n, c.id, true)));
            }
            let again = self.now + 90;
            for w in self.works().filter(|w| w.0 != Kind::Service) {
                all.extend([
                    (24, Step::Start(n, w)),
                    (4, Step::SayYes(n, w)),
                    (3, Step::ClaimAgain(n, w)),
                    (2, Step::GiveBack(n, w)),
                    (4, Step::Activity(n, w)),
                    (150, Step::Cut(n, w)),
                    (9, Step::Exit(n, w, End::Clean)),
                    (9, Step::Exit(n, w, End::Crash)),
                    (16, Step::Exit(n, w, End::ResumeCrash)),
                    (9, Step::Exit(n, w, End::Outage { again })),
                    (9, Step::Exit(n, w, End::Settled)),
                    (9, Step::Exit(n, w, End::NodeStopped)),
                    (12, Step::Forget(n, w)),
                ]);
            }
            for s in 0..self.services.len() {
                all.extend([
                    (12, Step::Stopped(n, s)),
                    (6, Step::ServiceKey(n, s)),
                    (5, Step::Notice(n, s)),
                    (1, Step::Move(s, n)),
                    (4, Step::MoveSure(s, n)),
                ]);
            }
        }
        for t in 0..self.tasks.len() {
            let resume = match self.tasks[t].state {
                TaskState::InProgress => 1,
                _ => 12,
            };
            all.extend([
                (10, Step::Put(t, TaskState::Pending(self.now + 30), true)),
                (8, Step::Put(t, TaskState::Done, true)),
                (1, Step::Put(t, TaskState::Escalated, false)),
                (resume, Step::Put(t, TaskState::Pending(self.now), false)),
                (7, Step::Protect(t, true)),
                (1, Step::Protect(t, false)),
                (7, Step::Abort(t)),
            ]);
        }
        for b in 0..self.bots.len() {
            all.extend([(4, Step::Wake(b)), (2, Step::StopBot(b))]);
        }
        // About every second sequence begins so, and the node has time to run
        // its services before another one may.
        all.extend((0..NODES).map(|n| (50, Step::Alone(n))));
        all.push((if self.now > 30 { 6 } else { 1 }, Step::Allow));
        for s in 0..self.services.len() {
            all.extend([(1, Step::Turn(s, false)), (3, Step::Turn(s, true))]);
        }
        if self.now > 100 {
            for n in 0..NODES {
                all.extend([
                    (1, Step::Remove(n, false)),
                    (if held(n) { 4 } else { 1 }, Step::Remove(n, true)),
                ]);
            }
        }
        all.retain(|(_, s)| self.can(s));
        all
    }

    /// The next step on the way to calm: every node back, everything said
    /// and read. `None`: nothing is left to say.
    pub fn calm(&self) -> Option<Step> {
        let mut list = Vec::new();
        for (n, p) in self.nodes.iter().enumerate() {
            list.push(Step::Back(n));
            if p.link.state == Conn::Down {
                list.push(Step::Dial(n));
            }
            if !p.link.connected() {
                list.push(Step::Connect(n));
            }
            list.extend([Step::HearOld(n), Step::Hear(n), Step::Read(n, true)]);
            list.extend(p.calls.iter().map(|c| Step::Arrive(n, c.id, false)));
            list.extend((0..self.services.len()).map(|s| Step::Stopped(n, s)));
            list.push(Step::Tell(n));
            if self.only_services {
                list.push(Step::Drain(n, false));
            }
            let dead = p.runs.iter().filter(|(_, r)| r.stage == Stage::Dead);
            list.extend(dead.map(|(w, _)| Step::Exit(n, *w, End::NodeStopped)));
            list.extend(self.works().map(|w| Step::Start(n, w)));
        }
        list.into_iter().find(|s| self.can(s))
    }

    /// Everything calmed down: a change made while a link was down was not
    /// lost.
    pub fn calmed(&self) -> Res {
        for n in (0..NODES).filter(|n| !self.nodes[*n].removed) {
            need!(
                self.nodes[n].link.state == Conn::Live,
                "node {n} is not back"
            );
            for i in 0..self.services.len() {
                if self.only_services {
                    self.right(i)?;
                    continue;
                }
                let s = &self.services[i];
                let want = s.on && s.on_node == Some(n);
                let runs = self.nodes[n].services.contains_key(&i);
                need!(
                    runs == want,
                    "service {i} on node {n}: runs {runs}, wanted {want}"
                );
            }
        }
        Ok(())
    }

    /// The rules, after every step.
    pub fn check(&self) -> Res {
        self.check_tasks()?;
        self.check_services()?;
        for w in self.works().filter(|w| w.0 != Kind::Service) {
            let on: Vec<Node> = (0..NODES)
                .filter(|n| {
                    self.nodes[*n].asleep.is_none()
                        && self.nodes[*n]
                            .runs
                            .get(&w)
                            .is_some_and(|p| p.stage == Stage::Running)
                })
                .collect();
            need!(on.len() < 2, "{w} runs on both nodes");
            for n in on {
                let number = self.nodes[n].runs[&w].number;
                need!(
                    self.hold[&w].counts(n, number),
                    "node {n} runs {w} under number {number}; it is {:?}",
                    self.hold[&w].state
                );
            }
        }
        for i in 0..self.services.len() {
            let h = &self.hold[&Work(Kind::Service, i)];
            // A removed node may still run it: so nobody else does.
            let on: Vec<Node> = (0..NODES)
                .filter(|n| {
                    self.nodes[*n].asleep.is_none() && self.nodes[*n].services.contains_key(&i)
                })
                .collect();
            // A removed node that had it to itself and whose link ended before
            // it read the last word cannot know: then the owner was told to
            // stop it there. While that word is on its way, nobody else runs it.
            let unaware = |n: &Node| {
                let p = &self.nodes[*n];
                p.removed && p.link.state != Conn::Parting && p.services[&i].number.is_none()
            };
            need!(
                on.len() < 2 || on.iter().any(unaware),
                "service {i} runs on both nodes"
            );
            for n in on {
                if let Some(number) = self.nodes[n].services[&i].number {
                    need!(
                        h.counts(n, number) || (self.nodes[n].removed && h.left_by(n)),
                        "node {n} runs service {i} under number {number}; it is {:?}",
                        h.state
                    );
                }
            }
        }
        Ok(())
    }
}

fn kinds(list: &[Msg]) -> BTreeSet<Kind> {
    list.iter().flat_map(|m| m.about()).map(|w| w.0).collect()
}

/// What the pinned seed must reach: all that these steps can bring about but
/// one join, too rare to ask of every run ("told of the run too late, it is
/// ended"). The report names what was reached and is not here.
pub fn declared() -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let each = |l: &[&str]| -> Vec<String> {
        l.iter()
            .flat_map(|f| Kind::ALL.map(|k| format!("{f}: {}", k.name())))
            .collect()
    };
    Declared {
        states: own(&[
            "holder: free",
            "holder: offered",
            "holder: held",
            "holder: open",
            "holder: left",
            "link: down",
            "link: connecting",
            "link: catching up",
            "link: live",
            "link: parting",
            "link: refused",
        ]),
        transitions: own(&[
            "holder: free --is offered--> offered",
            "holder: free --is taken--> open",
            "holder: held --a claim is turned down--> free",
            "holder: held --ends--> free",
            "holder: held --is claimed--> open",
            "holder: held --its node is removed--> free",
            "holder: held --time runs out--> free",
            "holder: offered --a claim is turned down--> free",
            "holder: offered --is claimed--> open",
            "holder: offered --its node is removed--> free",
            "holder: offered --the node says no--> free",
            "holder: offered --the node says yes--> held",
            "holder: offered --time runs out--> free",
            "holder: open --ends--> free",
            "holder: open --is put elsewhere--> held",
            "holder: open --its node is removed--> free",
            "holder: open --its node is removed--> left",
            "holder: open --is said to have stopped--> free",
            "holder: left --its removed node stopped--> free",
            "holder: left --time runs out--> free",
            "holder: open --time runs out--> free",
            "link: catching up --no answer--> down",
            "link: catching up --said where it stands--> live",
            "link: catching up --the node dies--> down",
            "link: catching up --the node is removed--> parting",
            "link: catching up --the server restarts--> down",
            "link: connecting --connects--> catching up",
            "link: connecting --gives up--> down",
            "link: connecting --the node dies--> down",
            "link: connecting --the node is removed--> refused",
            "link: connecting --the server restarts--> down",
            "link: down --dials--> connecting",
            "link: down --the node is removed--> refused",
            "link: live --connects--> catching up",
            "link: live --no answer--> down",
            "link: live --the node dies--> down",
            "link: live --the node is removed--> parting",
            "link: parting --it runs no service any more--> refused",
            "link: parting --no answer--> refused",
            "link: parting --the server restarts--> refused",
            "link: live --the server restarts--> down",
        ]),
        guards: own(&[
            "a claim is let in: bot",
            "a claim is let in: task",
            "a drain cuts a run: task",
            "a node is removed",
            "a node may connect",
            "a number counts: bot",
            "a number counts: service",
            "a number counts: task",
            "a removed node's service is free: the server was up",
            "a removed node's word counts: it read its last list",
            "a report counts: service",
            "a run goes on after a new connection: bot",
            "a run goes on after a new connection: task",
            "a run its node does not know ends: task",
            "a service goes to its node",
            "a service is given up: its last list was read",
            "a service is given up: that list is without it",
            MOVES,
            "a step that must not be cut starts: no end waits",
            "a task is put elsewhere: no abort waits",
            "taken from a silent node: bot",
            "taken from a silent node: service",
        ]),
        faults: [
            each(&["lost", "late", "crossed", "repeated"]),
            own(&[
                "a new connection over a live one",
                "heard on an old connection",
            ]),
        ]
        .concat(),
        joins: own(&[
            "a service's trouble, its bot is woken",
            "held though ready again, the next of its queue goes: task",
            "link lost, its hold stays: task",
            "link lost, the node stops it: bot",
            "link lost, the node stops it: service",
            "node back without it, its hold is given up: task",
            "node removed, taken away: bot",
            "node removed, taken away: service",
            "node removed, taken away: task",
            "run ended (aborted): task escalated",
            "run ended (aborted, but it ended first): task escalated",
            "run ended (clean exit), its hold is given up: bot",
            "run ended (clean exit): task escalated",
            "run ended (crash on resume): task in_progress",
            "run ended (crash on resume, after a change): task escalated",
            "run ended (crash): task escalated",
            "run ended (drained): task pending",
            "run ended (node stopped), its hold is given up: bot",
            "run ended (node stopped): task escalated",
            "run ended (outage): task pending",
            "run ended (settled): task escalated",
            "run ended (stopped), its hold is given up: bot",
            "run ended, its task had moved on: task done",
            "run ended, its task had moved on: task escalated",
            "run ended, its task had moved on: task pending",
            "said to be stopped, it is given up: service",
            "given up, taken by the other node: bot",
            "given up, taken by the other node: service",
            "given up, taken by the other node: task",
            "slept too long, it stops what may be taken",
            SURE,
            "taken away, its key ends: service",
            "taken away, its wake waits again: bot",
            "taken away, taken by the other node: bot",
            "taken away, taken by the other node: service",
        ]),
    }
}
