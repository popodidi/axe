//! What a sequence on the server goes for, with services only. Left to
//! chance, a service is seldom just ending, or between two runs, when
//! something happens to it; so each sequence goes for some of these, one
//! after the other, with other steps in between. As in [`crate::stories`],
//! this only makes them likely: it says nothing of what must come of them.
use crate::parts::{Kind, Work};
use crate::service::{Spec, State};
use crate::services::{
    ANEW, GONE, KINDS, LATE, MEETS, NEWS, OLD, ON, REARMED, RUNS, SKIPS, STOPPING, TIMED,
};
use crate::system::{Ask, Call, Step, System, SERVICES, SURE};

/// An aim, in the words it is counted with.
#[derive(Debug, Clone, Copy)]
enum Aim {
    /// This, while the service does that.
    Meets(&'static str, &'static str),
    Once(&'static str),
}

const ENDED_THEN_TIMED: &str = "service: exited --is said to be--> between two runs";
const KEY_ENDS: &str = "taken away, its key ends: service";

fn aims() -> Vec<Aim> {
    let (waits, over) = (State::Waiting.name(), State::Exited.name());
    let between = State::Scheduled.name();
    let all = [TIMED, over, waits, STOPPING, between, RUNS];
    let pairs = MEETS.iter().flat_map(|what| all.map(|was| (was, *what)));
    let can = |(was, what): &(&str, &str)| *what != ON || *was == STOPPING;
    let mut aims: Vec<Aim> = pairs
        .filter(can)
        .map(|(was, what)| Aim::Meets(was, what))
        .collect();
    // These are far between: several sequences go for each.
    for (i, what) in [
        KEY_ENDS,
        ANEW,
        LATE,
        OLD,
        SKIPS,
        REARMED,
        SURE,
        NEWS,
        ENDED_THEN_TIMED,
    ]
    .into_iter()
    .cycle()
    .take(27)
    .enumerate()
    {
        aims.insert(i * 3, Aim::Once(what));
    }
    aims
}

/// The one of [`KINDS`] that gets there.
fn kind(aim: Aim) -> usize {
    match aim {
        Aim::Meets(TIMED, _) => 5,
        Aim::Meets(was, _) if was == State::Scheduled.name() => 4,
        Aim::Meets(was, _) if was == State::Exited.name() => 2,
        Aim::Once(REARMED | ENDED_THEN_TIMED) => 2,
        Aim::Once(SKIPS) => 5,
        _ => 0,
    }
}

impl System {
    /// Whether that came of it, or still may.
    fn got(&self, aim: Aim, s: usize) -> bool {
        match aim {
            Aim::Meets(was, what) => {
                let counted = self.cov.joins.contains_key(&format!("{was}, {what}"));
                counted || self.waits_for(&(s, was, what))
            }
            // It was told twice.
            Aim::Once(NEWS) => self.cov.guards.get(NEWS).is_some_and(|g| g.1 > 0),
            Aim::Once(ENDED_THEN_TIMED) => self.cov.transitions.contains_key(ENDED_THEN_TIMED),
            Aim::Once(what) => self.cov.joins.contains_key(what),
        }
    }

    /// The steps of `all` that lead to what this sequence goes for.
    pub(crate) fn aims(&self, all: &[(u64, Step)]) -> Vec<Step> {
        let Some(from) = self.aim else {
            return vec![];
        };
        let aims = aims();
        let s = from % SERVICES;
        let left = (0..aims.len()).map(|i| aims[(from + i) % aims.len()]);
        let Some(aim) = left.into_iter().find(|a| !self.got(*a, s)) else {
            return vec![];
        };
        let v = &self.services[s];
        let n = v.on_node.unwrap_or(from % self.nodes.len());
        let of = |f: &dyn Fn(&Step) -> bool| -> Vec<Step> {
            let of = all.iter().map(|(_, s)| s).filter(|s| f(s));
            of.cloned().collect()
        };
        let time = || of(&|d| matches!(d, Step::Later(15 | 47)));
        // A word of a crash loop, or a question for a key, that is to come too late.
        let word = |c: &&Call| {
            let it = match aim {
                Aim::Once(LATE) => c.alert.is_some(),
                Aim::Once(OLD) => c.ask == Ask::Key,
                _ => false,
            };
            it && c.number.is_some() && c.work == Work(Kind::Service, s)
        };
        let word = self.nodes[n].calls.iter().find(word);
        let late =
            |d: &Step| matches!(*d, Step::Arrive(_, id, _) if word.is_some_and(|c| c.id == id));
        // What is between the server and the nodes, and then a while.
        let goes_on = || {
            let on = of(&|d| {
                matches!(
                    d,
                    Step::Back(_)
                        | Step::Dial(_)
                        | Step::Connect(_)
                        | Step::Read(_, true)
                        | Step::Hear(_)
                        | Step::HearOld(_)
                        | Step::Drain(_, false)
                        | Step::Arrive(_, _, false)
                ) && !late(d)
            });
            match on.is_empty() {
                true => of(&|d| matches!(d, Step::Pass | Step::Later(1 | 6))),
                false => on,
            }
        };
        let is = self.situation(s);
        if let Aim::Meets(was, what) = aim {
            let now = of(&|d| self.would_meet(d).contains(&(s, was, what)));
            if is == was && !now.is_empty() {
                return now;
            }
            if what == GONE && self.now <= 100 {
                return time();
            }
        }
        // Who may use one node only is asked that first.
        let alone = of(&|d| *d == Step::Alone(n));
        if matches!(aim, Aim::Once(SURE)) && !alone.is_empty() {
            return alone;
        }
        let care = self.nodes[n].care.get(&s).map(|c| &c.0);
        let ended = care.is_some_and(|c| c.doing.state == State::Exited);
        let on = |on: bool| of(&|d| *d == Step::Turn(s, on));
        if matches!(aim, Aim::Once(REARMED)) && ended {
            let pending = care.is_some_and(|c| c.doing.started < Some(v.begun));
            if v.on && pending {
                return goes_on();
            }
            if !v.on && care.is_some_and(|c| c.doing.started == Some(self.now)) {
                return of(&|d| matches!(d, Step::Later(1)));
            }
            return on(!v.on);
        }
        let heard = v.seen.and_then(|s| s.doing);
        let heard = heard.is_some_and(|d| d.state == State::Exited);
        if matches!(aim, Aim::Once(ENDED_THEN_TIMED)) && ended && heard {
            return of(&|d| *d == Step::Declare(s, 4, n));
        }
        let reads = Spec {
            version: v.spec.version,
            ..KINDS[kind(aim)].1
        };
        if !v.there || v.on_node.is_none() || v.spec != reads {
            return of(&|d| *d == Step::Declare(s, kind(aim), n));
        }
        if !v.on {
            return on(true);
        }
        let runs = [RUNS, TIMED].contains(&is);
        let ends = |well: bool| of(&|d| *d == Step::Ends(n, s, well));
        let silent = self.nodes[n].link.silent;
        let cut = || match silent {
            true => time(),
            false => of(&|d| *d == Step::Silent(n)),
        };
        let told = self.nodes[n]
            .calls
            .iter()
            .find(|c| c.alert.is_some() && c.work.1 == s);
        let told = told
            .map(|c| c.id)
            .filter(|_| !self.cov.guards.contains_key(NEWS));
        let hold = &self.hold[&Work(Kind::Service, s)];
        let seen = v.seen.and_then(|s| s.doing).map_or(0, |d| d.failures);
        let next = match aim {
            Aim::Meets(STOPPING, _) if runs => on(false),
            Aim::Meets(was, _) if runs && is != was => ends(was != State::Waiting.name()),
            Aim::Meets(TIMED, _) | Aim::Once(SKIPS) if runs || is == State::Scheduled.name() => {
                time()
            }
            Aim::Once(KEY_ENDS) if v.key == Some(n) => cut(),
            Aim::Once(SURE) if silent || runs => {
                match of(&|d| matches!(d, Step::MoveSure(of, _) if *of == s)) {
                    moves if moves.is_empty() && silent && self.alone.is_some() => {
                        of(&|d| matches!(d, Step::Allow | Step::Later(15 | 47)))
                    }
                    moves if moves.is_empty() => cut(),
                    moves => moves,
                }
            }
            Aim::Once(KEY_ENDS | OLD) if runs => {
                of(&|d| *d == Step::ServiceKey(n, s) || matches!(d, Step::Allow))
            }
            // Its node knows of none of the failures the server heard of.
            Aim::Once(ANEW) if seen > 1 && care.is_some_and(|c| c.doing.failures > 1) => {
                of(&|d| *d == Step::Crash(n))
            }
            Aim::Once(LATE | OLD) if word.is_some() => match word.map(|c| (c.id, c.number)) {
                Some((_, number)) if number == hold.number() => cut(),
                Some((id, _)) if hold.node() == Some(n) => {
                    of(&|d| *d == Step::Arrive(n, id, false))
                }
                _ => vec![],
            },
            Aim::Once(NEWS) if told.is_some() => {
                of(&|d| matches!(*d, Step::Arrive(_, id, true) if told == Some(id)))
            }
            Aim::Once(ANEW | LATE | NEWS) if runs => ends(false),
            _ => vec![],
        };
        match next.is_empty() {
            true => goes_on(),
            false => next,
        }
    }
}
