//! The thin part of each primitive: what a task, a bot or a service needs to
//! hold work and to let it go. Their other states and rules are for models
//! of their own.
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
    /// Quota, login or provider failure; it may run again at this time.
    Outage { again: Secs },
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
            End::Drained => "drained",
            End::Stopped => "stopped",
            End::NodeStopped => "node stopped",
            End::Settled => "settled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    /// It may start at this time.
    Pending(Secs),
    InProgress,
    Escalated,
    Done,
}

impl TaskState {
    pub fn name(self) -> &'static str {
        match self {
            TaskState::Pending(_) => "pending",
            TaskState::InProgress => "in_progress",
            TaskState::Escalated => "escalated",
            TaskState::Done => "done",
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Task {
    /// Whose queue it is in.
    pub queue: usize,
    pub state: TaskState,
    /// It ran there, so it runs there.
    pub pinned: Option<Node>,
    /// Who claimed it, under which number, while in progress.
    pub claim: Option<(Node, i64)>,
    pub open: Option<Open>,
    /// How many runs count toward the most it may have: each claim, but one
    /// that was given back, that a drain or an outage cut, or that ended
    /// well after it put its task off.
    pub runs: u32,
}

impl Task {
    pub fn ready(&self, now: Secs) -> bool {
        matches!(self.state, TaskState::Pending(at) if at <= now)
    }

    /// Whether something stands behind its hold.
    pub fn open(&self) -> bool {
        self.claim.is_some() || self.open.is_some()
    }

    pub fn put(&mut self, to: TaskState) {
        if to != TaskState::InProgress {
            self.claim = None;
        }
        self.state = to;
        if let Some(o) = &mut self.open {
            o.touched = true;
        }
    }

    /// Its open run ended with `end`. True: the node tries it again.
    pub fn ended(&mut self, end: End, now: Secs) -> bool {
        let Some(o) = self.open.take() else {
            return false;
        };
        if o.stopping {
            self.put(TaskState::Escalated);
            return false;
        }
        // The run still has the task: nobody moved it on.
        let has = self.claim == Some((o.node, o.number));
        let free = match end {
            End::Drained => true,
            End::Outage { .. } => has,
            End::Clean | End::Settled => o.put_off && matches!(self.state, TaskState::Pending(_)),
            _ => false,
        };
        self.runs = self.runs.saturating_sub(free.into());
        let next = match end {
            End::ResumeCrash if !o.touched => return true,
            End::Drained => TaskState::Pending(now),
            End::Outage { again } => TaskState::Pending(again.max(now + 60)),
            _ => TaskState::Escalated,
        };
        if has {
            self.put(next);
        }
        false
    }

    /// Its node came back without it, or was removed.
    pub fn lost(&mut self) {
        let had = self.open.take().map(|o| (o.node, o.number));
        if self.claim.is_some() && (had.is_none() || self.claim == had) {
            self.put(TaskState::Escalated);
        }
    }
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
