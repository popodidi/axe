//! **Service**: what its owner asked for, against what really runs.
//!
//! | | |
//! |---|---|
//! | States | Asked for: there or deleted; on or off; how it reads ([`Spec`]), on which node. What its node does for it ([`State`]): starting, running, waiting to restart, stopping, stopped, exited, between two runs |
//! | Actions | declare, change, turn on or off, move, delete; its process ends by itself, will not stop, cannot start; time passes |
//! | Announces | [`Event`] to those who follow it: started, stopped, failed, crash loop, run finished. [`Alert`] to its bot, then to its owner |
//! | Reacts to | its node was told something else of it; the node drains, lost the server, or starts anew |
//! | Rules | One process at most. Its policy says whether it starts again after it ended; the pause doubles with each quick failure, up to a limit, and a long run ends that. One alert to its bot for each crash loop and one to its owner if that goes on. One that was turned off starts for nothing but its owner. One told to stop is ended when it does not. One that changed runs as it reads now; a run by the clock ends first. By the clock: one run at a time and one for each time, none while its node drains, and one for all it missed. |
//! | Leaves out | What it runs, its folder, variables, log and tunnel; who may change it; which node is best |
//!
//! Its node may be any: that only one runs it is for [`crate::holder`].
use crate::routine::after;
use crate::{Node, Secs};

/// Whether it is started again when it ended by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Restart {
    Always,
    OnFailure,
    Never,
}

/// It runs by the clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Plan {
    /// Seconds from one time to the next: whole minutes, a part of an hour.
    pub every: Secs,
    /// A run is ended after this long.
    pub most: Secs,
    /// It makes up for what it missed.
    pub catch_up: bool,
}

/// How it reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Spec {
    /// Another one for each change.
    pub version: u32,
    pub restart: Restart,
    pub plan: Option<Plan>,
    /// It can start.
    pub sound: bool,
}

impl Spec {
    pub const PLAIN: Spec = Spec {
        version: 0,
        restart: Restart::Always,
        plan: None,
        sound: true,
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum State {
    Starting,
    Running,
    /// It failed, and starts again after a pause.
    Waiting,
    Stopping,
    Stopped,
    /// It ended, and is not started again.
    Exited,
    /// Between two runs.
    Scheduled,
}

impl State {
    pub const ALL: [State; 7] = [
        State::Starting,
        State::Running,
        State::Waiting,
        State::Stopping,
        State::Stopped,
        State::Exited,
        State::Scheduled,
    ];

    pub fn name(self) -> &'static str {
        match self {
            State::Starting => "starting",
            State::Running => "running",
            State::Waiting => "waiting to restart",
            State::Stopping => "stopping",
            State::Stopped => "stopped",
            State::Exited => "exited",
            State::Scheduled => "between two runs",
        }
    }
}

/// How a process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum How {
    Well,
    Badly,
    /// It stopped as it was told to.
    Told,
    /// It was made to.
    Killed,
}

impl How {
    pub fn name(self) -> &'static str {
        match self {
            How::Well => "well",
            How::Badly => "badly",
            How::Told => "told to",
            How::Killed => "made to",
        }
    }
}

/// What its node says of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Doing {
    pub state: State,
    pub process: Option<u64>,
    /// When its last process started.
    pub started: Option<Secs>,
    /// When its last run by the clock ended.
    pub finished: Option<Secs>,
    /// How often its node started it again, and how often it failed there.
    pub restarts: u64,
    pub failures: u64,
    /// How its last process ended; `true`: its time was over.
    pub exit: Option<(How, bool)>,
    /// It could not start.
    pub refused: bool,
    /// Since when it crashes again and again.
    pub looping: Option<Secs>,
    /// When it starts again, and when it runs next by the clock.
    pub again: Option<Secs>,
    pub next: Option<Secs>,
}

impl Doing {
    pub fn new(state: State) -> Doing {
        Doing {
            state,
            process: None,
            started: None,
            finished: None,
            restarts: 0,
            failures: 0,
            exit: None,
            refused: false,
            looping: None,
            again: None,
            next: None,
        }
    }
}

/// What those who follow a service hear.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Event {
    Failed,
    Looping,
    Finished,
    Stopped,
    Started,
}

impl Event {
    pub const ALL: [Event; 5] = [
        Event::Failed,
        Event::Looping,
        Event::Finished,
        Event::Stopped,
        Event::Started,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Event::Failed => "failed",
            Event::Looping => "crash_loop",
            Event::Finished => "run_finished",
            Event::Stopped => "stopped",
            Event::Started => "started",
        }
    }
}

/// What happened from one word of its node to the next, and how often.
/// (`within`: also one process after another within the same second).
pub fn events(old: Option<&Doing>, new: &Doing, within: bool) -> Vec<(Event, u64)> {
    let none = Doing::new(State::Stopped);
    let was = old.unwrap_or(&none);
    let mut all = vec![];
    // A node that started anew counts from nothing.
    let failed = match new.failures < was.failures {
        true => new.failures,
        false => new.failures - was.failures,
    };
    if failed > 0 {
        all.push((Event::Failed, failed));
    }
    if new.looping.is_some() && new.looping != was.looping {
        all.push((Event::Looping, 1));
    }
    let differs = new.process.is_some() && new.process != was.process;
    let another = new.started != was.started || (within && differs);
    let ran = new.finished.is_some() && new.finished != was.finished;
    let over = |d: &Doing| d.state == State::Exited;
    if ran || (over(new) && (another || !over(was))) {
        all.push((Event::Finished, 1));
    }
    if new.state == State::Stopped && was.state != State::Stopped {
        all.push((Event::Stopped, 1));
    }
    let runs = |d: &Doing| d.state == State::Running;
    if runs(new) && (another || !runs(was)) {
        all.push((Event::Started, 1));
    }
    all
}

/// A word to its bot (`false`), or to its owner too, about the crash loop
/// that began then.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Alert {
    pub owner: bool,
    pub since: Secs,
}

/// How a node goes about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pace {
    /// One told to stop is ended after this long.
    pub grace: Secs,
    /// The first pause after a failure, and the longest.
    pub pause: Secs,
    pub longest: Secs,
    /// A run this long was no quick failure.
    pub stable: Secs,
    /// So many quick failures are a crash loop.
    pub quick: u32,
    /// Its owner hears of one that goes on for so long.
    pub patience: Secs,
}

/// A service in the care of a node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Care {
    pub spec: Spec,
    /// It was told to run it.
    pub on: bool,
    pub doing: Doing,
    /// Told to stop, since then.
    pub stops: Option<Secs>,
    /// Its time was over.
    late: bool,
    /// How it reads now; what runs is from before.
    pub then: Option<Spec>,
    /// Quick failures in a row.
    pub fails: u32,
    /// It starts then: after a pause, or by the clock.
    pub due: Option<Secs>,
    ever: bool,
    /// Nor does anybody know whether it did: its node may have had that from
    /// the server.
    perhaps: bool,
    alerted: bool,
    /// When its process started, and its crash loop, by a clock that stands
    /// still while its node's machine sleeps.
    since: Option<Secs>,
    loops: Option<Secs>,
    /// When that machine slept, and for how long.
    naps: Vec<(Secs, Secs)>,
    calms: u32,
    /// What its bot is to hear, and did not yet.
    pub says: Vec<Alert>,
}

impl Care {
    /// A node hears of it for the first time since it started. `was`: what the
    /// server had heard of it by then. `asked`: when its owner last said
    /// anything of it.
    pub fn new(spec: Spec, on: bool, was: Option<&Doing>, asked: Secs, now: Secs) -> Care {
        let mut c = Care {
            spec,
            on,
            doing: Doing::new(State::Stopped),
            stops: None,
            late: false,
            then: None,
            fails: 0,
            due: None,
            ever: false,
            perhaps: false,
            alerted: false,
            since: None,
            loops: None,
            naps: vec![],
            calms: 0,
            says: vec![],
        };
        let before = was.copied().unwrap_or(c.doing);
        // It ended for good: only its owner makes it start again.
        let over = on
            && before.state == State::Exited
            && spec.restart != Restart::Always
            && spec.plan.is_none()
            && before.started >= Some(asked);
        if over || spec.plan.is_some() {
            (c.doing.started, c.doing.exit) = (before.started, before.exit);
        }
        if spec.plan.is_some() {
            c.doing.finished = before.finished;
        }
        match on {
            true if over => c.doing.state = State::Exited,
            true => c.arm(now),
            false => {}
        }
        if let Some(p) = spec.plan.filter(|p| on && p.catch_up) {
            // The time before the next one was after that.
            if after(p.every, now) > c.doing.started.unwrap_or(asked) + p.every {
                c.due = Some(now);
            }
        }
        c
    }

    fn arm(&mut self, now: Secs) {
        (self.doing.again, self.doing.next) = (None, None);
        match self.spec.plan {
            Some(p) => {
                self.doing.state = State::Scheduled;
                self.doing.next = Some(after(p.every, now));
                self.due = self.doing.next;
            }
            None => (self.doing.state, self.due) = (State::Starting, Some(now)),
        }
    }

    /// It is told to stop, and not for a run that took too long.
    pub fn leaves(&self) -> bool {
        self.stops.is_some() && !self.late
    }

    pub fn alive(&self) -> bool {
        self.doing.process.is_some()
    }

    /// It is not to run any more.
    fn stop(&mut self, now: Secs) {
        (self.due, self.doing.next) = (None, None);
        match self.alive() {
            true if self.stops.is_none() => {
                (self.stops, self.doing.state) = (Some(now), State::Stopping);
            }
            true => {}
            false => (self.doing.state, self.doing.again) = (State::Stopped, None),
        }
    }

    fn calm(&mut self) {
        self.calms += 1;
        (self.fails, self.alerted, self.doing.looping) = (0, false, None);
    }

    /// Its node was told that it is to run so, or (`on`) not at all.
    /// `anew`: its hold is another one, under which nothing old may run.
    /// `asked`: when its owner last changed or toggled it.
    pub fn told(&mut self, spec: Spec, on: bool, anew: bool, asked: Secs, now: Secs) {
        let changed = self.then.unwrap_or(self.spec) != spec;
        let rearmed = !self.alive()
            && self.spec.plan.is_none()
            && self.doing.state == State::Exited
            && self.doing.started < Some(asked);
        match (on, self.on) {
            (true, true) if anew && self.alive() => {
                self.calm();
                self.then = Some(spec);
                self.stop(now);
            }
            (true, false) => {
                self.on = true;
                self.calm();
                match self.alive() {
                    true => self.then = Some(spec),
                    false => {
                        self.spec = spec;
                        self.arm(now);
                    }
                }
            }
            (false, true) => self.lost(now),
            (true, true) if changed => {
                self.calm();
                match self.alive() {
                    true => {
                        self.then = Some(spec);
                        // A run by the clock may end first.
                        if self.spec.plan.is_none() {
                            self.stop(now);
                        }
                    }
                    false => {
                        self.spec = spec;
                        self.arm(now);
                    }
                }
            }
            (true, true) if rearmed => {
                self.calm();
                self.spec = spec;
                self.arm(now);
            }
            _ => {}
        }
        if !self.alive() && self.then.is_none() {
            self.spec = spec;
        }
    }

    /// It is turned off, or not this node's any more.
    pub fn lost(&mut self, now: Secs) {
        if self.on {
            (self.on, self.then) = (false, None);
            self.calm();
        }
        self.stop(now);
    }

    /// Its node stops all but those that run by the clock; what ended for
    /// good stays so. It is told anew when that is over.
    pub fn halted(&mut self, now: Secs) {
        if self.spec.plan.is_none() && (self.alive() || self.doing.state != State::Exited) {
            (self.on, self.then) = (false, None);
            self.stop(now);
        }
    }

    /// Its process is gone.
    pub fn gone(&mut self, how: How, pace: &Pace, now: Secs) {
        let ran = now - self.since.unwrap_or(now);
        let told = self.stops.take().is_some();
        let late = std::mem::take(&mut self.late);
        self.doing.process = None;
        self.doing.exit = Some((how, late));
        let well = how == How::Well;
        if let Some(next) = self
            .then
            .take()
            .filter(|_| self.on && (told || self.spec.plan.is_some()))
        {
            if self.spec.plan.is_some() && (!told || late) {
                self.ran(late || !well, now);
            }
            self.spec = next;
            return self.arm(now);
        }
        if self.spec.plan.is_some() {
            if !told || late {
                self.ran(late || !well, now);
            }
            self.doing.state = match self.on && (!told || late) {
                true => State::Scheduled,
                false => State::Stopped,
            };
            return;
        }
        if told {
            (self.doing.state, self.doing.again) = (State::Stopped, None);
            return;
        }
        let again = match self.spec.restart {
            Restart::Always => true,
            Restart::OnFailure => !well,
            Restart::Never => false,
        };
        self.doing.failures += u64::from(!well);
        if ran >= pace.stable {
            self.calm();
        } else if !well || again {
            self.fails += 1;
        }
        match again && self.on {
            true => self.pauses(pace, now),
            false => (self.doing.state, self.doing.again) = (State::Exited, None),
        }
    }

    /// A run by the clock ended.
    fn ran(&mut self, badly: bool, now: Secs) {
        self.doing.finished = Some(now);
        self.doing.failures += u64::from(badly);
    }

    /// How long it waits before it starts again.
    pub fn pause(&self, pace: &Pace) -> Secs {
        let doubled = pace.pause << self.fails.saturating_sub(1).min(20);
        doubled.min(pace.longest)
    }

    fn pauses(&mut self, pace: &Pace, now: Secs) {
        let at = now + self.pause(pace);
        (self.doing.state, self.doing.again, self.due) = (State::Waiting, Some(at), Some(at));
        if self.fails >= pace.quick && self.doing.looping.is_none() {
            (self.doing.looping, self.loops) = (Some(now), Some(now));
            self.says.push(Alert {
                owner: false,
                since: now,
            });
        }
    }

    /// Its node looks at it. `holds`: it starts nothing by the clock now;
    /// `process`: the number of the next one. True: it started.
    pub fn look(&mut self, pace: &Pace, holds: bool, process: u64, now: Secs) -> bool {
        self.passes(pace, now);
        if self.alive() && self.stops.is_some_and(|at| now - at >= pace.grace) {
            self.gone(How::Killed, pace, now);
        }
        let timed = self.spec.plan.is_some();
        if !self.is_due(now) || (timed && holds) {
            return false;
        }
        let starts = !self.alive();
        match starts {
            true if self.spec.sound => self.starts(process, now),
            true => self.fails_to_start(pace, now),
            // One that still runs takes the place of this time's.
            false => self.plans(now),
        }
        starts && self.spec.sound
    }

    /// What comes of time alone: a run by the clock is over, a crash loop
    /// ends, or its owner hears of it.
    pub fn passes(&mut self, pace: &Pace, now: Secs) {
        let ran = self.since.filter(|_| self.alive()).map(|at| now - at);
        if let (Some(p), Some(ran), None) = (self.spec.plan, ran, self.stops) {
            // It says that it runs until it is gone.
            if ran >= p.most {
                (self.stops, self.late) = (Some(now), true);
            }
        }
        if self.spec.plan.is_none() && self.fails > 0 && ran.is_some_and(|ran| ran >= pace.stable) {
            self.calm();
        }
        let since = self.doing.looping.filter(|_| self.on && !self.alerted);
        if let (Some(since), Some(at)) = (since, self.loops) {
            if now - at >= pace.patience {
                self.alerted = true;
                self.says.push(Alert { owner: true, since });
            }
        }
    }

    /// It starts now, or skips this time.
    pub fn is_due(&self, now: Secs) -> bool {
        self.on && self.due.is_some_and(|at| at <= now)
    }

    pub fn starts(&mut self, process: u64, now: Secs) {
        self.doing.restarts += u64::from(self.ever && self.spec.plan.is_none());
        self.doing.process = Some(process);
        (self.doing.state, self.doing.refused) = (State::Running, false);
        (self.doing.started, self.doing.again, self.due) = (Some(now), None, None);
        (self.since, self.ever) = (Some(now), true);
        self.plans(now);
    }

    pub fn fails_to_start(&mut self, pace: &Pace, now: Secs) {
        self.doing.refused = true;
        self.doing.failures += 1;
        match self.spec.plan {
            Some(_) => {
                (self.doing.started, self.doing.finished) = (Some(now), Some(now));
                self.doing.exit = None;
                self.plans(now);
            }
            // Whatever its policy: it never ran.
            None => {
                (self.ever, self.fails) = (true, self.fails + 1);
                self.pauses(pace, now);
            }
        }
    }

    /// By the clock, its next time is the first one after this.
    pub fn plans(&mut self, now: Secs) {
        if let Some(p) = self.spec.plan {
            self.doing.next = Some(after(p.every, now));
            self.due = self.doing.next;
        }
    }

    /// Nobody could tell what its node does for it: now it says `d`. False:
    /// one that reads so cannot.
    pub fn is_said(&mut self, d: &Doing, on: bool, now: Secs) -> bool {
        if d.process.is_none() {
            self.spec = self.then.take().unwrap_or(self.spec);
        }
        self.alerted &= d.looping == self.doing.looping;
        (self.doing, self.on, self.late) = (*d, on && d.state != State::Stopped, false);
        // Nobody knows for how long already.
        self.stops = (d.state == State::Stopping).then_some(0);
        self.then = self.then.filter(|_| d.process.is_some());
        self.due = match d.state {
            State::Starting => Some(now),
            State::Waiting => d.again,
            _ => d.next,
        };
        (self.since, self.loops) = (self.awake(d.started), self.awake(d.looping));
        self.ever = d.started.is_some() || d.failures > 0;
        // Nor does a run by the clock that could not start count as one.
        let none = d.failures == 0 || d.refused;
        self.perhaps = !self.alive() && none && d.restarts == 0;
        // That many at least.
        self.fails = u32::from(d.state == State::Waiting || d.looping.is_some());
        let over = self
            .spec
            .plan
            .is_some_and(|p| self.age(now) >= Some(p.most));
        if over && d.state == State::Running {
            // It was told to stop since then.
            (self.stops, self.late) = (Some(0), true);
        }
        let timed = self.spec.plan.is_some();
        match d.state {
            State::Exited => !timed && self.spec.restart != Restart::Always,
            State::Scheduled => timed,
            State::Waiting | State::Starting => !timed,
            _ => true,
        }
    }

    /// What its node says once it runs: whether it ever had before, and since
    /// when it does. A process is seen only once it got going.
    pub fn runs_since(&mut self, d: &Doing) {
        if !self.alive() || d.process != self.doing.process {
            return;
        }
        if std::mem::take(&mut self.perhaps) && d.restarts + 1 == self.doing.restarts {
            self.doing.restarts = d.restarts;
        }
        self.since = self.since.min(self.awake(d.started).or(self.since));
    }

    /// It is known how often it failed in a row: `calms` is a count of how
    /// often that began anew.
    pub fn calms(&self) -> u32 {
        self.calms
    }

    /// How long its process runs.
    pub fn age(&self, now: Secs) -> Option<Secs> {
        self.since.filter(|_| self.alive()).map(|at| now - at)
    }

    /// Its process says which of its versions it is.
    pub fn runs_as(&mut self, version: u32) {
        if let Some(next) = self.then.take_if(|t| t.version == version) {
            self.spec = next;
        }
    }

    /// It is told to stop for a run that took too long.
    pub fn is_over(&self) -> bool {
        self.late
    }

    /// Its time is over by then, or it was told to stop.
    pub fn is_late(&self, by: Secs) -> bool {
        let most = self.spec.plan.map(|p| p.most);
        let over = most.zip(self.since).is_some_and(|(m, at)| at + m <= by);
        self.stops.is_some() || over
    }

    /// Something is to change just now, by time alone.
    pub fn turns(&self, pace: &Pace, now: Secs) -> bool {
        let calms = self.since.is_some_and(|at| now == at + pace.stable);
        self.is_due(now) || self.is_late(now) || (self.fails > 0 && calms)
    }

    /// Its crash loop began then.
    pub fn loops_since(&mut self, at: Option<Secs>) {
        if self.doing.looping != at {
            (self.doing.looping, self.loops, self.alerted) = (at, self.awake(at), false);
        }
    }

    /// `at`, a time on the wall, by the clock that stands still meanwhile.
    fn awake(&self, at: Option<Secs>) -> Option<Secs> {
        let slept = |at: Secs| -> Secs {
            let since = self.naps.iter().filter(|n| n.0 >= at);
            since.map(|n| n.1).sum()
        };
        at.map(|at| at + slept(at))
    }

    /// Its node's machine slept since then, for so long: but for the clock on the wall, no
    /// time went by there.
    pub fn slept(&mut self, from: Secs, long: Secs) {
        for at in [&mut self.since, &mut self.loops, &mut self.stops] {
            *at = at.map(|at| at + long);
        }
        self.naps.push((from, long));
    }
}

/// A service as the server has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Service {
    /// It was not deleted.
    pub there: bool,
    pub on: bool,
    /// The node its owner put it on; `None`: that node is gone.
    pub on_node: Option<Node>,
    pub spec: Spec,
    /// When its owner last said anything of it, and when they last asked for
    /// another start: turned it on, or changed it.
    pub asked: Secs,
    pub begun: Secs,
    /// What the server last took from a node.
    pub seen: Option<Seen>,
    /// The node that holds a key for it.
    pub key: Option<Node>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seen {
    pub node: Node,
    /// `None`: it does not run there.
    pub process: Option<u64>,
    pub stopping: bool,
    /// All its node said, where that is looked at.
    pub doing: Option<Doing>,
}
