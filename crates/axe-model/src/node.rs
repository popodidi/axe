//! The node side, on top of [`System`]: what a real node program adds to
//! [`Holder`](crate::holder) and [`Link`](crate::link).
//!
//! | | |
//! |---|---|
//! | Holds only | the processes that are alive or gone; what the node believes it holds (the runs it was told of, the services it was last told to run); what it still has to say |
//! | Actions | [`Do`]: what the test does to the server, the network, the node's program and its agents |
//! | Takes in | [`Saw`]: what the node was seen to do. The model does not say when; it says whether that may be, and what may not stay undone ([`Whole::owes`]) |
//! | Rules | [`Whole::saw`], [`Whole::owes`], [`Whole::check`] |
//! | Leaves out | the tasks and bots a removed node still runs until its own fence ends them: the server frees their holds at once, so a bot may run twice for that long. A service that ran without a number when its node was cut off or slept and was removed: that node cannot know, and runs it on. A machine that loses its power while nothing gets through; a program told to go while it has no connection; a node that updates itself; what an agent does |
//!
//! Who holds what, and what is on its way, is the central models' alone:
//! [`Whole::sys`], told of the real node's words instead of making them up.
use crate::coverage::Declared;
use crate::holder::State as Hold;
use crate::kept::Keeps;
use crate::link::State as Conn;
use crate::parts::{End, Kind, Run, Work};
use crate::services::{DIES, SLEEPS};
use crate::system::{
    Ask, Listed, Msg, Process, Report, Step, System, Told, Why, NODES, SELF_FENCE, SERVICES,
};
use crate::task::State as TaskState;
use crate::{Node, Secs};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

/// A process, by the number its machine gave it.
pub type Pid = u64;

/// A drained program cuts what may be cut after this long.
pub const CUT_AFTER: Secs = 20;
/// It lets its bots finish for this long once its tasks ended.
const BOT_GRACE: Secs = 60;
/// It asks again this often.
const CUT_EVERY: Secs = 10;
/// A node ends a connection on which it hears nothing for this long.
const DEAF: Secs = 20;
/// The loop of a node's program looks at everything at least this often; it
/// may need two looks.
pub(crate) const LOOK: Secs = 3;
/// A service that failed is started again after a pause of at most this.
pub const PAUSE: Secs = 4;
/// The service that does not stop when it is told to.
const STUBBORN: usize = 1;
/// A service told to stop is made to after this long.
pub const STOP_AFTER: Secs = 5;
/// Between two tries to reach the server.
const RETRY: Secs = 12;
/// A sequence is over by then, as in [`crate::system::LAST`].
const LAST: Secs = 700;

/// What the pinned seed must reach too.
const KEYLESS: &str = "a service starts, and its node asked nobody";
const FIRST: &str = "a service that runs gets its first number";
const LAPSED: &str = "a node wakes, and all it was told before is void";
const NAP: &str = "a node wakes in time, and goes on";

/// A fault, and the step that brings it to a node.
pub type Goal = (&'static str, fn(Node) -> Do);

/// Those a sequence can go for: every declared one that a single step brings.
pub const GOALS: [Goal; 11] = [
    ("connection breaks under", Do::Break),
    ("connection half breaks under", Do::HalfBreak),
    ("network goes silent under", |n| Do::All(Step::Silent(n))),
    ("node asleep under", |n| Do::Freeze(n, true)),
    ("node dies under", Do::Kill),
    ("node drained under", |n| Do::All(Step::Drain(n, true))),
    ("node paused under", |n| Do::Freeze(n, false)),
    ("node removed under", |n| Do::All(Step::Remove(n, true))),
    ("node stopped under", Do::Halt),
    ("node updated under", Do::Leave),
    ("server restarts under", |_| Do::All(Step::Restart)),
];
/// A sequence goes for its goal after this many steps, up to so many.
const GOAL_FROM: u64 = 30;
const GOAL_TO: u64 = 150;

/// The node's program.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Life {
    Off,
    On,
    /// Told to go for an update: it takes no task, waits for its runs, and
    /// cuts those it may.
    Draining(Secs),
    /// Told to stop: it stops everything, and says so.
    Stopping(Secs),
}

/// A run the node was told of and has not been told is over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mine {
    pub work: Work,
    pub number: i64,
    /// The server gave it a key.
    pub key: Option<bool>,
    /// The node wrote it down: it lists the run on a new connection.
    pub noted: bool,
    pub pid: Option<Pid>,
    /// It had a process.
    ran: bool,
    /// Its process is over.
    pub over: bool,
    /// The ends the node may tell of, by what happened to it.
    pub ends: BTreeSet<End>,
    /// The node knows it must end.
    pub doomed: bool,
    /// The node told of the end (the server may not have heard).
    pub told: bool,
}

/// A process of a service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Serves {
    pub pid: Pid,
    pub number: Option<i64>,
    /// It was told to stop.
    pub stopping: bool,
    /// When it was seen to start.
    since: Secs,
}

/// One node's machine.
#[derive(Debug, Clone)]
pub struct Machine {
    pub life: Life,
    /// The node's end of the connection, by [`crate::system::Peer::conn`].
    pub linked: Option<u64>,
    /// It wants a new one, and waits for it.
    dialling: bool,
    /// It stands still, with all it runs, since then; `true`: its machine
    /// is asleep, and only some of its clocks count the time.
    pub frozen: Option<(Secs, bool)>,
    /// When it last went on again.
    woke: Option<Secs>,
    /// It was not connected since it started: it gives up if it cannot.
    fresh: bool,
    /// When its program last heard the server.
    pub heard: Secs,
    pub runs: BTreeMap<Run, Mine>,
    pub services: BTreeMap<usize, Serves>,
    /// What it was last told of its services, and in which message.
    pub declared: Vec<Told>,
    /// Its loop waited for no answer when the last second went by.
    idle: bool,
    /// The lists before, back to one its loop did read: a node that goes
    /// takes no new one.
    before: Vec<Told>,
    /// It was unheard for so long that it may have forgotten the services
    /// it has a number for, until the next list.
    pub(crate) forgot: bool,
    /// Its loop has not looked at the last list yet: a new connection
    /// drops it.
    pub(crate) unread: bool,
    /// It may not have read the last list.
    pub(crate) unsure: bool,
    pub(crate) seq: u64,
    /// The services it has a new key for, to start them with, and under
    /// which number.
    keys: BTreeMap<usize, Option<i64>>,
    /// Numbers it was told of before it was unheard for too long: it starts
    /// no service under one, until a new list says it again.
    void: BTreeSet<(usize, i64)>,
    /// The numbers a service it asked no key for may have, until it says
    /// which.
    maybe: BTreeMap<usize, Vec<Option<i64>>>,
    /// A service failed, or could not start: it may rest until then.
    pub(crate) rests: BTreeMap<usize, Secs>,
    /// Offers it read on this connection.
    offers: VecDeque<(Work, i64)>,
    /// Offers of the connection before: it may still claim those (they are
    /// void, or it holds the work), and tells nobody.
    old_offers: VecDeque<(Work, i64)>,
    /// Requests of its loop that wait for an answer: it does nothing else.
    pub busy: bool,
    /// Told to stop, it gave a request up: it may not end well.
    gave_up: bool,
    /// When it last had a task's process, or was not to go.
    tasks_on: Secs,
    /// Something went wrong between it and the server since it started.
    trouble: bool,
    /// What it wrote down then is not known: it may refuse to start.
    doubt: bool,
    /// Told to stop, it ended all it ran: when it starts it settles what is
    /// open by itself, once the server let it connect.
    stopped: bool,
    /// What it ran when the owner settled it, and nothing got through.
    unasked: BTreeSet<Run>,
    /// The request it waits for is one it writes down first.
    wrote: bool,
    /// Its loop has written down a request that was not done.
    pending: bool,
    /// How many seconds its loop was free.
    pub(crate) free: Secs,
    /// Said on this connection: that it has room (or not), its runs.
    said: (bool, bool),
    pub(crate) report: Option<Report>,
    /// Runs it was told to end before it had them, and why.
    cancels: BTreeMap<Run, BTreeSet<End>>,
    /// The tasks it claimed and made no run for yet, by their number;
    /// `true`: the server refused it one.
    claims: BTreeMap<Work, (i64, bool)>,
    /// Its loop saw that the program is to go.
    saw: bool,
    /// Since when, as far as one can tell.
    saw_at: Secs,
    /// Since when it may have seen that: it had an answer after it was told.
    may_saw: Option<Secs>,
    /// When it last asked to cut each run.
    cuts: BTreeMap<Run, Secs>,
    /// With services only: what it does for each.
    pub(crate) keeps: Keeps,
    /// What it has not done yet: since when, on both clocks.
    owed: BTreeMap<String, (Secs, Secs)>,
}

impl Machine {
    fn new() -> Machine {
        Machine {
            life: Life::Off,
            linked: None,
            dialling: false,
            frozen: None,
            woke: None,
            fresh: false,
            heard: 0,
            runs: BTreeMap::new(),
            services: BTreeMap::new(),
            declared: vec![],
            before: vec![],
            forgot: false,
            unread: false,
            unsure: false,
            seq: 0,
            keys: BTreeMap::new(),
            void: BTreeSet::new(),
            maybe: BTreeMap::new(),
            rests: BTreeMap::new(),
            offers: VecDeque::new(),
            old_offers: VecDeque::new(),
            busy: false,
            gave_up: false,
            tasks_on: 0,
            trouble: false,
            doubt: false,
            stopped: false,
            unasked: BTreeSet::new(),
            wrote: false,
            pending: false,
            free: 0,
            said: (false, false),
            report: None,
            cancels: BTreeMap::new(),
            claims: BTreeMap::new(),
            saw: false,
            saw_at: 0,
            idle: false,
            may_saw: None,
            cuts: BTreeMap::new(),
            keeps: Keeps::default(),
            owed: BTreeMap::new(),
        }
    }

    pub fn on(&self) -> bool {
        self.life != Life::Off
    }

    /// It does something, if there is something to do.
    pub(crate) fn goes(&self) -> bool {
        self.on() && self.frozen.is_none()
    }

    /// Its loop does not wait any more, if only for a moment.
    fn goes_on(&mut self, now: Secs) {
        if matches!(self.life, Life::Draining(_)) && !self.saw {
            self.may_saw.get_or_insert(now);
        }
    }

    /// It was unheard for so long that it stops what may be taken from it.
    pub(crate) fn is_lost(&self, now: Secs) -> bool {
        now - self.heard >= SELF_FENCE
    }

    pub(crate) fn leaves(&self) -> bool {
        matches!(self.life, Life::Draining(_) | Life::Stopping(_))
    }

    /// What it was told to run of service `s`.
    pub(crate) fn wants(&self, s: usize) -> Option<Told> {
        let t = self.declared.iter().find(|t| t.service == s && t.on);
        t.copied()
    }

    /// Whether it may still start service `s` under `number`.
    fn told(&self, s: usize, number: Option<i64>) -> bool {
        let old = self.before.iter();
        // One that goes takes nothing new, but what it lost it lost.
        let keeps = self.leaves() && self.wants(s).is_some();
        let old = old.filter(|_| keeps || self.unread || self.unsure);
        let mut all = self.declared.iter().chain(old);
        all.any(|t| t.service == s && t.on && t.number == number)
    }

    /// The numbers it may start service `s` under when it asks for no key,
    /// the last one it was told first: whether its loop has read that yet,
    /// nobody can tell from outside.
    fn starts_as(&self, s: usize) -> Vec<Option<i64>> {
        let old = self.before.iter().rev();
        let old = old.filter(|_| self.unread || self.unsure || self.leaves());
        let all = self.wants(s).into_iter().chain(old.copied());
        let on = all.filter(|t| t.service == s && t.on);
        on.map(|t| t.number).collect()
    }

    /// Whether it may not start service `s` under `number` any more.
    fn is_void(&self, s: usize, number: Option<i64>) -> bool {
        number.is_some_and(|f| self.void.contains(&(s, f)))
    }

    /// It has something open in its own books: it does not start on them.
    pub fn unresolved(&self) -> bool {
        self.pending || self.runs.values().any(|m| m.noted)
    }

    /// All it has open are runs whose end it told, and it has some.
    fn only_told(&self) -> bool {
        let mut runs = self.runs.values();
        let never = |m: &Mine| m.work.0 == Kind::Task && m.told && !m.ran;
        !self.busy && !self.runs.is_empty() && self.claims.is_empty() && runs.all(never)
    }

    fn run_of(&self, pid: Pid) -> Option<Run> {
        let mut all = self.runs.iter();
        all.find(|(_, m)| m.pid == Some(pid)).map(|(r, _)| *r)
    }

    /// Everything it knew of its connection is void.
    pub fn unlinked(&mut self) {
        self.linked = None;
        self.unsure |= self.unread;
        self.dialling = false;
        self.old_offers.append(&mut self.offers);
        self.said = (false, false);
        self.report = None;
        self.seq = 0;
    }
}

/// What the test does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Do {
    /// Something of the server, its owner, the network or the clock.
    All(Step),
    /// The node gets the oldest message to it.
    Carry(Node),
    /// The server gets the oldest message from it.
    Hear(Node),
    /// The server gets a request; `true`: the node does not get the answer.
    Arrive(Node, u64, bool),
    Dial(Node),
    Connect(Node),
    /// An agent's process ends by itself.
    End(Node, Work, End),
    /// A service's process fails.
    Fail(Node, usize),
    /// It ends, and all is well.
    EndsWell(Node, usize),
    /// The connection breaks.
    Break(Node),
    /// Only the node notices.
    HalfBreak(Node),
    /// The program dies with all it runs.
    Kill(Node),
    /// The node's program starts.
    Boot(Node),
    /// The owner says that nothing of what it ran is alive.
    Reconcile(Node),
    /// The owner says the same to the server, of one that lives and is cut off.
    Settle(Node),
    /// The program is told to go for an update.
    Leave(Node),
    /// The program is told to stop.
    Halt(Node),
    /// The node's machine stands still. `true`: it is asleep, and its
    /// monotonic clock stands still too.
    Freeze(Node, bool),
    /// It goes on where it was.
    Thaw(Node),
}

impl fmt::Display for Do {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Do::All(s) => s.fmt(f),
            Do::Carry(n) => write!(f, "node {n} gets a message"),
            Do::Hear(n) => Step::Hear(n).fmt(f),
            Do::Arrive(n, id, lost) => Step::Arrive(n, id, lost).fmt(f),
            Do::Dial(n) => Step::Dial(n).fmt(f),
            Do::Connect(n) => Step::Connect(n).fmt(f),
            Do::End(n, w, e) => write!(f, "the process of {w} on node {n} ends: {}", e.name()),
            Do::Fail(n, s) => write!(f, "the process of service {s} on node {n} fails"),
            Do::EndsWell(n, s) => write!(f, "the process of service {s} on node {n} ends well"),
            Do::Break(n) => write!(f, "the connection of node {n} breaks"),
            Do::HalfBreak(n) => write!(f, "the connection of node {n} breaks, only it notices"),
            Do::Kill(n) => write!(f, "the program of node {n} dies with all it runs"),
            Do::Boot(n) => write!(f, "the program of node {n} starts"),
            Do::Reconcile(n) => write!(f, "the owner says nothing of node {n} is alive"),
            Do::Settle(n) => write!(f, "the owner takes node {n} for dead, and it is cut off"),
            Do::Leave(n) => write!(f, "the program of node {n} is told to go for an update"),
            Do::Halt(n) => write!(f, "the program of node {n} is told to stop"),
            Do::Freeze(n, false) => write!(f, "node {n} stands still"),
            Do::Freeze(n, true) => write!(f, "node {n} falls asleep"),
            Do::Thaw(n) => write!(f, "node {n} goes on"),
        }
    }
}

impl Do {
    /// Its kind, for the report.
    pub fn kind(&self) -> String {
        match self {
            Do::All(s) => s.kind(),
            d => {
                let s = format!("{d:?}");
                s.split('(').next().unwrap_or_default().to_string()
            }
        }
    }
}

/// What a node was seen to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Saw {
    /// It makes a request; the models' number of it comes back.
    Asks {
        work: Work,
        number: Option<i64>,
        run: Option<Run>,
        ask: Ask,
    },
    /// It makes request `0` again, for this work under this number.
    AsksAgain(u64, Work, Option<i64>),
    /// Its loop makes a request the models do not know. `true`: one it
    /// writes down first.
    AsksOther(bool),
    /// It does not wait any more for the answer to a request of its loop
    /// (`Some(true)`: nor does it ask again), or to be connected.
    GivesUp(Option<bool>),
    Says(Msg),
    /// It wants a new connection.
    Dials,
    /// It ended its end of the connection.
    HangsUp,
    /// A process is there.
    Up(Work, Option<Run>, Pid),
    /// A process is gone.
    Gone(Pid),
    /// The node's program ended; `true`: as it should.
    Exits(bool),
    /// It did not start: something is unresolved.
    Refuses,
    /// It starts, and settles what it left open when it was told to stop.
    Settles,
}

type Res<T = ()> = Result<T, String>;

/// A duty of the loop of the program.
fn looped(what: String) -> (String, Secs, bool) {
    (what, LOOK, true)
}

macro_rules! need {
    ($cond:expr, $($why:tt)+) => {
        if !$cond {
            return Err(format!($($why)+));
        }
    };
}

/// The server and the nodes: the central models, and a machine each.
#[derive(Debug, Clone)]
pub struct Whole {
    pub sys: System,
    pub at: Vec<Machine>,
    /// The fault this sequence brings about for sure ([`GOALS`]).
    pub goal: Option<Goal>,
    /// With services only, the first of the [`crate::stories`] it goes for.
    pub story: usize,
    /// The services that need no key: their node asks nobody before it
    /// starts them.
    pub keyless: BTreeSet<usize>,
    /// The services a node may have without a number, and was not told yet
    /// that another one may have them too. `true`: it was out of reach
    /// since, so the server may have taken them from it.
    untold: BTreeMap<(Node, usize), bool>,
}

impl std::ops::Deref for Whole {
    type Target = System;
    fn deref(&self) -> &System {
        &self.sys
    }
}

impl std::ops::DerefMut for Whole {
    fn deref_mut(&mut self) -> &mut System {
        &mut self.sys
    }
}

impl Default for Whole {
    fn default() -> Whole {
        Whole::new()
    }
}

impl Whole {
    pub fn new() -> Whole {
        Whole {
            sys: System::of_real_nodes(),
            at: vec![Machine::new(); NODES],
            goal: None,
            story: 0,
            keyless: BTreeSet::new(),
            untold: BTreeMap::new(),
        }
    }

    fn fault(&mut self, f: String) {
        self.sys.cov.fault(f);
    }

    // --- What the test did.

    /// Notes what `d` does to the nodes. Steps of the server and requests
    /// go to [`System`] by themselves; this comes after.
    pub fn did(&mut self, d: &Do) {
        let now = self.sys.now;
        if self.sys.only_services {
            match *d {
                Do::Freeze(n, true) => self.sys.meet_on(n, SLEEPS),
                Do::Kill(n) => self.sys.meet_on(n, DIES),
                _ => {}
            }
            self.drains_told();
        }
        match *d {
            Do::All(Step::Restart) => self.at.iter_mut().for_each(|m| m.trouble = true),
            Do::All(Step::Silent(n) | Step::Remove(n, _))
            | Do::Break(n)
            | Do::HalfBreak(n)
            | Do::Arrive(n, _, true) => self.at[n].trouble = true,
            _ => {}
        }
        match *d {
            Do::All(Step::Remove(n, _)) if self.sys.nodes[n].removed => {
                self.fault_on("node removed under", n);
            }
            Do::All(Step::Restart) => {
                for n in 0..NODES {
                    self.fault_on("server restarts under", n);
                }
            }
            Do::All(Step::Drain(n, true)) => self.fault_on("node drained under", n),
            Do::All(Step::Silent(n)) => self.fault_on("network goes silent under", n),
            Do::Connect(n) => {
                let conn = self.sys.nodes[n].conn;
                // Nobody knows whether it read the last list before.
                if self.at[n].unread || self.at[n].unsure {
                    self.all_unclear(n, false);
                }
                let m = &mut self.at[n];
                m.unlinked();
                // But one its loop is busy with, they are forgotten.
                if !m.busy {
                    m.old_offers.clear();
                }
                m.linked = Some(conn);
                m.fresh = false;
                // Unheard for so long, what it ran ends, connected or not.
                if now - m.heard >= SELF_FENCE {
                    m.forgot = true;
                    let all = m.runs.values_mut().filter(|r| r.work.0 == Kind::Bot);
                    for r in all.filter(|r| r.pid.is_some() || (r.over && !r.told)) {
                        r.ends.insert(End::NodeStopped);
                    }
                }
                m.heard = now;
            }
            Do::Break(n) => {
                self.sys.broken(n);
                self.at[n].unlinked();
                self.fault_on("connection breaks under", n);
            }
            Do::HalfBreak(n) => {
                self.at[n].unlinked();
                self.fault_on("connection half breaks under", n);
            }
            Do::End(n, w, end) => {
                let m = self.at[n].runs.values_mut();
                for m in m.filter(|m| m.work == w && m.pid.is_some()) {
                    m.ends.insert(end);
                }
            }
            Do::Fail(n, s) | Do::EndsWell(n, s) => {
                let well = matches!(d, Do::EndsWell(..));
                self.at[n].keeps.ends.insert(s, well);
                self.at[n].rests.insert(s, now + PAUSE);
            }
            Do::Kill(n) => {
                self.fault_on("node dies under", n);
                if self.sys.nodes[n].link.open() || self.sys.nodes[n].link.state == Conn::Connecting
                {
                    self.sys.broken(n);
                }
                self.sys.nodes[n].calls.clear();
                let m = &mut self.at[n];
                m.unlinked();
                m.life = Life::Off;
                m.frozen = None;
                m.busy = false;
                m.services.clear();
                m.keys.clear();
                m.void.clear();
                m.maybe.clear();
                m.cancels.clear();
                m.claims.clear();
                m.declared.clear();
                m.before.clear();
                m.rests.clear();
                m.runs.values_mut().for_each(|r| r.pid = None);
                m.runs.retain(|_, r| r.noted);
                m.owed.clear();
                self.forgets(n);
            }
            Do::Boot(n) => {
                let m = &mut self.at[n];
                (m.life, m.heard, m.busy, m.fresh) = (Life::On, now, false, true);
                (m.gave_up, m.trouble) = (false, false);
                m.old_offers.clear();
                m.void.clear();
                m.maybe.clear();
                m.cuts.clear();
                self.forgets(n);
            }
            Do::Reconcile(n) => self.settled(n),
            Do::Settle(n) => {
                self.sys.reconciled(n);
                self.at[n].unasked = self.at[n].runs.keys().copied().collect();
            }
            Do::Leave(n) => {
                (self.at[n].life, self.at[n].saw) = (Life::Draining(now), false);
                self.at[n].may_saw = None;
                self.fault_on("node updated under", n);
            }
            Do::Halt(n) => {
                (self.at[n].life, self.at[n].saw) = (Life::Stopping(now), false);
                self.fault_on("node stopped under", n);
            }
            Do::Freeze(n, asleep) => {
                // What ended just before, its loop may see only after that;
                // and read a list only then, if it says nothing of it yet.
                self.hears(n);
                let at = &self.at[n];
                let read = at.report.as_ref().map(|r| r.seq) == Some(at.seq);
                if !read && self.sys.only_services {
                    self.all_unclear(n, false);
                }
                self.at[n].frozen = Some((now, asleep));
                let what = if asleep { "asleep" } else { "paused" };
                self.fault_on(&format!("node {what} under"), n);
            }
            Do::Thaw(n) => {
                let m = &mut self.at[n];
                let (since, asleep) = m.frozen.take().expect("it stood still");
                m.woke = Some(now);
                if asleep {
                    m.rests.values_mut().for_each(|t| *t += now - since);
                }
                // It had no time for any of it.
                m.owed.clear();
                let long = now - m.heard >= SELF_FENCE;
                if asleep {
                    let care = self.sys.nodes[n].care.values_mut();
                    care.for_each(|c| c.0.slept(since, now - since));
                }
                self.sys.cov.join(if long { LAPSED } else { NAP });
            }
            Do::All(Step::Allow) => {
                for n in 0..NODES {
                    // It may be connected again within this second.
                    let away = self.away(n);
                    self.untold.extend((0..SERVICES).map(|s| ((n, s), away)));
                }
            }
            _ => {}
        }
    }

    /// Whether node `n` takes nothing any more that its connection may still
    /// hold: it did not listen for too long.
    pub fn deaf(&self, n: Node) -> bool {
        self.sys.now - self.at[n].heard >= DEAF
    }

    /// Nothing the server says gets to node `n` now.
    fn away(&self, n: Node) -> bool {
        let (at, peer) = (&self.at[n], &self.sys.nodes[n]);
        let here = peer.link.open() && at.linked == Some(peer.conn);
        !here || peer.link.silent || at.frozen.is_some()
    }

    /// Nothing of `n` is open any more, in its books or the server's.
    fn settled(&mut self, n: Node) {
        self.sys.anew(n);
        let at = &mut self.at[n];
        at.runs.clear();
        at.claims.clear();
        (at.pending, at.doubt, at.stopped) = (false, false, false);
    }

    /// Counts a fault for every kind of work alive on `n`.
    fn fault_on(&mut self, what: &str, n: Node) {
        for k in self.kinds_on(n) {
            self.fault(format!("{what} its work: {}", k.name()));
        }
    }

    /// What is still to do for this sequence's goal: it begins at random,
    /// then work gets going until one node has some of every kind, the fault
    /// hits that node, and all goes on at random.
    fn aims(&self) -> Option<Goal> {
        let (what, step) = self.goal?;
        let hit = |k: Kind| {
            let f = format!("{what} its work: {}", k.name());
            self.sys.cov.faults.contains_key(&f)
        };
        let due = (GOAL_FROM..GOAL_TO).contains(&self.sys.cov.steps);
        (due && !self.kinds().iter().all(|k| hit(*k))).then_some((what, step))
    }

    /// What there is in this sequence.
    fn kinds(&self) -> &'static [Kind] {
        match self.sys.only_services {
            true => &[Kind::Service],
            false => &Kind::ALL,
        }
    }

    /// Whether `d` helps work to get going.
    pub(crate) fn helps(d: &Do) -> bool {
        match d {
            Do::All(s) => matches!(
                s,
                Step::Pass
                    | Step::Later(1)
                    | Step::Back(_)
                    | Step::Drain(_, false)
                    | Step::Put(_, TaskState::Pending(_), _)
                    | Step::Wake(_)
                    | Step::Turn(_, true)
                    | Step::Move(..)
                    | Step::MoveSure(..)
                    | Step::Allow
            ),
            Do::Arrive(_, _, lost) => !lost,
            Do::Carry(_) | Do::Hear(_) | Do::Dial(_) | Do::Connect(_) => true,
            Do::Boot(_) | Do::Reconcile(_) | Do::Thaw(_) => true,
            _ => false,
        }
    }

    /// The kinds of work alive on `n`.
    fn kinds_on(&self, n: Node) -> BTreeSet<Kind> {
        let m = &self.at[n];
        let runs = m.runs.values().filter(|r| r.pid.is_some());
        let mut kinds: BTreeSet<Kind> = runs.map(|r| r.work.0).collect();
        if !m.services.is_empty() {
            kinds.insert(Kind::Service);
        }
        kinds
    }

    /// Service `s` got no key on `n`: it rests, and asks anew.
    pub fn no_key(&mut self, n: Node, s: usize) {
        self.at[n].rests.insert(s, self.sys.now + PAUSE);
    }

    /// One second passed.
    pub fn second(&mut self) {
        self.sys.second();
        let now = self.sys.now;
        let away: Vec<bool> = (0..NODES).map(|n| self.away(n)).collect();
        for ((n, _), was) in &mut self.untold {
            *was |= away[*n];
        }
        for n in 0..NODES {
            if self.at[n].unread && !self.at[n].busy && self.at[n].frozen.is_none() {
                self.at[n].unread = false;
                self.numbers(n);
            }
            let slow = self.at[n].busy && self.at[n].frozen.is_none();
            if slow {
                // Its loop finds out later what its services do.
                self.slows(n);
            }
        }
        for m in self.at.iter_mut().filter(|m| m.on()) {
            let goes = m.goes();
            m.free += u64::from(!m.busy && goes);
            if !m.saw && !m.busy && goes {
                (m.saw, m.saw_at) = (true, now);
            }
            // The pause after a failure starts when its loop sees that.
            if m.busy {
                m.rests.values_mut().for_each(|t| *t += 1);
            }
            if let (Life::Draining(since), false) = (&mut m.life, m.saw) {
                *since = now;
            }
            let mut runs = m.runs.values();
            let task = runs.any(|r| r.work.0 == Kind::Task && r.pid.is_some());
            if task || !m.leaves() {
                m.tasks_on = now;
            }
            let silence = now - m.heard;
            // The services it held by a number are forgotten, running or not.
            m.forgot |= silence >= SELF_FENCE;
            if silence > SELF_FENCE {
                let all = m.declared.iter().chain(&m.before);
                let held = all.filter_map(|t| Some((t.service, t.number?)));
                m.void.extend(held.collect::<Vec<_>>());
            }
            // Its loop looks once in each round, and not on its way from one
            // request to the next.
            if silence > SELF_FENCE && !m.busy && m.idle && goes {
                m.declared.retain(|t| t.number.is_none());
            }
            m.idle = !m.busy && goes;
            // A run that ended before, and its loop did not see yet, counts
            // as ended by the fence too.
            if silence >= SELF_FENCE {
                let ended = m.runs.values_mut().filter(|r| r.over && !r.told);
                for r in ended.filter(|r| r.work.0 == Kind::Bot) {
                    r.ends.insert(End::NodeStopped);
                }
            }
        }
        self.second_of_services();
    }

    /// The node gets the oldest message to it.
    pub fn carried(&mut self, n: Node) {
        let Some(m) = self.sys.nodes[n]
            .link
            .down
            .front()
            .map(|s| s.message.clone())
        else {
            return;
        };
        let now = self.sys.now;
        self.sys.take(&Step::Read(n, true));
        let at = &mut self.at[n];
        at.heard = now;
        match m {
            Msg::Offer { work, number } => at.offers.push_back((work, number)),
            Msg::Cancel { run, why, work } => {
                // It does not tell why a task's run was cancelled.
                let end = match (why, work.0) {
                    (Why::Fenced, Kind::Bot) => End::NodeStopped,
                    _ => End::Stopped,
                };
                match at.runs.get_mut(&run) {
                    Some(m) => {
                        m.doomed = true;
                        m.ends.insert(end);
                    }
                    None => drop(at.cancels.entry(run).or_default().insert(end)),
                }
            }
            Msg::Services { seq, list, was } => {
                at.keeps.was = was;
                // It may never see the one before.
                let skips = at.unread && at.declared != list;
                for t in &list {
                    if let Some(f) = t.number {
                        at.void.remove(&(t.service, f));
                    }
                }
                // What the list does not name, it stops: one it may have lost
                // before it heard of that, as soon as its loop looks. One it
                // has by a number is its own again.
                self.untold.retain(|(m, s), away| {
                    let runs = at.services.get(s).is_some_and(|p| p.number.is_none());
                    match list.iter().find(|t| t.service == *s && t.on) {
                        _ if *m != n => true,
                        Some(t) => t.number.is_none(),
                        None => *away && runs,
                    }
                });
                let old = std::mem::replace(&mut at.declared, list);
                if !at.unread && !at.unsure && !at.leaves() {
                    at.before.clear();
                }
                at.before.extend(old);
                (at.seq, at.forgot, at.unread, at.unsure) = (seq, false, true, false);
                // Its loop reads it at once, or when it has its answer.
                self.stopping(n);
                self.hears(n);
                if skips {
                    self.all_unclear(n, false);
                    // Nor whether one it is to run is new to it.
                    let named = self.at[n].declared.iter().map(|t| t.service);
                    let named: Vec<usize> = named.collect();
                    named.into_iter().for_each(|s| self.unclear(n, s));
                }
                if !self.at[n].busy {
                    self.numbers(n);
                }
            }
            _ => {}
        }
    }

    /// A service that runs without a number has the one it is told of; one
    /// that is turned off keeps its own until it is gone.
    pub(crate) fn numbers(&mut self, n: Node) {
        let at = &mut self.at[n];
        if at.leaves() || at.unsure {
            return;
        }
        let told: Vec<Told> = at.declared.clone();
        for t in &told {
            if let Some(p) = at.services.get_mut(&t.service) {
                if t.on && (p.number.is_none() || t.number.is_none()) {
                    if p.number.is_none() && t.number.is_some() {
                        self.sys.cov.join(FIRST);
                    }
                    p.number = t.number;
                }
            }
        }
        self.stopping(n);
        self.lists(n);
    }

    /// The services its last list does not name as they run may stop.
    fn stopping(&mut self, n: Node) {
        let at = &mut self.at[n];
        for (s, p) in &mut at.services {
            let same = at
                .declared
                .iter()
                .any(|t| t.service == *s && t.on && t.number == p.number);
            p.stopping |= !same;
        }
    }

    /// The node has the answer to a request of its loop. `reply`: what the
    /// models make of it; `None`: one they do not know, which noted a bot's
    /// run when `noted`.
    pub fn replied(
        &mut self,
        n: Node,
        call: Option<(&crate::system::Call, crate::system::Reply)>,
        noted: Option<Run>,
    ) {
        use crate::system::Reply;
        let now = self.sys.now;
        let at = &mut self.at[n];
        at.busy = false;
        at.goes_on(now);
        let refused = matches!(call, Some((_, Reply::Refused)));
        at.pending &= !at.wrote || refused;
        if let Some(m) = noted.and_then(|r| at.runs.get_mut(&r)) {
            m.noted = true;
        }
        let Some((c, reply)) = call else { return };
        let mut cancels = std::mem::take(&mut at.cancels);
        let mut mine = |run: Run, noted: bool| {
            let ends = cancels.remove(&run).unwrap_or_default();
            let m = Mine {
                work: c.work,
                number: c.number.unwrap_or_default(),
                key: None,
                noted,
                pid: None,
                ran: false,
                over: false,
                doomed: !ends.is_empty(),
                ends,
                told: false,
            };
            (run, m)
        };
        match (c.ask, reply) {
            (Ask::Claim, Reply::Claimed(None)) => {
                at.claims
                    .insert(c.work, (c.number.unwrap_or_default(), false));
            }
            (Ask::GiveBack | Ask::Block, _) => drop(at.claims.remove(&c.work)),
            (Ask::Start, Reply::Stale | Reply::Refused) => {
                at.claims.entry(c.work).and_modify(|t| t.1 = true);
            }
            (Ask::Claim, Reply::Claimed(Some(run))) => {
                at.runs.extend([mine(run, false)]);
            }
            (Ask::Start, Reply::Started(run)) => {
                at.runs.extend([mine(run, true)]);
                at.claims.remove(&c.work);
            }
            (Ask::Key, r) if c.work.0 == Kind::Service => match r {
                Reply::Done => drop(at.keys.insert(c.work.1, c.number)),
                _ => drop(at.rests.insert(c.work.1, now + PAUSE)),
            },
            (Ask::Key, r) => {
                if let Some(m) = c.run.and_then(|r| at.runs.get_mut(&r)) {
                    m.key = Some(r == Reply::Done);
                    if r != Reply::Done {
                        m.over = true;
                        m.ends.extend([End::NodeStopped, End::Crash]);
                    }
                }
            }
            (Ask::Cut, Reply::Said(true)) => {
                if let Some(m) = c.run.and_then(|r| at.runs.get_mut(&r)) {
                    m.doomed = true;
                    m.ends.insert(End::Drained);
                }
            }
            (Ask::Finish(_), _) => {
                if let Some(r) = c.run {
                    at.runs.remove(&r);
                }
            }
            _ => {}
        }
        self.at[n].cancels = cancels;
    }

    // --- What the node did.

    /// The node was seen to do `s`: whether that may be.
    pub fn saw(&mut self, n: Node, s: Saw) -> Res<Option<u64>> {
        let ends = matches!(s, Saw::Exits(_));
        let id = self.sees(n, s)?;
        if ends {
            self.forgets(n);
        }
        self.mirror(n);
        Ok(id)
    }

    fn sees(&mut self, n: Node, s: Saw) -> Res<Option<u64>> {
        let now = self.sys.now;
        let silence = now - self.at[n].heard;
        let fenced = silence >= SELF_FENCE;
        match s {
            Saw::Asks {
                work,
                number,
                run,
                ask,
            } => {
                self.may_ask(n, work, number, run, ask)?;
                let at = &mut self.at[n];
                at.busy = true;
                at.wrote = !matches!(ask, Ask::Key | Ask::Activity | Ask::Notice);
                at.pending |= at.wrote;
                // It asked before it looked; it cuts and claims after that.
                at.saw &= at.saw_at != now || matches!(ask, Ask::Cut | Ask::Claim);
                match ask {
                    Ask::Finish(_) => {
                        let m = run.and_then(|r| at.runs.get_mut(&r));
                        m.into_iter().for_each(|m| m.told = true);
                    }
                    Ask::Cut => drop(at.cuts.insert(run.unwrap(), now)),
                    _ => {}
                }
                return Ok(Some(self.sys.asks(n, work, number, run, ask)));
            }
            Saw::AsksAgain(id, work, number) => {
                let calls = &mut self.sys.nodes[n].calls;
                let Some(c) = calls.iter_mut().find(|c| c.id == id) else {
                    return Err(format!("node {n} makes request {id} again, which is over"));
                };
                // A notice says the number it has now, or none.
                if c.ask == Ask::Notice {
                    (c.work, c.number) = (work, number);
                }
                need!(
                    (c.work, c.number) == (work, number),
                    "node {n} makes request {id} again, for {work} under {number:?}"
                );
                self.at[n].busy = true;
            }
            Saw::AsksOther(noted) => {
                let at = &mut self.at[n];
                (at.busy, at.wrote) = (true, noted);
                // It asked before it looked.
                at.saw &= at.saw_at != now;
                at.pending |= noted;
            }
            Saw::GivesUp(None) => (self.at[n].dialling, self.at[n].trouble) = (false, true),
            Saw::GivesUp(Some(over)) => {
                self.at[n].busy &= !over;
                if over {
                    self.at[n].goes_on(now);
                }
            }
            Saw::Says(m) => self.said(n, m)?,
            Saw::Dials => {
                let on = self.at[n].on() && self.at[n].linked.is_none();
                need!(on, "node {n} dials although it is connected, or off");
                let fresh = self.at[n].fresh && !self.at[n].dialling;
                let stopped = self.at[n].stopped;
                need!(
                    !fresh || stopped || self.at[n].doubt || !self.stuck(n),
                    "node {n} starts with something unresolved"
                );
                (self.at[n].dialling, self.at[n].doubt) = (true, stopped);
            }
            Saw::HangsUp => {
                let deaf = self.at[n].linked.is_some() && silence >= DEAF;
                // Its program ends when a request is refused as a removed node's.
                let gone = self.sys.nodes[n].removed;
                need!(
                    deaf || gone || self.at[n].leaves() || self.at[n].stopped || self.at[n].fresh,
                    "node {n} ended its connection, {silence} s after it heard the server"
                );
                self.at[n].unlinked();
            }
            Saw::Up(work, run, pid) => self.up(n, work, run, pid)?,
            Saw::Gone(pid) => self.gone(n, pid, fenced)?,
            // It gives up its first try, if it cannot get through.
            Saw::Exits(false) if (self.at[n].fresh || self.at[n].stopped) && self.at[n].trouble => {
                self.left(n)?;
                self.at[n].unlinked();
                self.at[n].life = Life::Off;
            }
            // Told to stop while the server cannot be reached: it cannot
            // say what ended, and starts again only once that is settled.
            // It may end well when all it has open are runs that never had a
            // process, whose end it told, answered or not.
            Saw::Exits(well)
                if matches!(self.at[n].life, Life::Stopping(_))
                    && (self.at[n].busy || self.at[n].gave_up)
                    && (!well || self.at[n].only_told()) =>
            {
                self.left(n)?;
                let at = &mut self.at[n];
                at.unlinked();
                at.claims.clear();
                (at.doubt, at.stopped) = (true, true);
                (at.life, at.busy, at.declared) = (Life::Off, false, vec![]);
                at.before.clear();
                at.runs.retain(|_, m| m.noted);
                at.owed.clear();
                self.sys.nodes[n].calls.clear();
                self.sys
                    .cov
                    .join("told to stop with no server, it stops all");
            }
            // Its server does not know it any more, and says so.
            Saw::Exits(_) if self.sys.nodes[n].removed => {
                self.left(n)?;
                let at = &mut self.at[n];
                at.claims.clear();
                at.unlinked();
                (at.life, at.busy, at.declared) = (Life::Off, false, vec![]);
                at.before.clear();
                at.runs.clear();
                at.services.clear();
                at.owed.clear();
            }
            Saw::Exits(well) => {
                need!(
                    well && self.at[n].leaves(),
                    "the program of node {n} ended by itself (well: {well})"
                );
                self.left(n)?;
                let at = &self.at[n];
                need!(
                    at.runs.is_empty() && at.claims.is_empty(),
                    "the program of node {n} ended with {:?} and {:?} open",
                    at.runs,
                    at.claims
                );
                let at = &mut self.at[n];
                at.stopped = matches!(at.life, Life::Stopping(_)) && at.gave_up;
                at.unlinked();
                (at.life, at.busy, at.declared) = (Life::Off, false, vec![]);
                at.before.clear();
                at.owed.clear();
                self.sys.nodes[n].calls.clear();
                self.sys.cov.join("told to go, it ends with nothing open");
            }
            Saw::Refuses => {
                need!(
                    !self.at[n].stopped,
                    "node {n} does not start, but it ended all it ran when it was told to stop"
                );
                let must = self.stuck(n) || self.at[n].doubt;
                need!(must, "node {n} does not start, with nothing unresolved");
                self.at[n].life = Life::Off;
                self.sys
                    .cov
                    .guard("a node starts: nothing is unresolved", false);
            }
            Saw::Settles => {
                // Another process under its name would still be connected.
                need!(
                    self.at[n].stopped && !self.at[n].fresh,
                    "node {n} settles by itself, and did not end what it ran, or was not let in"
                );
                self.settled(n);
                self.at[n].fresh = true;
                self.sys.cov.join("told to stop, it settles at its start");
            }
        }
        Ok(None)
    }

    /// The program of `n` ended: nothing it ran is left.
    fn left(&self, n: Node) -> Res {
        let at = &self.at[n];
        let runs = at.runs.values().filter_map(|m| m.pid);
        let left: Vec<Pid> = runs.chain(at.services.values().map(|p| p.pid)).collect();
        need!(left.is_empty(), "node {n} ended and left {left:?} running");
        Ok(())
    }

    /// Something of `n` is unresolved, in its books or the server's.
    fn stuck(&self, n: Node) -> bool {
        self.at[n].unresolved() || self.sys.unresolved(n)
    }

    fn may_ask(
        &mut self,
        n: Node,
        work: Work,
        number: Option<i64>,
        run: Option<Run>,
        ask: Ask,
    ) -> Res {
        let at = &self.at[n];
        let what = format!("node {n} asks {ask:?} for {work} under {number:?} (run {run:?})");
        need!(at.on(), "{what}, but it is off");
        // Nothing it says counts any more.
        if self.sys.nodes[n].removed {
            return Ok(());
        }
        // One told to stop makes no request a second time.
        let stops = matches!(at.life, Life::Stopping(_));
        need!(!at.busy || stops, "{what}, but it waits for another answer");
        self.at[n].gave_up |= self.at[n].busy;
        let at = &self.at[n];
        if work.0 == Kind::Service {
            let told = at.wants(work.1);
            return match ask {
                Ask::Key => {
                    // It may not have seen yet that it needs no number now.
                    let free = told.is_some_and(|t| t.number.is_none());
                    let mine = |f| self.sys.hold[&work].counts(n, f);
                    need!(
                        at.told(work.1, number) || (free && number.is_some_and(mine)),
                        "{what}, but was told {told:?}"
                    );
                    Ok(())
                }
                _ => Ok(()),
            };
        }
        if ask == Ask::Claim {
            let offer = (work, number.unwrap_or_default());
            let offered = at.offers.contains(&offer) || at.old_offers.contains(&offer);
            need!(offered, "{what}, but was offered {:?}", at.offers);
            need!(
                work.0 == Kind::Bot || !(at.leaves() && at.saw),
                "{what}, but it is to go and takes no task"
            );
            return Ok(());
        }
        if matches!(ask, Ask::Start | Ask::GiveBack | Ask::Block) {
            let claim = at.claims.get(&work);
            let held = claim.filter(|c| Some(c.0) == number).copied();
            // Told to stop, it cannot say that a run ended, and hands its
            // task over.
            let mut runs = at.runs.values();
            let told = stops
                && ask == Ask::Block
                && runs.any(|m| m.work == work && m.told && Some(m.number) == number);
            let Some((_, refused)) = held.or(told.then_some((0, true))) else {
                return Err(format!("{what}, but it claimed {claim:?}"));
            };
            // Nothing here makes its runtime sick; and what it could start
            // it does not hand to the owner.
            let may = match ask {
                Ask::Start => !refused,
                Ask::Block => refused || stops,
                _ => false,
            };
            need!(may, "{what}, with no reason to (refused: {refused})");
            return Ok(());
        }
        let ends = match at.life {
            Life::Stopping(_) => true,
            Life::Draining(_) => work.0 == Kind::Bot,
            _ => false,
        };
        let mine = run.and_then(|r| self.at[n].runs.get_mut(&r));
        // One it ends before its process was there.
        if let Some(m) = mine.filter(|m| ends && m.pid.is_none()) {
            m.ends.extend([End::NodeStopped, End::Crash]);
        }
        let at = &self.at[n];
        let mine = run.and_then(|r| at.runs.get(&r));
        let Some(m) = mine else {
            return Err(format!("{what}, which it does not have"));
        };
        need!(
            Some(m.number) == number,
            "{what}, but has it under number {}",
            m.number
        );
        match ask {
            Ask::Finish(end) => {
                need!(!m.told || stops, "{what}, and it told of its end before");
                need!(
                    m.ends.contains(&end) && m.pid.is_none(),
                    "{what}, but it may only end {:?} (process {:?})",
                    m.ends,
                    m.pid
                );
                self.sys
                    .cov
                    .join(format!("the node tells of the end: {}", work.0.name()));
            }
            Ask::Cut => {
                let after = match at.life {
                    Life::Draining(since) => self.sys.now - at.may_saw.unwrap_or(since),
                    _ => 0,
                };
                need!(after >= CUT_AFTER, "{what}, {after} s after it was told");
            }
            _ => {}
        }
        Ok(())
    }

    fn up(&mut self, n: Node, work: Work, run: Option<Run>, pid: Pid) -> Res {
        let keyless = work.0 == Kind::Service && self.keyless.contains(&work.1);
        let at = &mut self.at[n];
        need!(at.on(), "{work} starts on node {n}, which is off");
        if work.0 == Kind::Service {
            // Whatever it was told since it asked for the key: it ends a
            // service it lost a moment later ([`Whole::duties`]).
            let number = match keyless {
                true => {
                    let may = at.starts_as(work.1);
                    let good = may.iter().find(|f| !at.is_void(work.1, **f)).copied();
                    need!(
                        may.is_empty() || good.is_some(),
                        "{work} starts on node {n} under one of {may:?}, all from before it was long unheard"
                    );
                    at.maybe.insert(work.1, may);
                    good
                }
                false => {
                    let key = at.keys.remove(&work.1);
                    let void = key.is_some_and(|f| at.is_void(work.1, f));
                    need!(
                        !void,
                        "{work} starts on node {n} under {key:?}, from before it was long unheard"
                    );
                    key
                }
            };
            need!(
                number.is_some(),
                "{work} starts on node {n}, which has no new key for it, or was not told to"
            );
            if keyless {
                self.sys.cov.join(KEYLESS);
            }
            let read = !at.unread && !at.unsure;
            let free = read && !at.leaves() && at.wants(work.1).is_some_and(|t| t.number.is_none());
            let new = Serves {
                pid,
                number: number.flatten().filter(|_| !free),
                stopping: false,
                since: self.sys.now,
            };
            at.rests.remove(&work.1);
            let old = at.services.insert(work.1, new);
            need!(old.is_none(), "{work} runs twice on node {n}");
            return Ok(());
        }
        let m = run.and_then(|r| at.runs.get_mut(&r));
        let Some(m) = m.filter(|m| m.work == work && m.key == Some(true)) else {
            return Err(format!(
                "{work} starts on node {n} as run {run:?}, which it has no key for"
            ));
        };
        need!(
            m.pid.is_none() && !m.over,
            "run {run:?} of {work} starts twice on node {n}"
        );
        (m.pid, m.ran) = (Some(pid), true);
        Ok(())
    }

    fn gone(&mut self, n: Node, pid: Pid, fenced: bool) -> Res {
        let now = self.sys.now;
        let at = &mut self.at[n];
        let leaves = at.leaves();
        let stopping = matches!(at.life, Life::Stopping(_));
        // One that goes keeps its bots until its tasks ended, and gives them
        // some time then; its services go with the last of them.
        let live = |k: Kind| at.runs.values().any(|m| m.work.0 == k && m.pid.is_some());
        let over = leaves && !live(Kind::Task) && now + 1 >= at.tasks_on + BOT_GRACE;
        let ends_bots = stopping || over;
        let ends = ends_bots || (leaves && !live(Kind::Task) && !live(Kind::Bot));
        if self.sys.nodes[n].removed {
            at.services.retain(|_, p| p.pid != pid);
            for m in at.runs.values_mut().filter(|m| m.pid == Some(pid)) {
                (m.pid, m.over) = (None, true);
            }
            return Ok(());
        }
        let service = at.services.iter().find(|(_, p)| p.pid == pid);
        if let Some((s, p)) = service.map(|(s, p)| (*s, *p)) {
            at.services.remove(&s);
            let by_itself = self.service_gone(n, s, s == STUBBORN)?;
            let services = self.sys.only_services;
            let at = &mut self.at[n];
            // It ended before it said its number: it may be another one.
            let may = at.maybe.remove(&s).unwrap_or_default();
            let unclear = may.iter().any(|f| *f != p.number);
            let failed = match services {
                true => by_itself,
                false => at.rests.get(&s).is_some_and(|t| *t > now),
            };
            // Fenced, it is forgotten until it is declared again.
            if fenced && !failed {
                at.declared.retain(|t| t.number.is_none());
            }
            let lost = (fenced || at.forgot) && p.number.is_some();
            // It started while its loop had not read the last list.
            let told = at.wants(s);
            let told = told.is_some_and(|t| p.number.is_none() || t.number == p.number);
            need!(
                p.stopping || !told || unclear || failed || lost || ends,
                "node {n} stopped service {s}, which it still holds"
            );
            if lost {
                self.lost(n, Work(Kind::Service, s));
            }
            return Ok(());
        }
        let Some(run) = at.run_of(pid) else {
            return Err(format!("node {n}: an unknown process {pid} ended"));
        };
        let m = at.runs.get_mut(&run).unwrap();
        (m.pid, m.over) = (None, true);
        let work = m.work;
        let lost = fenced && work.0 == Kind::Bot;
        if lost {
            m.ends.insert(End::NodeStopped);
        }
        // Each sign of life names the runs to abort, before the message
        // that says so.
        if self
            .sys
            .open(work)
            .is_some_and(|o| o.run == run && o.stopping)
        {
            m.ends.insert(End::Stopped);
        }
        // A program that goes ends its bots, and one told to stop all.
        if stopping || (ends_bots && work.0 == Kind::Bot) {
            m.ends.insert(End::NodeStopped);
        }
        need!(
            !m.ends.is_empty(),
            "node {n} ended run {run} of {work}, which it still holds"
        );
        if lost {
            self.lost(n, work);
        }
        Ok(())
    }

    fn lost(&mut self, _: Node, w: Work) {
        self.sys
            .cov
            .join(format!("link lost, the node stops it: {}", w.0.name()));
    }

    fn said(&mut self, n: Node, m: Msg) -> Res {
        // It goes on without having settled anything.
        if std::mem::take(&mut self.at[n].stopped) {
            need!(
                !self.sys.unresolved(n),
                "node {n} works on with something unresolved"
            );
            self.at[n].doubt = false;
        }
        let at = &mut self.at[n];
        need!(
            at.linked.is_some(),
            "node {n} says {m:?} with no connection"
        );
        match &m {
            Msg::Room | Msg::Full { .. } => at.said.0 = true,
            Msg::Answer { work, number, .. } => {
                let i = at.offers.iter().position(|o| *o == (*work, *number));
                let Some(i) = i else {
                    return Err(format!(
                        "node {n} answers {m:?}, which it was not asked on this connection"
                    ));
                };
                at.offers.remove(i);
            }
            Msg::Runs(listed, open) => {
                let noted = || at.runs.iter().filter(|(_, m)| m.noted);
                let mut want: Vec<Listed> = noted()
                    .map(|(r, m)| Listed {
                        work: m.work,
                        run: *r,
                        number: m.number,
                    })
                    .collect();
                let mut got = listed.clone();
                want.sort_by_key(|l| l.run);
                got.sort_by_key(|l| l.run);
                // Now and then it lists only its task runs, for the server
                // to end the others.
                need!(
                    got == want || (got.is_empty() && at.said.1),
                    "node {n} says it runs {got:?}, not {want:?}"
                );
                let tasks: BTreeSet<Run> = noted()
                    .filter(|(_, m)| m.work.0 == Kind::Task)
                    .map(|(r, _)| *r)
                    .collect();
                let open: BTreeSet<Run> = open.iter().copied().collect();
                need!(
                    open == tasks,
                    "node {n} says its open task runs are {open:?}, not {tasks:?}"
                );
                at.said.1 = true;
            }
            Msg::Report(r) => {
                need!(
                    r.seq <= at.seq,
                    "node {n} answers list {} of its services; it got {}",
                    r.seq,
                    at.seq
                );
                let mut corrected = false;
                for (s, p) in &r.runs {
                    // `0`: it is about to start.
                    let real = at.services.get(s);
                    // It may have said that, and read the next list, which
                    // starts another one, before anybody looked.
                    let now = self.sys.now;
                    let next = |q: &Serves| r.seq < at.seq && q.since == now;
                    need!(
                        p.process == 0 || real.is_none_or(|q| q.pid == p.process || next(q)),
                        "node {n} says service {s} is process {}, not {real:?}",
                        p.process
                    );
                    let Some(q) = at.services.get_mut(s).filter(|q| q.pid == p.process) else {
                        continue;
                    };
                    // What it started under, it says now. `None` of them: it
                    // was told another number since.
                    let may = at.maybe.remove(s).unwrap_or_default();
                    if may.contains(&p.number) && q.number != p.number {
                        (q.number, corrected) = (p.number, true);
                        let void = p.number.is_some_and(|f| at.void.contains(&(*s, f)));
                        need!(
                            !void,
                            "node {n} started service {s} under {:?}, from before it was long unheard",
                            p.number
                        );
                    }
                }
                for s in r.stopped.keys() {
                    // It may have said that, and read the next list, which
                    // starts the service, before anybody looked.
                    let now = self.sys.now;
                    let next = |p: &Serves| r.seq < at.seq && p.since == now;
                    need!(
                        at.services.get(s).is_none_or(next),
                        "node {n} says service {s} does not run, but it does"
                    );
                }
                at.report = Some(r.clone());
                if corrected {
                    self.stopping(n);
                }
                let at = &mut self.at[n];
                // Its loop read the list it answers.
                let read = at.unread && r.seq == at.seq;
                if read {
                    at.unread = false;
                    self.numbers(n);
                }
                self.service_said(n, r)?;
            }
            _ => {}
        }
        let p = &self.sys.nodes[n];
        if p.link.open() && Some(p.conn) == self.at[n].linked {
            self.sys.says(n, m);
        }
        Ok(())
    }

    // --- The rules.

    /// What node `n` still has to do now, how long it may take, and
    /// whether that is its loop's (which may wait for an answer).
    fn duties(&self, n: Node) -> Vec<(String, Secs, bool)> {
        let at = &self.at[n];
        let now = self.sys.now;
        let mut out = vec![];
        if !at.on() {
            return out;
        }
        self.unheard(n, &mut out);
        // It has to settle first.
        if at.stopped {
            return out;
        }
        // It is told nothing any more but that its services are not its own.
        if self.sys.nodes[n].removed {
            let on = at.linked.is_some();
            for s in at.services.keys().filter(|s| at.wants(**s).is_none()) {
                if !at.unsure && !at.leaves() {
                    out.push((format!("stop service {s}"), LOOK + STOP_AFTER, true));
                }
            }
            let gone = at.report.as_ref().is_some_and(|r| {
                let mut said = r.runs.iter().filter(|(_, p)| p.process != 0);
                r.seq == at.seq && said.all(|(s, _)| at.services.contains_key(s))
            });
            if on && !gone {
                out.push(looped(format!("answer its last list, {}", at.seq)));
            }
            return out;
        }
        for (w, number) in &at.offers {
            out.push(looped(format!("answer the offer of {w} under {number}")));
        }
        for w in at.claims.keys() {
            out.push(looped(format!("start the claimed {w}")));
        }
        for (run, m) in &at.runs {
            let w = m.work;
            if m.over && !m.told {
                out.push(looped(format!("tell that run {run} of {w} ended")));
            } else if m.doomed && m.pid.is_some() {
                out.push(looped(format!("end run {run} of {w}")));
            } else if m.pid.is_none() && !m.over {
                out.push(looped(format!("start run {run} of {w}")));
            }
        }
        for s in 0..SERVICES {
            if at.unsure {
                continue;
            }
            let want = at.wants(s).filter(|_| !at.leaves());
            let has = at.services.get(&s);
            let rests = at.rests.get(&s).is_some_and(|t| *t >= now);
            let forgets = |t: &Told| t.number.is_some() && at.forgot;
            match (want, has) {
                // With services only, its policy says whether it is to start.
                (Some(t), None) if !rests && !forgets(&t) && !self.sys.only_services => {
                    out.push(looped(format!("start service {s} under {:?}", t.number)));
                }
                (Some(t), Some(p)) if p.number != t.number => {
                    let what = format!("stop service {s}, now under {:?}", t.number);
                    out.push((what, LOOK + STOP_AFTER, true));
                }
                (None, Some(_)) if !at.leaves() => {
                    out.push((format!("stop service {s}"), LOOK + STOP_AFTER, true));
                }
                _ => {}
            }
        }
        if at.linked.is_some() {
            if !at.said.0 {
                out.push(looped("say that it has room".into()));
            }
            let r = at.report.as_ref();
            if r.is_none_or(|r| r.seq != at.seq) {
                out.push(looped(format!("answer list {} of its services", at.seq)));
            }
            for (s, p) in &at.services {
                let told = r.and_then(|r| r.runs.get(s));
                // Told to stop, it has a number or not.
                let same = |t: &Process| t.number == p.number || p.stopping;
                if !told.is_some_and(|t| t.process == p.pid && same(t)) {
                    out.push(looped(format!("say that service {s} is process {}", p.pid)));
                }
            }
            let gone = r.iter().flat_map(|r| &r.runs);
            for (s, p) in gone.filter(|(s, _)| !at.services.contains_key(s)) {
                if p.process != 0 {
                    out.push(looped(format!(
                        "say that process {} of service {s} is gone",
                        p.process
                    )));
                }
            }
            if !at.said.1 {
                out.push(("say which runs it has".into(), LOOK, false));
            }
        }
        if self.sys.only_services {
            out.extend(self.service_duties(n));
        }
        if let Life::Draining(since) = at.life {
            for (run, m) in &at.runs {
                let last = at
                    .cuts
                    .get(run)
                    .map_or(since + CUT_AFTER, |t| t + CUT_EVERY);
                if m.work.0 == Kind::Task && m.pid.is_some() && last <= now {
                    out.push((format!("ask to cut run {run} ({last})"), LOOK, true));
                }
            }
        }
        let peer = &self.sys.nodes[n];
        let stops = matches!(at.life, Life::Stopping(_));
        if at.linked.is_none() && !at.dialling && !stops && !peer.link.silent && !peer.removed {
            out.push(("dial again".into(), RETRY, false));
        }
        if at.linked.is_some() && now - at.heard >= DEAF {
            out.push(("end its deaf connection".into(), 2, false));
        }
        out
    }

    /// What it runs under a number ends when the server is long unheard,
    /// whatever its loop waits for. So does a service that its last list does
    /// not leave to it alone, though its loop may not have looked.
    fn unheard(&self, n: Node, out: &mut Vec<(String, Secs, bool)>) {
        let at = &self.at[n];
        let now = self.sys.now;
        if now - at.heard >= SELF_FENCE {
            for m in at.runs.values().filter(|m| m.work.0 == Kind::Bot) {
                if let Some(pid) = m.pid {
                    out.push((
                        format!("end process {pid} of {}, long unheard", m.work),
                        2,
                        false,
                    ));
                }
            }
            let own = |s: &usize| {
                let own = |t: &Told| t.service == *s && t.on && t.number.is_none();
                at.declared.iter().any(own)
            };
            // It may have read that the service needs no number any more.
            let held = |(s, p): &(&usize, &Serves)| match p.number {
                Some(_) => !(at.unsure && own(s)),
                None => !own(s),
            };
            for (s, p) in at.services.iter().filter(held) {
                out.push((
                    format!("end process {} of service {s}, long unheard", p.pid),
                    2,
                    false,
                ));
            }
        }
    }

    /// Nothing a node has to do may stay undone while it could do it.
    pub fn owes(&mut self) -> Res {
        let now = self.sys.now;
        for n in 0..NODES {
            if self.at[n].frozen.is_some() {
                continue;
            }
            if let Some(wrong) = self.at[n].keeps.wrong.take() {
                return Err(wrong);
            }
            let duties = self.duties(n);
            let free = self.at[n].free;
            // While it ends its services it does nothing else.
            let ends = if self.at[n].leaves() { STOP_AFTER } else { 0 };
            let owed = std::mem::take(&mut self.at[n].owed);
            for (what, limit, loops) in duties {
                let (since, was) = owed.get(&what).copied().unwrap_or((now, free));
                let late = match loops {
                    true => free - was,
                    false => now - since,
                };
                need!(
                    late < limit + ends * u64::from(loops),
                    "node {n} did not {what}, for {late} s in which it could"
                );
                self.at[n].owed.insert(what, (since, was));
            }
        }
        Ok(())
    }

    /// No piece of work runs twice, and none without its hold.
    pub fn check(&self) -> Res {
        self.sys.attends(1)?;
        for w in self.sys.works() {
            let mut on: Vec<(Node, Option<i64>)> = vec![];
            for (n, at) in self.at.iter().enumerate() {
                // What stands still does nothing, and what goes on again is
                // ended within the second.
                if at.frozen.is_some() || at.woke == Some(self.sys.now) {
                    continue;
                }
                // What tasks and bots it runs, its own fence ends; but nobody
                // takes a service that it may still run.
                let gone = self.sys.nodes[n].removed;
                on.extend(
                    at.runs
                        .values()
                        .filter(|m| m.work == w && m.pid.is_some() && !m.doomed && !gone)
                        .map(|m| (n, Some(m.number))),
                );
                if w.0 == Kind::Service {
                    let p = at.services.get(&w.1);
                    // See the table: it cannot know.
                    let cannot = self.untold.get(&(n, w.1)).is_some_and(|away| *away);
                    let p = p.filter(|p| p.number.is_some() || !(cannot && gone));
                    on.extend(p.map(|p| (n, p.number)));
                }
            }
            let nodes: BTreeSet<Node> = on.iter().map(|o| o.0).collect();
            need!(nodes.len() < 2, "{w} runs on both nodes");
            for (n, number) in on {
                let h = &self.sys.hold[&w];
                if h.left_by(n) {
                    continue;
                }
                let counts = |number: Option<i64>| match number {
                    Some(f) => h.counts(n, f),
                    // No other node may ever hold it.
                    None => h.free() || h.node() == Some(n),
                };
                let may = self.at[n].maybe.get(&w.1);
                let mut may = may.filter(|_| w.0 == Kind::Service).into_iter().flatten();
                let holds = counts(number) || may.any(|f| counts(*f));
                need!(
                    holds || self.unaware(n, w),
                    "node {n} runs {w} under number {number:?}; it is {:?}",
                    h.state
                );
            }
        }
        Ok(())
    }

    /// Whether `n` cannot know yet that it lost `w`: that is still on its
    /// way to it.
    fn unaware(&self, n: Node, w: Work) -> bool {
        let p = &self.sys.nodes[n];
        let told = p.link.down.iter().any(|m| match &m.message {
            Msg::Cancel { work, .. } => *work == w,
            Msg::Services { list, .. } => {
                let runs = self.at[n].services.get(&w.1).map(|p| p.number);
                let same = |t: &Told| t.service == w.1 && t.on && Some(t.number) == runs;
                w.0 == Kind::Service && !list.iter().any(same)
            }
            _ => false,
        });
        // It has the list, but its loop waits for an answer.
        let unread = w.0 == Kind::Service && self.at[n].unread;
        // Taken for dead, it hears of that once the server has its list.
        let list = |m: &crate::link::Sent<Msg>| matches!(m.message, Msg::Runs(..));
        let mut runs = self.at[n].runs.iter();
        let unasked = runs.any(|(r, m)| m.work == w && self.at[n].unasked.contains(r))
            && (!p.link.connected() || !self.at[n].said.1 || p.link.up.iter().any(list));
        told || unread || unasked
    }

    /// Whether `d` is the arrival of a request to do `ask` about `w`.
    pub fn asks(&self, d: &Do, w: Work, ask: Ask) -> bool {
        matches!(*d, Do::Arrive(n, id, _) if self.sys.nodes[n]
            .calls
            .iter()
            .any(|c| c.id == id && c.work == w && c.ask == ask))
    }

    // --- The steps.

    pub fn can(&self, d: &Do) -> bool {
        let at = |n: Node| &self.at[n];
        let peer = |n: Node| &self.sys.nodes[n];
        let reach = |n: Node| !peer(n).link.silent;
        let goes = |n: Node| at(n).goes();
        // Both ends are the same connection.
        let whole = |n: Node| peer(n).link.open() && at(n).linked == Some(peer(n).conn);
        match *d {
            Do::All(s) => match s {
                Step::Pass | Step::Restart => true,
                Step::Later(s) => self.sys.now + s <= LAST,
                Step::Silent(_) | Step::Back(_) => self.sys.can(&s),
                Step::Put(t, to, agent) => {
                    let v = &self.sys.tasks[t];
                    let same = match (v.state, to) {
                        (TaskState::Pending(_), TaskState::Pending(_)) => true,
                        (a, b) => a == b,
                    };
                    !same && !agent
                }
                Step::Protect(..)
                | Step::Abort(_)
                | Step::Wake(_)
                | Step::StopBot(_)
                | Step::Move(..)
                | Step::Turn(..)
                | Step::Drain(..)
                | Step::Remove(..)
                | Step::Declare(..)
                | Step::Same(_)
                | Step::Delete(_)
                | Step::Halt(_)
                | Step::Allow => self.sys.can(&s),
                // One that only rests, its node starts again.
                Step::MoveSure(s, n) => {
                    let held = self.sys.may_still_run(s, n);
                    let on = |t: &Told| t.service == s && t.on;
                    self.sys.can(&Step::MoveSure(s, n))
                        && held.is_some_and(|m| {
                            let at = &self.at[m];
                            !at.services.contains_key(&s) && !at.declared.iter().any(on)
                        })
                }
                _ => false,
            },
            Do::Carry(n) => reach(n) && goes(n) && whole(n) && !peer(n).link.down.is_empty(),
            Do::Hear(n) => reach(n) && peer(n).link.open() && !peer(n).link.up.is_empty(),
            // The driver knows what is there.
            Do::Arrive(n, ..) | Do::Dial(n) | Do::Connect(n) => reach(n) && goes(n),
            Do::End(n, w, end) => {
                let mut runs = at(n).runs.values();
                // After one more it would wait for its owner to the end.
                let pauses = w.0 == Kind::Bot && self.sys.bots[w.1].failed >= 2;
                w.0 != Kind::Service
                    && goes(n)
                    && !(end == End::Crash && pauses)
                    && runs.any(|m| m.work == w && m.pid.is_some() && m.ends.is_empty())
            }
            Do::Fail(n, s) => {
                let runs = at(n).services.get(&s).is_some_and(|p| !p.stopping);
                goes(n) && runs && self.may_end(n, s)
            }
            Do::EndsWell(n, s) => self.sys.only_services && self.can(&Do::Fail(n, s)),
            Do::Break(n) | Do::HalfBreak(n) => reach(n) && whole(n),
            Do::Kill(n) => at(n).on() && reach(n),
            Do::Boot(n) => !at(n).on() && reach(n) && !peer(n).removed,
            Do::Reconcile(n) => {
                !at(n).on()
                    && reach(n)
                    && !peer(n).removed
                    && !at(n).stopped
                    && (self.stuck(n) || at(n).doubt)
            }
            // Its loop waits for nothing, and the server holds its place no more.
            Do::Settle(n) => {
                let gone = !reach(n) && !peer(n).link.connected();
                gone && at(n).on() && !at(n).busy && !peer(n).removed
            }
            Do::Leave(n) | Do::Halt(n) => {
                goes(n) && at(n).life == Life::On && at(n).linked.is_some()
            }
            Do::Freeze(n, _) => goes(n) && at(n).life == Life::On && !at(n).fresh,
            Do::Thaw(n) => at(n).frozen.is_some(),
        }
    }

    /// Every step that can be taken now, with its weight; `requests`: what
    /// waits between each node and the server.
    pub fn steps(&self, requests: &[Vec<Do>; NODES]) -> Vec<(u64, Do)> {
        let all = |w: u64, s: Step| (w, Do::All(s));
        let waits = requests.iter().any(|r| !r.is_empty())
            || self
                .sys
                .nodes
                .iter()
                .any(|p| !p.link.idle() && !p.link.silent);
        let long = if waits { 1 } else { 6 };
        let mut runs = self.at.iter().flat_map(|m| m.runs.values());
        let tasks = runs.any(|m| m.work.0 == Kind::Task && m.pid.is_some());
        let mut out = vec![
            all(30, Step::Pass),
            all(10, Step::Later(1)),
            all(long, Step::Later(4)),
            all(long, Step::Later(15)),
            all(long, Step::Later(47)),
            all(long / 3, Step::Later(125)),
            all(if tasks { 4 } else { 1 }, Step::Restart),
        ];
        for (n, requests) in requests.iter().enumerate() {
            // A fault tells most when it hits work; tasks are the rarest.
            let has = |k: Option<Kind>| {
                let mut runs = self.at[n].runs.values();
                runs.any(|m| m.pid.is_some() && k.is_none_or(|k| m.work.0 == k))
            };
            let busy: u64 = match (has(Some(Kind::Task)), has(None)) {
                (true, _) => 6,
                (_, true) => 2,
                _ => 1,
            };
            out.extend([
                (40, Do::Carry(n)),
                (60, Do::Hear(n)),
                (busy, Do::Break(n)),
                (busy, Do::HalfBreak(n)),
                (busy.div_ceil(2), Do::Kill(n)),
                (20, Do::Boot(n)),
                (20, Do::Reconcile(n)),
                (busy, Do::Leave(n)),
                (busy, Do::Halt(n)),
                (busy.div_ceil(2), Do::Freeze(n, false)),
                (busy.div_ceil(2), Do::Freeze(n, true)),
                (2, Do::Thaw(n)),
                all(busy, Step::Silent(n)),
                all(5, Step::Back(n)),
                all(busy.div_ceil(2), Step::Drain(n, true)),
                all(8, Step::Drain(n, false)),
            ]);
            for r in requests {
                out.push((60, *r));
                if let Do::Arrive(n, id, false) = *r {
                    // Of a service's requests only a notice is made again.
                    let calls = &self.sys.nodes[n].calls;
                    let notice = calls.iter().any(|c| c.id == id && c.ask == Ask::Notice);
                    let often = if notice { 120 } else { 12 };
                    out.push((often, Do::Arrive(n, id, true)));
                }
            }
            for w in self.sys.works().filter(|w| w.0 != Kind::Service) {
                let often = if w.0 == Kind::Task { 1 } else { 3 };
                out.push((often, Do::End(n, w, End::Clean)));
                out.push((often, Do::End(n, w, End::Crash)));
            }
            for s in 0..SERVICES {
                out.extend([
                    (3, Do::Fail(n, s)),
                    all(2, Step::Move(s, n)),
                    all(6, Step::MoveSure(s, n)),
                ]);
            }
        }
        for t in 0..self.sys.tasks.len() {
            out.extend([
                all(20, Step::Put(t, TaskState::Pending(self.sys.now), false)),
                all(1, Step::Put(t, TaskState::Done, false)),
                all(4, Step::Protect(t, true)),
                all(1, Step::Protect(t, false)),
                all(5, Step::Abort(t)),
            ]);
        }
        for b in 0..self.sys.bots.len() {
            out.extend([all(6, Step::Wake(b)), all(3, Step::StopBot(b))]);
        }
        for s in 0..SERVICES {
            out.extend([all(1, Step::Turn(s, false)), all(4, Step::Turn(s, true))]);
        }
        // It tells most when a service runs, which then gets its first number.
        let serves = self.at.iter().any(|m| !m.services.is_empty());
        let allow = match serves {
            _ if self.sys.only_services && self.is_to_be_alone() => 0,
            true => 30,
            false => 1,
        };
        out.push(all(allow, Step::Allow));
        if self.sys.now > 100 {
            for n in 0..NODES {
                out.push(all(3, Step::Remove(n, true)));
            }
        }
        if self.sys.only_services {
            self.service_steps(&mut out);
        }
        out.retain(|(w, d)| *w > 0 && self.can(d));
        if let Some((_, step)) = self.aims() {
            let all = |n: &Node| self.kinds_on(*n).len() == self.kinds().len();
            let hit = (0..NODES).filter(all).map(step).find(|d| self.can(d));
            if let Some(d) = hit {
                return vec![(1, d)];
            }
            out.retain(|(_, d)| Whole::helps(d));
        } else if self.sys.only_services && self.sys.cov.steps >= GOAL_FROM {
            // Of what can be done now, no more: a node dials by itself.
            let next = self.tells(&out);
            let sum: u64 = out.iter().map(|o| o.0).sum();
            let mut next: Vec<_> = out.iter_mut().filter(|o| next.contains(&o.1)).collect();
            let each = 8 * sum / (next.len() as u64).max(1);
            next.iter_mut().for_each(|o| o.0 += each);
        }
        out
    }

    /// Everything calmed down: server and nodes agree on who runs what.
    pub fn agree(&self) -> Res {
        for (n, at) in self.at.iter().enumerate() {
            if self.sys.nodes[n].removed {
                continue;
            }
            need!(
                self.sys.nodes[n].link.state == Conn::Live && at.life == Life::On,
                "node {n} is not back"
            );
            // Those it does not ask again until it is answered are over.
            let once = |a: Ask| matches!(a, Ask::Key | Ask::Notice);
            let mut open = self.sys.nodes[n].calls.iter().filter(|c| !once(c.ask));
            let open = open.next();
            need!(
                !at.busy && open.is_none(),
                "node {n} still waits for an answer (busy: {}) to {open:?}",
                at.busy
            );
            for w in self.sys.works().filter(|w| w.0 != Kind::Service) {
                let open = self.sys.open(w).filter(|o| o.node == n).map(|o| o.run);
                let mut runs = at.runs.iter().filter(|(_, m)| m.work == w);
                let has = runs.find(|(_, m)| m.pid.is_some()).map(|(r, _)| *r);
                need!(
                    open == has,
                    "{w}: the server has run {open:?} on node {n}, which has {has:?}"
                );
                let h = &self.sys.hold[&w];
                need!(
                    open.is_some() || h.node() != Some(n),
                    "node {n} holds {w} and runs nothing for it: {:?}",
                    h.state
                );
            }
            for i in (0..SERVICES).filter(|_| !self.sys.only_services) {
                let s = &self.sys.services[i];
                let want = s.on && s.on_node == Some(n);
                let runs = at.services.contains_key(&i);
                need!(
                    runs == want,
                    "service {i} on node {n}: runs {runs}, wanted {want}"
                );
                let h = &self.sys.hold[&Work(Kind::Service, i)];
                need!(
                    !want || matches!(h.state, Hold::Held { node, .. } if node == n),
                    "service {i} runs on node {n}, and it is {:?}",
                    h.state
                );
            }
        }
        if self.sys.only_services {
            (0..SERVICES).try_for_each(|i| self.sys.right(i))?;
        }
        Ok(())
    }
}

/// What the pinned seed must reach: every fault this layer adds, and every
/// one of the central models that the network can bring about, for each kind
/// of work.
pub fn declared() -> Declared {
    let each = |l: &[&str]| -> Vec<String> {
        l.iter()
            .flat_map(|f| Kind::ALL.map(|k| format!("{f}: {}", k.name())))
            .collect()
    };
    Declared {
        faults: each(&[
            "lost",
            "late",
            "crossed",
            "repeated",
            "connection breaks under its work",
            "connection half breaks under its work",
            "network goes silent under its work",
            "node asleep under its work",
            "node dies under its work",
            "node drained under its work",
            "node paused under its work",
            "node removed under its work",
            "node stopped under its work",
            "node updated under its work",
            "server restarts under its work",
        ]),
        joins: [Kind::Bot, Kind::Service]
            .map(|k| format!("link lost, the node stops it: {}", k.name()))
            .into_iter()
            .chain([KEYLESS, FIRST, LAPSED, NAP].map(String::from))
            .collect(),
        ..Declared::default()
    }
}
