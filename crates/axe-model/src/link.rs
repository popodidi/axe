//! **Link**: what did the other side get, when messages can be late, lost or
//! cut off and either side can go away?
//!
//! | | |
//! |---|---|
//! | States | Down; connecting; catching up; live; parting; refused |
//! | Actions | dial, connect, speak, send, read, answer, cut, go silent, come back, time passes |
//! | Announces | connected, live, lost ([`Link::cut`] returns what went with it) |
//! | Reacts to | a node was removed ([`Link::part`]); the other side may not connect any more ([`Link::refuse`]) |
//! | Rules | A connection delivers in order and once, or ends. Nothing sent on an old connection arrives on a new one. After a new connection each side says all of it again. A message unanswered for too long ends the connection. |
//! | Leaves out | What a message says, how it is written, who may connect |
use crate::Secs;
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// Not connected.
    Down,
    /// It asked to connect and was let in; not connected yet.
    Connecting,
    /// Connected; the far side has not said where it stands.
    CatchingUp,
    /// Connected, and the far side has.
    Live,
    /// Still connected, for a last word and its answer; never again.
    Parting,
    /// It may not connect any more.
    Refused,
}

/// A message on its way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sent<M> {
    pub message: M,
    pub at: Secs,
    /// The other side must answer within this link's patience.
    urgent: bool,
}

/// A message that arrived, and how.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Got<M> {
    pub message: M,
    /// Seconds on its way.
    pub took: Secs,
    /// What was still on its way against it: neither sender knew of the
    /// other's message.
    pub against: Vec<M>,
}

#[derive(Debug, Clone)]
pub struct Link<M> {
    pub state: State,
    /// Nothing gets through, and neither side was told.
    pub silent: bool,
    /// To the node, and from it.
    pub down: VecDeque<Sent<M>>,
    pub up: VecDeque<Sent<M>>,
    /// Messages to the node it has read, unanswered: when each was sent.
    waiting: VecDeque<Secs>,
    patience: Secs,
    /// When something last went out to the node.
    pub spoke: Secs,
    /// A parting one: when it ends, whatever was said.
    until: Secs,
}

impl<M: Clone> Link<M> {
    pub fn new(patience: Secs) -> Link<M> {
        Link {
            state: State::Down,
            silent: false,
            down: VecDeque::new(),
            up: VecDeque::new(),
            waiting: VecDeque::new(),
            patience,
            spoke: 0,
            until: 0,
        }
    }

    pub fn name(&self) -> &'static str {
        match self.state {
            State::Down => "down",
            State::Connecting => "connecting",
            State::CatchingUp => "catching up",
            State::Live => "live",
            State::Parting => "parting",
            State::Refused => "refused",
        }
    }

    pub fn connected(&self) -> bool {
        matches!(self.state, State::CatchingUp | State::Live)
    }

    /// Messages go through, if only the last ones.
    pub fn open(&self) -> bool {
        self.connected() || self.state == State::Parting
    }

    /// It connects: an older connection of the same side is over.
    pub fn connect(&mut self, now: Secs) -> Vec<M> {
        let lost = self.cut();
        self.state = State::CatchingUp;
        self.spoke = now;
        lost
    }

    /// The far side said where it stands.
    pub fn spoken(&mut self) {
        if self.state == State::CatchingUp {
            self.state = State::Live;
        }
    }

    /// The connection is over: what was on its way is lost.
    pub fn cut(&mut self) -> Vec<M> {
        self.state = match self.state {
            State::Parting | State::Refused => State::Refused,
            _ => State::Down,
        };
        self.waiting.clear();
        let mut lost: Vec<M> = self.down.drain(..).map(|s| s.message).collect();
        lost.extend(self.up.drain(..).map(|s| s.message));
        lost
    }

    /// It may never connect again.
    pub fn refuse(&mut self) -> Vec<M> {
        let lost = self.cut();
        self.state = State::Refused;
        lost
    }

    /// It may never connect again. A connection it has stays for now, and
    /// not after `until`.
    pub fn part(&mut self, until: Secs) {
        self.until = until;
        self.state = match self.connected() {
            true => State::Parting,
            false => State::Refused,
        };
    }

    /// To the node. `urgent`: it must answer in time, or the link ends.
    pub fn tell(&mut self, message: M, now: Secs, urgent: bool) {
        let at = now;
        self.down.push_back(Sent {
            message,
            at,
            urgent,
        });
        self.spoke = now;
    }

    /// From the node. `answer`: to an urgent message it read.
    pub fn say(&mut self, message: M, now: Secs, answer: bool) {
        let (at, urgent) = (now, answer);
        self.up.push_back(Sent {
            message,
            at,
            urgent,
        });
    }

    /// The node reads the oldest message to it.
    pub fn read(&mut self, now: Secs) -> Option<Got<M>> {
        let s = self.down.pop_front()?;
        if s.urgent {
            self.waiting.push_back(s.at);
        }
        Some(got(s, &self.up, now))
    }

    /// The server hears the oldest message from the node.
    pub fn hear(&mut self, now: Secs) -> Option<Got<M>> {
        let s = self.up.pop_front()?;
        if s.urgent {
            self.waiting.pop_front();
        }
        Some(got(s, &self.down, now))
    }

    /// Nothing is on its way and nothing waits for an answer.
    pub fn idle(&self) -> bool {
        self.down.is_empty() && self.up.is_empty() && self.waiting.is_empty()
    }

    /// Whether the oldest unanswered message waited too long, or a parting
    /// link did.
    pub fn overdue(&self, now: Secs) -> bool {
        if self.state == State::Parting && self.until <= now {
            return true;
        }
        let unread = self.down.iter().find(|s| s.urgent).map(|s| s.at);
        let oldest = self.waiting.front().copied().into_iter().chain(unread);
        self.open() && oldest.min().is_some_and(|at| at + self.patience <= now)
    }

    /// Whether the server owes the node a sign of life.
    pub fn quiet(&self, now: Secs) -> bool {
        self.connected() && self.spoke + self.patience <= now
    }
}

/// `s` as it arrives; `other`: what is on its way the other way.
fn got<M: Clone>(s: Sent<M>, other: &VecDeque<Sent<M>>, now: Secs) -> Got<M> {
    Got {
        took: now - s.at,
        against: other.iter().map(|o| o.message.clone()).collect(),
        message: s.message,
    }
}
