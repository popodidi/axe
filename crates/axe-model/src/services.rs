//! The [`System`] with services only, and all that is done to a service:
//! [`crate::service`] on the nodes of [`System`], held by [`crate::holder`]
//! and reported over [`crate::link`].
//!
//! Each situation a service can be in ([`SITUATIONS`]) is to meet each thing
//! that can happen to it ([`MEETS`]): once the nodes are back, what its owner
//! asked for is what runs.
//!
//! It leaves out: who may do what; what a service does and where it writes;
//! its tunnel; a failure a node had before its first word after a start, if
//! the server had counted as many of the node before.
//!
//! One fault is open ([`UNREAD`]): a service that ended for good does not run
//! again if its node never read that it was off.
use crate::coverage::Declared;
use crate::holder::State as Hold;
use crate::parts::{Kind, Work};
use crate::service::{events, Alert, Care, Doing, Event, How, Pace, Plan, Restart, Spec, State};
use crate::system::{Ask, Call, Peer, Process, Step, System, Told, NODES, SERVICES};
use crate::{Node, Secs};
use std::collections::{BTreeMap, BTreeSet};

/// How the nodes of a sequence go about it.
pub const PACE: Pace = Pace {
    grace: 10,
    pause: 2,
    longest: 8,
    stable: 40,
    quick: 2,
    patience: 30,
};

const fn plain(restart: Restart, sound: bool) -> Spec {
    Spec {
        version: 0,
        restart,
        plan: None,
        sound,
    }
}

const fn timed(every: Secs, most: Secs, catch_up: bool, sound: bool) -> Spec {
    Spec {
        version: 0,
        restart: Restart::Never,
        plan: Some(Plan {
            every,
            most,
            catch_up,
        }),
        sound,
    }
}

/// What a service may be.
pub const KINDS: [(&str, Spec); 7] = [
    ("always up", plain(Restart::Always, true)),
    ("up until it ends well", plain(Restart::OnFailure, true)),
    ("once", plain(Restart::Never, true)),
    ("one that cannot start", plain(Restart::OnFailure, false)),
    ("every 2 min, for 30 s at most", timed(120, 30, true, true)),
    ("every minute, for 90 s at most", timed(60, 90, false, true)),
    ("every 2 min, and cannot start", timed(120, 30, true, false)),
];

/// What a service does, or why it does nothing, when something happens.
pub const SITUATIONS: [&str; 8] = [
    RUNS,
    "waiting to restart",
    STOPPING,
    "exited",
    TIMED,
    "between two runs",
    OFF,
    WAITS,
];
pub(crate) const RUNS: &str = "running";
pub(crate) const STOPPING: &str = "stopping";
pub(crate) const TIMED: &str = "running by the clock";
pub(crate) const OFF: &str = "off";
pub(crate) const WAITS: &str = "not with its node yet";

/// What can happen to it.
pub const MEETS: [&str; 13] = [
    ON,
    TURNED_OFF,
    CHANGED,
    SAME,
    MOVED,
    DELETED,
    CUT,
    SLEEPS,
    DIES,
    DRAINS,
    HALTS,
    GONE,
    "the server restarts",
];
/// What is easily left out of a sequence.
pub(crate) const LATE: &str =
    "its node tells of a crash loop under an old number, and has it again: refused";
pub(crate) const OLD: &str = "its key is asked for under an old number: refused";
pub(crate) const NEWS: &str = "a crash loop is told to its bot: a new one";
pub(crate) const SKIPS: &str = "its time came while it ran: no run";
pub(crate) const ANEW: &str = "its node counts its failures anew, and it failed since";

pub(crate) const ON: &str = "it is turned on";
pub(crate) const TURNED_OFF: &str = "it is turned off";
const CHANGED: &str = "it is changed";
const SAME: &str = "it is declared as it was";
const MOVED: &str = "it is moved";
const DELETED: &str = "it is deleted";
pub(crate) const CUT: &str = "its node is cut off";
pub(crate) const SLEEPS: &str = "its node sleeps";
pub(crate) const DIES: &str = "its node dies";
const DRAINS: &str = "its node drains";
const HALTS: &str = "its node drains and stops it";
pub(crate) const GONE: &str = "its node is removed";

/// What the nodes do wrong, and the model expects of them.
pub const UNREAD: &str = "ended, and asked for again unread: it does not run again";

/// What a sequence did to its services and has not come right yet.
#[derive(Debug, Clone, Default)]
pub(crate) struct Met(BTreeSet<(usize, &'static str, &'static str)>);

type Res<T = ()> = Result<T, String>;

macro_rules! need {
    ($cond:expr, $($why:tt)+) => {
        if !$cond {
            return Err(format!($($why)+));
        }
    };
}

impl System {
    /// One with services only.
    pub fn of_services() -> System {
        let mut s = System::new();
        (s.bots, s.tasks) = (vec![], vec![]);
        s.hold.retain(|w, _| w.0 == Kind::Service);
        s.only_services = true;
        s
    }

    /// The `i`th sequence of a suite: each goes for something else than the
    /// one before (see [`crate::aims`]).
    pub fn about(mut self, i: usize) -> System {
        self.aim = Some(i);
        self
    }

    // --- The node.

    /// Node `n` follows a list. One that stops its services for a drain
    /// starts nothing, and stops what is not its own.
    pub(crate) fn obeys(
        &mut self,
        n: Node,
        seq: u64,
        list: Vec<Told>,
        was: Option<&BTreeMap<usize, Doing>>,
    ) {
        let now = self.now;
        let p = &mut self.nodes[n];
        p.applied = seq;
        System::follows(p, list, was, now);
        self.tend(n);
    }

    /// What a list means to each service of `p`.
    pub(crate) fn follows(
        p: &mut Peer,
        list: Vec<Told>,
        was: Option<&BTreeMap<usize, Doing>>,
        now: Secs,
    ) {
        if let Some(was) = was {
            p.was = was.clone();
        }
        for t in list.iter().filter(|_| !p.halted) {
            let (spec, asked) = t.reads.expect("with services only");
            let of = p.was.get(&t.service);
            let (care, number) = p.care.entry(t.service).or_insert_with(|| {
                let care = Care::new(spec, t.on, of, asked, now);
                (care, t.number)
            });
            let anew = number.is_some() && t.number.is_some() && *number != t.number;
            care.told(spec, t.on, anew, now);
            // One that stops has its old number until it is gone.
            if t.on && !(anew && care.alive()) {
                *number = t.number;
            }
        }
        for (s, (care, _)) in &mut p.care {
            let told = list.iter().find(|t| t.service == *s);
            if told.is_none_or(|t| !t.on) {
                care.lost(now);
            }
        }
        let here = |s: &usize| list.iter().any(|t| t.service == *s);
        p.care.retain(|s, (c, _)| here(s) || c.alive());
        p.listed = list;
    }

    /// The process of service `s` on `n` is gone.
    pub(crate) fn ended(&mut self, n: Node, s: usize, how: How) {
        let now = self.now;
        if let Some((care, _)) = self.nodes[n].care.get_mut(&s) {
            care.gone(how, &PACE, now);
        }
        self.tend(n);
        self.report(n);
    }

    /// The loop of `n` looks at its services.
    pub(crate) fn tend(&mut self, n: Node) {
        if !self.only_services {
            return;
        }
        let now = self.now;
        let p = &mut self.nodes[n];
        if p.link.connected() && !p.link.silent {
            p.holds = Some(p.draining);
        }
        let holds = p.holds == Some(true);
        if holds && p.halts && !p.halted {
            p.halted = true;
            p.care.values_mut().for_each(|c| c.0.halted(now));
        } else if p.halted && !(p.holds == Some(true) && p.halts) {
            p.halted = false;
            let seq = p.applied;
            let list = p.listed.clone();
            return self.obeys(n, seq, list, None);
        }
        let ids: Vec<u64> = (0..SERVICES).map(|_| self.id()).collect();
        let p = &mut self.nodes[n];
        let mut joins = vec![];
        for (s, (care, number)) in &mut p.care {
            let (was, skips) = (care.doing, care.due.is_some_and(|d| d <= now));
            let timed = care.spec.plan.is_some();
            care.look(&PACE, holds, ids[*s], now);
            // A new process has the number it was last told.
            if care.doing.process != was.process && care.alive() {
                let told = p.listed.iter().find(|t| t.service == *s);
                *number = told.map_or(*number, |t| t.number);
            }
            if timed && skips && was.process.is_some() && care.due != Some(now) {
                joins.push(SKIPS);
            }
            if timed && skips && holds && care.due.is_some_and(|d| d <= now) {
                joins.push("its time came while its node drains: no run yet");
            }
            let killed =
                care.doing.exit != was.exit && care.doing.exit.is_some_and(|e| e.0 == How::Killed);
            if killed {
                joins.push("told to stop, it does not: it is made to");
            }
            for a in std::mem::take(&mut care.says) {
                p.alerts.push((*s, a));
            }
        }
        let listed = p.listed.clone();
        let here = |s: &usize| listed.iter().any(|t| t.service == *s);
        p.care.retain(|s, (c, _)| here(s) || c.alive());
        let all = || p.care.iter();
        p.services = all()
            .filter_map(|(s, (c, number))| {
                let stopping = c.doing.state == State::Stopping;
                let process = c.doing.process?;
                Some((
                    *s,
                    Process {
                        process,
                        number: *number,
                        stopping,
                    },
                ))
            })
            .collect();
        p.stopped = all()
            .filter(|(_, (c, _))| !c.alive())
            .map(|(s, (_, number))| (*s, *number))
            .collect();
        joins.into_iter().for_each(|j| self.cov.join(j));
    }

    /// `n` sends its oldest alert.
    pub(crate) fn tells(&mut self, n: Node) {
        let (s, alert) = self.nodes[n].alerts.remove(0);
        let number = self.nodes[n].care.get(&s).and_then(|c| c.1);
        let w = Work(Kind::Service, s);
        self.call(n, w, number, None, crate::system::Ask::Notice);
        let call = self.nodes[n].calls.last_mut().expect("just made");
        call.alert = Some(alert);
    }

    // --- The server.

    /// Its node said `doing` of service `i`: who follows it hears what is new.
    pub(crate) fn heard_of(&mut self, i: usize, doing: Option<Doing>) {
        let Some(doing) = doing else { return };
        let was = self.services[i].seen.and_then(|s| s.doing);
        if (1..was.map_or(0, |d| d.failures)).contains(&doing.failures) {
            self.cov.join(ANEW);
        }
        let heard = events(was.as_ref(), &doing, false);
        if self.real {
            // Two starts that read as the same second may not be.
            let all = events(was.as_ref(), &doing, true);
            let more = all.into_iter().filter(|e| !heard.contains(e));
            self.perhaps.extend(more.map(|(e, _)| (i, e)));
        }
        for (e, times) in heard {
            *self.words.entry((i, e)).or_default() += times;
            self.cov
                .join(format!("those who follow it hear: {}", e.name()));
        }
        let of = |d: Option<Doing>| d.map_or("never heard of", |d| d.state.name());
        self.cov
            .moved("service", of(was), "is said to be", of(Some(doing)));
    }

    /// Its bot is woken, and for the second kind its owner too: once.
    pub(crate) fn alerted(&mut self, s: usize, a: Alert) {
        let new = self.alerts.insert((s, a));
        match a.owner {
            true => self.cov.join("a crash loop is told to its owner"),
            false => self.cov.guard(NEWS, new),
        }
    }

    /// Whether the alert of `call` is one the server did not have yet.
    pub fn is_new(&self, call: &Call) -> bool {
        let of = |a| !self.alerts.contains(&(call.work.1, a));
        call.alert.is_some_and(of)
    }

    // --- The steps.

    /// The service on the node it is to run on.
    fn there(&self, s: usize) -> Option<&Care> {
        let n = self.services[s].on_node?;
        self.nodes[n].care.get(&s).map(|c| &c.0)
    }

    /// Whether `c` runs by the clock.
    fn by_clock(c: &Care) -> bool {
        c.spec.plan.is_some()
    }

    pub(crate) fn situation(&self, s: usize) -> &'static str {
        let v = &self.services[s];
        let mut all = self.nodes.iter().filter_map(|p| p.care.get(&s));
        if all.any(|c| c.0.stops.is_some()) {
            return STOPPING;
        }
        if !v.there || !v.on {
            return OFF;
        }
        match self.there(s) {
            Some(c) if c.on => match c.doing.state {
                State::Running if System::by_clock(c) => TIMED,
                State::Running => RUNS,
                state => state.name(),
            },
            _ => WAITS,
        }
    }

    /// The services that are on `n`, or are to be.
    fn on(&self, n: Node) -> Vec<usize> {
        let here = |s: &usize| {
            let v = &self.services[*s];
            v.there && (v.on_node == Some(n) || self.nodes[n].services.contains_key(s))
        };
        (0..SERVICES).filter(here).collect()
    }

    /// `what` is about to happen to the services of `n`.
    pub(crate) fn meet_on(&mut self, n: Node, what: &'static str) {
        let of = self.on(n).into_iter();
        let new: Vec<_> = of.map(|s| (s, self.situation(s), what)).collect();
        self.met.0.extend(new);
    }

    /// `step` is about to happen to some services.
    pub(crate) fn meets(&mut self, step: &Step) {
        let new = self.would_meet(step);
        self.met.0.extend(new);
    }

    /// What `step` would happen to now: services, and what each just does.
    pub(crate) fn would_meet(&self, step: &Step) -> Vec<(usize, &'static str, &'static str)> {
        let on = |n: Node| self.on(n);
        let (of, what) = match *step {
            Step::Turn(s, true) => (vec![s], ON),
            Step::Turn(s, false) => (vec![s], TURNED_OFF),
            Step::Declare(s, ..) if self.services[s].there => (vec![s], CHANGED),
            Step::Same(s) => (vec![s], SAME),
            Step::Move(s, n) if self.may_still_run(s, n).is_none() => (vec![s], MOVED),
            Step::Delete(s) => (vec![s], DELETED),
            Step::Silent(n) => (on(n), CUT),
            Step::Sleep(n) => (on(n), SLEEPS),
            Step::Crash(n) => (on(n), DIES),
            Step::Drain(n, true) => (on(n), DRAINS),
            Step::Halt(n) => (on(n), HALTS),
            Step::Remove(n, force) if self.removes(n, force) => (on(n), GONE),
            Step::Restart => ((0..SERVICES).collect(), MEETS[12]),
            _ => return vec![],
        };
        let all = of.into_iter().map(|s| (s, self.situation(s), what));
        all.collect()
    }

    /// Whether that was done, and is counted once the service is as asked for.
    pub(crate) fn waits_for(&self, m: &(usize, &'static str, &'static str)) -> bool {
        self.met.0.contains(m)
    }

    /// What was done to the services that are as asked for now is counted.
    pub(crate) fn came_right(&mut self) {
        if !self.only_services {
            return;
        }
        for s in 0..SERVICES {
            if self.right(s).is_ok() {
                let begun = self.services[s].begun;
                let ended = |c: &&Care| c.doing.state == State::Exited;
                // An open fault: a node that did not read that it was turned
                // off, or changed, before it was on again leaves it ended.
                if self
                    .there(s)
                    .filter(ended)
                    .is_some_and(|c| c.doing.started < Some(begun))
                {
                    self.cov.join(UNREAD);
                    self.met.0.retain(|m| m.0 != s);
                    continue;
                }
                let mut met = std::mem::take(&mut self.met.0);
                met.retain(|(of, was, what)| {
                    if *of == s {
                        self.cov.join(format!("{was}, {what}"));
                    }
                    *of != s
                });
                self.met.0 = met;
            }
        }
    }

    /// Whether what its owner asked for of service `i` is what is done, and
    /// the server knows it.
    pub(crate) fn right(&self, i: usize) -> Res {
        let v = &self.services[i];
        let own = v.on_node.filter(|_| v.there && v.on);
        for (n, p) in self.nodes.iter().enumerate() {
            let runs = p.services.contains_key(&i) && !p.removed;
            need!(
                !runs || own == Some(n),
                "service {i} runs on node {n}, and is not to"
            );
        }
        let h = &self.hold[&Work(Kind::Service, i)];
        let Some(n) = own else {
            need!(
                h.free(),
                "service {i} is to run nowhere, and is {:?}",
                h.state
            );
            return Ok(());
        };
        need!(
            matches!(h.state, Hold::Held { node, .. } if node == n),
            "service {i} is to run on node {n}, and is {:?}",
            h.state
        );
        let p = &self.nodes[n];
        let Some((c, _)) = p.care.get(&i) else {
            return Err(format!("node {n} knows nothing of service {i}"));
        };
        need!(
            c.on && !c.leaves(),
            "node {n} does not run service {i}: {c:?}"
        );
        need!(
            c.then.unwrap_or(c.spec) == v.spec,
            "node {n} runs service {i} as {:?}, not {:?}",
            c.spec,
            v.spec
        );
        let said = v.seen.and_then(|s| s.doing);
        // One that fails again and again always has something new to say.
        let says = p.unheard();
        // Of a real node, a moment is not looked at.
        let same = |d: Doing| d == c.doing || (self.real && d.like(&c.doing, true));
        need!(
            said.is_some_and(same) || says,
            "the server takes service {i} to be {said:?}, not {:?}",
            c.doing
        );
        Ok(())
    }

    /// The rules of the services, after every step.
    pub(crate) fn check_services(&self) -> Res {
        for (n, p) in self.nodes.iter().enumerate() {
            for (s, (c, _)) in &p.care {
                let told = p.listed.iter().any(|t| t.service == *s && t.on);
                need!(
                    !c.alive() || told || c.stops.is_some(),
                    "node {n} runs service {s}, which its last list turned off"
                );
            }
        }
        Ok(())
    }

    /// Takes one of the steps there are with services only.
    pub(crate) fn take_service(&mut self, step: &Step) {
        let now = self.now;
        let touched = |sys: &mut System, s: usize, from: Option<Node>| {
            let to = sys.services[s].on_node;
            from.into_iter().chain(to).for_each(|n| sys.changes[n] += 1);
            sys.look = true;
        };
        match *step {
            Step::Ends(n, s, well) => {
                self.ended(n, s, if well { How::Well } else { How::Badly });
            }
            Step::Declare(s, kind, n) => {
                let v = &mut self.services[s];
                let from = v.on_node.replace(n);
                let version = v.spec.version + 1;
                v.spec = Spec {
                    version,
                    ..KINDS[kind].1
                };
                (v.asked, v.begun, v.key) = (now, now, None);
                if !v.there {
                    (v.there, v.on, v.seen) = (true, true, None);
                }
                touched(self, s, from);
            }
            Step::Same(s) => {
                self.services[s].asked = now;
                touched(self, s, None);
            }
            Step::Delete(s) => {
                let v = &mut self.services[s];
                (v.there, v.key) = (false, None);
                touched(self, s, None);
            }
            Step::Halt(n) => {
                let p = &mut self.nodes[n];
                (p.draining, p.halts, p.drained) = (true, true, now);
            }
            _ => unreachable!("not a step of services"),
        }
    }

    /// Whether `step` is about a service that is not there: it is refused.
    pub fn misses(&self, step: &Step) -> bool {
        let none = |s: usize| !self.services[s].there;
        let of = matches!(*step, Step::Turn(s, _) | Step::Delete(s) if none(s));
        self.only_services && of
    }

    pub(crate) fn can_service(&self, step: &Step) -> bool {
        let there = |s: usize| self.services[s].there;
        match *step {
            Step::Ends(n, s, _) => {
                let p = &self.nodes[n];
                p.asleep.is_none() && p.care.get(&s).is_some_and(|c| c.0.alive())
            }
            Step::Tell(n) => {
                let p = &self.nodes[n];
                let waits = p.calls.iter().any(|c| c.alert.is_some());
                p.asleep.is_none() && !p.removed && !waits && !p.alerts.is_empty()
            }
            Step::Declare(s, _, n) => {
                let w = Work(Kind::Service, s);
                // It may be changed where it is, or declared anew; not moved
                // and changed at once.
                let here = there(s) && self.services[s].on_node == Some(n);
                let goes = here || (!there(s) && self.may_still_run(s, n).is_none());
                goes && !self.nodes[n].removed && self.allowed(w, n)
            }
            Step::Same(s) => there(s) && self.services[s].on_node.is_some(),
            Step::Delete(s) => there(s),
            Step::Halt(n) => {
                let p = &self.nodes[n];
                !p.removed && p.drained < self.now && !(p.draining && p.halts)
            }
            _ => false,
        }
    }

    /// How many services of `n` do what does not last long: more is to happen
    /// to those.
    fn rare(&self, n: Node) -> u64 {
        let brief =
            |s: &usize| [TIMED, STOPPING, State::Exited.name()].contains(&self.situation(*s));
        let here = |s: &usize| self.nodes[n].care.contains_key(s);
        (0..SERVICES).filter(here).filter(brief).count() as u64
    }

    /// Every step that can be taken now, with its weight.
    pub(crate) fn service_steps(&self) -> Vec<(u64, Step)> {
        let unread = self.nodes.iter().any(|p| !p.link.idle() && !p.link.silent);
        let long = if unread { 1 } else { 5 };
        // A word of a crash loop, or a question for a key, that is long on its
        // way: until its number is void, and after.
        let slow = |c: &Call| c.alert.is_some() || c.ask == Ask::Key;
        let void = |c: &Call| c.number.is_some() && self.hold[&c.work].number() != c.number;
        let tells = |p: &Peer, late: bool| {
            let mut all = p.calls.iter().filter(|c| slow(c));
            all.any(|c| c.number.is_some() && void(c) == late)
        };
        let cut = self.nodes.iter().any(|p| p.link.silent && tells(p, false));
        let mut all = vec![
            (30, Step::Pass),
            (12, Step::Later(1)),
            (long + 4, Step::Later(6)),
            (long, Step::Later(15)),
            (if cut { 90 } else { long }, Step::Later(47)),
            (2, Step::Restart),
        ];
        for n in 0..NODES {
            let p = &self.nodes[n];
            let dial = if p.link.open() { 1 } else { 60 };
            let rare = 4 * self.rare(n);
            let cut = if tells(p, false) { 30 } else { 0 };
            let back = if tells(p, true) { 90 } else { 8 };
            // Failures that a new program does not know of.
            let failed = p
                .care
                .values()
                .any(|c| c.0.doing.failures > 1 && !c.0.alive());
            let dies = if failed { 15 } else { 0 };
            all.extend([
                (1 + rare + cut, Step::Silent(n)),
                (1 + rare, Step::Sleep(n)),
                (back, Step::Back(n)),
                (dial, Step::Dial(n)),
                (80, Step::Connect(n)),
                (60, Step::Read(n, true)),
                (60, Step::Hear(n)),
                (60, Step::HearOld(n)),
                (2 + rare + dies, Step::Crash(n)),
                (2 + rare, Step::Drain(n, true)),
                (2 + rare, Step::Halt(n)),
                (12, Step::Drain(n, false)),
                (30, Step::Tell(n)),
            ]);
            for c in &p.calls {
                let held = self.hold[&c.work].node() == Some(n);
                let soon = match slow(c) {
                    true if void(c) && held => 30,
                    true => 1,
                    false => 8,
                };
                all.push((3 * soon, Step::Arrive(n, c.id, false)));
                all.push((soon, Step::Arrive(n, c.id, true)));
            }
            for s in 0..SERVICES {
                all.extend([
                    (8, Step::Stopped(n, s)),
                    (3, Step::Ends(n, s, true)),
                    (8, Step::Ends(n, s, false)),
                    (6, Step::ServiceKey(n, s)),
                    (
                        if self.situation(s) == TIMED { 12 } else { 2 },
                        Step::Move(s, n),
                    ),
                    (3, Step::MoveSure(s, n)),
                ]);
                let often = if self.services[s].there { 1 } else { 3 };
                all.extend((0..KINDS.len()).map(|k| (often, Step::Declare(s, k, n))));
            }
            if self.now > 60 {
                all.push((2 + rare, Step::Remove(n, true)));
            }
        }
        all.extend((0..NODES).map(|n| (40, Step::Alone(n))));
        all.push((if self.now > 30 { 6 } else { 1 }, Step::Allow));
        for s in 0..SERVICES {
            all.extend([
                (
                    if self.situation(s) == RUNS { 3 } else { 6 },
                    Step::Turn(s, false),
                ),
                (8, Step::Turn(s, true)),
                (2, Step::Same(s)),
                (
                    if [RUNS, OFF].contains(&self.situation(s)) {
                        1
                    } else {
                        3
                    },
                    Step::Delete(s),
                ),
            ]);
        }
        for (w, _) in all.iter_mut().filter(|(_, s)| self.misses(s)) {
            *w = 1;
        }
        all.retain(|(_, s)| self.can(s));
        let next = self.aims(&all);
        let sum: u64 = all.iter().map(|o| o.0).sum();
        let each = 3 * sum / (next.len() as u64).max(1);
        for (w, _) in all.iter_mut().filter(|(_, s)| next.contains(s)) {
            *w += each;
        }
        all
    }
}

/// What the pinned seed must reach: every state, fault and join there is, and
/// each word of a service after each other one that is not a rare chance.
pub fn declared() -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut joins = own(&[
        UNREAD,
        "given up, taken by the other node: service",
        SKIPS,
        "asked for one that is not there: refused",
        LATE,
        OLD,
        ANEW,
        "its time came while its node drains: no run yet",
        "link lost, the node stops it: service",
        "node removed, taken away: service",
        "taken away, its key ends: service",
        "taken away, taken by the other node: service",
        "told to stop, it does not: it is made to",
        "a crash loop is told to its owner",
        crate::system::SURE,
    ]);
    for e in Event::ALL {
        joins.push(format!("those who follow it hear: {}", e.name()));
    }
    for was in SITUATIONS {
        for what in MEETS {
            // Only one that is off is turned on, and the other way round.
            let on = [OFF, STOPPING].contains(&was);
            let never = (what == ON && !on) || (what, was) == (TURNED_OFF, OFF);
            if !never {
                joins.push(format!("{was}, {what}"));
            }
        }
    }
    let mut states = own(&["holder: free", "holder: open", "holder: left"]);
    let links = "down,connecting,catching up,live,parting,refused";
    states.extend(links.split(',').map(|l| format!("link: {l}")));
    let (timed, ran) = (State::Scheduled.name(), State::Running.name());
    let (waits, ended) = (State::Waiting.name(), State::Exited.name());
    let (stops, off) = (State::Stopping.name(), State::Stopped.name());
    let new = "never heard of";
    let all = [new, timed, ran, waits, ended, stops, off];
    states.extend(all.map(|s| format!("service: {s}")));
    let to = [
        (new, vec![timed, ran, waits, ended, stops, off]),
        (timed, vec![ran, waits, off]),
        (ran, vec![timed, waits, ended, stops, off]),
        (waits, vec![timed, ran, off]),
        (ended, vec![timed, ran, off]),
        (stops, vec![timed, ran, off]),
        (off, vec![timed, ran, waits]),
    ];
    let said = |(from, to): (&str, Vec<&str>)| {
        let one = |to| format!("service: {from} --is said to be--> {to}");
        to.into_iter().map(one).collect::<Vec<_>>()
    };
    Declared {
        states,
        transitions: to.into_iter().flat_map(said).collect(),
        guards: own(&[
            NEWS,
            "a node may connect",
            "a removed node's service is free: the server was up",
            "a removed node's word counts: it read its last list",
            "a report counts: service",
            "a service goes to its node",
            "a service is given up: its last list was read",
            "a service is given up: that list is without it",
        ]),
        faults: own(&[
            "a new connection over a live one",
            "crossed: service",
            "heard on an old connection",
            "late: service",
            "lost: service",
            "repeated: service",
        ]),
        joins,
    }
}
