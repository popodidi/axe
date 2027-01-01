//! Services only, on real nodes: [`crate::service`] as it is seen from
//! outside, in place of the nodes that [`crate::services`] plays itself.
//!
//! What a node was told, what its processes do and what it says drive a
//! [`Care`] of each of its services, and that says whether the node may do
//! what it was seen to do, and what it still has to. Where nobody outside
//! can tell what the node knows (its loop waits for an answer, it was long
//! unheard, a drain is on its way to it), its own next word counts once, and
//! the rules go on from there.
//!
//! It leaves out: why a service could not start; the exact second, where the
//! node's loop may look a moment later.
use crate::coverage::Declared;
use crate::node::{Do, Serves, Whole, LOOK, PAUSE, STOP_AFTER};
use crate::service::{Alert, Care, Doing, Event, How, Pace, Restart, State};
use crate::services::{KINDS, RUNS, TIMED, WAITS};
use crate::system::{Process, Report, Step, System, NODES, SELF_FENCE, SERVICES};
use crate::{Node, Secs};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::RangeInclusive;

/// How the real nodes go about their services when there is nothing else
/// (their config).
pub const PACE: Pace = Pace {
    grace: STOP_AFTER,
    pause: 1,
    longest: PAUSE,
    stable: 20,
    quick: 2,
    patience: 30,
};
/// A node knows by then whether it drains, if nothing it is told is held back.
const KNOWN: Secs = 13;

/// A pending service notice waits at most this long for an answer.
const NOTICE_WAIT: Secs = 12;

/// What only some services come to, and the rules that say so.
pub(crate) const ENDED_ANEW: &str = "its node starts anew: it had ended for good";
pub(crate) const ENDED_DRAIN: &str = "its node drains no more: it had ended for good";
pub(crate) const MISSED: &str = "its process starts: for a run that was missed";
pub(crate) const NONE_MISSED: &str = "its node starts anew between two runs: it missed none";
pub(crate) const OLD_RUN: &str = "its run by the clock ends, and it was changed meanwhile";
pub(crate) const SKIPPED: &str = "its time came while it ran, and its run ended before the next";
pub(crate) const HELD: &str = "its time came while its node drains: no run yet";
pub(crate) const OFF_BETWEEN: &str = "it is turned off between two runs";
pub(crate) const GOES_ON: &str = "a crash loop goes on, and its owner knows";
pub(crate) const TAKEN: &str =
    "its node drains and stops all but its run by the clock: that is turned off, and ends";
pub(crate) const MADE_LATE: &str = "its process ends: made to, its time was over";
pub(crate) const TOLD_LATE: &str = "its process ends: told to, its time was over";
pub(crate) const TIMED_BADLY: &str = "its process ends: badly, it runs by the clock";
pub(crate) const TIMED_WELL: &str = "its process ends: well, it runs by the clock";
pub(crate) const UNTIL_WELL: &str = "ended well, it stays so: it is to be up until it ends well";
pub(crate) const UNTIL_BADLY: &str =
    "its process starts: waiting to restart, it is to be up until it ends well";
pub(crate) const LONGEST: &str = "its process starts: after the longest pause, for the fifth time";
pub(crate) const CALMED: &str = "it fails once after it ran for long: no crash loop";
pub(crate) const TOO_SHORT: &str = "it fails again after it ran almost long enough: a crash loop";
pub(crate) const LEFT_OUT: &str = "its node starts anew after a time of its clock: no run for it";
pub(crate) const FRESH: &str = "its node gets to know it after a time of its clock: no run for it";
pub(crate) const ITS_OWN: &str =
    "its process starts: its node has it to itself, and was long unheard";
/// It ran for this long: not long enough, and nobody can take it for a quick
/// failure at half the time.
pub(crate) const ALMOST: RangeInclusive<Secs> = 12..=(PACE.stable - LOOK - 1);
pub(crate) const ONCE_BADLY: &str = "ended badly, it stays so: it is to run once";

/// What becomes of it when it ends, in the words of its owner.
fn asked(c: &Care) -> &'static str {
    match (c.spec.plan, c.spec.restart) {
        (Some(_), _) => "it runs by the clock",
        (_, Restart::Always) => "it is to be always up",
        (_, Restart::OnFailure) => "it is to be up until it ends well",
        (_, Restart::Never) => "it is to run once",
    }
}

/// What is noted of a node's services beside their [`Care`].
#[derive(Debug, Clone)]
pub(crate) struct Keeps {
    /// What its last list said that had been heard of each.
    pub was: BTreeMap<usize, Doing>,
    /// The processes the test told to end, and whether well.
    pub ends: BTreeMap<usize, bool>,
    /// When the last of each did.
    ended: BTreeMap<usize, Secs>,
    /// The alerts it has to send, and those it sent of a crash loop that
    /// still goes on.
    says: Vec<(usize, Alert)>,
    said: BTreeMap<(usize, bool), Secs>,
    /// The last crash loop it told of at all: it does not have to again.
    told: BTreeMap<(usize, bool), Secs>,
    /// The last crash loop of each that went on for so long that its owner is
    /// to hear of it. They may hear only when it is over: what it tells waits
    /// for the answer to what it told before.
    ripe: BTreeMap<usize, Secs>,
    /// Since when these fail again and again, as it last said.
    loops: BTreeMap<usize, Secs>,
    /// Nobody can tell what it does for these, until it says so.
    /// Since when, in seconds in which its loop was free.
    unclear: BTreeMap<usize, Secs>,
    /// How often these failed in a row is not known.
    vague: BTreeMap<usize, u32>,
    /// These may have a run to make up for, which their node does not say.
    /// Until then, in seconds in which its loop was free and not drained.
    behind: BTreeMap<usize, Secs>,
    /// These failed, and then ran for so long that it does not count.
    calmed: BTreeSet<usize>,
    /// These ended for good, or wait for their time: what is counted when they
    /// still do at a time at which they would have started again.
    over: BTreeMap<usize, (Secs, String)>,
    /// When these were gone, and their node may still know them.
    dropped: BTreeMap<usize, Secs>,
    /// A time of these came while they ran.
    skipped: BTreeSet<usize>,
    /// Whether it drains, and stops its services for that: all it may take
    /// for true now, and for how long it could have heard the last of it.
    drains: BTreeSet<(bool, bool)>,
    last: (bool, bool),
    heard: Secs,
    /// What was wrong with what it still says.
    pub wrong: Option<String>,
}

impl Default for Keeps {
    fn default() -> Keeps {
        Keeps {
            was: BTreeMap::new(),
            ends: BTreeMap::new(),
            ended: BTreeMap::new(),
            says: vec![],
            said: BTreeMap::new(),
            told: BTreeMap::new(),
            ripe: BTreeMap::new(),
            loops: BTreeMap::new(),
            unclear: BTreeMap::new(),
            vague: BTreeMap::new(),
            behind: BTreeMap::new(),
            calmed: BTreeSet::new(),
            over: BTreeMap::new(),
            dropped: BTreeMap::new(),
            skipped: BTreeSet::new(),
            drains: BTreeSet::from([(false, false)]),
            last: (false, false),
            heard: 0,
            wrong: None,
        }
    }
}

impl Keeps {
    pub(crate) fn has_skipped(&self, s: usize) -> bool {
        self.skipped.contains(&s)
    }

    pub(crate) fn is_calmed(&self, s: usize) -> bool {
        self.calmed.contains(&s)
    }

    pub(crate) fn just_ended(&self, s: usize, now: Secs) -> bool {
        self.ended.get(&s).is_some_and(|at| at + 1 >= now)
    }

    pub(crate) fn is_unclear(&self, s: usize) -> bool {
        self.unclear.contains_key(&s)
    }

    fn may_halt(&self) -> bool {
        self.drains.iter().any(|d| d.1)
    }

    /// Whether it stops its services for a drain is known.
    fn is_sure(&self) -> bool {
        self.may_halt() != self.may_run()
    }

    fn may_run(&self) -> bool {
        self.drains.iter().any(|d| !d.1)
    }
}

type Res<T = ()> = Result<T, String>;

macro_rules! need {
    ($cond:expr, $($why:tt)+) => {
        if !$cond {
            return Err(format!($($why)+));
        }
    };
}

impl Doing {
    /// The same, but for a moment; `vague`: nor is it known how often it
    /// failed in a row.
    pub fn like(&self, o: &Doing, vague: bool) -> bool {
        let near = |a: Option<Secs>, b: Option<Secs>| match (a, b) {
            (Some(a), Some(b)) => a.abs_diff(b) <= LOOK + PAUSE,
            (a, b) => a == b,
        };
        let same = |d: &Doing| (d.state, d.process, d.exit, d.refused);
        // Of one that is to stop, what was does not matter.
        let off = matches!(self.state, State::Stopping | State::Stopped);
        let counts = |d: &Doing| (d.restarts, d.failures);
        same(self) == same(o)
            && counts(self) == counts(o)
            && near(self.started, o.started)
            && near(self.finished, o.finished)
            && near(self.next, o.next)
            && (vague || off || (near(self.looping, o.looping) && near(self.again, o.again)))
    }
}

impl Whole {
    /// One with services only.
    pub fn of_services() -> Whole {
        let mut w = Whole::new();
        w.sys = System::of_services();
        w.sys.real = true;
        w
    }

    fn care(&mut self, n: Node, s: usize) -> Option<&mut Care> {
        self.sys.nodes[n].care.get_mut(&s).map(|c| &mut c.0)
    }

    /// Nobody can tell any more what `n` does for `s`.
    pub(crate) fn unclear(&mut self, n: Node, s: usize) {
        let calms = self.sys.nodes[n].care.get(&s).map_or(0, |c| c.0.calms());
        let free = self.at[n].free;
        let keeps = &mut self.at[n].keeps;
        keeps.unclear.insert(s, free);
        keeps.vague.insert(s, calms);
        keeps.says.retain(|a| a.0 != s);
    }

    /// `n` hears something that may make it stop services: of one whose
    /// process just ended by itself, nobody knows which it saw first.
    pub(crate) fn hears(&mut self, n: Node) {
        let now = self.sys.now;
        let keeps = &self.at[n].keeps;
        let all = keeps.ended.keys().copied();
        let just: Vec<usize> = all.filter(|s| keeps.just_ended(*s, now)).collect();
        just.into_iter().for_each(|s| self.unclear(n, s));
    }

    /// Whether `n` keeps `s` to itself however long it is unheard: its last
    /// list named it, to run without a number.
    fn is_own(&self, n: Node, s: usize) -> bool {
        let numbered = self.sys.nodes[n]
            .care
            .get(&s)
            .is_some_and(|c| c.1.is_some());
        let told = self.at[n].wants(s);
        !numbered && told.is_some_and(|t| t.number.is_none())
    }

    /// Nor for any of its services; `lost`: but those it has to itself.
    pub(crate) fn all_unclear(&mut self, n: Node, lost: bool) {
        let care = self.sys.nodes[n].care.keys();
        let of = care.filter(|s| !lost || !self.is_own(n, **s));
        let of: Vec<usize> = of.copied().collect();
        of.into_iter().for_each(|s| self.unclear(n, s));
    }

    /// `n` was unheard for too long: it knows nothing any more of what it
    /// does not have to itself (`of`: of that one).
    pub(crate) fn forgets_lost(&mut self, n: Node, of: Option<usize>) -> bool {
        let all = self.sys.nodes[n].care.keys().copied();
        let lost = all.filter(|s| of.is_none_or(|of| of == *s) && !self.is_own(n, *s));
        let lost: Vec<usize> = lost.collect();
        let care = &mut self.sys.nodes[n].care;
        let before = care.len();
        care.retain(|s, _| !lost.contains(s));
        let keeps = &mut self.at[n].keeps;
        keeps.says.retain(|a| care.contains_key(&a.0));
        keeps.said.retain(|a, _| care.contains_key(&a.0));
        care.len() < before
    }

    /// The loop of `n` waits for an answer: what ends now, it sees later.
    pub(crate) fn slows(&mut self, n: Node) {
        let care = self.sys.nodes[n].care.iter();
        let turns = care.filter(|(_, c)| c.0.turns(&PACE, self.sys.now));
        let turns: Vec<usize> = turns.map(|(s, _)| *s).collect();
        turns.into_iter().for_each(|s| self.unclear(n, s));
    }

    /// The test may end service `s` of `n`: its node does not, just then.
    pub(crate) fn may_end(&self, n: Node, s: usize) -> bool {
        let care = self.sys.nodes[n].care.get(&s);
        care.is_none_or(|c| !c.0.is_late(self.sys.now + LOOK))
    }

    /// What [`Whole::steps`] has, and what else can be done to services:
    /// more to those that do something, and to their nodes.
    pub(crate) fn service_steps(&self, out: &mut Vec<(u64, Do)>) {
        let sys = &self.sys;
        let waits = |s: usize| sys.services[s].there && sys.situation(s) == WAITS;
        let does = |n: Node| {
            let care = sys.nodes[n].care.values();
            let mut does = care.filter(|c| !matches!(c.0.doing.state, State::Stopped));
            1 + 2 * u64::from(does.next().is_some())
        };
        let is = |s: usize, what: &str| sys.situation(s) == what;
        let runs = |s: usize| 1 + 4 * u64::from(is(s, RUNS) || is(s, TIMED));
        let none = (0..NODES).all(|n| self.at[n].services.is_empty());
        // One that runs by the clock is to come to its end.
        let lasts = |s: usize| if is(s, TIMED) { 10 } else { 1 };
        let state = |n: Node, what: State| {
            let care = sys.nodes[n].care.values();
            let mut is = care.filter(|c| c.0.doing.state == what && c.0.on);
            u64::from(is.next().is_some())
        };
        // One that ended for good, or waits for its time: what its node does
        // for it when it starts anew, or drains no more.
        let rests = |n: Node| 1 + 4 * state(n, State::Exited) + 2 * state(n, State::Scheduled);
        // A crash loop is left alone until its owner knows, and after.
        let loops = |s: usize| {
            let care = sys.nodes.iter().filter_map(|p| p.care.get(&s));
            let mut all = care.filter_map(|c| c.0.doing.looping);
            all.any(|at| sys.now < at + PACE.patience + 15)
        };
        let any = (0..SERVICES).any(loops);
        let scheduled = |s: usize| is(s, State::Scheduled.name());
        // In parts of four.
        for (w, d) in out.iter_mut() {
            *w = match *d {
                Do::Fail(_, s) => 60 / lasts(s) * (1 + u64::from(loops(s))),
                Do::Break(n) | Do::HalfBreak(n) => 3 * does(n),
                Do::Kill(n) => 2 * does(n) * rests(n),
                Do::Leave(n) | Do::Halt(n) => does(n) * rests(n),
                Do::Freeze(n, _) => 2 * does(n),
                Do::All(s) => match s {
                    Step::Pass => 80,
                    Step::Later(4 | 15) => 24.max(4 * *w),
                    Step::Turn(s, on) => match (on, waits(s)) {
                        (true, _) => 60,
                        (_, true) => 1,
                        _ if scheduled(s) => 40,
                        _ => 12 * runs(s),
                    },
                    Step::Move(s, _) if waits(s) => 1,
                    Step::Move(s, _) => 6 * runs(s),
                    Step::Silent(n) | Step::Drain(n, true) => 3 * does(n),
                    // What is gone for good leaves little to see.
                    Step::Remove(n, _) if sys.now > 250 => 2 * does(n),
                    Step::Remove(..) => 1,
                    _ => 4 * *w,
                },
                _ => 4 * *w,
            };
            let spoils = match *d {
                Do::Kill(_) | Do::Leave(_) | Do::Halt(_) => any,
                Do::All(Step::Turn(s, _) | Step::Move(s, _) | Step::Delete(s)) => loops(s),
                _ => false,
            };
            if spoils {
                *w = w.div_ceil(4);
            }
            if none && Whole::helps(d) {
                *w *= 3;
            }
        }
        for n in 0..NODES {
            let over = 1 + 3 * state(n, State::Exited);
            out.push((3 * does(n) * over, Do::All(Step::Halt(n))));
            for (s, svc) in sys.services.iter().enumerate() {
                // Only then is there more than one thing to do.
                let once = svc.spec.restart != Restart::Always;
                let well = if once { 50 } else { 15 };
                out.push((well / lasts(s), Do::EndsWell(n, s)));
                let often = match (svc.there, waits(s)) {
                    (false, _) => 16,
                    (_, true) => 0,
                    _ if loops(s) => 1,
                    _ => 2 * runs(s),
                };
                let all = (0..KINDS.len()).map(|k| (k, Do::All(Step::Declare(s, k, n))));
                // Those that can end for good.
                let more = |k: usize| 1 + u64::from([1, 2].contains(&k));
                out.extend(all.map(|(k, d)| (often * more(k), d)));
            }
        }
        for s in (0..SERVICES).filter(|s| !sys.services[*s].there) {
            let none = [Step::Delete(s), Step::Turn(s, false), Step::Turn(s, true)];
            out.extend(none.map(|s| (1, Do::All(s))));
        }
        for s in (0..SERVICES).filter(|s| !waits(*s) && sys.services[*s].there) {
            out.extend([(6, Do::All(Step::Same(s))), (6, Do::All(Step::Delete(s)))]);
        }
    }

    /// The program of `n` is another one, or none.
    pub(crate) fn forgets(&mut self, n: Node) {
        self.at[n].keeps = Keeps::default();
        let p = &mut self.sys.nodes[n];
        let now = (p.draining, p.draining && p.halts);
        p.care.clear();
        p.listed.clear();
        p.halted = false;
        // It is told when it connects.
        let keeps = &mut self.at[n].keeps;
        keeps.drains.insert(now);
        keeps.last = now;
    }

    /// The services that run are the central model's too.
    pub(crate) fn mirror(&mut self, n: Node) {
        if !self.sys.only_services {
            return;
        }
        let of = |(s, p): (&usize, &Serves)| {
            let p = Process {
                process: p.pid,
                number: p.number,
                stopping: p.stopping,
            };
            (*s, p)
        };
        self.sys.nodes[n].services = self.at[n].services.iter().map(of).collect();
    }

    /// After anything was done for `s`: its alerts are the node's to send.
    fn noted(&mut self, n: Node, s: usize) {
        let Some(c) = self.sys.nodes[n].care.get_mut(&s).map(|c| &mut c.0) else {
            return;
        };
        let keeps = &mut self.at[n].keeps;
        if c.fails == 0 && c.doing.looping.is_none() {
            keeps.said.retain(|of, _| of.0 != s);
            keeps.says.retain(|a| a.0 != s);
        }
        let known = !keeps.unclear.contains_key(&s);
        if known && keeps.vague.get(&s).is_some_and(|was| c.calms() > *was) {
            keeps.vague.remove(&s);
        }
        for a in std::mem::take(&mut c.says) {
            // What the node says of a crash loop is enough to know when its
            // owner is to hear of it.
            let said = a.owner && known && keeps.loops.get(&s) == Some(&a.since);
            let clear = said || !keeps.vague.contains_key(&s);
            if keeps.told.get(&(s, a.owner)) == Some(&a.since) {
                keeps.said.insert((s, a.owner), a.since);
            } else if clear && !keeps.said.contains_key(&(s, a.owner)) {
                keeps.says.push((s, a));
            }
        }
        match (c.doing.state, c.due) {
            (State::Waiting, Some(at)) => {
                let longer = match keeps.vague.contains_key(&s) {
                    true => PACE.longest,
                    false => 0,
                };
                self.at[n].rests.insert(s, at + longer);
            }
            _ => drop(self.at[n].rests.remove(&s)),
        }
    }

    /// `s` was given its next time by the clock: if that is almost now, the
    /// node may have read it a moment later, and found the one after.
    fn just_planned(&mut self, n: Node, s: usize) {
        let now = self.sys.now;
        let c = self.care(n, s).expect("just planned");
        let soon = |at: Secs| at > now && at <= now + LOOK;
        if c.spec.plan.is_some() && c.doing.next.is_some_and(soon) {
            self.unclear(n, s);
        }
    }

    /// The loop of `n` read its last list.
    pub(crate) fn lists(&mut self, n: Node) {
        if !self.sys.only_services {
            return;
        }
        let now = self.sys.now;
        let list = self.at[n].declared.clone();
        let was = self.at[n].keeps.was.clone();
        let keeps = &self.at[n].keeps;
        let either = keeps.may_halt() && keeps.may_run();
        let p = &mut self.sys.nodes[n];
        let before: BTreeMap<usize, Care> = p.care.iter().map(|(s, c)| (*s, c.0.clone())).collect();
        // Gone just now, and not to run here: its node may have forgotten it or not.
        let here = |s: &usize| p.listed.iter().any(|t| t.service == *s);
        let gone = before.iter().filter(|(s, c)| !c.alive() && !here(s));
        let gone: Vec<usize> = gone.map(|(s, _)| *s).collect();
        System::follows(p, list, Some(&was), now);
        let after = p.care.iter().map(|(s, c)| (*s, c.0.clone()));
        let after: BTreeMap<usize, Care> = after.collect();
        let changed = before != after;
        let mut joins = vec![];
        let by = self.at[n].free + LOOK + 1;
        for (s, c) in &after {
            let last = was.get(s).and_then(|d| d.started);
            let ran = last.is_some();
            let between = |c: &Care| c.doing.state == State::Scheduled && c.on;
            match before.get(s) {
                None if c.doing.state == State::Exited => joins.push(ENDED_ANEW),
                None if between(c) && ran && c.due == c.doing.next => joins.push(NONE_MISSED),
                Some(b) if between(b) && !c.on => joins.push(OFF_BETWEEN),
                _ => {}
            }
            // A time came since, or there was one before it was asked for.
            let none = match (c.spec.plan, last) {
                (Some(p), Some(last))
                    if !p.catch_up && crate::routine::after(p.every, last) <= now =>
                {
                    LEFT_OUT
                }
                (Some(p), None) if p.catch_up && c.due == c.doing.next => FRESH,
                _ => continue,
            };
            if !before.contains_key(s) && between(c) {
                self.at[n].keeps.over.insert(*s, (by, none.to_string()));
            }
        }
        joins.into_iter().for_each(|j| self.sys.cov.join(j));
        let again = after.keys().filter(|s| !before.contains_key(s));
        for s in again.copied().collect::<Vec<_>>() {
            let gone = self.at[n].keeps.dropped.remove(&s);
            if gone.is_some_and(|at| now <= at + LOOK) {
                self.unclear(n, s);
            }
        }
        for s in gone.into_iter().filter(|s| after.contains_key(s)) {
            self.unclear(n, s);
        }
        let lost = before.keys().filter(|s| !after.contains_key(s));
        self.at[n].keeps.dropped.extend(lost.map(|s| (*s, now)));
        for (s, c) in &after {
            let was = before.get(s);
            if c.due != was.and_then(|c| c.due) {
                self.just_planned(n, *s);
            }
            // It may have run already, and been told to stop, unseen.
            if was.is_some_and(|b| b.is_due(now) && !b.alive() && b != c) {
                self.unclear(n, *s);
            }
        }
        let all: Vec<usize> = after.into_keys().collect();
        if changed && either {
            self.all_unclear(n, false);
        }
        all.into_iter().for_each(|s| self.noted(n, s));
    }

    /// `n` stops its services for a drain, or runs them again.
    fn halts(&mut self, n: Node, on: bool) {
        let now = self.sys.now;
        let p = &mut self.sys.nodes[n];
        if p.halted == on {
            return;
        }
        p.halted = on;
        // What it heard before that is over.
        let keeps = &mut self.at[n].keeps;
        if keeps.last.1 == on {
            keeps.drains.retain(|d| d.1 == on);
        }
        match on {
            true => p.care.values_mut().for_each(|c| c.0.halted(now)),
            false => System::follows(p, self.at[n].declared.clone(), None, now),
        }
        // That may be some time ago. What ended for good stays so.
        let keeps = &self.at[n].keeps;
        let care = self.sys.nodes[n].care.iter();
        let (over, others): (Vec<_>, Vec<_>) = care
            .map(|(s, c)| (*s, &c.0))
            .partition(|(s, c)| c.doing.state == State::Exited && !keeps.unclear.contains_key(s));
        let over = over.len();
        let others: Vec<usize> = others.into_iter().map(|(s, _)| s).collect();
        others.into_iter().for_each(|s| self.unclear(n, s));
        if !on {
            (0..over).for_each(|_| self.sys.cov.join(ENDED_DRAIN));
        }
        let all: Vec<usize> = self.sys.nodes[n].care.keys().copied().collect();
        all.into_iter().for_each(|s| self.noted(n, s));
    }

    /// Time goes by for `n`, if its loop is free.
    fn passes(&mut self, n: Node) {
        let now = self.sys.now;
        let at = &self.at[n];
        let draining = at.keeps.drains.iter().any(|d| d.0);
        let sure = at.keeps.drains.iter().all(|d| d.0 == draining);
        let free = at.free;
        let behind = &mut self.at[n].keeps.behind;
        match draining {
            true => behind.values_mut().for_each(|until| *until = free + LOOK),
            false => behind.retain(|_, until| *until + LOOK > free),
        }
        let ripe = self.sys.nodes[n].care.iter().filter_map(|(s, (c, _))| {
            let since = c.doing.looping?;
            (now >= since + PACE.patience).then_some((*s, since))
        });
        self.at[n].keeps.ripe.extend(ripe);
        let mut skipped = vec![];
        for (s, (c, _)) in &mut self.sys.nodes[n].care {
            let failed = c.fails > 0;
            c.passes(&PACE, now);
            if failed && c.fails == 0 {
                self.at[n].keeps.calmed.insert(*s);
            }
            let skips = c.spec.plan.is_some() && c.alive() && c.is_due(now);
            if skips && !draining {
                c.plans(now);
                skipped.push(*s);
            } else if skips && !sure {
                let free = self.at[n].free;
                self.at[n].keeps.unclear.insert(*s, free);
            }
        }
        // One its list does not name is forgotten once it is gone.
        let p = &mut self.sys.nodes[n];
        let listed = &p.listed;
        let here = |s: &usize| listed.iter().any(|t| t.service == *s);
        let keeps = &mut self.at[n].keeps;
        p.care.retain(|s, c| {
            let stays = here(s) || c.0.alive();
            if !stays {
                keeps.dropped.insert(*s, now);
            }
            stays
        });
        for s in skipped {
            self.sys.cov.join("its time came while it ran: no run");
            self.at[n].keeps.skipped.insert(s);
        }
        for (s, (by, what)) in std::mem::take(&mut self.at[n].keeps.over) {
            let care = self.sys.nodes[n].care.get(&s);
            let rests = [State::Exited, State::Scheduled];
            let is = care.is_some_and(|c| rests.contains(&c.0.doing.state));
            match is && !self.at[n].keeps.unclear.contains_key(&s) {
                true if self.at[n].free >= by => self.sys.cov.join(what),
                true => drop(self.at[n].keeps.over.insert(s, (by, what))),
                false => {}
            }
        }
        let held = |c: &Care| c.spec.plan.is_some() && !c.alive() && c.is_due(now);
        let care = self.sys.nodes[n].care.values();
        if draining && sure && care.into_iter().any(|c| held(&c.0)) {
            self.sys.cov.join(HELD);
        }
        let keeps = &self.at[n].keeps;
        let owner = keeps.said.iter().filter(|(of, _)| of.1);
        let owner: Vec<usize> = owner.map(|(of, _)| of.0).collect();
        for s in owner {
            let care = self.sys.nodes[n].care.get(&s);
            let since = care.and_then(|c| c.0.doing.looping);
            if since.is_some_and(|at| now > at + PACE.patience + 2 * LOOK) {
                self.sys.cov.join(GOES_ON);
            }
        }
        let all: Vec<usize> = self.sys.nodes[n].care.keys().copied().collect();
        all.into_iter().for_each(|s| self.noted(n, s));
    }

    /// Whether a node is to drain may have changed: it is on its way there.
    pub(crate) fn drains_told(&mut self) {
        let mut new = vec![];
        for (n, (p, at)) in self.sys.nodes.iter().zip(&mut self.at).enumerate() {
            let drains = (p.draining, p.draining && p.halts);
            let keeps = &mut at.keeps;
            if keeps.last != drains {
                (keeps.last, keeps.heard) = (drains, 0);
                keeps.drains.insert(drains);
                new.push(n);
            }
        }
        new.into_iter().for_each(|n| self.hears(n));
    }

    /// One second passed.
    pub(crate) fn second_of_services(&mut self) {
        if !self.sys.only_services {
            return;
        }
        self.drains_told();
        for n in 0..NODES {
            let p = &self.sys.nodes[n];
            let open = p.link.open() && !p.link.silent && p.link.down.is_empty();
            let here = open && self.at[n].linked == Some(p.conn);
            let (goes, busy) = (self.at[n].goes(), self.at[n].busy);
            let silence = self.sys.now - self.at[n].heard;
            let keeps = &mut self.at[n].keeps;
            let drains = keeps.last;
            keeps.heard += Secs::from(here && goes);
            if keeps.heard >= KNOWN {
                keeps.drains = BTreeSet::from([drains]);
            }
            if !self.at[n].on() || self.at[n].leaves() {
                continue;
            }
            if self.at[n].keeps.is_sure() {
                self.halts(n, drains.1);
            }
            if silence >= SELF_FENCE {
                self.all_unclear(n, true);
            }
            if silence > SELF_FENCE && goes && !busy {
                self.forgets_lost(n, None);
            }
            self.says_still(n);
            if goes && !busy {
                self.passes(n);
            }
        }
    }

    /// What `n` does shows that its loop read its last list, though the
    /// connection that brought it may be gone.
    fn has_read(&mut self, n: Node) {
        match self.at[n].unsure {
            true => self.lists(n),
            false => self.numbers(n),
        }
    }

    /// Process `pid` of service `s` is there, and reads as `version`.
    pub fn service_up(&mut self, n: Node, s: usize, pid: u64, version: u32) -> Res {
        if !self.sys.only_services || self.at[n].leaves() || self.sys.nodes[n].removed {
            return Ok(());
        }
        let now = self.sys.now;
        let fits = |w: &mut Whole| {
            let c = w.care(n, s);
            c.is_some_and(|c| c.is_due(now) && !c.alive() && c.spec.version == version)
        };
        if !fits(self) && self.at[n].unread {
            self.has_read(n);
        }
        if !fits(self) && self.sys.nodes[n].halted && self.at[n].keeps.may_run() {
            self.halts(n, false);
        }
        let free = self.at[n].free;
        let behind = self.at[n].keeps.behind.remove(&s);
        let behind = behind.is_some_and(|until| until > free);
        self.at[n].keeps.skipped.remove(&s);
        let unclear = self.at[n].keeps.unclear.contains_key(&s);
        let known = !behind && !unclear;
        let drains = self.at[n].keeps.drains.iter().all(|d| d.0);
        let Some(c) = self.care(n, s) else {
            return Err(format!(
                "service {s} starts on node {n}, which was not told of it"
            ));
        };
        if known {
            need!(
                c.on,
                "service {s} starts on node {n}, which was told to leave it off"
            );
            need!(
                c.is_due(now),
                "service {s} starts on node {n} at {now}; it is {} and was to start at {:?}",
                c.doing.state.name(),
                c.due
            );
            need!(
                c.spec.version == version,
                "service {s} starts on node {n} as version {version}, not {:?}",
                c.spec
            );
        }
        let timed = c.spec.plan.is_some() && !unclear;
        need!(
            !(timed && drains),
            "service {s} starts by the clock on node {n}, which drains"
        );
        let was = c.doing.state;
        let asked = asked(c);
        let fifth = was == State::Waiting && c.fails >= 5;
        let missed = c.spec.plan.is_some() && c.due != c.doing.next;
        c.runs_as(version);
        c.starts(pid, now);
        let at = &self.at[n];
        let clear = known && !at.keeps.vague.contains_key(&s);
        let own = was == State::Waiting && now - at.heard >= SELF_FENCE && self.is_own(n, s);
        if clear && fifth {
            self.sys.cov.join(LONGEST);
        }
        if own {
            self.sys.cov.join(ITS_OWN);
        }
        if known {
            match missed {
                true => self.sys.cov.join(MISSED),
                false => {
                    let what = match was {
                        State::Waiting => format!("{}, {asked}", was.name()),
                        _ => was.name().to_string(),
                    };
                    self.sys.cov.join(format!("its process starts: {what}"));
                }
            }
        }
        self.noted(n, s);
        Ok(())
    }

    /// The process of service `s` on `n` is gone: whether that is what was
    /// to happen.
    pub(crate) fn service_gone(&mut self, n: Node, s: usize, stubborn: bool) -> Res<bool> {
        let ended = self.at[n].keeps.ends.remove(&s);
        if !self.sys.only_services {
            return Ok(false);
        }
        if self.at[n].leaves() {
            let timed = self.care(n, s).is_some_and(|c| c.spec.plan.is_some());
            return Ok(ended.is_some() || timed);
        }
        let now = self.sys.now;
        // Long unheard, it forgets what it has a number for.
        let silent = self.at[n].forgot || now - self.at[n].heard >= SELF_FENCE;
        if ended.is_none() && silent && self.forgets_lost(n, Some(s)) {
            return Ok(false);
        }
        let drains = &self.at[n].keeps.drains;
        let (holds, sure) = (drains.iter().any(|d| d.0), drains.len() == 1);
        if let Some(c) = self.care(n, s) {
            c.passes(&PACE, now);
            // The look that ended it for its time was the one that saw the
            // next time come, if it stood still since.
            if ended.is_none() && c.is_over() && c.is_due(now) {
                match holds {
                    false => c.plans(now),
                    true if sure => {}
                    true => self.unclear(n, s),
                }
            }
        }
        let told = |w: &mut Whole| w.care(n, s).is_none_or(|c| c.stops.is_some());
        if ended.is_none() && !told(self) && self.at[n].unread {
            self.has_read(n);
        }
        // Nobody saw when it heard of the drain.
        let unseen = ended.is_none() && !told(self) && self.at[n].keeps.may_halt();
        if unseen {
            self.halts(n, true);
        }
        let known = !unseen && !self.at[n].keeps.unclear.contains_key(&s);
        let Some(c) = self.care(n, s) else {
            return Ok(ended.is_some());
        };
        let how = match (ended, c.stops) {
            (Some(true), _) => How::Well,
            (Some(false), _) => How::Badly,
            (None, Some(at)) if stubborn => {
                // It was told a moment before anybody knew.
                need!(
                    now + 1 - at >= PACE.grace || !known,
                    "node {n} killed service {s} {} s after it told it to stop",
                    now - at
                );
                How::Killed
            }
            (None, Some(_)) => How::Told,
            // Its number is another one, or void.
            (None, None) => {
                self.unclear(n, s);
                return Ok(false);
            }
        };
        let ran = c.age(now);
        let late = if c.is_over() {
            ", its time was over"
        } else {
            ""
        };
        let (timed, anew) = (c.spec.plan.is_some(), c.then.is_some());
        let taken = timed && !c.on && ended.is_none();
        let what = match how {
            How::Well | How::Badly if timed => format!("{}, {}", how.name(), asked(c)),
            _ => format!("{}{late}", how.name()),
        };
        let asked = asked(c);
        c.gone(how, &PACE, now);
        let fails = c.fails;
        let short = fails == 2 && ran.is_some_and(|ran| ALMOST.contains(&ran));
        let over = c.doing.state == State::Exited;
        if anew {
            self.just_planned(n, s);
        }
        let skipped = self.at[n].keeps.skipped.remove(&s);
        // The run that calmed it ends first, and then a quick one.
        let calmed = fails > 0 && self.at[n].keeps.calmed.remove(&s);
        let clear = known && !self.at[n].keeps.vague.contains_key(&s);
        if clear && how == How::Badly {
            if calmed && fails == 1 {
                self.sys.cov.join(CALMED);
            }
            if short {
                self.sys.cov.join(TOO_SHORT);
            }
        }
        if known {
            self.sys.cov.join(format!("its process ends: {what}"));
            if timed && anew && ended.is_some() {
                self.sys.cov.join(OLD_RUN);
            }
            if timed && skipped {
                self.sys.cov.join(SKIPPED);
            }
            if taken && self.sys.nodes[n].halted {
                self.sys.cov.join(TAKEN);
            }
        }
        // Its loop may see that only after it read its next list, or heard
        // that it is to drain.
        // And its loop looks a moment later: then it ran for longer.
        let edge = |ran: Secs| ran < PACE.stable && ran + LOOK > PACE.stable;
        let waits = self.at[n].busy || !self.at[n].goes();
        if waits || !self.at[n].keeps.is_sure() || ran.is_some_and(edge) {
            self.unclear(n, s);
        }
        if ended.is_some() {
            self.at[n].keeps.ended.insert(s, now);
        }
        if over {
            let what = format!("ended {}, it stays so: {asked}", how.name());
            let by = self.at[n].free + PAUSE + LOOK;
            self.at[n].keeps.over.insert(s, (by, what));
        }
        self.noted(n, s);
        Ok(true)
    }

    /// `n` says `r` of its services.
    pub(crate) fn service_said(&mut self, n: Node, r: &Report) -> Res {
        if !self.sys.only_services || self.at[n].leaves() || self.sys.nodes[n].removed {
            return Ok(());
        }
        let now = self.sys.now;
        let at = &self.at[n];
        let read = !at.unread && !at.unsure && r.seq == at.seq && r.seq > 0;
        let clear = read && at.keeps.is_sure();
        for (s, d) in &r.doing {
            if d.looping.is_none() {
                // The one it told of is over.
                self.at[n].keeps.said.retain(|of, _| of.0 != *s);
            }
            match d.looping.filter(|_| clear) {
                Some(at) => drop(self.at[n].keeps.loops.insert(*s, at)),
                None => drop(self.at[n].keeps.loops.remove(s)),
            }
            let unclear = self.at[n].keeps.unclear.contains_key(s);
            let may_halt = self.at[n].keeps.may_halt();
            let on = self.at[n].wants(*s).is_some();
            let halted = self.sys.nodes[n].halted;
            if unclear {
                // It may have said that a moment before its process ended.
                let runs = self.at[n].services.get(s).map(|p| p.pid);
                let Some(c) = self.care(n, *s).filter(|_| clear && d.process == runs) else {
                    continue;
                };
                // While its node stops its services, one that ended for good
                // or waits for its time stays so, whatever it is to be next.
                let rests = [State::Exited, State::Scheduled].contains(&d.state);
                // A node that stops its services for a drain runs it no more.
                let halts = halted && d.state == State::Stopping && c.spec.plan.is_none();
                let is = c.is_said(d, on && !halts, now);
                let fits = is || (halted && rests);
                need!(
                    fits,
                    "node {n} says that service {s} is {d:?}, and it reads {:?}",
                    c.spec
                );
                // Nor can anybody tell then which one it has.
                if halted && (d.state == State::Exited || !is) {
                    continue;
                }
                let timed = d.state == State::Scheduled;
                let makes_up = timed && c.spec.plan.is_some_and(|p| p.catch_up);
                let until = self.at[n].free + LOOK;
                let keeps = &mut self.at[n].keeps;
                keeps.unclear.remove(s);
                if makes_up {
                    keeps.behind.insert(*s, until);
                }
                self.noted(n, *s);
                continue;
            }
            let vague = self.at[n].keeps.vague.contains_key(s);
            let behind = self.at[n].keeps.behind.contains_key(s);
            let Some(c) = self.care(n, *s) else { continue };
            c.runs_since(d);
            if vague && clear {
                c.loops_since(d.looping);
            }
            // Nobody sees it try to start, but it says how often it did.
            while !c.spec.sound && !c.alive() && c.is_due(now) && c.doing.failures < d.failures {
                let due = c.due.expect("it is due");
                // A drain may have held it back.
                let last = c.doing.failures + 1 == d.failures;
                let at = d.started.filter(|at| last && (due..=now).contains(at));
                let at = at.unwrap_or(due);
                c.fails_to_start(&PACE, at);
            }
            // Nor that it made up for a run that was missed.
            let once = d.refused && d.failures == c.doing.failures + 1;
            let made = d
                .started
                .filter(|_| behind && once && c.doing.next == d.next);
            if let (Some(at), false, Some(_)) = (made, c.spec.sound, c.spec.plan) {
                c.fails_to_start(&PACE, at);
            }
            // A try that fails is never seen: only this says it came too soon.
            need!(
                c.spec.sound || c.alive() || vague || d.failures <= c.doing.failures,
                "node {n} tried {} times to start service {s}, and {} times it was to: it is due at {:?}",
                d.failures,
                c.doing.failures,
                c.due
            );
            let waits = c.doing.state == State::Waiting && d.state == State::Waiting;
            if waits && c.doing.failures == d.failures {
                if let (Some(said), Some(from)) = (d.again, c.due) {
                    // It may have failed once less in a row than is assumed.
                    let less = if vague { c.pause(&PACE) / 2 } else { 0 };
                    let from = from - less;
                    need!(
                        said >= from,
                        "node {n} says it starts service {s} at {said}, not {from} or later"
                    );
                    if !vague && !c.spec.sound {
                        let until = now + c.pause(&PACE) + 1;
                        need!(
                            said <= until,
                            "node {n} says it starts service {s} at {said}, later than {until}"
                        );
                    }
                    if vague || !c.spec.sound {
                        (c.due, c.doing.again) = (Some(said), Some(said));
                        c.loops_since(d.looping);
                    }
                }
            }
            let off = d.state == State::Stopped && c.on && !c.alive();
            let off = off || (d.state == State::Stopping && c.stops.is_none());
            self.noted(n, *s);
            if off && may_halt {
                self.halts(n, true);
            }
        }
        Ok(())
    }

    /// Request `id` of `n` tells of crash loop `a`.
    pub fn service_alert(&mut self, n: Node, id: u64, a: Alert) -> Res {
        let calls = &mut self.sys.nodes[n].calls;
        let c = calls.iter_mut().find(|c| c.id == id).expect("just made");
        c.alert = Some(a);
        let s = c.work.1;
        if self.at[n].leaves() || self.sys.nodes[n].removed {
            return Ok(());
        }
        // Its loop was free just now: it asks.
        self.passes(n);
        let now = self.sys.now;
        self.at[n].keeps.told.insert((s, a.owner), a.since);
        let keeps = &self.at[n].keeps;
        let who = if a.owner { "its owner" } else { "its bot" };
        if let Some(since) = keeps.said.get(&(s, a.owner)) {
            // It may be another one, but none that began after the last it
            // spoke of.
            let last = keeps.loops.get(&s).is_none_or(|at| a.since <= at + 1);
            need!(
                *since == a.since || (keeps.vague.contains_key(&s) && last),
                "node {n} tells {who} of the crash loop of service {s} since {}, and told of the one since {since}",
                a.since
            );
            return Ok(());
        }
        let due = keeps
            .says
            .iter()
            .any(|(of, b)| (*of, b.owner) == (s, a.owner));
        let ripe = a.owner && keeps.ripe.get(&s) == Some(&a.since);
        // Nobody saw it try, or can tell how often it failed.
        let c = self.sys.nodes[n].care.get(&s);
        let unseen = keeps.vague.contains_key(&s) || c.is_none_or(|c| !c.0.spec.sound);
        need!(
            (due || unseen || ripe) && a.since <= now,
            "node {n} tells {who} of a crash loop of service {s} since {}, which is {c:?}",
            a.since
        );
        self.sys.cov.join(format!("its node tells {who}"));
        let keeps = &mut self.at[n].keeps;
        keeps.says.retain(|(of, b)| (*of, b.owner) != (s, a.owner));
        if c.is_some_and(|c| c.0.fails > 0 || unseen) {
            keeps.said.insert((s, a.owner), a.since);
        }
        Ok(())
    }

    /// What `n` last said still holds of what was unclear, once it had time
    /// to say something else.
    fn says_still(&mut self, n: Node) {
        let at = &self.at[n];
        let past = |since: &Secs| at.free >= since + LOOK;
        let all = at.keeps.unclear.iter().filter(|u| past(u.1));
        let all: BTreeSet<usize> = all.map(|u| *u.0).collect();
        let Some(mut r) = at.report.clone().filter(|_| at.linked.is_some()) else {
            return;
        };
        r.doing.retain(|s, _| all.contains(s));
        if !r.doing.is_empty() {
            self.at[n].keeps.wrong = self.service_said(n, &r).err();
        }
    }

    /// What `n` still has to do for its services, as in [`Whole::owes`].
    pub(crate) fn service_duties(&self, n: Node) -> Vec<(String, Secs, bool)> {
        let mut out = vec![];
        let (at, p) = (&self.at[n], &self.sys.nodes[n]);
        if at.leaves() || at.unsure || at.unread {
            return out;
        }
        let now = self.sys.now;
        let sure = at.keeps.is_sure();
        let drains = at.keeps.drains.iter().any(|d| d.0);
        let here = at.linked.is_some() && !p.link.silent;
        for (s, (c, _)) in &p.care {
            let rests = at.rests.get(s).is_some_and(|t| *t >= now);
            let held = match c.spec.plan {
                Some(_) => drains,
                None => !sure,
            };
            let due = c.is_due(now) && !c.alive() && !rests && !held;
            // On a silent network, a service the node has to itself still
            // restarts and runs on schedule without stalling on admission
            // reports. Only a pending service notice (10 s timeout) may
            // briefly hold the loop.
            let always = c.spec.restart == Restart::Always && c.spec.plan.is_none();
            if p.link.silent && self.is_own(n, *s) && c.on && !c.alive() && c.spec.sound {
                if due {
                    let what = format!("start service {s} while silent, due at {:?}", c.due);
                    out.push((what, 2 * NOTICE_WAIT + LOOK, false));
                } else if always && !rests && !held && at.keeps.unclear.contains_key(s) {
                    let what = format!("start service {s} again, which it has to itself");
                    out.push((what, PAUSE + 2 * NOTICE_WAIT + LOOK, false));
                }
            }
            if at.keeps.unclear.contains_key(s) || (at.forgot && !self.is_own(n, *s)) {
                continue;
            }
            if c.alive() && c.stops.is_some() {
                out.push((
                    format!("end service {s}, told to stop"),
                    LOOK + STOP_AFTER,
                    true,
                ));
            }
            if due && c.spec.sound {
                let what = format!("start service {s}, due at {:?}", c.due);
                out.push((what, LOOK, true));
            } else if due && here {
                let what = format!("try to start service {s} again, due at {:?}", c.due);
                out.push((what, LOOK, true));
            }
            let said = at.report.as_ref().and_then(|r| r.doing.get(s));
            let vague = at.keeps.vague.contains_key(s);
            let right = said.is_some_and(|d| d.like(&c.doing, vague));
            if here && sure && !right && !due {
                let d = &c.doing;
                let what = format!("say that service {s} is {d:?}, and not {said:?}");
                out.push((what, LOOK, true));
            }
        }
        if here {
            for (s, a) in &at.keeps.says {
                let who = if a.owner { "its owner" } else { "its bot" };
                let what = format!(
                    "tell {who} of the crash loop of service {s} since {}",
                    a.since
                );
                out.push((what, LOOK, true));
            }
        }
        out
    }
}

/// What the pinned seed must reach: whatever its node does for a service was
/// judged, and every fault met one that ran.
pub fn declared() -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let starts = [State::Starting, State::Scheduled];
    let ends = [How::Told, How::Killed];
    let all = starts.map(|s| format!("its process starts: {}", s.name()));
    let mut joins: Vec<String> = all.into();
    joins.extend(ends.map(|h| format!("its process ends: {}", h.name())));
    joins.extend(own(&[
        ENDED_ANEW,
        ENDED_DRAIN,
        MISSED,
        NONE_MISSED,
        OLD_RUN,
        SKIPPED,
        HELD,
        TAKEN,
        OFF_BETWEEN,
        GOES_ON,
        "its time came while it ran: no run",
        "its process starts: waiting to restart, it is to be always up",
        UNTIL_WELL,
        UNTIL_BADLY,
        ONCE_BADLY,
        LONGEST,
        CALMED,
        TOO_SHORT,
        LEFT_OUT,
        FRESH,
        ITS_OWN,
        TIMED_WELL,
        TIMED_BADLY,
        TOLD_LATE,
        MADE_LATE,
    ]));
    joins.extend(own(&["its node tells its bot", "its node tells its owner"]));
    joins.extend(Event::ALL.map(|e| format!("those who follow it hear: {}", e.name())));
    Declared {
        faults: own(&[
            "connection breaks under its work: service",
            "connection half breaks under its work: service",
            "network goes silent under its work: service",
            "node asleep under its work: service",
            "node dies under its work: service",
            "node drained under its work: service",
            "node paused under its work: service",
            "node removed under its work: service",
            "node stopped under its work: service",
            "node updated under its work: service",
            "server restarts under its work: service",
        ]),
        joins,
        ..Declared::default()
    }
}
