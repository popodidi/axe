//! Sends what the user allowed of the local log (`telemetry/` at the top of
//! the repository says what that can be). Nothing leaves without a
//! destination and the user's answers ([`allowed`]), and no build has a
//! destination yet.
//!
//! One thread does everything here. It makes batches from the log
//! ([`batches`]), keeps them on disk ([`outbox`]) until the other side says
//! it stored them, and tries again later when it cannot be reached. Nobody
//! waits for it: not a request, not a run, not the start and not the end of
//! the process, which may come at any moment.
//!
//! - Basic: once a day, to the destination itself. A crash goes with it, or
//!   after the next start.
//! - Usage: once an hour, at a minute drawn at every start. A server sends to
//!   the destination, for its nodes and Axe (macOS) too ([`relay`]); a node
//!   sends to its server ([`through`]).
//!
//! Only the first process of a kind that shares the folder sends (slot 1 of
//! `store`); another one at the same time only records.
pub mod allowed;
mod batches;
pub(super) mod carrier;
mod outbox;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axe_telemetry::{Batch, Reply, Sender as From};
use serde::{Deserialize, Serialize};

use super::choices::{Choices, QUESTIONS};
use super::store::{self, DAY};
use super::{expand_tilde, now};
use crate::config::Telemetry;
use allowed::Allowed;
use batches::{basic, basic_line, usage, week};
pub use carrier::Answer;
use carrier::Direct;
use outbox::{hex, unhex, Kind, Lost, Outbox, Waiting};

const HOUR: u64 = 3600;
const MINUTE: u64 = 60;
/// The longest wait between two tries, unless the other side asks for more.
const BACKOFF: u64 = HOUR;
/// The longest it may ask for.
const ASKED: u64 = DAY;

/// What the sender remembers, in `state.json` beside the batches. A batch is
/// made in three steps: `making` is written, then the batches, then the state
/// with them made. Killed in between, the same ones are made again.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// The week (since 1970) `install_id` and `secret` are of.
    week: u64,
    install_id: String,
    secret: String,
    /// When the first and the last version check were made.
    first_check: Option<u64>,
    checked_at: Option<u64>,
    /// From when on Basic and Usage are allowed, as last seen. A change
    /// starts anew: nothing from the time in between is sent.
    since: [Option<u64>; 2],
    /// Runs from before this are not counted in Basic.
    basic_from: u64,
    /// Up to where the log is in batches: Unix seconds for Basic, hours
    /// since 1970 for Usage.
    basic_until: u64,
    usage_until: u64,
    making: Option<Making>,
    /// Given up and not told yet: the next batch says it.
    lost: Loss,
    /// Sending to that [`Target`] fails now, and it was said in the log.
    failing: [bool; 2],
    /// When a batch was last stored, and the newest version it was told.
    pub sent_at: Option<u64>,
    pub latest: Option<[u32; 3]>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Loss {
    batches: u32,
    events: u32,
}

impl Loss {
    fn add(&mut self, l: Lost) {
        self.batches = self.batches.saturating_add(l.batches);
        self.events = self.events.saturating_add(l.events);
    }

    fn lost(self) -> Lost {
        Lost {
            batches: self.batches,
            events: self.events,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Making {
    basic: bool,
    from: u64,
    to: u64,
    /// Basic: with the day's version check.
    due: bool,
}

impl State {
    fn install_id(&self) -> [u8; 16] {
        unhex(&self.install_id).unwrap_or_default()
    }

    /// New ids for a new week.
    fn renew(&mut self, week: u64) {
        let random = || *uuid::Uuid::new_v4().as_bytes();
        self.week = week;
        self.install_id = hex(&random());
        self.secret = hex(&[random(), random()].concat());
    }

    /// What was there. A file that is damaged is no state: all until now
    /// may have been sent, so it goes on from now. An error is one that may
    /// pass, with the state still there.
    fn read(dir: &Path, now: u64) -> std::io::Result<State> {
        use std::io::ErrorKind::{NotADirectory, NotFound};
        match std::fs::read(dir.join("state.json")) {
            Ok(b) => Ok(serde_json::from_slice(&b).unwrap_or(State {
                first_check: Some(now),
                checked_at: Some(now),
                basic_from: now,
                basic_until: now,
                usage_until: now.div_ceil(HOUR),
                ..State::default()
            })),
            Err(e) if matches!(e.kind(), NotFound | NotADirectory) => Ok(State::default()),
            Err(e) => Err(e),
        }
    }

    /// Takes back what was noted while the clock was ahead: it would stand
    /// still until that time comes.
    fn not_after(&mut self, now: u64) {
        for t in [&mut self.basic_from, &mut self.basic_until] {
            *t = now.min(*t);
        }
        for t in [&mut self.first_check, &mut self.checked_at] {
            *t = t.map(|t| now.min(t));
        }
        self.usage_until = self.usage_until.min(now.div_ceil(HOUR));
    }

    /// Notes what is allowed now; whether that changed for Basic and Usage.
    fn allow(&mut self, now: u64, allowed: Allowed) -> [bool; 2] {
        let new = [allowed.basic_since, allowed.usage_since];
        let changed = [self.since[0] != new[0], self.since[1] != new[1]];
        // Without any id yet it is the first answer, which says from when on.
        let again = self.week != 0;
        if changed[0] && again && new[0].is_some() {
            self.basic_from = now;
            self.basic_until = now;
        }
        if changed[1] && again && new[1].is_some() {
            self.usage_until = now.div_ceil(HOUR);
        }
        if self.making.is_some_and(|m| changed[usize::from(!m.basic)]) {
            self.making = None;
        }
        self.since = new;
        changed
    }
}

/// Where a batch goes from here, and what the log calls it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Target {
    Destination,
    /// This node's server.
    Server,
}

impl Target {
    fn name(self) -> &'static str {
        match self {
            Target::Destination => "to its destination",
            Target::Server => "to the axe server",
        }
    }
}

/// When the next try at a [`Target`] is.
#[derive(Debug, Clone, Copy, Default)]
struct Pace {
    tries: u32,
    wait_until: u64,
}

/// A batch on its way.
struct Upload<'a> {
    target: Target,
    kind: Kind,
    /// The week of the ids in it, if a connection may be used again for it.
    week: Option<u64>,
    bytes: &'a [u8],
}

struct Sender {
    process: &'static str,
    /// The folder of the log.
    dir: PathBuf,
    outbox: Outbox,
    max_bytes: u64,
    state: State,
    /// `state` as it is on disk.
    saved: State,
    from: From,
    random: Box<dyn FnMut() -> f64 + Send>,
    /// The second of the hour Usage is made at.
    offset: u64,
    /// When the day's version check goes out, once it is known to be due.
    check_at: Option<(u64, u64)>,
    started: u64,
    /// Crashes from before this start are still to be looked for.
    fresh: bool,
    paces: [Pace; 2],
    /// Whether the Usage of others goes on from here.
    relays: bool,
    /// Done with, but the file could not be deleted yet: not sent again.
    done: HashSet<[u8; 16]>,
}

/// A random share of 1.
fn random() -> f64 {
    let b = *uuid::Uuid::new_v4().as_bytes();
    let n = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    f64::from(n) / (f64::from(u32::MAX) + 1.0)
}

impl Sender {
    fn new(
        dir: &Path,
        process: &'static str,
        from: From,
        now: u64,
        mut random: Box<dyn FnMut() -> f64 + Send>,
    ) -> std::io::Result<Sender> {
        let outbox = Outbox::new(dir, process);
        outbox.sweep();
        // Not in the first minutes: the hour before is still being written.
        let offset = 2 * MINUTE + (random() * (HOUR - 4 * MINUTE) as f64) as u64;
        let state = State::read(&outbox.dir, now)?;
        Ok(Sender {
            process,
            dir: dir.to_path_buf(),
            saved: state.clone(),
            state,
            outbox,
            max_bytes: outbox::MAX_BYTES,
            from,
            random,
            offset,
            check_at: None,
            started: now,
            fresh: true,
            paces: Default::default(),
            relays: true,
            done: HashSet::new(),
        })
    }

    fn save(&mut self) -> anyhow::Result<()> {
        if self.state != self.saved {
            let text = serde_json::to_vec(&self.state)?;
            self.outbox.write("state.json", &text)?;
            self.saved = self.state.clone();
        }
        Ok(())
    }

    /// One look at what is due: makes at most one level's batches and sends
    /// at most one. Returns the seconds until the next look.
    fn step(
        &mut self,
        now: u64,
        allowed: Allowed,
        settle: &dyn Fn(),
        carry: &mut dyn FnMut(Upload) -> Answer,
    ) -> u64 {
        self.state.not_after(now);
        for p in &mut self.paces {
            p.wait_until = p.wait_until.min(now + ASKED + MINUTE);
        }
        // First what is off, or was: it must not be there any more.
        let changed = self.state.allow(now, allowed);
        if changed[0] || allowed.basic_since.is_none() {
            self.outbox.clear(&[Kind::Basic]);
        }
        if changed[1] || allowed.usage_since.is_none() {
            self.outbox.clear(&[Kind::Usage]);
        }
        if !self.done.is_empty() {
            for w in self.outbox.waiting() {
                if self.done.contains(&w.id) && self.outbox.remove(&w) {
                    self.done.remove(&w.id);
                }
            }
        }
        let lost = self.outbox.trim(now, self.max_bytes);
        self.state.lost.add(lost);
        // It fails on a full disk, most likely. The log is still there: once
        // there is room the same batches are made, and sending makes room.
        let _ = self.make(now, allowed, settle);
        let wait = self.send(now, allowed, carry);
        // If it cannot be written, sending goes on as before.
        let _ = self.save();
        wait
    }

    fn make(&mut self, now: u64, allowed: Allowed, settle: &dyn Fn()) -> anyhow::Result<()> {
        // What a killed process had begun, with the ids it had.
        if let Some(m) = self.state.making {
            return self.finish(m, allowed, now);
        }
        if allowed == Allowed::default() {
            // No id before the first answer either.
            return Ok(());
        }
        if self.state.week != week(now / DAY) {
            self.state.renew(week(now / DAY));
        }
        if let Some(since) = allowed.basic_since {
            // Nothing from before the notice.
            self.state.basic_from = self.state.basic_from.max(since);
            let from = self.state.basic_until.max(since).min(now);
            let due = self.check_due(now);
            // Crashes go out after the next start, at most once an hour.
            let after_start = self.fresh && now >= from + HOUR;
            if due || after_start {
                settle();
                self.fresh = false;
                // Whichever process does this first tells of them.
                let _ = std::fs::rename(self.dir.join(QUESTIONS), self.outbox.dir.join(QUESTIONS));
                let m = Making {
                    basic: true,
                    from,
                    to: now,
                    due,
                };
                return self.finish(m, allowed, now);
            }
        }
        if let Some(since) = allowed.usage_since {
            let hour = now / HOUR;
            // Only whole hours after the yes, and of those the log still has.
            let kept = hour.saturating_sub(store::KEEP / HOUR);
            let from = self.state.usage_until.max(since.div_ceil(HOUR));
            let from = from.max(kept).min(hour);
            if hour > from && now % HOUR >= self.offset {
                settle();
                let m = Making {
                    basic: false,
                    from,
                    to: hour,
                    due: false,
                };
                return self.finish(m, allowed, now);
            }
        }
        Ok(())
    }

    /// Whether the day's version check goes out now. The first ever does
    /// within a minute; later ones soon after a start, or some time in the
    /// first hours of the day, so that installs do not all come at once.
    fn check_due(&mut self, now: u64) -> bool {
        let day = now / DAY;
        if self.state.checked_at.is_some_and(|t| t / DAY >= day) {
            return false;
        }
        let at = match self.check_at {
            Some((of, at)) if of == day => at,
            _ => {
                let spread = match self.state.checked_at {
                    None => MINUTE,
                    Some(_) if now < self.started + HOUR => 10 * MINUTE,
                    Some(_) => 6 * HOUR,
                };
                let at = now + ((self.random)() * spread as f64) as u64;
                self.check_at = Some((day, at));
                at
            }
        };
        now >= at
    }

    fn finish(&mut self, m: Making, allowed: Allowed, now: u64) -> anyhow::Result<()> {
        self.state.making = Some(m);
        if let Err(e) = self.save() {
            self.state.making = None;
            return Err(e);
        }
        let slot = format!("{}-1", self.process);
        let mut state = self.state.clone();
        state.making = None;
        let lost = state.lost.lost();
        let (kind, made): (Kind, Vec<Batch>) = if m.basic {
            // A run's own line has the start of its hour.
            let since = state.checked_at.unwrap_or(m.from).min(m.from);
            let since = since / HOUR * HOUR;
            let mut lines = store::read_slot(&self.dir, &slot, since, m.to, basic_line);
            lines.extend(self.questions(m.from, m.to));
            let b = basic(
                &self.state,
                self.from,
                (m.from, m.to),
                m.due,
                allowed,
                lost,
                &lines,
            );
            state.basic_until = m.to;
            if m.due {
                state.first_check = state.first_check.or(Some(m.to));
                state.checked_at = Some(m.to);
            }
            (Kind::Basic, b.into_iter().collect())
        } else {
            let lines = store::read_slot(&self.dir, &slot, m.from * HOUR, m.to * HOUR, |_| true);
            let b = usage(&self.state, self.from, (m.from, m.to), lost, &lines);
            state.usage_until = m.to;
            (Kind::Usage, b)
        };
        if !made.is_empty() {
            state.lost = Loss::default();
        }
        let mut keep = || {
            for b in &made {
                match axe_telemetry::write(b) {
                    Ok(bytes) => self.outbox.put(now, kind, b.events.len(), &b.id, &bytes)?,
                    // Too large: no reason to stop.
                    Err(_) => state.lost.add(Lost {
                        batches: 1,
                        events: b.events.len() as u32,
                    }),
                }
            }
            anyhow::Ok(())
        };
        let kept = keep();
        let making = std::mem::replace(&mut self.state, state);
        kept.and_then(|()| self.save()).inspect_err(|_| {
            // All of them or none: they are made again, and may differ then.
            self.state = making;
            for w in self.outbox.waiting() {
                if made.iter().any(|b| b.id == w.id) {
                    self.outbox.remove(&w);
                }
            }
        })
    }

    /// The questions about Usage of `from..to` this process took.
    fn questions(&self, from: u64, to: u64) -> Vec<batches::Line> {
        let text = std::fs::read_to_string(self.outbox.dir.join(QUESTIONS)).unwrap_or_default();
        let lines = text.lines().filter_map(|l| serde_json::from_str(l).ok());
        let at = |l: &batches::Line| l.get("at").and_then(serde_json::Value::as_u64);
        lines
            .filter(|l| at(l).is_some_and(|at| (from..to).contains(&at)))
            .collect()
    }

    /// What may go out, oldest first.
    fn waiting(&self, allowed: Allowed) -> Vec<Waiting> {
        let mut all = self.outbox.waiting();
        all.retain(|w| {
            let on = match w.kind {
                Kind::Basic => allowed.basic_since.is_some(),
                Kind::Usage => allowed.usage_since.is_some(),
                Kind::Relayed => self.relays,
            };
            on && !self.done.contains(&w.id)
        });
        all
    }

    /// `w` is not needed any more.
    fn finished(&mut self, w: &Waiting) {
        if !self.outbox.remove(w) {
            self.done.insert(w.id);
        }
    }

    fn target(&self, kind: Kind) -> Target {
        match kind {
            Kind::Usage if self.process == "node" => Target::Server,
            _ => Target::Destination,
        }
    }

    fn send(&mut self, now: u64, allowed: Allowed, carry: &mut dyn FnMut(Upload) -> Answer) -> u64 {
        let next = |s: &Sender, all: &[Waiting]| {
            let waits = all.iter().map(|w| s.paces[s.target(w.kind) as usize]);
            // Often enough to see a changed answer or a new hour.
            let soonest = waits.map(|p| p.wait_until.saturating_sub(now)).min();
            soonest.unwrap_or(MINUTE).clamp(1, MINUTE)
        };
        let waiting = self.waiting(allowed);
        let due = waiting
            .iter()
            .find(|w| self.paces[self.target(w.kind) as usize].wait_until <= now);
        let Some(w) = due else {
            return next(self, &waiting);
        };
        let target = self.target(w.kind);
        let Ok(bytes) = w.read() else {
            // Gone or unreadable: it can only be given up.
            self.finished(w);
            self.given_up(w);
            return 1;
        };
        let answer = carry(Upload {
            target,
            kind: w.kind,
            week: ids_week(w.made, &bytes),
            bytes: &bytes,
        });
        let answer = match answer {
            Answer::Stored(r) if r.batch_id != w.id => Answer::Later {
                why: "the answer is about another batch",
                after: None,
            },
            a => a,
        };
        let pace = &mut self.paces[target as usize];
        let failing = &mut self.state.failing[target as usize];
        match answer {
            Answer::Stored(reply) => {
                if std::mem::take(failing) {
                    crate::info!(
                        "axe {}: telemetry is sent {} again",
                        self.process,
                        target.name()
                    );
                }
                self.state.sent_at = Some(now);
                self.state.latest = reply.latest.or(self.state.latest);
                *pace = Pace::default();
                // What piled up goes out bit by bit.
                pace.wait_until = now + 5 + ((self.random)() * 10.0) as u64;
                self.finished(w);
            }
            Answer::Refused => {
                pace.wait_until = now + MINUTE;
                self.finished(w);
                self.given_up(w);
            }
            Answer::NotYet => pace.wait_until = now + MINUTE,
            Answer::Later { why, after } => {
                pace.tries = pace.tries.saturating_add(1);
                let doubled = (MINUTE / 2) << (pace.tries - 1).min(10);
                // Between half of it and all of it, so that installs that
                // failed together do not come back together.
                let own = doubled.min(BACKOFF) as f64 * (0.5 + 0.5 * (self.random)());
                let asked = after.map(|a| a.min(ASKED));
                let asked = asked.map_or(0, |a| a + ((self.random)() * MINUTE as f64) as u64);
                pace.wait_until = now + (own as u64).max(asked).max(1);
                if !std::mem::replace(failing, true) {
                    crate::info!(
                        "axe {}: telemetry cannot be sent {} ({why}); it is kept and tried again later",
                        self.process,
                        target.name()
                    );
                }
            }
        }
        next(self, &self.waiting(allowed))
    }

    fn given_up(&mut self, w: &Waiting) {
        let mut lost = Lost::default();
        lost.add(w);
        self.state.lost.add(lost);
    }
}

/// The week of the ids in a Usage batch made or taken in at `made`. `None`
/// if they may be of the week before: such a batch gets a connection of its
/// own, or it would join an install's old id with its new one.
fn ids_week(made: u64, bytes: &[u8]) -> Option<u64> {
    let axe_telemetry::Level::Usage { hour, .. } = axe_telemetry::read(bytes).ok()?.level else {
        return None;
    };
    let of = week(made / DAY);
    (week(u64::from(hour) / 24) == of).then_some(of)
}

/// This build and machine, in names of the public list.
pub(super) fn from(process: &'static str) -> From {
    let mut v = env!("CARGO_PKG_VERSION")
        .split(['.', '-'])
        .map(|p| p.parse().unwrap_or(0));
    let mut next = || v.next().unwrap_or(0);
    From {
        app: process,
        version: [next(), next(), next()],
        release: match crate::version::build().artifact.starts_with('v') {
            true => "release",
            false => "edge",
        },
        os: std::env::consts::OS,
        arch: match std::env::consts::ARCH {
            "aarch64" => "arm64",
            a => a,
        },
    }
}

static STOP: AtomicBool = AtomicBool::new(false);
/// Where a server puts the Usage of others.
static RELAY: OnceLock<Outbox> = OnceLock::new();
/// How a node reaches its server.
type Through = Box<dyn FnMut(&[u8]) -> Answer + Send>;
static THROUGH: Mutex<Option<Through>> = Mutex::new(None);

/// Starts sending for this process, if its settings let anything out.
/// `first`: it has slot 1 of the log.
pub(super) fn start(cfg: &Telemetry, process: &'static str, first: bool) {
    let dir = expand_tilde(&cfg.dir);
    let Some(destination) = allowed::possible(cfg).filter(|_| first) else {
        if first {
            turned_off(&dir, process, now());
        }
        return;
    };
    let cfg = cfg.clone();
    let relays = process != "node" && cfg.send == crate::config::TelemetryLevel::Usage;
    let outbox = Outbox::new(&dir, process);
    match relays {
        true => drop(RELAY.set(outbox)),
        false => outbox.clear(&[Kind::Relayed]),
    }
    // If the thread cannot start, nothing is sent.
    let _ = std::thread::Builder::new()
        .name("telemetry-send".into())
        .spawn(move || {
            let mut direct = Direct::new(&destination);
            let mut sender = loop {
                match Sender::new(&dir, process, from(process), now(), Box::new(random)) {
                    Ok(s) => break s,
                    Err(_) if STOP.load(Ordering::Acquire) => return,
                    Err(_) => std::thread::sleep(Duration::from_secs(MINUTE)),
                }
            };
            sender.relays = relays;
            sender.offset = shorter(sender.offset);
            while !STOP.load(Ordering::Acquire) {
                let allowed = allowed::allowed(&cfg, &Choices::read(&dir));
                let settle = || {
                    if let Some(r) = super::on() {
                        r.flush(Duration::from_secs(5));
                    }
                };
                let wait = sender.step(now(), allowed, &settle, &mut |u| match u.target {
                    Target::Destination => direct.send(u.kind, u.week, u.bytes),
                    Target::Server => match &mut *lock(&THROUGH) {
                        Some(send) => send(u.bytes),
                        None => Answer::NotYet,
                    },
                });
                std::thread::sleep(crate::test_timer::timer(Duration::from_secs(wait)));
            }
        });
}

/// What an earlier run was allowed to send is not any more: it is deleted,
/// and what is recorded from now on is not sent later either.
fn turned_off(dir: &Path, process: &str, now: u64) {
    let outbox = Outbox::new(dir, process);
    outbox.clear(&[Kind::Basic, Kind::Usage, Kind::Relayed]);
    if let Ok(mut s) = State::read(&outbox.dir, now) {
        if s.allow(now, Allowed::default()) != [false; 2] {
            let _ = serde_json::to_vec(&s).map(|b| outbox.write("state.json", &b));
        }
    }
}

/// A wait in seconds, shortened for tests.
fn shorter(seconds: u64) -> u64 {
    crate::test_timer::timer(Duration::from_secs(seconds)).as_secs()
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// No new upload from now on. One on its way is not waited for: its batch
/// stays until the next start.
pub(super) fn stop() {
    STOP.store(true, Ordering::Release);
}

/// The node sends its Usage with `client`.
pub fn through(client: crate::client::Client) {
    *lock(&THROUGH) = Some(Box::new(move |batch| {
        client.relay(batch).map_or(
            Answer::Later {
                why: "the axe server could not be reached",
                after: None,
            },
            |(status, after, body)| carrier::judge(status, after.as_deref(), &body),
        )
    }));
}

/// What `POST /api/telemetry` answers.
pub enum Relayed {
    Kept(Reply),
    /// This server passes nothing on: try again much later.
    Off,
    /// Not a Usage batch.
    Bad(axe_telemetry::BadBatch),
    /// It could not be written.
    Full,
}

/// Takes a Usage batch of a node or Axe (macOS) to send it with the server's
/// own. The bytes go on as they came, so a newer sender loses nothing.
pub fn relay(bytes: &[u8]) -> Relayed {
    match RELAY.get().filter(|_| !STOP.load(Ordering::Acquire)) {
        Some(outbox) => relay_to(outbox, bytes, now()),
        None => Relayed::Off,
    }
}

fn relay_to(outbox: &Outbox, bytes: &[u8], now: u64) -> Relayed {
    use axe_telemetry::{BadBatch, Level};
    let b = match axe_telemetry::read(bytes) {
        Ok(b) => b,
        Err(e) => return Relayed::Bad(e),
    };
    if matches!(b.level, Level::Basic { .. }) {
        return Relayed::Bad(BadBatch::Invalid("Basic goes to its destination itself"));
    }
    // The rest is for the server's own.
    let kept = outbox.waiting();
    let others = kept.iter().filter(|w| w.kind == Kind::Relayed);
    if others.map(|w| w.bytes).sum::<u64>() + bytes.len() as u64 > outbox::MAX_RELAYED {
        return Relayed::Full;
    }
    let events = b.events.len() + b.not_known as usize;
    match outbox.put(now, Kind::Relayed, events, &b.id, bytes) {
        Ok(()) => Relayed::Kept(Reply {
            batch_id: b.id,
            latest: None,
        }),
        Err(_) => Relayed::Full,
    }
}

/// What is sent and where to, or why nothing is: for `axe telemetry inspect`
/// and the log.
pub fn describe(cfg: &Telemetry) -> String {
    let Some(to) = allowed::possible(cfg) else {
        let why = super::off_because(cfg).unwrap_or(match allowed::destination(cfg) {
            None => "no destination is set",
            Some(_) => "[telemetry] send = \"off\"",
        });
        return format!("nothing ({why})");
    };
    let choices = Choices::read(&expand_tilde(&cfg.dir));
    let a = allowed::allowed(cfg, &choices);
    let own = match (a.basic_since, a.usage_since) {
        (None, _) if choices.basic == Some(false) => "nothing (you turned it off)".into(),
        (None, _) => "nothing (the notice was not shown yet)".into(),
        (Some(_), None) => format!("Basic to {to}; not Usage"),
        (Some(_), Some(_)) => format!("Basic and Usage to {to}"),
    };
    match cfg.send {
        // Their users said yes on their own machines.
        crate::config::TelemetryLevel::Usage => format!(
            "{own}. An axe server here passes on the Usage of nodes and apps whose users allowed it"
        ),
        _ => own,
    }
}

/// When any part of Axe on this machine last had an upload stored.
pub fn last_sent(cfg: &Telemetry) -> Option<u64> {
    let dir = expand_tilde(&cfg.dir);
    // Only that field: Axe (macOS) keeps the others in its own shape.
    let of = |p: &&str| {
        let state = std::fs::read(Outbox::new(&dir, p).dir.join("state.json")).ok()?;
        serde_json::from_slice::<serde_json::Value>(&state).ok()?["sent_at"].as_u64()
    };
    store::PROCESSES.iter().filter_map(of).max()
}

/// Deletes what a kind of process that no longer runs here left, a day after
/// it would have given it up itself.
pub(super) fn prune(dir: &Path, now: u64) {
    for p in store::PROCESSES {
        let outbox = Outbox::new(dir, p);
        for w in outbox.waiting() {
            if w.made + store::KEEP + DAY <= now {
                outbox.remove(&w);
            }
        }
    }
}

/// The batches that wait to be sent, as they will be, by the process that
/// made them.
pub fn waiting(cfg: &Telemetry) -> Vec<(&'static str, serde_json::Value)> {
    let dir = expand_tilde(&cfg.dir);
    let all = store::PROCESSES.iter().flat_map(|p| {
        let batches = Outbox::new(&dir, p).waiting().into_iter();
        batches.filter_map(|w| Some((*p, axe_telemetry::read(&w.read().ok()?).ok()?.json())))
    });
    all.collect()
}

#[cfg(test)]
mod tests;
