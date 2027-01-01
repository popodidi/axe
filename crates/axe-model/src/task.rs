//! **Task**: what is to be done, and what comes of it when a run ends?
//!
//! | | |
//! |---|---|
//! | States | Pending (from some time on), in progress, blocked, escalated, done |
//! | Actions | put somewhere, wait for a time or for another task, follow or not, approve, edit, count its runs anew, claim, abort; its run ends, or is lost |
//! | Announces | [`Event`]: done, opened again, a run ended |
//! | Reacts to | a task it follows is done or was opened again; its node was removed or came back without its run |
//! | Rules | Nothing starts it while one it follows is not done. No task follows itself, over any way. Only a word of its agent or its owner ends an escalation, nothing that happens to others. One whose abort waits for an answer stays escalated. A run that ends says what comes next ([`Task::ended`]) only while the task is still its own. |
//! | Leaves out | Who may change it (access), which node gets it (placement), what its owner is told |
//!
//! Routines create tasks: [`crate::routine`].
use crate::parts::{End, Open, Run};
use crate::{Node, Secs};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// It may start at this time.
    Pending(Secs),
    InProgress,
    /// It waits for something outside.
    Blocked,
    Escalated,
    Done,
}

impl State {
    pub fn name(self) -> &'static str {
        match self {
            State::Pending(_) => "pending",
            State::InProgress => "in_progress",
            State::Blocked => "blocked",
            State::Escalated => "escalated",
            State::Done => "done",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Done,
    /// It was done, and is not any more.
    Reopened,
    /// `keyed`: its agent had a key.
    RunEnded {
        run: Run,
        keyed: bool,
    },
}

/// What a routine made it for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Made {
    pub routine: usize,
    /// When it was due; `None`: it was asked for by hand.
    pub due: Option<Secs>,
    /// How the routine read then.
    pub version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Task {
    /// Whose queue it is in.
    pub queue: usize,
    pub state: State,
    /// It ran there, so it runs there.
    pub pinned: Option<Node>,
    /// Who claimed it, under which number, while in progress.
    pub claim: Option<(Node, i64)>,
    pub open: Option<Open>,
    /// How many runs count toward the most it may have: each claim, but one
    /// that was given back, that a drain or an outage cut, or that ended
    /// well after it put its task off.
    pub runs: u32,
    /// The tasks it follows, and whether each is done: what they announced.
    pub after: BTreeMap<usize, bool>,
    /// How often one of them was opened again.
    pub told: u32,
    /// Its owner approved it, and nobody edited it since.
    pub approved: bool,
    /// Its last runs that ended in an outage, without another between them.
    pub outages: u32,
    pub made: Option<Made>,
    /// What it announced and nobody heard yet.
    pub says: Vec<Event>,
}

impl Task {
    pub fn new(queue: usize, state: State) -> Task {
        Task {
            queue,
            state,
            pinned: None,
            claim: None,
            open: None,
            runs: 0,
            after: BTreeMap::new(),
            told: 0,
            approved: false,
            outages: 0,
            made: None,
            says: vec![],
        }
    }

    /// Whether all it follows is done.
    pub fn clear(&self) -> bool {
        self.after.values().all(|done| *done)
    }

    pub fn ready(&self, now: Secs) -> bool {
        matches!(self.state, State::Pending(at) if at <= now) && self.clear()
    }

    /// Whether something stands behind its hold.
    pub fn open(&self) -> bool {
        self.claim.is_some() || self.open.is_some()
    }

    /// Its run is being aborted, and nobody said yet that it ended.
    pub fn stopping(&self) -> bool {
        self.open.is_some_and(|o| o.stopping)
    }

    /// Whether it may be put there by hand.
    pub fn may_put(&self, to: State) -> bool {
        match to {
            State::Escalated => true,
            State::InProgress => !self.stopping() && self.clear(),
            _ => !self.stopping(),
        }
    }

    /// Someone other than its node changed it.
    pub fn touch(&mut self) {
        if let Some(o) = &mut self.open {
            o.touched = true;
        }
    }

    pub fn put(&mut self, to: State) {
        match (self.state == State::Done, to == State::Done) {
            (false, true) => self.says.push(Event::Done),
            (true, false) => self.says.push(Event::Reopened),
            _ => {}
        }
        if to != State::InProgress {
            self.claim = None;
        }
        self.state = to;
        self.touch();
    }

    /// Put there by its agent or its owner. To a later time: its run may end
    /// well and not count.
    pub fn put_by_hand(&mut self, to: State, now: Secs) {
        self.put(to);
        if let Some(o) = &mut self.open {
            o.put_off = matches!(to, State::Pending(at) if at > now);
        }
    }

    /// What its run that ends with `end` now is an example of.
    pub fn way(&self, end: End) -> &'static str {
        let o = self.open.as_ref();
        let has = o.is_some_and(|o| self.claim == Some((o.node, o.number)));
        match end {
            _ if self.stopping() => "aborted",
            End::Clean | End::Settled if has => "clean exit, left in progress",
            End::Clean | End::Settled if o.is_some_and(|o| o.put_off) => "clean exit, put off",
            End::Clean | End::Settled => "clean exit, moved on",
            End::ResumeCrash if o.is_some_and(|o| !o.touched) => "crash on resume",
            End::Outage { .. } | End::Moved | End::NoLogin => "outage",
            End::Drained => "drained",
            End::Stopped => "aborted",
            _ => "crash",
        }
    }

    /// Its open run ended with `end`. True: the node tries it again.
    pub fn ended(&mut self, end: End, now: Secs) -> bool {
        let Some(o) = self.close() else {
            return false;
        };
        let outage = matches!(end, End::Outage { .. } | End::Moved | End::NoLogin);
        self.outages = match outage && !o.stopping {
            true => self.outages + 1,
            false => 0,
        };
        if o.stopping {
            self.put(State::Escalated);
            return false;
        }
        // The run still has the task: nobody moved it on.
        let has = self.claim == Some((o.node, o.number));
        let free = match end {
            End::Drained => true,
            End::Clean | End::Settled => o.put_off && matches!(self.state, State::Pending(_)),
            _ => has && outage,
        };
        self.runs = self.runs.saturating_sub(free.into());
        let next = match end {
            End::ResumeCrash if !o.touched => return true,
            End::Drained | End::Moved => State::Pending(now),
            End::Outage { again } => State::Pending(again.max(now + 60)),
            // Twice as long each time.
            End::NoLogin => State::Pending(now + (60 << (self.outages - 1)).min(1800)),
            _ => State::Escalated,
        };
        if has {
            self.put(next);
        }
        false
    }

    /// Its node came back without it, or was removed.
    pub fn lost(&mut self) {
        let had = self.close().map(|o| (o.node, o.number));
        if had.is_some() {
            self.outages = 0;
        }
        if self.claim.is_some() && (had.is_none() || self.claim == had) {
            self.put(State::Escalated);
        }
    }

    fn close(&mut self) -> Option<Open> {
        let o = self.open.take()?;
        self.says.push(Event::RunEnded {
            run: o.run,
            keyed: o.keyed.is_some(),
        });
        Some(o)
    }
}

/// Whether task `t` comes after task `of`, over any way.
pub fn follows(tasks: &[Task], t: usize, of: usize) -> bool {
    let next = |n: usize| tasks[n].after.keys().copied();
    let (mut seen, mut at) = (vec![], vec![t]);
    while let Some(n) = at.pop() {
        if n == of {
            return true;
        }
        if !seen.contains(&n) {
            seen.push(n);
            at.extend(next(n));
        }
    }
    false
}
