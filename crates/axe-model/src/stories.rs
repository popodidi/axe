//! What only some services on real nodes come to, and how a sequence gets
//! there. A sequence begins at random and brings about its fault
//! ([`crate::node::GOALS`]); then it goes for these one after the other, with
//! other steps in between. They only make it likely that something happens:
//! what must come of it, [`crate::kept`] says.
use crate::kept;
use crate::node::{Do, Life, Whole};
use crate::routine::after;
use crate::service::{Care, Spec, State};
use crate::services::KINDS;
use crate::system::{Step, NODES};
use crate::{Node, Secs};

/// The service with a process that ends when it is told to, and the other.
const WILLING: usize = 0;
const STUBBORN: usize = 1;

/// A story of a service of one of the [`KINDS`]: what is reached at its end,
/// and what is to be done on its node while that runs it so.
struct Story {
    /// What is counted then ([`crate::coverage`]).
    end: &'static str,
    service: usize,
    kind: usize,
    next: fn(&Whole, Node, usize, &Care) -> Vec<Do>,
}

const fn story(
    end: &'static str,
    service: usize,
    kind: usize,
    next: fn(&Whole, Node, usize, &Care) -> Vec<Do>,
) -> Story {
    Story {
        end,
        service,
        kind,
        next,
    }
}

/// Those at the end begin no sequence of a pull request: they come anyway.
const STORIES: [Story; 22] = [
    story(kept::ENDED_DRAIN, WILLING, 2, |w, n, s, c| {
        let p = &w.sys.nodes[n];
        match (c.doing.state, p.draining || p.halted) {
            (State::Exited, false) if w.at[n].keeps.just_ended(s, w.sys.now) => {
                vec![Do::All(Step::Later(4))]
            }
            (State::Exited, false) => vec![Do::All(Step::Halt(n))],
            // Until it heard of it.
            (State::Exited, true) => vec![Do::All(Step::Later(15))],
            _ => w.ends(n, s, c, true),
        }
    }),
    story(kept::MISSED, WILLING, 4, |_, n, _, _| vec![Do::Kill(n)]),
    story(kept::GOES_ON, STUBBORN, 3, |_, _, _, _| {
        vec![Do::All(Step::Later(15)), Do::All(Step::Later(4))]
    }),
    story(kept::SKIPPED, WILLING, 5, |w, n, s, c| {
        match w.at[n].keeps.has_skipped(s) {
            true => vec![Do::EndsWell(n, s), Do::Fail(n, s)],
            false => w.until(c.doing.next),
        }
    }),
    story(kept::HELD, STUBBORN, 4, |w, n, _, c| {
        match w.sys.nodes[n].draining {
            false if !c.alive() => vec![Do::All(Step::Drain(n, true))],
            true if c.is_due(w.sys.now) => vec![Do::All(Step::Later(4))],
            _ => w.until(c.doing.next),
        }
    }),
    story(kept::TAKEN, WILLING, 4, |w, n, s, c| {
        let p = &w.sys.nodes[n];
        match (c.alive(), p.draining) {
            (true, false) => vec![Do::All(Step::Halt(n))],
            (true, true) if p.halted => vec![Do::All(Step::Turn(s, false))],
            (true, true) => vec![Do::All(Step::Later(4))],
            (false, true) => vec![Do::All(Step::Drain(n, false))],
            (false, false) => w.until(c.doing.next),
        }
    }),
    story(kept::MADE_LATE, STUBBORN, 4, |w, _, _, c| w.runs_out(c)),
    story(kept::OLD_RUN, WILLING, 5, |w, n, s, c| {
        match (c.alive(), c.then) {
            (false, _) => w.until(c.doing.next),
            (_, None) => vec![Do::All(Step::Declare(s, 4, n))],
            _ => vec![Do::EndsWell(n, s), Do::Fail(n, s)],
        }
    }),
    story(kept::ENDED_ANEW, WILLING, 1, |w, n, s, c| {
        let seen = w.sys.services[s].seen.and_then(|s| s.doing);
        let knows = seen.is_some_and(|d| d.state == State::Exited);
        match c.doing.state {
            State::Exited if knows => vec![Do::Kill(n), Do::Leave(n)],
            _ => w.ends(n, s, c, true),
        }
    }),
    story(kept::TOO_SHORT, WILLING, 0, |w, n, s, c| {
        let least = *kept::ALMOST.start();
        match c.age(w.sys.now) {
            // It ran for too long already, or failed too often.
            Some(age) if c.fails > 1 || (c.fails == 1 && age > *kept::ALMOST.end()) => {
                vec![Do::All(Step::Later(15))]
            }
            Some(age) if c.fails == 1 && age < least => w.until(Some(w.sys.now + least - age)),
            _ => w.ends(n, s, c, false),
        }
    }),
    story(kept::TOLD_LATE, WILLING, 4, |w, _, _, c| w.runs_out(c)),
    story(kept::UNTIL_BADLY, STUBBORN, 1, |w, n, s, c| {
        w.ends(n, s, c, false)
    }),
    story(kept::OFF_BETWEEN, WILLING, 5, |w, _, s, c| {
        match c.alive() {
            true => w.until(c.doing.next),
            false => vec![Do::All(Step::Turn(s, false))],
        }
    }),
    story(kept::ONCE_BADLY, STUBBORN, 2, |w, n, s, c| {
        w.ends(n, s, c, false)
    }),
    story(kept::TIMED_WELL, WILLING, 5, |w, n, s, c| {
        w.ends(n, s, c, true)
    }),
    story(kept::ITS_OWN, WILLING, 0, |w, n, s, c| {
        match w.sys.nodes[n].link.silent {
            false => vec![Do::All(Step::Silent(n))],
            true if w.at[n].is_lost(w.sys.now) && c.alive() => vec![Do::Fail(n, s)],
            true => vec![Do::All(Step::Later(47))],
        }
    }),
    story(kept::LONGEST, WILLING, 0, |w, n, s, c| {
        w.ends(n, s, c, false)
    }),
    story(kept::FRESH, WILLING, 4, |_, _, s, _| {
        vec![Do::All(Step::Delete(s))]
    }),
    story(kept::CALMED, WILLING, 0, |w, n, s, c| {
        let calmed = w.at[n].keeps.is_calmed(s);
        match c.age(w.sys.now) {
            Some(_) if c.fails > 0 && !calmed => vec![Do::All(Step::Later(15))],
            _ => w.ends(n, s, c, false),
        }
    }),
    story(kept::LEFT_OUT, WILLING, 5, |w, n, s, c| match c.alive() {
        true => vec![Do::EndsWell(n, s), Do::Fail(n, s)],
        false if c.doing.started.is_some() => vec![Do::Kill(n)],
        false => w.until(c.doing.next),
    }),
    story(kept::TIMED_BADLY, WILLING, 4, |w, n, s, c| {
        w.ends(n, s, c, false)
    }),
    story(kept::UNTIL_WELL, STUBBORN, 1, |w, n, s, c| {
        w.ends(n, s, c, true)
    }),
];

impl Whole {
    /// Whether this sequence is to begin with one node for the owner of its
    /// services.
    pub fn begins_alone(&self) -> bool {
        STORIES[self.story % STORIES.len()].end == kept::ITS_OWN
    }

    /// That story is not over yet.
    pub(crate) fn is_to_be_alone(&self) -> bool {
        self.begins_alone() && !self.sys.cov.joins.contains_key(kept::ITS_OWN)
    }

    /// Time goes by, but not past `at`.
    fn until(&self, at: Option<Secs>) -> Vec<Do> {
        let left = at.map_or(0, |at| at.saturating_sub(self.sys.now));
        let fits = [125, 47, 15, 4].into_iter().find(|n| *n <= left);
        vec![Do::All(Step::Later(fits.unwrap_or(1)))]
    }

    /// Its process is to end by itself, once it runs.
    fn ends(&self, n: Node, s: usize, c: &Care, well: bool) -> Vec<Do> {
        match (c.alive(), well) {
            (true, true) => vec![Do::EndsWell(n, s)],
            (true, false) => vec![Do::Fail(n, s)],
            _ if c.doing.state == State::Exited => vec![Do::All(Step::Later(4))],
            _ => self.until(c.due),
        }
    }

    /// Its run by the clock is to take too long.
    fn runs_out(&self, c: &Care) -> Vec<Do> {
        match c.alive() {
            true => vec![Do::All(Step::Later(15)), Do::All(Step::Later(4))],
            false => self.until(c.due),
        }
    }

    /// The steps towards the end of the story this sequence is at.
    /// (`on_offer`: all that can be done now).
    pub(crate) fn tells(&self, on_offer: &[(u64, Do)]) -> Vec<Do> {
        let from = self.story;
        let all = (0..STORIES.len()).map(|i| &STORIES[(from + i) % STORIES.len()]);
        // Only where its owner may use one node alone is it that one's own.
        let can = |t: &&Story| t.end != kept::ITS_OWN || self.sys.alone.is_some();
        let mut left = all
            .filter(can)
            .filter(|t| !self.sys.cov.joins.contains_key(t.end));
        let Some(t) = left.next() else {
            return vec![];
        };
        let s = t.service;
        let v = &self.sys.services[s];
        let there = |n: &Node| !self.sys.nodes[*n].removed;
        let free = (0..NODES).find(|n| self.can(&Do::All(Step::Declare(s, t.kind, *n))));
        let Some(n) = v.on_node.filter(|n| v.there && there(n)).or(free) else {
            return vec![];
        };
        let all = |s: Step| Do::All(s);
        // Nothing of what is between it and the server is left undone, nor
        // between the server and another node, which may still have it.
        let links = |n: Node| {
            let calls = self.sys.nodes[n].calls.iter();
            let mut on: Vec<Do> = calls.map(|c| Do::Arrive(n, c.id, false)).collect();
            on.extend([Do::Boot(n), Do::Reconcile(n), Do::Thaw(n), Do::Dial(n)]);
            on.extend([
                Do::Connect(n),
                Do::Carry(n),
                Do::Hear(n),
                all(Step::Back(n)),
            ]);
            on.retain(|d| on_offer.iter().any(|o| o.1 == *d));
            on
        };
        let mut on = links(n);
        if on.is_empty() {
            on = (0..NODES).flat_map(links).collect();
        }
        if on.is_empty() {
            on = vec![all(Step::Pass), all(Step::Later(4)), all(Step::Later(1))];
        }
        // Its node is to know nothing of it.
        let known = self.sys.nodes.iter().any(|p| p.care.contains_key(&s));
        if t.end == kept::FRESH && !v.there && known {
            return on;
        }
        // A run that is to be missed.
        let off = matches!(self.at[n].life, Life::Off);
        if let (kept::MISSED | kept::LEFT_OUT, true, Some(p)) = (t.end, off, v.spec.plan) {
            let seen = v.seen.and_then(|s| s.doing);
            let last = seen.and_then(|d| d.started).unwrap_or(v.asked);
            let due = after(p.every, last);
            if due > self.sys.now {
                return self.until(Some(due));
            }
        }
        let care = self.sys.nodes[n].care.get(&s).map(|c| &c.0);
        let is = |k: usize| {
            let version = v.spec.version;
            v.spec
                == Spec {
                    version,
                    ..KINDS[k].1
                }
        };
        // Its run ends under what it was before.
        let changed = t.end == kept::OLD_RUN && care.is_some_and(|c| c.then.is_some());
        if !v.there || !(is(t.kind) || changed) {
            return vec![all(Step::Declare(s, t.kind, n))];
        }
        let p = &self.sys.nodes[n];
        let ends = t.end == kept::TAKEN && p.halted && care.is_some_and(Care::alive);
        if ends && !v.on {
            return on;
        }
        if !v.on {
            return vec![all(Step::Turn(s, true))];
        }
        let over = care.is_some_and(|c| c.doing.state == State::Exited);
        let waits = [kept::HELD, kept::TAKEN].contains(&t.end)
            || (t.end == kept::ENDED_DRAIN && over && !p.halted);
        if p.draining && !waits {
            return vec![all(Step::Drain(n, false))];
        }
        let knows = |c: &&Care| c.on && c.then.unwrap_or(c.spec).version == v.spec.version;
        // Cut off, it goes on with it.
        let lone = t.end == kept::ITS_OWN && p.link.silent;
        if let Some(c) = care.filter(knows).filter(|_| lone) {
            return (t.next)(self, n, s, c);
        }
        let quiet = p.link.connected() && p.link.idle() && !p.link.silent;
        let clear = quiet && !self.at[n].unread && !self.at[n].keeps.is_unclear(s);
        match care.filter(knows).filter(|_| clear) {
            Some(c) => (t.next)(self, n, s, c),
            None => on,
        }
    }
}
