//! Child processes: every program axe starts goes through [`Start`], which
//! records its start and its end. It says what kind of program it is
//! ([`Program`]), never which file, arguments or folder.
use std::ops::{Deref, DerefMut};
use std::os::unix::process::ExitStatusExt;
use std::process::{Command, ExitStatus, Output};
use std::time::Instant;

use super::names::{Outcome, Program};

/// [`std::process::Command`]'s ways to start a program, recorded.
/// `tests/layering.rs` refuses the plain ones in the crates' sources.
pub trait Start {
    fn spawn_as(&mut self, program: Program) -> std::io::Result<Child>;
    fn output_as(&mut self, program: Program) -> std::io::Result<Output>;
    fn status_as(&mut self, program: Program) -> std::io::Result<ExitStatus>;
}

impl Start for Command {
    fn spawn_as(&mut self, program: Program) -> std::io::Result<Child> {
        let started = Instant::now();
        let r = self.spawn();
        opened(program, started, r.is_ok());
        Ok(Child {
            inner: Some(r?),
            program,
            started,
            seen: false,
        })
    }

    fn output_as(&mut self, program: Program) -> std::io::Result<Output> {
        let started = Instant::now();
        let r = self.output();
        opened(program, started, r.is_ok());
        let out = r?;
        ended(program, started, Some(out.status));
        Ok(out)
    }

    fn status_as(&mut self, program: Program) -> std::io::Result<ExitStatus> {
        let started = Instant::now();
        let r = self.status();
        opened(program, started, r.is_ok());
        let status = r?;
        ended(program, started, Some(status));
        Ok(status)
    }
}

fn opened(program: Program, started: Instant, ok: bool) {
    if ok {
        super::child_started(program);
    } else {
        super::child_ended(program, started.elapsed(), Outcome::NotStarted, 0);
    }
}

/// Records how a child ended; `None`: axe did not see it.
pub fn ended(program: Program, started: Instant, status: Option<ExitStatus>) {
    let (outcome, exit) = match status {
        None => (Outcome::Unknown, 0),
        Some(s) => match (s.code(), s.signal()) {
            (Some(0), _) => (Outcome::Ok, 0),
            (Some(c), _) => (Outcome::Failed, c),
            (None, signal) => (Outcome::Killed, signal.unwrap_or(0)),
        },
    };
    super::child_ended(program, started.elapsed(), outcome, exit.unsigned_abs());
}

/// A [`std::process::Child`] whose end is recorded once, by whichever call
/// sees it first, or when it is dropped.
#[derive(Debug)]
pub struct Child {
    /// `None` only once [`Child::wait_with_output`] took it.
    inner: Option<std::process::Child>,
    program: Program,
    started: Instant,
    seen: bool,
}

impl Child {
    /// Records `status` as this child's end, for a caller that reaped it
    /// itself (`wait4`).
    pub fn reaped(&mut self, status: Option<ExitStatus>) {
        if !std::mem::replace(&mut self.seen, true) {
            ended(self.program, self.started, status);
        }
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<ExitStatus>> {
        let r = self.deref_mut().try_wait()?;
        if r.is_some() {
            self.reaped(r);
        }
        Ok(r)
    }

    pub fn wait(&mut self) -> std::io::Result<ExitStatus> {
        let r = self.deref_mut().wait()?;
        self.reaped(Some(r));
        Ok(r)
    }

    pub fn wait_with_output(mut self) -> std::io::Result<Output> {
        let inner = self.inner.take().expect("only this call takes it");
        let out = inner.wait_with_output();
        self.reaped(out.as_ref().ok().map(|o| o.status));
        out
    }
}

impl Deref for Child {
    type Target = std::process::Child;
    fn deref(&self) -> &Self::Target {
        self.inner
            .as_ref()
            .expect("only `wait_with_output` takes it")
    }
}

impl DerefMut for Child {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.inner
            .as_mut()
            .expect("only `wait_with_output` takes it")
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        if !self.seen {
            // A status it already has, or an exit nobody looked at.
            let status = self.inner.as_mut().and_then(|c| c.try_wait().ok()?);
            self.reaped(status);
        }
    }
}
