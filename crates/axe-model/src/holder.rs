//! **Holder**: which one node may do a piece of work now?
//!
//! | | |
//! |---|---|
//! | States | Free; offered to a node; held by a node (its work open, or not yet). Each offer or hold has a number that only grows. |
//! | Actions | offer, accept, refuse, open, report, close, idle, heard, time passes |
//! | Announces | [`Event`]: taken, given up, taken away, lapsed |
//! | Reacts to | Link: the server is about to speak to a node ([`Holder::heard`]); a node was removed ([`Holder::removed`]) |
//! | Rules | One holder at most. A number that is not the current one changes nothing. A hold runs out as its [`Policy`] says. |
//! | Leaves out | What the work is, how a process starts, which node is best, who asks |
use crate::{Node, Secs};

/// What the primitive decides about its holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    /// How long an offer waits for its node.
    pub offer: Secs,
    /// How long a hold lasts after the node was last spoken to.
    pub hold: Secs,
    /// Whether open work is taken from a node that went silent.
    pub taken_when_silent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Free,
    Offered {
        node: Node,
        number: i64,
        until: Secs,
    },
    Held {
        node: Node,
        number: i64,
        until: Secs,
        /// The node has the work open: a claim or a run stands behind it.
        open: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Taken { node: Node },
    GivenUp { node: Node },
    TakenAway { node: Node },
    Lapsed { node: Node },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holder {
    pub policy: Policy,
    pub state: State,
}

impl Holder {
    pub fn new(policy: Policy) -> Holder {
        Holder {
            policy,
            state: State::Free,
        }
    }

    pub fn name(&self) -> &'static str {
        match self.state {
            State::Free => "free",
            State::Offered { .. } => "offered",
            State::Held { open: false, .. } => "held",
            State::Held { open: true, .. } => "open",
        }
    }

    pub fn free(&self) -> bool {
        self.state == State::Free
    }

    pub fn node(&self) -> Option<Node> {
        match self.state {
            State::Free => None,
            State::Offered { node, .. } | State::Held { node, .. } => Some(node),
        }
    }

    pub fn number(&self) -> Option<i64> {
        match self.state {
            State::Free => None,
            State::Offered { number, .. } | State::Held { number, .. } => Some(number),
        }
    }

    pub fn is_open(&self) -> bool {
        matches!(self.state, State::Held { open: true, .. })
    }

    /// Whether what `node` says of the work under `number` counts.
    pub fn counts(&self, node: Node, number: i64) -> bool {
        self.node() == Some(node) && self.number() == Some(number)
    }

    /// The work goes out to `node`. False: it is not free.
    pub fn offer(&mut self, node: Node, number: i64, now: Secs) -> bool {
        if !self.free() {
            return false;
        }
        let until = now + self.policy.offer;
        self.state = State::Offered {
            node,
            number,
            until,
        };
        true
    }

    /// The node said yes to offer `number`; nothing when it did more since.
    pub fn accept(&mut self, number: i64, now: Secs) {
        if let State::Offered {
            node, number: n, ..
        } = self.state
        {
            if n == number {
                self.hold(node, number, false, now);
            }
        }
    }

    /// The node said no to offer `number`.
    pub fn refuse(&mut self, number: i64) -> Option<Event> {
        match self.state {
            State::Offered {
                node, number: n, ..
            } if n == number => {
                self.state = State::Free;
                Some(Event::Lapsed { node })
            }
            _ => None,
        }
    }

    /// `node` takes the work under `number` and has it open from now on.
    pub fn open(&mut self, node: Node, number: i64, now: Secs) -> Option<Event> {
        if !self.counts(node, number) {
            return None;
        }
        self.hold(node, number, true, now);
        Some(Event::Taken { node })
    }

    /// Free work a node takes with no offer: it was told it is its own.
    pub fn take(&mut self, node: Node, number: i64, now: Secs) -> Option<Event> {
        if !self.free() {
            return None;
        }
        self.hold(node, number, true, now);
        Some(Event::Taken { node })
    }

    /// The node asked for the work it was given, and could not have it: the
    /// hold goes, unless the node already has the work open.
    pub fn turned_down(&mut self, node: Node, number: i64, now: Secs) -> Option<Event> {
        if !self.counts(node, number) {
            return None;
        }
        if self.is_open() {
            self.hold(node, number, true, now);
            return None;
        }
        self.state = State::Free;
        Some(Event::GivenUp { node })
    }

    /// The node's work ended.
    pub fn close(&mut self, node: Node, number: i64) -> Option<Event> {
        if !self.counts(node, number) {
            return None;
        }
        self.state = State::Free;
        Some(Event::GivenUp { node })
    }

    /// Nothing stands behind the hold any more, but nobody gave it up.
    pub fn idle(&mut self) {
        if let State::Held { open, .. } = &mut self.state {
            *open = false;
        }
    }

    /// The other side is about to speak to `node` (Link), or `node` proved
    /// it still has the work: a hold that can run out lasts longer.
    pub fn heard(&mut self, node: Node, now: Secs) {
        let Policy {
            hold,
            taken_when_silent,
            ..
        } = self.policy;
        if let State::Held {
            node: n,
            until,
            open: true,
            ..
        } = &mut self.state
        {
            if *n == node && taken_when_silent {
                *until = now + hold;
            }
        }
    }

    /// Time is `now`. `take`: open work may be taken from a silent node
    /// (not so soon after the server itself was away).
    pub fn pass(&mut self, now: Secs, take: bool) -> Option<Event> {
        match self.state {
            State::Offered { node, until, .. } if until <= now => {
                self.state = State::Free;
                Some(Event::Lapsed { node })
            }
            State::Held {
                node,
                until,
                open: false,
                ..
            } if until <= now => {
                self.state = State::Free;
                Some(Event::Lapsed { node })
            }
            State::Held { node, until, .. }
                if until <= now && self.policy.taken_when_silent && take =>
            {
                self.state = State::Free;
                Some(Event::TakenAway { node })
            }
            _ => None,
        }
    }

    /// `node` was removed.
    pub fn removed(&mut self, node: Node) -> Option<Event> {
        if self.node() != Some(node) {
            return None;
        }
        self.state = State::Free;
        Some(Event::TakenAway { node })
    }

    fn hold(&mut self, node: Node, number: i64, open: bool, now: Secs) {
        self.state = State::Held {
            node,
            number,
            until: now + self.policy.hold,
            open,
        };
    }
}
