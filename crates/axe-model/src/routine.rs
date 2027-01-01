//! **Routine**: when does it make a task, and only one each time?
//!
//! | | |
//! |---|---|
//! | States | On, paused, archived |
//! | Actions | save, pause, go on, archive, ask for a task by hand, look at the clock |
//! | Announces | it made a task ([`crate::task::Made`]) |
//! | Reacts to | nothing |
//! | Rules | One task for each time it is due; of several times missed, only the last. None for a time while it was paused. A request by hand makes one task, however often it is said ([`crate::retry`]). An archived one makes nothing new. A task keeps how the routine read when it was made. |
//! | Leaves out | Time zones and cron lines but "every so many minutes"; what the task is told to do |
use crate::retry::{Known, Memory};
use crate::Secs;

/// How far into an hour the time 0 is: a routine goes by the clock on the
/// wall.
pub const INTO_THE_HOUR: Secs = 2800;

#[derive(Debug, Clone)]
pub struct Routine {
    /// Whose queue its tasks go to.
    pub queue: usize,
    /// Seconds from one time to the next: whole minutes, a part of an hour.
    pub every: Secs,
    /// How often it was saved.
    pub version: u32,
    pub on: bool,
    pub archived: bool,
    pub next: Secs,
    /// The task each request by hand got.
    asked: Memory<u32, (), usize>,
}

impl Routine {
    pub fn new(queue: usize, every: Secs, now: Secs) -> Routine {
        Routine {
            queue,
            every,
            version: 1,
            on: true,
            archived: false,
            next: after(every, now),
            asked: Memory::default(),
        }
    }

    /// Saved again. False: it is archived.
    pub fn save(&mut self, every: Secs, now: Secs) -> bool {
        if self.archived {
            return false;
        }
        self.version += 1;
        if every != self.every {
            (self.every, self.next) = (every, after(every, now));
        }
        true
    }

    /// Paused, or going on. False: it is archived.
    pub fn turn(&mut self, on: bool, now: Secs) -> bool {
        if self.archived {
            return false;
        }
        if on && !self.on {
            self.next = after(self.every, now);
        }
        self.on = on;
        true
    }

    pub fn archive(&mut self) -> bool {
        if self.archived {
            return false;
        }
        (self.on, self.archived) = (false, true);
        true
    }

    pub fn due(&self, now: Secs) -> bool {
        self.on && self.next <= now
    }

    /// The clock was looked at while it was due: the time it makes a task
    /// for.
    pub fn fire(&mut self, now: Secs) -> Secs {
        self.next = after(self.every, now);
        self.next - self.every
    }

    /// Request `key` by hand. `None`: it makes nothing any more.
    pub fn ask(&self, key: u32) -> Option<Known<usize>> {
        match self.asked.look(&key, &()) {
            Known::New if self.archived => None,
            known => Some(known),
        }
    }

    pub fn made(&mut self, key: u32, task: usize) {
        self.asked.keep(key, (), task);
    }
}

/// The first time after `now`.
pub(crate) fn after(every: Secs, now: Secs) -> Secs {
    let wall = now + INTO_THE_HOUR;
    (wall / every + 1) * every - INTO_THE_HOUR
}
