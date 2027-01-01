//! The [`System`] with tasks only, and all that is done to a task:
//! [`crate::task`] and [`crate::routine`] on the nodes of [`System`], held by
//! [`crate::holder`] and reported over [`crate::link`].
//!
//! Each way a run can end ([`WAYS`]) is to meet each thing that can happen to
//! the report of it ([`MEETS`]): what came of it is the same.
//!
//! It leaves out: who may do what (but that an agent approves nothing and a
//! bot says why), on which node a task runs, its texts, and what its owner is
//! told.
use crate::coverage::Declared;
use crate::parts::{End, Kind, Open, Work};
use crate::retry::Known;
use crate::routine::Routine;
use crate::system::{self, Ask, Call, Peer, Stage, Step, System, LATE, NODES, TASKS, UNREPORTED};
use crate::task::{follows, Event, Made, State, Task};
use crate::{Node, Secs};
use std::collections::BTreeSet;

/// A sequence makes no more tasks by hand than this; routines may add one
/// each.
const MANY: usize = 8;
const ROUTINES: usize = 2;
/// Every 3, 4 and 5 minutes.
const EVERY: [Secs; 3] = [180, 240, 300];

/// Who approves a task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    Owner,
    /// `true`: it names what its owner said.
    Bot(bool),
    Agent,
}

impl By {
    pub fn name(self) -> &'static str {
        match self {
            By::Owner => "the owner",
            By::Bot(true) => "a bot that says why",
            By::Bot(false) => "a bot that does not say why",
            By::Agent => "an agent",
        }
    }
}

/// Why something is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum No {
    /// An abort waits for the word that the run ended.
    Abort,
    /// One it follows is not done.
    Unfinished,
    /// It would follow itself.
    Circle,
    /// A node has it.
    Held,
    /// It is not in a state for that.
    State,
    /// This one may not.
    Who,
    Archived,
}

/// How a run can end.
pub const WAYS: [(&str, &str); 9] = [
    ("clean exit, moved on", "done"),
    ("clean exit, put off", "pending"),
    ("clean exit, left in progress", "escalated"),
    ("crash on resume", "in_progress"),
    ("crash", "escalated"),
    ("outage", "pending"),
    ("drained", "pending"),
    ("aborted", "escalated"),
    (GONE, "escalated"),
];
const GONE: &str = "node back without it";

const LATELY: &str = "told late";
/// What a list does not name is lost with it; of a report, the answer.
const LOST: &str = "the word of it or the answer lost";
const AGAIN: &str = "told again";
const OWNER: &str = "its owner acts";
const BACK: &str = "its node silent, then back";
const DRAINS: &str = "its node drains";
const REMOVED: &str = "its node removed";
/// What can happen before the server knows that a run ended.
pub const MEETS: [&str; 7] = [LATELY, LOST, AGAIN, OWNER, BACK, DRAINS, REMOVED];

/// The end of a task's run that the server is to hear of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Ending {
    node: Node,
    way: &'static str,
    met: BTreeSet<&'static str>,
    /// Its node is silent; `true`: and the server gave the link up.
    silent: Option<bool>,
    told: bool,
}

impl Ending {
    fn new(node: Node, way: &'static str) -> Ending {
        Ending {
            node,
            way,
            met: BTreeSet::new(),
            silent: None,
            told: false,
        }
    }
}

impl System {
    /// One with tasks only; each may run `most` times.
    pub fn of_tasks(most: u32) -> System {
        let mut s = System::new();
        (s.bots, s.services) = (vec![], vec![]);
        s.hold.retain(|w, _| w.0 == Kind::Task);
        (s.only_tasks, s.most) = (true, Some(most));
        s
    }

    // --- The joins.

    /// Passes on what the tasks announced.
    pub(crate) fn heed(&mut self) {
        for t in 0..self.tasks.len() {
            for e in std::mem::take(&mut self.tasks[t].says) {
                match e {
                    Event::Done => {
                        if std::mem::take(&mut self.tunnels[t]) > 0 {
                            self.cov.join("done, its tunnels close");
                        }
                        if self.after(t, true) {
                            self.cov.join("done, those after it need not wait for it");
                        }
                    }
                    Event::Reopened => {
                        if self.after(t, false) {
                            self.cov.join("opened again, those after it are told");
                        }
                    }
                    Event::RunEnded { keyed, .. } => {
                        if keyed && self.only_tasks {
                            self.cov.join("a run ended, its key ends");
                        }
                    }
                }
            }
            if self.only_tasks {
                let to = self.tasks[t].state.name();
                let from = std::mem::replace(&mut self.was[t], to);
                self.cov.moved("task", from, "goes", to);
            }
        }
    }

    /// Those that follow `of` hear that it is `done`, or is not any more.
    fn after(&mut self, of: usize, done: bool) -> bool {
        let mut any = false;
        for t in &mut self.tasks {
            if let Some(was) = t.after.get_mut(&of) {
                (*was, any) = (done, true);
                if !done {
                    t.told += 1;
                    t.touch();
                }
            }
        }
        any
    }

    /// The node that had `t` is back without it, or removed.
    pub(crate) fn lost(&mut self, t: usize) {
        self.tasks[t].lost();
        if let Some(mut e) = self.gone.remove(&t) {
            if self.nodes[e.node].draining {
                e.met.insert(DRAINS);
            }
            self.came(t, &e);
        }
    }

    /// Nobody has `t` any more: its hold runs out.
    pub(crate) fn idle(&mut self, t: usize) {
        if !self.tasks[t].open() {
            self.holder(Work(Kind::Task, t), "is put elsewhere", |h| h.idle());
        }
    }

    // --- How a run ended, and what the report of it met.

    fn came(&mut self, t: usize, e: &Ending) {
        let to = self.tasks[t].state.name();
        self.cov.join(format!("{}: task {to}", e.way));
        for m in &e.met {
            self.cov.join(format!("{}, {m}", e.way));
        }
    }

    /// The process of `w` ended on `n`, and it says so.
    pub(crate) fn ends(&mut self, n: Node, w: Work, end: End) {
        if !self.only_tasks {
            return;
        }
        let call = self.nodes[n].calls.last_mut().expect("just made");
        let t = &self.tasks[w.1];
        if t.open.is_some_and(|o| Some(o.run) == call.run) {
            call.ending = Some(Ending::new(n, t.way(end)));
        }
    }

    /// The node lost a run, and has no memory of it.
    pub(crate) fn forgets(&mut self, n: Node, w: Work) {
        let run = self.nodes[n].runs.get(&w).and_then(|p| p.run);
        let open = self.open(w).map(|o| o.run);
        if self.only_tasks && run.is_some() && run == open {
            self.gone.insert(w.1, Ending::new(n, GONE));
        }
    }

    /// Its node lists its runs without the one of `t`; `ends`: that counts.
    pub(crate) fn missed(&mut self, t: usize, ends: bool) {
        let took = self.took;
        let Some(e) = self.gone.get_mut(&t) else {
            return;
        };
        if took >= LATE {
            e.met.insert(LATELY);
        }
        match ends {
            true if e.told => drop(e.met.insert(AGAIN)),
            true => {}
            false => e.told = true,
        }
    }

    /// The server took `call`, which may say that a run ended.
    pub(crate) fn reported(&mut self, n: Node, call: &Call, lost: bool) {
        let Some(mut e) = call.ending.clone() else {
            return;
        };
        if self.nodes[n].removed {
            // Not one that the server had heard of before.
            if e.met.contains(REMOVED) {
                self.cov.join(format!("{}, {REMOVED}", e.way));
            }
            return;
        }
        let met = [
            (self.now - call.at >= LATE, LATELY),
            (lost, LOST),
            (call.answered.is_some(), AGAIN),
            (self.nodes[n].draining && e.way != "drained", DRAINS),
        ];
        let met = met.into_iter().filter(|(is, _)| *is);
        e.met.extend(met.map(|(_, m)| m));
        self.came(call.work.1, &e);
    }

    /// All ends the server is still to hear of.
    fn endings(&mut self) -> impl Iterator<Item = (usize, &mut Ending)> {
        let calls = self.nodes.iter_mut().flat_map(|p| p.calls.iter_mut());
        calls
            .filter(|c| c.answered.is_none())
            .filter_map(|c| Some((c.work.1, c.ending.as_mut()?)))
            .chain(self.gone.iter_mut().map(|(t, e)| (*t, e)))
    }

    /// `step` was taken (and not refused): which ends met it.
    pub(crate) fn acted(&mut self, step: &Step) {
        if !self.only_tasks {
            return;
        }
        let mut acts = BTreeSet::new();
        for (t, e) in self.endings() {
            let act = match *step {
                Step::Silent(n) | Step::Sleep(n) if n == e.node => {
                    e.silent = Some(false);
                    continue;
                }
                Step::Back(n) if n == e.node => {
                    if e.silent.take() == Some(true) {
                        e.met.insert(BACK);
                    }
                    continue;
                }
                Step::Put(of, _, false) | Step::Approve(of, _) if of == t => "puts it elsewhere",
                Step::Abort(of) if of == t => "asks for its abort",
                Step::Edit(of) | Step::Reset(of) | Step::Follow(of, ..) if of == t => "changes it",
                _ => continue,
            };
            e.met.insert(OWNER);
            acts.insert(act);
        }
        for act in acts {
            self.cov
                .join(format!("before the end of a run is heard, its owner {act}"));
        }
    }

    /// The server gave up the link of `n`.
    pub(crate) fn given_up(&mut self, n: Node) {
        for (_, e) in self.endings().filter(|(_, e)| e.node == n) {
            e.silent = e.silent.map(|_| true);
        }
    }

    /// `n` is being removed.
    pub(crate) fn removing(&mut self, n: Node) {
        for (_, e) in self.endings().filter(|(_, e)| e.node == n) {
            e.met.insert(REMOVED);
        }
    }

    /// The link of `n` is cut with its list of runs on it.
    pub(crate) fn list_lost(&mut self, n: Node) {
        for e in self.gone.values_mut().filter(|e| e.node == n) {
            e.met.insert(LOST);
        }
    }

    // --- What is refused.

    /// The rules that a step has to keep, each with its name.
    fn minds(&self, step: &Step) -> Vec<(No, &'static str)> {
        match *step {
            Step::Put(_, to, _) => {
                let mut all = vec![(No::Abort, "a task is put elsewhere: no abort waits")];
                if to == State::InProgress {
                    let why = "put in progress by hand: those before it are done";
                    all.push((No::Unfinished, why));
                }
                all
            }
            Step::Follow(t, _, true) => {
                let mut all = vec![(No::Circle, "a task follows another: not itself")];
                if matches!(self.tasks[t].state, State::InProgress | State::Done) {
                    let why = "one in progress or done follows another: that is done";
                    all.push((No::Unfinished, why));
                }
                all
            }
            Step::WaitOn(..) => vec![
                (No::Abort, "a task waits for another: no abort waits"),
                (No::Circle, "a task waits for another: not itself"),
            ],
            Step::Approve(_, by) => vec![
                match by {
                    By::Bot(_) => (No::Who, "approved by a bot: it says why"),
                    _ => (No::Who, "approved: not by an agent"),
                },
                (No::State, "approved: blocked or escalated"),
                (No::Abort, "approved: no abort waits"),
            ],
            Step::Reset(_) => vec![(No::Held, "its runs count anew: no node has it")],
            Step::Tunnel(_) => vec![(No::State, "it opens a tunnel: it is not done")],
            Step::Add(_, State::Done, Some(_)) => {
                vec![(
                    No::Unfinished,
                    "a new one that is done: the one before it is",
                )]
            }
            Step::Save(..) => vec![(No::Archived, "a routine is saved: not archived")],
            Step::Resume(..) => vec![(No::Archived, "a routine goes on or not: not archived")],
            Step::Archive(_) => vec![(No::Archived, "a routine is archived: not yet")],
            Step::Trigger(..) => vec![(No::Archived, "a task by hand: routine not archived")],
            _ => vec![],
        }
    }

    /// Why `step` is refused, if it is.
    pub fn refuses(&self, step: &Step) -> Option<No> {
        let no = |why: No, is: bool| is.then_some(why);
        let done = |t: usize| self.tasks[t].state == State::Done;
        match *step {
            Step::Put(t, to, _) => {
                let t = &self.tasks[t];
                let abort = t.stopping() && to != State::Escalated;
                no(No::Abort, abort).or(no(No::Unfinished, !t.may_put(to)))
            }
            Step::Follow(t, of, true) => {
                let begun = matches!(self.tasks[t].state, State::InProgress | State::Done);
                no(No::Circle, follows(&self.tasks, of, t))
                    .or(no(No::Unfinished, begun && !done(of)))
            }
            Step::WaitOn(t, of) => no(No::Abort, self.tasks[t].stopping())
                .or(no(No::Circle, follows(&self.tasks, of, t))),
            Step::Approve(t, by) => {
                let waits = matches!(self.tasks[t].state, State::Blocked | State::Escalated);
                no(No::Who, matches!(by, By::Agent | By::Bot(false)))
                    .or(no(No::State, !waits))
                    .or(no(No::Abort, self.tasks[t].stopping()))
            }
            Step::Reset(t) => no(No::Held, self.tasks[t].claim.is_some()),
            Step::Tunnel(t) => no(No::State, done(t)),
            Step::Add(_, State::Done, Some(of)) => no(No::Unfinished, !done(of)),
            Step::Save(r, _) | Step::Resume(r, _) | Step::Archive(r) => {
                no(No::Archived, self.routines[r].archived)
            }
            Step::Trigger(r, key) => no(No::Archived, self.routines[r].ask(key).is_none()),
            _ => None,
        }
    }

    /// Whether `step` is let in; it was put to the test.
    pub(crate) fn allows(&mut self, step: &Step) -> bool {
        let no = self.refuses(step);
        for (why, name) in self.minds(step) {
            if no.is_none_or(|no| no == why) {
                self.cov.guard(name, no.is_none());
            }
        }
        no.is_none()
    }

    // --- The steps.

    /// Takes one of the steps there are with tasks only.
    pub(crate) fn take_task(&mut self, step: &Step) {
        let now = self.now;
        if !self.allows(step) {
            return;
        }
        match *step {
            Step::Follow(t, of, true) => self.follow(t, of),
            Step::Follow(t, of, false) => {
                self.tasks[t].after.remove(&of);
                self.tasks[t].touch();
                self.tasks[of].touch();
            }
            Step::WaitOn(t, of) => {
                self.tasks[t].put_by_hand(State::Blocked, now);
                self.follow(t, of);
                self.tasks[t].put_by_hand(State::Pending(now), now);
                self.idle(t);
            }
            Step::Approve(t, _) => {
                self.tasks[t].put_by_hand(State::Pending(now), now);
                self.tasks[t].approved = true;
            }
            Step::Edit(t) => {
                self.tasks[t].approved = false;
                self.tasks[t].touch();
            }
            Step::Reset(t) => {
                self.tasks[t].runs = 0;
                self.tasks[t].touch();
            }
            Step::Tunnel(t) => self.tunnels[t] += 1,
            Step::Add(queue, state, of) => {
                // It may start from now on, whenever this was thought of.
                let state = match state {
                    State::Pending(_) => State::Pending(now),
                    other => other,
                };
                let t = self.add(Task::new(queue, state));
                if let Some(of) = of {
                    self.follow(t, of);
                }
            }
            Step::Routine(every) => {
                let queue = self.routines.len();
                self.routines.push(Routine::new(queue, every, now));
            }
            Step::Save(r, every) => {
                let old = &self.routines[r];
                if old.due(now) && old.every == every {
                    self.cov.join("saved while it is due: it stays due");
                }
                self.routines[r].save(every, now);
            }
            Step::Resume(r, on) => {
                let old = &self.routines[r];
                if on && old.next <= now {
                    self.cov.join(match old.on {
                        true => "told to go on while it is due: it stays due",
                        false => "paused, its time passes, it goes on: no task for that time",
                    });
                }
                self.routines[r].turn(on, now);
            }
            Step::Archive(r) => drop(self.routines[r].archive()),
            Step::Trigger(r, key) => match self.routines[r].ask(key) {
                Some(Known::New) => {
                    let t = self.make(r, None);
                    self.routines[r].made(key, t);
                    self.cov.join("asked for by hand: a new task");
                }
                _ => self.cov.join("asked for again: the same task"),
            },
            Step::Routines => {
                for r in 0..self.routines.len() {
                    let (on, next) = (self.routines[r].on, self.routines[r].next);
                    if !self.routines[r].due(now) {
                        if !on && next <= now {
                            self.cov.join(match self.routines[r].archived {
                                true => "archived, its time passes: no task",
                                false => "paused, its time passes: no task",
                            });
                        }
                        continue;
                    }
                    let due = self.routines[r].fire(now);
                    self.cov.join(match due == next {
                        true => "its time came: a new task",
                        false => "several times missed: one new task",
                    });
                    self.make(r, Some(due));
                }
            }
            _ => unreachable!("has its own place"),
        }
    }

    fn follow(&mut self, t: usize, of: usize) {
        let done = self.tasks[of].state == State::Done;
        if self.tasks[t].after.insert(of, done).is_none() {
            self.tasks[t].touch();
            self.tasks[of].touch();
        }
    }

    fn add(&mut self, task: Task) -> usize {
        let t = self.tasks.len();
        self.tasks.push(task);
        self.tunnels.push(0);
        self.was.push(self.tasks[t].state.name());
        let holder = crate::holder::Holder::new(Kind::Task.policy());
        self.hold.insert(Work(Kind::Task, t), holder);
        t
    }

    fn make(&mut self, routine: usize, due: Option<Secs>) -> usize {
        let r = &self.routines[routine];
        let made = Made {
            routine,
            due,
            version: r.version,
        };
        let mut t = Task::new(r.queue, State::Pending(self.now));
        t.made = Some(made);
        self.add(t)
    }

    /// Whether one of the steps there are with tasks only can be taken now.
    pub(crate) fn can_task(&self, step: &Step) -> bool {
        if !self.only_tasks {
            return false;
        }
        let is = |t: usize| t < self.tasks.len();
        let room = self.tasks.len() < MANY;
        let routine = |r: usize| r < self.routines.len();
        match *step {
            Step::Follow(t, of, add) => {
                is(t) && is(of) && self.tasks[t].after.contains_key(&of) != add
            }
            Step::WaitOn(t, of) => is(t) && is(of) && self.runs_on(t).is_some(),
            Step::Approve(t, _) | Step::Edit(t) | Step::Reset(t) => is(t),
            Step::Tunnel(t) => is(t) && self.tunnels[t] < 2,
            Step::Add(_, _, of) => room && of.is_none_or(is),
            Step::Routine(_) => self.routines.len() < ROUTINES,
            Step::Save(r, _) | Step::Resume(r, _) | Step::Archive(r) => routine(r),
            Step::Trigger(r, key) => {
                let known = |r: usize| matches!(self.routines[r].ask(key), Some(Known::Same(_)));
                routine(r) && (room || known(r))
            }
            Step::Routines => self.tasks.len() <= MANY,
            _ => false,
        }
    }

    /// The node on which the agent of `t` is at work.
    fn runs_on(&self, t: usize) -> Option<Node> {
        let w = Work(Kind::Task, t);
        let open = self.tasks[t].open?;
        let p = &self.nodes[open.node];
        let at_work = p.runs.get(&w).is_some_and(|r| r.stage == Stage::Running);
        let quiet = !p.calls.iter().any(|c| c.work == w);
        (at_work && quiet && p.asleep.is_none()).then_some(open.node)
    }

    /// Every step that can be taken now, with its weight. Most of it goes to
    /// runs, and to what can happen while the server is to hear of an end.
    pub(crate) fn task_steps(&self) -> Vec<(u64, Step)> {
        let now = self.now;
        let least = |when: bool, much: u64| if when { much } else { 1 };
        let unread = |p: &Peer| !p.link.idle() && !p.link.silent;
        let unread = self.nodes.iter().any(unread);
        let gone = |n: Node| self.gone.values().any(|e| e.node == n);
        let ends = |n: Node| self.nodes[n].calls.iter().filter(|c| c.ending.is_some());
        let waits = |n: Node| ends(n).next().is_some() || gone(n);
        let runs = |n: Node| (0..self.tasks.len()).any(|t| self.runs_on(t) == Some(n));
        let any = |f: &dyn Fn(Node) -> bool| (0..NODES).any(f);
        // Its key is long in coming, or came long after its run began.
        let keyless = |n: Node| {
            let mut keys = self.nodes[n].calls.iter().filter(|c| c.ask == Ask::Key);
            keys.any(|c| {
                self.tasks[c.work.1]
                    .open
                    .is_some_and(|o| now < o.since + UNREPORTED)
            })
        };
        let new_key = |n: Node| {
            let old = |o: Open| o.node == n && o.since + UNREPORTED <= now;
            let new = |o: Open| o.keyed.is_some_and(|k| now < k + UNREPORTED - 50);
            let mut open = self.tasks.iter().filter_map(|t| t.open);
            open.any(|o| old(o) && new(o))
        };
        // One that could not log in starts again soon.
        let put_off =
            |t: &Task| t.outages == 1 && matches!(t.state, State::Pending(at) if at > now);
        let put_off = !unread && self.tasks.iter().any(put_off);
        // Silent with an end to tell, and the server still believes in it.
        let quiet = |n: Node| {
            let p = &self.nodes[n];
            p.link.silent && p.link.connected() && waits(n)
        };
        let due = self.routines.iter().any(|r| r.next <= now);
        let mut all: Vec<(u64, Step)> = vec![
            (100, Step::Pass),
            (10, Step::Later(1)),
            (least(any(&waits), 30), Step::Later(6)),
            (
                if any(&quiet) {
                    80
                } else if unread {
                    2
                } else {
                    12
                },
                Step::Later(15),
            ),
            (
                if unread {
                    2
                } else if put_off {
                    60
                } else {
                    12
                },
                Step::Later(47),
            ),
            (
                match (any(&new_key), any(&gone) || any(&keyless)) {
                    (true, _) => 1,
                    (_, true) if any(&gone) => 70,
                    (_, true) => 12,
                    _ => 2,
                },
                Step::Later(125),
            ),
            (2, Step::Restart),
            (10, Step::Routine(EVERY[self.turn(EVERY.len())])),
            (least(due, 20), Step::Routines),
        ];
        for n in 0..NODES {
            let down = self.nodes[n].link.state == crate::link::State::Down;
            // It happens once in a sequence: more for what seldom ends.
            let seldom = [
                "drained",
                "clean exit, put off",
                "clean exit, left in progress",
            ];
            let seldom = ends(n).any(|c| c.ending.iter().any(|e| seldom.contains(&e.way)));
            let removes = match waits(n) && now > 100 {
                true if seldom => 200,
                true => 60,
                false => 0,
            };
            all.extend([
                (least(waits(n), 20), Step::Silent(n)),
                (least(waits(n), 10), Step::Sleep(n)),
                (if quiet(n) { 8 } else { 60 }, Step::Back(n)),
                (least(down, 150), Step::Dial(n)),
                (400, Step::Connect(n)),
                (150, Step::Read(n, true)),
                (4, Step::Read(n, false)),
                (150, Step::Hear(n)),
                (100, Step::HearOld(n)),
                (
                    if new_key(n) { 200 } else { least(runs(n), 20) },
                    Step::Crash(n),
                ),
                (least(gone(n), 100), Step::Relist(n)),
                (least(runs(n) || waits(n), 20), Step::Drain(n, true)),
                (12, Step::Drain(n, false)),
                (removes, Step::Remove(n, true)),
                (1, Step::Remove(n, false)),
            ]);
            for c in &self.nodes[n].calls {
                let (here, lost) = match c.ending.is_some() {
                    true => (50, 30),
                    false => (150, 4),
                };
                all.push((here, Step::Arrive(n, c.id, false)));
                all.push((lost, Step::Arrive(n, c.id, true)));
            }
            let again = now + 90;
            for w in self.works() {
                // Its agent moved it on: it is about to stop.
                let moved = self.tasks[w.1].claim.is_none();
                let (clean, other) = if moved { (120, 8) } else { (25, 25) };
                let put_off = self.tasks[w.1].open.is_some_and(|o| o.put_off);
                let no_login = if self.tasks[w.1].outages == 1 { 16 } else { 2 };
                all.extend([
                    (150, Step::Start(n, w)),
                    (5, Step::SayYes(n, w)),
                    (2, Step::ClaimAgain(n, w)),
                    (4, Step::GiveBack(n, w)),
                    (4, Step::Block(n, w)),
                    (40, Step::Skip(n, w)),
                    (2, Step::Activity(n, w)),
                    (200, Step::Cut(n, w)),
                    (clean, Step::Exit(n, w, End::Clean)),
                    (clean / 3, Step::Exit(n, w, End::Settled)),
                    (
                        if put_off { 60 } else { other },
                        Step::Exit(n, w, End::Crash),
                    ),
                    (2 * other, Step::Exit(n, w, End::ResumeCrash)),
                    (other / 2, Step::Exit(n, w, End::Outage { again })),
                    (other / 2, Step::Exit(n, w, End::Moved)),
                    (no_login * other, Step::Exit(n, w, End::NoLogin)),
                    (other / 4, Step::Exit(n, w, End::NodeStopped)),
                    (100, Step::Forget(n, w)),
                ]);
            }
        }
        let done = self.tasks.iter().position(|t| t.state == State::Done);
        // One other task is thought of each time; of one whose end is under
        // way, always.
        let turn = self.turn(self.tasks.len());
        for t in 0..self.tasks.len() {
            let ends = (0..NODES).any(|n| ends(n).any(|c| c.work.1 == t));
            let ends = ends || self.gone.contains_key(&t);
            let runs = self.runs_on(t).is_some();
            if !(ends || runs || t == turn) {
                continue;
            }
            let offered = self.hold[&Work(Kind::Task, t)].name() == "offered";
            let idle = !matches!(self.tasks[t].state, State::InProgress | State::Pending(_));
            all.extend([
                (45, Step::Put(t, State::Pending(now + 30), true)),
                (20, Step::Put(t, State::Done, true)),
                (5, Step::Put(t, State::Blocked, true)),
                (
                    if runs { 6 } else { 1 },
                    Step::Put(t, State::Escalated, false),
                ),
                (2, Step::Put(t, State::Blocked, false)),
                (4, Step::Put(t, State::InProgress, false)),
                (6, Step::Put(t, State::Done, false)),
                (least(idle, 40), Step::Put(t, State::Pending(now), false)),
                (
                    if offered { 25 } else { 2 },
                    Step::Put(t, State::Pending(now + 40), false),
                ),
                (6, Step::Protect(t, true)),
                (2, Step::Protect(t, false)),
                (20, Step::Abort(t)),
                (least(idle, 8), Step::Approve(t, By::Owner)),
                (least(idle, 5), Step::Approve(t, By::Bot(true))),
                (least(idle, 3), Step::Approve(t, By::Bot(false))),
                (least(idle, 3), Step::Approve(t, By::Agent)),
                (4, Step::Edit(t)),
                (3, Step::Reset(t)),
                (5, Step::Tunnel(t)),
            ]);
            if let Some(of) = done {
                all.push((6, Step::Follow(t, of, true)));
            }
            let stops = self.tasks[t].stopping();
            let of = self.turn(self.tasks.len() + 1) % self.tasks.len();
            all.extend([
                (10, Step::Follow(t, of, true)),
                (4, Step::Follow(t, of, false)),
                (if stops { 60 } else { 15 }, Step::WaitOn(t, of)),
            ]);
        }
        let queue = self.turn(2);
        all.extend([
            (4, Step::Add(queue, State::Pending(now), None)),
            (4, Step::Add(queue, State::Pending(now), Some(turn))),
            (2, Step::Add(queue, State::Blocked, None)),
            (2, Step::Add(queue, State::Done, Some(turn))),
        ]);
        if let Some(of) = done {
            all.push((4, Step::Add(queue, State::Done, Some(of))));
        }
        for r in 0..self.routines.len() {
            all.extend([
                (5, Step::Save(r, EVERY[self.turn(EVERY.len())])),
                (
                    if due { 12 } else { 0 },
                    Step::Save(r, self.routines[r].every),
                ),
                (5, Step::Resume(r, true)),
                (5, Step::Resume(r, false)),
                (4, Step::Archive(r)),
                (5, Step::Trigger(r, 0)),
                (5, Step::Trigger(r, 1)),
            ]);
        }
        all.retain(|(weight, s)| *weight > 0 && self.can(s));
        all
    }

    /// Another number below `n` from step to step.
    fn turn(&self, n: usize) -> usize {
        (self.now + 7 * self.cov.steps) as usize % n
    }

    /// The rules of the tasks, after every step.
    pub(crate) fn check_tasks(&self) -> Result<(), String> {
        for (t, v) in self.tasks.iter().enumerate() {
            for of in v.after.keys() {
                if follows(&self.tasks, *of, t) {
                    return Err(format!("task {t} follows itself, over task {of}"));
                }
            }
            for (of, done) in &v.after {
                if *done != (self.tasks[*of].state == State::Done) {
                    return Err(format!("task {t} was not told of task {of}"));
                }
            }
        }
        Ok(())
    }
}

/// What the pinned seed must reach.
pub fn declared() -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut joins = own(&[
        "a run ended, its key ends",
        "asked for again: the same task",
        "asked for by hand: a new task",
        "done, its tunnels close",
        "done, those after it need not wait for it",
        "its key is new: it is not ended yet",
        "its routine's check says it needs no run: done",
        "its time came: a new task",
        "no login again: it waits twice as long",
        "offered, then one before it is not done: no claim",
        "opened again, those after it are told",
        "offered, then put off: no claim",
        "archived, its time passes: no task",
        "paused, its time passes: no task",
        "paused, its time passes, it goes on: no task for that time",
        "put off, then it crashed: the run counts",
        "saved while it is due: it stays due",
        "told to go on while it is due: it stays due",
        "before the end of a run is heard, its owner puts it elsewhere",
        "before the end of a run is heard, its owner asks for its abort",
        "before the end of a run is heard, its owner changes it",
        "ran too often, it is not claimed: task escalated",
        "several times missed: one new task",
        "those before it are done, it starts",
    ]);
    // What the server was told, and what it did of it.
    for (how, to) in [
        ("aborted", "escalated"),
        ("aborted, but it ended first", "escalated"),
        ("clean exit", "escalated"),
        ("settled", "escalated"),
        ("crash", "escalated"),
        ("crash on resume", "in_progress"),
        ("crash on resume, after a change", "escalated"),
        ("node stopped", "escalated"),
        ("drained", "pending"),
        ("outage", "pending"),
        ("outage without an end", "pending"),
        ("outage, another runtime", "pending"),
    ] {
        joins.push(format!("run ended ({how}): task {to}"));
    }
    for to in ["pending", "blocked", "escalated", "done"] {
        joins.push(format!("run ended, its task had moved on: task {to}"));
    }
    for (way, to) in WAYS {
        joins.push(format!("{way}: task {to}"));
        for m in MEETS {
            // A drained run's node drains.
            if (way, m) != ("drained", DRAINS) {
                joins.push(format!("{way}, {m}"));
            }
        }
    }
    let mut states = own(&["link: refused"]);
    let all = ["pending", "in_progress", "blocked", "escalated", "done"];
    states.extend(all.map(state));
    // From each state to each other one.
    let goes = |from: &str, to: &str| format!("{} --goes--> {to}", state(from));
    let others = |from| all.into_iter().filter(move |to| *to != from);
    let transitions = all
        .iter()
        .flat_map(|from| others(*from).map(|to| goes(from, to)));
    Declared {
        states,
        transitions: transitions.collect(),
        guards: own(&[
            "a claim is let in: task",
            "a drain cuts a run: task",
            "a new one that is done: the one before it is",
            "a node is removed",
            "a number counts: task",
            "a routine goes on or not: not archived",
            "a routine is archived: not yet",
            "a routine is saved: not archived",
            "a run its node does not know ends: task",
            "a step that must not be cut starts: no end waits",
            "a task by hand: routine not archived",
            "a task follows another: not itself",
            "a task is put elsewhere: no abort waits",
            "a task waits for another: no abort waits",
            "a task waits for another: not itself",
            "approved by a bot: it says why",
            "approved: blocked or escalated",
            "approved: no abort waits",
            "approved: not by an agent",
            "it opens a tunnel: it is not done",
            "its runs count anew: no node has it",
            "one in progress or done follows another: that is done",
            "put in progress by hand: those before it are done",
        ]),
        faults: own(&[
            "lost: task",
            "late: task",
            "crossed: task",
            "repeated: task",
        ]),
        joins,
    }
}

fn state(name: &str) -> String {
    format!("task: {name}")
}

/// What no run of the other suites can look for here.
const _: () = assert!(TASKS <= MANY && system::NODES == 2);
