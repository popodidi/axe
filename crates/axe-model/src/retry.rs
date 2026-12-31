//! **Retry**: did my action happen, and only once?
//!
//! | | |
//! |---|---|
//! | States | New; sent; unknown; done |
//! | Actions | send, arrive, lose, stop waiting, send again |
//! | Announces | it happened ([`Request::arrived`] says when that broke a rule) |
//! | Reacts to | nothing |
//! | Rules | A key acts once, however many copies arrive and however late. The same key gets the same answer, also after the server started again. A key stands for one request of one sender: another one under it, or another sender, is refused. |
//! | Leaves out | How long a key is remembered; a server that stops in the middle of the action |
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// Not sent yet.
    New,
    /// It waits for the answer.
    Sent,
    /// It does not wait any more, and does not know whether it happened.
    Unknown,
    /// It has the answer.
    Done,
}

/// One action, as the side that wants it sees it.
#[derive(Debug, Clone)]
pub struct Request<A> {
    pub state: State,
    /// The first answer it got.
    pub answer: Option<A>,
    /// How often the other side did it.
    acted: u32,
}

impl<A> Default for Request<A> {
    fn default() -> Self {
        Request {
            state: State::New,
            answer: None,
            acted: 0,
        }
    }
}

impl<A> Request<A> {
    pub fn name(&self) -> &'static str {
        match self.state {
            State::New => "new",
            State::Sent => "sent",
            State::Unknown => "unknown",
            State::Done => "done",
        }
    }

    /// Whether it may be sent now: once, and again while it does not know.
    pub fn sendable(&self) -> bool {
        matches!(self.state, State::New | State::Unknown)
    }

    pub fn send(&mut self) {
        assert!(self.sendable(), "it waits, or has its answer");
        self.state = State::Sent;
    }

    /// It stops waiting: what it sent was lost, or is slow.
    pub fn give_up(&mut self) {
        if self.state == State::Sent {
            self.state = State::Unknown;
        }
    }

    /// A copy reached the other side, which did it now (`acted`) or not;
    /// `heard`: its answer came back.
    pub fn arrived(&mut self, acted: bool, answer: A, heard: bool) -> Result<(), String> {
        self.acted += u32::from(acted);
        if self.acted > 1 {
            return Err("one request was done twice".into());
        }
        // An answer nobody waits for any more is dropped.
        if self.state == State::Sent {
            match heard {
                true => (self.state, self.answer) = (State::Done, Some(answer)),
                false => self.state = State::Unknown,
            }
        }
        Ok(())
    }
}

/// What the other side remembers by key. It outlives a restart.
#[derive(Debug, Clone)]
pub struct Memory<K, Q, A>(BTreeMap<K, (Q, A)>);

impl<K, Q, A> Default for Memory<K, Q, A> {
    fn default() -> Self {
        Memory(BTreeMap::new())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Known<A> {
    /// Never seen: do it.
    New,
    /// Done: the answer it had.
    Same(A),
    /// The key belongs to another request.
    Other,
}

impl<K: Ord, Q: PartialEq, A: Clone> Memory<K, Q, A> {
    pub fn look(&self, key: &K, ask: &Q) -> Known<A> {
        match self.0.get(key) {
            None => Known::New,
            Some((q, a)) if q == ask => Known::Same(a.clone()),
            Some(_) => Known::Other,
        }
    }

    pub fn knows(&self, key: &K) -> bool {
        self.0.contains_key(key)
    }

    pub fn keep(&mut self, key: K, ask: Q, answer: A) {
        self.0.insert(key, (ask, answer));
    }
}
