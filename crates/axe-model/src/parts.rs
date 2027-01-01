//! The thin part of a bot and a service: what each needs to hold work and to
//! let it go. Their other states and rules are for models of their own, as
//! the task's are ([`crate::task`]).
use crate::holder::Policy;
use crate::{Node, Secs};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Kind {
    Task,
    Bot,
    Service,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Task, Kind::Bot, Kind::Service];

    pub fn name(self) -> &'static str {
        match self {
            Kind::Task => "task",
            Kind::Bot => "bot",
            Kind::Service => "service",
        }
    }

    /// How long a hold lasts is the primitive's to say: a task's never runs
    /// out while its run is open; a bot's and a service's do, once their
    /// node is silent.
    pub fn policy(self) -> Policy {
        Policy {
            offer: 10,
            hold: 60,
            taken_when_silent: self != Kind::Task,
        }
    }
}

/// A piece of work: the kind, and which of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Work(pub Kind, pub usize);

impl std::fmt::Display for Work {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.0.name(), self.1)
    }
}

/// A run, by its place in the sequence.
pub type Run = u64;

/// How a run ended, as its node tells it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum End {
    /// Exit code 0.
    Clean,
    /// It failed at once on resuming its session.
    ResumeCrash,
    /// Any other failure.
    Crash,
    /// The quota is used up; it may run again at this time.
    Outage { again: Secs },
    /// The quota is used up, but it may run with another runtime at once.
    Moved,
    /// A login or provider failure: nobody knows until when.
    NoLogin,
    /// Cut by a drain of its node.
    Drained,
    /// The node stopped it as it was told to: an abort or a stop.
    Stopped,
    /// The node itself stopped or lost it.
    NodeStopped,
    /// It wrote its result, but its process stayed: the node ended it.
    Settled,
}

impl End {
    pub fn name(self) -> &'static str {
        match self {
            End::Clean => "clean exit",
            End::ResumeCrash => "crash on resume",
            End::Crash => "crash",
            End::Outage { .. } => "outage",
            End::Moved => "outage, another runtime",
            End::NoLogin => "outage without an end",
            End::Drained => "drained",
            End::Stopped => "stopped",
            End::NodeStopped => "node stopped",
            End::Settled => "settled",
        }
    }
}

/// A run the server has open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Open {
    pub run: Run,
    pub node: Node,
    pub number: i64,
    pub since: Secs,
    /// When its node last got a key for it: it starts no process before.
    pub keyed: Option<Secs>,
    /// The owner asked for its end.
    pub stopping: bool,
    /// It is in a step that must not be cut.
    pub protected: bool,
    /// A drain was let end it.
    pub cut: bool,
    /// Someone changed the task since it started.
    pub touched: bool,
    /// The last to do so put it off to a later time.
    pub put_off: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Bot {
    /// Something waits for it.
    pub woken: bool,
    pub open: Option<Open>,
    /// How many of its runs failed in a row.
    pub failed: u32,
}

impl Bot {
    /// Its open run ended with `end`: what it had been woken for waits
    /// again when the run was lost or failed.
    pub fn ended(&mut self, end: End) {
        self.open = None;
        self.woken |= matches!(end, End::NodeStopped | End::Crash);
        match end {
            End::Clean => self.failed = 0,
            End::Crash => self.failed += 1,
            _ => {}
        }
    }

    /// It may run: it waits for its owner after three failures.
    pub fn ready(&self) -> bool {
        self.woken && self.open.is_none() && self.failed < 3
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Service {
    pub on: bool,
    /// The node its owner put it on; `None`: that node is gone.
    pub on_node: Option<Node>,
    /// What the server last took from a node: running (which process) or
    /// stopping.
    pub seen: Option<Seen>,
    /// The node that holds a key for it.
    pub key: Option<Node>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seen {
    pub node: Node,
    /// `None`: it is stopped there.
    pub process: Option<u64>,
    pub stopping: bool,
}
