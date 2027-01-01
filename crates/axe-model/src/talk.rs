//! The owner on two devices and two bots who talk through one server: the
//! [`Chats`], a [`Request`] for each action that may have to be sent again,
//! and a [`Link`] to each client that follows along.
//!
//! What a client is told, in this order:
//!
//! 1. `Hello`: where its stream begins (the message it named, else the
//!    newest);
//! 2. every message after that in the chats it sees, oldest first;
//! 3. `Ready`; from then on it is told what happens, as it happens.
//!
//! So a client that connects first and loads the chats after `Hello` misses
//! nothing. A frame shows what is true when it is written, not when the
//! thing happened; a message shows its thread only from its first change on.
//! After a lost connection the client names the last message
//! it had: it gets the messages since, but not the edits, reads and changes
//! it missed, and loads the chats again for those. The server does not keep
//! a slow client's frames without end: it closes with [`RELOAD`].
//!
//! It leaves out what [`crate::chat`] and [`crate::retry`] do, and: how a
//! run gets to a node ([`crate::system`]); a run that fails and a paused bot;
//! a client that is connected and does not read.
use crate::chat::*;
use crate::coverage::Declared;
use crate::link::{Link, State as Conn};
use crate::retry::{Known, Memory, Request, State};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

/// An offer that has no answer yet is claimed within this time: a node that
/// takes longer is not part of this model.
const OFFERED: Ms = 5_000;
/// The connection fell too far behind: load again and reconnect.
pub const RELOAD: u16 = 4000;
/// The key does not work any more.
pub const GONE: u16 = 4004;
/// What may wait for one client.
pub const QUEUE: usize = 16;
/// A client not served for this long is cut by the test, before the server
/// would think it is gone.
pub const PATIENCE: Ms = 250_000;
/// A chat no step touches, archived: the owner and the first bot see it.
pub const QUIET_CHAT: Id = 1;
const CHATS: usize = 11;
const REQUESTS: usize = 6;

/// What a request is signed with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    /// The owner's two devices; the phone's key can be taken back.
    Desk,
    Phone,
    /// A bot's own key, outside any run.
    Bot(usize),
    /// The key of a run, which ends with it.
    Run(Id),
}

/// Who follows along.
pub const CLIENTS: [Key; 3] = [Key::Desk, Key::Phone, Key::Bot(0)];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ask {
    Post {
        chat: Id,
        text: String,
        reply: Option<Id>,
        buttons: bool,
    },
    Press {
        chat: Id,
        id: Id,
        data: String,
    },
    /// A message and its thread, in one.
    Start {
        chat: Id,
        text: String,
    },
    /// The thread of a message.
    Open {
        chat: Id,
        id: Id,
    },
    Edit {
        chat: Id,
        id: Id,
        text: String,
    },
    Delete {
        chat: Id,
        id: Id,
    },
    Archive {
        chat: Id,
        on: bool,
    },
    /// Whether every message wakes its bots.
    Wake {
        chat: Id,
        all: bool,
    },
    Add {
        chat: Id,
        who: Who,
    },
    Remove {
        chat: Id,
        who: Who,
    },
    Read {
        chat: Id,
        seq: Id,
    },
    /// The owner marks a chat unread, in the Inbox of another device.
    Unread {
        chat: Id,
    },
    New(Vec<Who>),
    Pair(usize),
    /// Whether one bot may reach another.
    Reach {
        from: usize,
        to: usize,
        on: bool,
    },
    /// A run asks for what came since it began.
    Take {
        run: Id,
        urgent: bool,
    },
}

impl Ask {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Ask::Post { .. } => "post",
            Ask::Press { .. } => "press",
            Ask::Start { .. } => "start a thread",
            Ask::Open { .. } => "open a thread",
            Ask::Edit { .. } => "edit",
            Ask::Delete { .. } => "delete",
            Ask::Archive { .. } => "archive",
            Ask::Wake { .. } => "wake on all",
            Ask::Add { .. } => "add",
            Ask::Remove { .. } => "remove",
            Ask::Read { .. } => "read",
            Ask::Unread { .. } => "mark unread",
            Ask::New(_) => "new chat",
            Ask::Pair(_) => "pair",
            Ask::Reach { .. } => "reach",
            Ask::Take { .. } => "take",
        }
    }

    /// It says something: it can carry a key of its own that outlives the
    /// request.
    pub fn keyed(&self) -> bool {
        matches!(
            self,
            Ask::Post { .. } | Ask::Press { .. } | Ask::Start { .. }
        )
    }

    pub(crate) fn chat(&self) -> Option<Id> {
        match *self {
            Ask::Post { chat, .. }
            | Ask::Press { chat, .. }
            | Ask::Start { chat, .. }
            | Ask::Open { chat, .. }
            | Ask::Edit { chat, .. }
            | Ask::Delete { chat, .. }
            | Ask::Archive { chat, .. }
            | Ask::Wake { chat, .. }
            | Ask::Add { chat, .. }
            | Ask::Remove { chat, .. }
            | Ask::Read { chat, .. }
            | Ask::Unread { chat } => Some(chat),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub status: u16,
    pub body: Body,
}

impl Answer {
    /// Whether the server's answer `got` is this one.
    pub fn is(&self, got: &Answer) -> bool {
        match (&got.body, &self.body) {
            (Body::Wait(s, _), Body::Wait(least, most)) => (least..=most).contains(&s),
            _ => got == self,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Body {
    /// It was refused.
    No,
    /// Refused; in so many seconds it may work: at least, and at most.
    Wait(i64, i64),
    Chat(Shown),
    Message(Message),
    Started(Message, Shown),
    Read(Id),
    Given(Vec<Given>),
    Reach(bool),
}

/// What a client is told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    /// After which message its stream begins.
    Hello(Id),
    Ready(Id),
    /// The rest name the chat, and a thread's parent and root.
    Message(Of, Message),
    Updated(Of, Message),
    Deleted(Of, Message),
    Changed(Of, Shown),
    /// The client does not see the chat any more.
    Removed(Id),
    Threaded {
        chat: Id,
        root: Id,
        thread: Shown,
    },
    Read(Of, Who, Id),
    Context(Of, usize),
}

/// A chat, and a thread's parent and root.
pub type Of = (Id, Option<(Id, Id)>);

/// The server's side of one connection.
#[derive(Debug, Clone)]
struct Feed {
    last: Id,
    /// Chats a bot was shown that it sees.
    seen: BTreeSet<Id>,
    waiting: VecDeque<Event>,
    /// Signs of the test's own that wait too: one each time any client is
    /// served.
    marks: usize,
    /// Its greeting is still to be written.
    greets: bool,
    served: Ms,
}

#[derive(Debug, Clone)]
pub struct Client {
    pub key: Key,
    pub link: Link<Frame>,
    feed: Option<Feed>,
    /// The last message it had.
    pub had: Option<Id>,
    /// What it had since it first connected.
    got: Vec<Id>,
    first: Id,
}

/// A request that may be sent more than once.
#[derive(Debug, Clone)]
pub struct Sent {
    pub key: Key,
    pub ask: Ask,
    /// The key that goes with the message, for the server to keep.
    pub own: Option<String>,
    /// The number of the request it is sent as.
    id: u64,
    pub request: Request<Answer>,
    /// Copies still on their way, by that number.
    pub copies: Vec<u64>,
    /// How often it was sent, and how often the server started since.
    sent: u32,
    restarts: u32,
}

impl Sent {
    /// The number it was last sent under.
    pub fn number(&self) -> u64 {
        self.id
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// Asked and answered at once.
    Do(Key, Ask),
    /// So many messages, with so much time between them; `same`: that all
    /// say the same.
    Burst(Key, Id, bool, usize, Ms),
    /// The owner says something in each chat with that bot, and waits until
    /// it wakes the bot.
    Each(usize),
    /// Sent, with or without a key of its own.
    Send(Key, Ask, bool),
    /// The oldest copy on its way arrives; its answer comes back or not.
    Arrive(usize, bool),
    /// The oldest copy on its way is lost.
    Lose(usize),
    GiveUp(usize),
    /// Sent again; `anew`: as a new request, with the message's own key.
    Again(usize, bool),
    /// Another request under the number of that one.
    Reuse(usize),
    /// The same request under the same number, with another key.
    Borrow(usize, Key),
    /// The server offers what is due to a node.
    Pass,
    Claim(usize, Id),
    End(Id, bool),
    Later(Ms),
    /// The node connects again.
    Relink,
    Restart,
    /// A client connects; `held`: what the server says is slow to come.
    Dial(usize, bool),
    /// The server writes what waits for the client.
    Serve(usize),
    /// The client reads so many frames.
    Hear(usize, usize),
    Cut(usize),
    /// The phone's key is taken back.
    Revoke,
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl Step {
    pub fn kind(&self) -> String {
        match self {
            Step::Do(_, a) => a.kind().into(),
            Step::Send(_, a, _) => format!("send: {}", a.kind()),
            other => {
                let s = format!("{other:?}").to_lowercase();
                s.split('(').next().unwrap().to_string()
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct Talk {
    pub chats: Chats,
    pub clients: Vec<Client>,
    pub requests: Vec<Sent>,
    /// What the server answered, by the number of the request.
    kept: Memory<u64, (Key, Ask, Option<String>), Answer>,
    numbers: u64,
    /// Runs a node was asked to start, in that order.
    pub offered: Vec<(usize, Id)>,
    /// When the first of them was.
    asked: Ms,
    /// Answers of the node to those, that the server looks at when it next
    /// has runs to offer: whether it took the run.
    answers: Vec<((usize, Id), bool)>,
    /// Offers that had nothing left to give the run: when, and how many in a
    /// row. The server does not offer those again for a moment.
    held: BTreeMap<(usize, Id), (Ms, u32)>,
    phone: bool,
    restarts: u32,
    /// What was announced since the last look.
    heard: Vec<Event>,
    steps: u64,
    /// The program everybody writes with here, and its version.
    pub program: (String, String),
}

impl Default for Talk {
    fn default() -> Self {
        Talk::new()
    }
}

/// `n` in letters: no two are the same words.
fn word(mut n: usize) -> String {
    let mut s = String::from("w");
    while n > 0 {
        s.push((b'a' + (n % 26) as u8) as char);
        n /= 26;
    }
    s
}

impl Talk {
    /// It begins with a chat for each two of them, and a quiet one.
    pub fn new() -> Talk {
        let mut talk = Talk::empty();
        let chats = &mut talk.chats;
        chats.reach.extend([(0, 1), (1, 0)]);
        let first = Who::Bot(0);
        chats.create(Who::Owner, &[first]).unwrap();
        chats.archive(Who::Owner, QUIET_CHAT, true).unwrap();
        chats.create(Who::Owner, &[first]).unwrap();
        chats.create(Who::Owner, &[Who::Bot(1)]).unwrap();
        chats.create(first, &[Who::Bot(1)]).unwrap();
        chats.news.clear();
        chats.cov = Default::default();
        talk
    }

    /// A server that nobody used yet.
    pub fn empty() -> Talk {
        let client = |key| Client {
            key,
            link: Link::new((PATIENCE / 1000) as u64),
            feed: None,
            had: None,
            got: vec![],
            first: 0,
        };
        Talk {
            chats: Chats::default(),
            clients: CLIENTS.map(client).into(),
            requests: vec![],
            kept: Memory::default(),
            numbers: 0,
            offered: vec![],
            asked: 0,
            answers: vec![],
            held: BTreeMap::new(),
            phone: true,
            restarts: 0,
            heard: vec![],
            steps: 0,
            program: ("test".into(), String::new()),
        }
    }

    pub fn who(&self, key: Key) -> Who {
        match key {
            Key::Desk | Key::Phone => Who::Owner,
            Key::Bot(b) => Who::Bot(b),
            Key::Run(r) => Who::Bot(self.chats.runs[r as usize - 1].bot),
        }
    }

    pub fn works(&self, key: Key) -> bool {
        match key {
            Key::Phone => self.phone,
            Key::Run(r) => self.chats.runs[r as usize - 1].open,
            _ => true,
        }
    }

    // --- Requests.

    /// What the server answers to a request, numbered `id`.
    pub fn ask(&mut self, key: Key, ask: &Ask, own: Option<&String>, id: Option<u64>) -> Answer {
        self.chats.acted = false;
        let no = |status| Answer {
            status,
            body: Body::No,
        };
        let works = self.works(key);
        self.chats.cov.guard("the key works", works);
        if !works {
            return no(401);
        }
        let same = (key, ask.clone(), own.cloned());
        if let Some(id) = id {
            let known = self.kept.look(&id, &same);
            self.chats
                .cov
                .guard("a number stands for one request", known != Known::Other);
            match known {
                Known::Same(a) => {
                    self.chats
                        .cov
                        .join("a request sent again has its first answer");
                    return a;
                }
                Known::Other => return no(409),
                Known::New => {}
            }
        }
        let answer = self.act(key, ask, own).unwrap_or_else(|n| match n {
            No::NotFound => no(404),
            No::Forbidden => no(403),
            No::Bad => no(400),
            No::Wait(least, most) => Answer {
                status: 429,
                body: Body::Wait(least, most),
            },
        });
        if let Some(id) = id {
            self.kept.keep(id, same, answer.clone());
        }
        answer
    }

    fn act(&mut self, key: Key, ask: &Ask, own: Option<&String>) -> Yes<Answer> {
        let who = self.who(key);
        let run = match key {
            Key::Run(r) => Some(r),
            _ => None,
        };
        let by = By { who, run };
        let client = self.program.clone();
        let c = &mut self.chats;
        if matches!(ask, Ask::Reach { .. }) {
            let owner = who == Who::Owner;
            c.check("only the owner says who reaches whom", owner, No::Forbidden)?;
        }
        let draft = |text: &String, reply, buttons| Draft {
            text: text.clone(),
            reply,
            buttons,
            key: own.cloned(),
            press: None,
            client: client.clone(),
        };
        let made = |new: bool| if new { 201 } else { 200 };
        let (status, body) = match ask {
            Ask::Post {
                chat,
                text,
                reply,
                buttons,
            } => {
                let m = c.post(by, *chat, &draft(text, *reply, *buttons))?;
                (201, Body::Message(m))
            }
            Ask::Press { chat, id, data } => {
                let m = c.press(by, *chat, *id, data, own.cloned(), client.clone())?;
                (201, Body::Message(m))
            }
            Ask::Start { chat, text } => {
                let (m, t, new) = c.start(by, *chat, &draft(text, None, false))?;
                (made(new), Body::Started(m, t))
            }
            Ask::Open { chat, id } => {
                let (t, new) = c.open(who, *chat, *id)?;
                (made(new), Body::Chat(t))
            }
            Ask::Edit { chat, id, text } => (200, Body::Message(c.edit(who, *chat, *id, text)?)),
            Ask::Delete { chat, id } => (200, Body::Message(c.delete(who, *chat, *id)?)),
            Ask::Archive { chat, on } => (200, Body::Chat(c.archive(who, *chat, *on)?)),
            Ask::Wake { chat, all } => (200, Body::Chat(c.wake_on_all(who, *chat, *all)?)),
            Ask::Add { chat, who: m } => (200, Body::Chat(c.add(who, *chat, *m)?)),
            Ask::Remove { chat, who: m } => (200, Body::Chat(c.remove(who, *chat, *m)?)),
            Ask::Read { chat, seq } => (200, Body::Read(c.mark_read(who, *chat, *seq)?)),
            Ask::Unread { chat } => (200, Body::Read(c.mark_unread(who, *chat)?)),
            Ask::New(with) => (201, Body::Chat(c.create(who, with)?)),
            Ask::Pair(bot) => (200, Body::Chat(c.pair(who, *bot)?)),
            Ask::Reach { from, to, on } => {
                let changed = match on {
                    true => c.reach.insert((*from, *to)),
                    false => c.reach.remove(&(*from, *to)),
                };
                c.acted = changed;
                (made(*on && changed), Body::Reach(changed))
            }
            Ask::Take { run, urgent } => {
                let given = c.take(*run, *urgent);
                c.acted = !given.is_empty();
                (200, Body::Given(given))
            }
        };
        Ok(Answer { status, body })
    }

    /// The text of the next message in a row of `same` ones or not.
    pub fn text(&self, same: bool) -> String {
        let n = self.chats.newest() as usize;
        match same {
            // Capitals, spaces and counters make no difference.
            true if n.is_multiple_of(2) => format!("Still  here {n}"),
            true => format!("still here {n}"),
            false => word(n + 1),
        }
    }

    /// The copy of request `i` that arrives next: as which request.
    pub fn arrives(&self, i: usize) -> u64 {
        self.requests[i].copies[0]
    }

    /// A copy arrived: what the server answers. `heard`: so does its sender.
    pub fn arrive(&mut self, i: usize, heard: bool) -> Result<Answer, String> {
        let s = self.requests[i].clone();
        let id = s.copies[0];
        let answer = self.ask(s.key, &s.ask, s.own.as_ref(), Some(id));
        let (acted, now) = (self.chats.acted, self.restarts);
        let cov = &mut self.chats.cov;
        if s.request.state != State::Sent {
            cov.fault("a copy arrives when nobody waits for it");
        } else if !heard {
            cov.fault("the answer is lost");
        }
        if s.sent > 1 && s.restarts < now && !acted {
            cov.fault("the server starts again before a request is sent again");
        }
        let r = &mut self.requests[i];
        r.copies.remove(0);
        let was = r.request.name();
        r.request.arrived(acted, answer.clone(), heard)?;
        let to = r.request.name();
        let how = if heard { "answer" } else { "lose the answer" };
        self.chats.cov.moved("request", was, how, to);
        Ok(answer)
    }

    /// Another key sends request `i` under its number: it does not get the
    /// answer that is kept.
    pub fn borrow(&mut self, i: usize, key: Key) -> Answer {
        let s = self.requests[i].clone();
        if self.works(key) {
            self.chats
                .cov
                .join("another key does not get the answer to a request");
        }
        self.ask(key, &s.ask, s.own.as_ref(), Some(s.id))
    }

    // --- Clients.

    fn of(&self, chat: Id) -> Of {
        (chat, self.chats.thread_of(chat))
    }

    /// The messages after the last one that the client sees.
    fn catch_up(&self, who: Who, f: &mut Feed) -> Vec<Frame> {
        let mut out = vec![];
        for id in f.last + 1..=self.chats.newest() {
            let Some(m) = self.chats.message(id) else {
                continue;
            };
            if self.chats.sees(who, m.chat) {
                f.last = id;
                out.push(Frame::Message(self.of(m.chat), m.clone()));
            }
        }
        out
    }

    /// What event `e` says to `who`, now.
    fn frames(&mut self, who: Who, f: &mut Feed, e: Event) -> Vec<Frame> {
        let c = &self.chats;
        let chat = e.chat();
        let (sees, of) = (c.sees(who, chat), self.of(chat));
        let mut out = vec![];
        match e {
            Event::Posted { id, .. } if id > f.last => out = self.catch_up(who, f),
            Event::Changed { .. } if sees => {
                if who != Who::Owner && f.seen.insert(chat) {
                    self.chats.cov.join("a new chat is shown to its bot");
                }
                out.push(Frame::Changed(of, self.chats.show(who, chat)));
            }
            Event::Changed { .. } if f.seen.remove(&chat) => {
                self.chats.cov.join("a bot taken out is told so");
                out.push(Frame::Removed(chat));
            }
            _ if !sees => {}
            // One it has not had yet comes as it is then.
            Event::Updated { id, .. } if id <= f.last => {
                out.push(Frame::Updated(of, c.read_message(who, id)));
            }
            Event::Deleted { id, .. } if id <= f.last => {
                out.push(Frame::Deleted(of, c.read_message(who, id)));
            }
            // It may be out of the thread by now.
            Event::Threaded { thread, .. } if !c.sees(who, thread) => {
                self.chats
                    .cov
                    .join("a new thread is not shown to a bot that left it");
            }
            Event::Threaded { thread, root, .. } => {
                let thread = c.show(who, thread);
                out.push(Frame::Threaded { chat, root, thread });
            }
            Event::Read { who, seq, .. } => out.push(Frame::Read(of, who, seq)),
            Event::Context { bot, .. } => out.push(Frame::Context(of, bot)),
            _ => {}
        }
        out
    }

    /// Whether the client's key lets it connect.
    pub fn dial(&mut self, i: usize) -> bool {
        let key = self.clients[i].key;
        let (who, ok) = (self.who(key), self.works(key));
        self.chats.cov.guard("the client's key works", ok);
        let was = self.clients[i].link.name();
        if !ok {
            self.clients[i].link.refuse();
            self.moved(i, was, "refuse");
            return false;
        }
        let (newest, now) = (self.chats.newest(), self.chats.now);
        let seen = self
            .chats
            .ids()
            .filter(|c| self.chats.sees(who, *c))
            .collect();
        let feed = Feed {
            last: self.clients[i].had.unwrap_or(newest),
            seen: match who {
                Who::Owner => BTreeSet::new(),
                _ => seen,
            },
            waiting: VecDeque::new(),
            marks: 0,
            greets: true,
            served: now,
        };
        let c = &mut self.clients[i];
        c.link.connect((now / 1000) as u64);
        if c.had.is_none() {
            (c.had, c.first) = (Some(newest), newest);
        }
        c.feed = Some(feed);
        self.moved(i, was, "connect");
        true
    }

    fn moved(&mut self, i: usize, was: &str, how: &str) {
        let to = self.clients[i].link.name();
        self.chats.cov.moved("link", was, how, to);
    }

    pub fn connected(&self, i: usize) -> bool {
        self.clients[i].link.connected()
    }

    /// The server wrote to the client all it had for it, and `closed` the
    /// connection or not: whether it may have, and what it must have written.
    /// (Closed with [`RELOAD`], it may have written less of it.)
    pub fn serve(&mut self, i: usize, closed: Option<u16>) -> Result<Vec<Frame>, String> {
        let who = self.who(self.clients[i].key);
        let works = self.works(self.clients[i].key);
        let (must, may) = self.behind(i);
        let mut f = self.clients[i].feed.take().expect("a connection");
        let n = f.waiting.len();
        for other in self.clients.iter_mut().filter_map(|c| c.feed.as_mut()) {
            other.marks += 1;
        }
        f.marks = 0;
        let fits = match closed {
            Some(RELOAD) => may,
            Some(GONE) => !works,
            Some(_) => false,
            None => works && !must,
        };
        if !fits {
            return Err(format!(
                "client {i} was closed with {closed:?}; {n} waited, its key works: {works}"
            ));
        }
        let mut want = vec![];
        if f.greets {
            want.push(Frame::Hello(f.last));
            want.extend(self.catch_up(who, &mut f));
            want.push(Frame::Ready(f.last));
            f.greets = false;
            if !f.waiting.is_empty() {
                self.chats
                    .cov
                    .fault("something happens while a client connects");
            }
        }
        if closed.is_none() {
            while let Some(e) = f.waiting.pop_front() {
                want.extend(self.frames(who, &mut f, e));
            }
        }
        let now = self.chats.now;
        let was = self.clients[i].link.name();
        match closed {
            None => {
                f.served = now;
                let c = &mut self.clients[i];
                for w in &want {
                    c.link.tell(w.clone(), (now / 1000) as u64, false);
                }
                c.feed = Some(f);
            }
            Some(RELOAD) => {
                self.chats.cov.fault("a client falls behind");
                self.clients[i].link.cut();
                self.moved(i, was, "reload");
            }
            Some(_) => {
                self.clients[i].link.refuse();
                self.moved(i, was, "refuse");
            }
        }
        Ok(want)
    }

    /// Whether so much waits for the client that the server must close the
    /// connection, and whether it may.
    pub fn behind(&self, i: usize) -> (bool, bool) {
        let f = self.clients[i].feed.as_ref().expect("a connection");
        // The server may put signs of its own between them.
        let (n, marks) = (f.waiting.len(), f.marks + 1);
        (n + marks > QUEUE, 2 * n + marks > QUEUE)
    }

    fn hear(&mut self, i: usize, n: usize) -> Result<(), String> {
        let was = self.clients[i].link.name();
        for _ in 0..n {
            let Some(frame) = self.read(i) else { break };
            if let Frame::Message(_, m) = frame {
                let c = &mut self.clients[i];
                if c.had.is_some_and(|had| had >= m.id) {
                    return Err(format!("client {i} was told of message {} again", m.id));
                }
                c.had = Some(m.id);
                c.got.push(m.id);
            }
        }
        self.moved(i, was, "ready");
        Ok(())
    }

    /// The client reads its next frame.
    pub fn read(&mut self, i: usize) -> Option<Frame> {
        let now = (self.chats.now / 1000) as u64;
        let link = &mut self.clients[i].link;
        let frame = link.read(now)?.message;
        if let Frame::Ready(_) = frame {
            link.spoken();
        }
        Some(frame)
    }

    /// Whether the server has something to write to the client.
    pub fn waits(&self, i: usize) -> bool {
        let feed = self.clients[i].feed.as_ref();
        feed.is_some_and(|f| f.greets || !f.waiting.is_empty())
    }

    fn cut(&mut self, i: usize) {
        let was = self.clients[i].link.name();
        let c = &mut self.clients[i];
        c.feed = None;
        if !c.link.cut().is_empty() {
            self.chats.cov.fault("frames are lost with the connection");
        }
        self.moved(i, was, "cut");
    }

    /// The server's nodes were asked to start those runs.
    pub fn passed(&mut self, seen: &[(usize, Id)]) -> Result<(), String> {
        let want = self.offer();
        match seen == want {
            true => Ok(()),
            false => Err(format!(
                "runs are due for {want:?}, the server offers {seen:?}"
            )),
        }
    }

    /// The runs the server asks its nodes to start now.
    pub fn offer(&mut self) -> Vec<(usize, Id)> {
        for (o, took) in std::mem::take(&mut self.answers) {
            let before = self.held.remove(&o).map_or(0, |(_, n)| n);
            if !took {
                self.held.insert(o, (self.chats.now, before + 1));
            }
        }
        let now = self.chats.now;
        // A second, then twice as long each time; forgotten a minute later.
        let until = |(at, n): &(Ms, u32)| at + (1000 << (n - 1).min(6)).min(MINUTE);
        self.held.retain(|_, h| now < until(h) + MINUTE);
        let mut want = vec![];
        for bot in 0..BOTS {
            let held = self
                .held
                .iter()
                .filter(|(o, h)| o.0 == bot && now < until(h));
            let held = held.map(|(o, _)| o.1).collect();
            let due = self.chats.due(bot, &self.offered, &held);
            want.extend(due.into_iter().map(|c| (bot, c)));
        }
        if self.offered.is_empty() {
            self.asked = self.chats.now;
        }
        self.offered.extend(&want);
        want
    }

    pub fn claim(&mut self, bot: usize, chat: Id) -> Option<(Id, Vec<Given>)> {
        self.offered.retain(|o| *o != (bot, chat));
        let run = self.chats.claim(bot, chat);
        self.answers.push(((bot, chat), run.is_some()));
        run
    }

    /// Clients the test cuts before so much time passes.
    pub fn sleepers(&self, ms: Ms) -> Vec<usize> {
        let late = |c: &Client| {
            let f = c.feed.as_ref();
            f.is_some_and(|f| self.chats.now + ms - f.served > PATIENCE)
        };
        (0..self.clients.len())
            .filter(|i| late(&self.clients[*i]))
            .collect()
    }

    // --- Steps.

    /// Everything a step does that needs no answer of the server.
    pub fn take(&mut self, step: &Step) -> Result<(), String> {
        match step {
            Step::Send(key, ask, own) => {
                self.numbers += 1;
                let mut request = Request::default();
                request.send();
                self.chats.cov.moved("request", "new", "send", "sent");
                self.requests.push(Sent {
                    key: *key,
                    ask: ask.clone(),
                    // Most are keys that others use too: such a one stands
                    // for one message of one sender in one chat.
                    own: own.then(|| match self.numbers % 4 {
                        n @ (0..=2) => format!("shared-{}", n % 2),
                        _ => format!("k{}", self.numbers),
                    }),
                    id: self.numbers,
                    request,
                    copies: vec![self.numbers],
                    sent: 1,
                    restarts: self.restarts,
                });
            }
            Step::Lose(i) => {
                self.requests[*i].copies.remove(0);
                self.chats.cov.fault("a request is lost");
            }
            Step::GiveUp(i) => {
                self.requests[*i].request.give_up();
                self.chats
                    .cov
                    .moved("request", "sent", "give up", "unknown");
            }
            Step::Again(i, anew) => {
                self.numbers += 1;
                let r = &mut self.requests[*i];
                if *anew {
                    r.id = self.numbers;
                }
                r.request.send();
                r.sent += 1;
                r.copies.push(r.id);
                self.chats
                    .cov
                    .moved("request", "unknown", "send again", "sent");
            }
            Step::End(run, clean) => {
                self.chats.end(*run, *clean);
                if !clean {
                    self.chats.cov.fault("a run is cut off");
                }
            }
            Step::Later(ms) => {
                for i in self.sleepers(*ms) {
                    self.cut(i);
                }
                self.chats.now += ms;
            }
            Step::Relink => {
                self.answers.clear();
                self.held.clear();
                self.chats.cov.fault("the node connects again");
            }
            Step::Restart => {
                self.answers.clear();
                self.held.clear();
                for i in 0..self.clients.len() {
                    if self.connected(i) {
                        self.cut(i);
                    }
                }
                self.restarts += 1;
                self.chats.cov.fault("the server starts again");
            }
            Step::Hear(i, n) => self.hear(*i, *n)?,
            Step::Cut(i) => self.cut(*i),
            Step::Revoke => {
                self.phone = false;
                self.chats.now += 1000;
            }
            _ => {}
        }
        Ok(())
    }

    /// The step is done: what it announced goes to every client that is
    /// connected.
    pub fn settle(&mut self) {
        for e in std::mem::take(&mut self.chats.news) {
            self.heard.push(e);
            for f in self.clients.iter_mut().filter_map(|c| c.feed.as_mut()) {
                f.waiting.push_back(e);
            }
        }
        self.steps += 1;
    }

    /// What every reader is shown of each chat.
    pub fn views(&self) -> Vec<(Who, Shown, Vec<Message>)> {
        let mut out = vec![];
        for who in [Who::Owner, Who::Bot(0), Who::Bot(1)] {
            for s in self.chats.list(who) {
                let log = self.chats.read_log(who, s.id);
                out.push((who, s, log));
            }
        }
        out
    }

    /// Every change in what a reader is shown must have been announced: with
    /// an event of the chat, of its parent, or of a thread in it.
    pub fn announced(&mut self, before: &[(Who, Shown, Vec<Message>)]) -> Result<(), String> {
        let heard = std::mem::take(&mut self.heard);
        let after = self.views();
        let near = |chat: Id| {
            let parent = self.chats.thread_of(chat).map(|(p, _)| p);
            heard.iter().any(|e| {
                let of = self.chats.thread_of(e.chat()).map(|(p, _)| p);
                e.chat() == chat || Some(e.chat()) == parent || of == Some(chat)
            })
        };
        let changed = after.iter().filter(|a| !before.contains(a));
        let gone = before.iter().filter(|b| {
            let same = |a: &&(Who, Shown, Vec<Message>)| a.0 == b.0 && a.1.id == b.1.id;
            !after.iter().any(|a| same(&a))
        });
        for (who, s, _) in changed.chain(gone) {
            if !near(s.id) {
                return Err(format!(
                    "chat {} changed for {who}, and nothing says so: {heard:?}",
                    s.id
                ));
            }
        }
        Ok(())
    }

    /// The reader and the chat to look at after this step, in turn; and
    /// whether at all of its chats too.
    pub fn look(&self, step: &Step) -> (Key, Id, bool) {
        let turn = self.steps as usize;
        let key = [Key::Desk, Key::Bot(0), Key::Bot(1)][turn % 3];
        let near = match step {
            Step::Do(_, a) | Step::Send(_, a, _) => a.chat(),
            Step::Burst(_, c, ..) | Step::Claim(_, c) => Some(*c),
            _ => None,
        };
        let all: Vec<Id> = self.chats.ids().collect();
        let any = all[turn / 3 % all.len()];
        (key, near.unwrap_or(any), turn.is_multiple_of(7))
    }

    /// No bot runs, and none will.
    pub fn rests(&self) -> bool {
        let c = &self.chats;
        !c.runs.iter().any(|r| r.open) && !c.wakes.iter().any(|w| w.taken.is_none())
    }

    /// The open chats of the owner and `bot`.
    pub fn with(&self, bot: usize) -> Vec<Id> {
        let c = &self.chats;
        let both = |id: &Id| {
            let all = [Who::Owner, Who::Bot(bot)];
            all.iter().all(|w| c.is_member(*id, *w)) && !c.is_archived(*id)
        };
        c.ids().filter(both).collect()
    }

    fn key_can(&self, key: Key) -> bool {
        match key {
            Key::Run(r) => r as usize <= self.chats.runs.len(),
            _ => true,
        }
    }

    fn ask_can(&self, key: Key, a: &Ask) -> bool {
        if !self.key_can(key) {
            return false;
        }
        let there = |c: Id| c != QUIET_CHAT && self.chats.ids().any(|x| x == c);
        let own = match (a, key) {
            (Ask::Take { run, .. }, Key::Run(r)) => *run == r && self.works(key),
            (Ask::Take { .. }, _) => false,
            (Ask::New(_) | Ask::Pair(_) | Ask::Open { .. } | Ask::Start { .. }, _) => {
                self.chats.ids().count() < CHATS
            }
            _ => true,
        };
        own && a.chat().is_none_or(there)
    }

    pub fn can(&self, step: &Step) -> bool {
        let on = |i: &usize| self.connected(*i);
        let request = |i: &usize| self.requests.get(*i);
        match step {
            Step::Do(k, a) => self.ask_can(*k, a),
            Step::Send(k, a, own) => {
                let few = self.requests.len() < REQUESTS;
                few && self.ask_can(*k, a) && (!own || a.keyed())
            }
            Step::Burst(k, c, _, n, gap) => {
                let there = *c != QUIET_CHAT && self.chats.ids().any(|x| x == *c);
                there && self.key_can(*k) && self.can(&Step::Later(*n as Ms * gap))
            }
            Step::Each(b) => !self.with(*b).is_empty() && self.can(&Step::Later(QUIET)),
            Step::Arrive(i, _) | Step::Lose(i) => request(i).is_some_and(|r| !r.copies.is_empty()),
            Step::GiveUp(i) => request(i).is_some_and(|r| r.request.state == State::Sent),
            Step::Again(i, anew) => request(i)
                .is_some_and(|r| r.request.state == State::Unknown && (!anew || r.own.is_some())),
            Step::Reuse(i) => {
                request(i).is_some_and(|r| r.sent == 1 && r.copies.is_empty() && self.works(r.key))
            }
            // What only some keys may ask at all is refused before that.
            Step::Borrow(i, k) => request(i).is_some_and(|r| {
                let any = !matches!(r.ask, Ask::Reach { .. } | Ask::Take { .. });
                any && *k != r.key && self.kept.knows(&r.id)
            }),
            Step::Pass => true,
            Step::Claim(b, c) => self.offered.contains(&(*b, *c)),
            Step::End(r, _) => self.chats.runs.get(*r as usize - 1).is_some_and(|r| r.open),
            // An offer waits only so long, which is no rule of this model.
            Step::Later(ms) => {
                self.offered.is_empty() || self.chats.now + ms - self.asked < OFFERED
            }
            Step::Relink | Step::Restart => self.offered.is_empty(),
            Step::Dial(i, _) => !on(i) && *i < self.clients.len(),
            Step::Serve(i) | Step::Cut(i) => on(i),
            Step::Hear(i, _) => !self.clients[*i].link.down.is_empty(),
            Step::Revoke => self.phone,
        }
    }

    /// The steps that can be taken now, with their weights.
    pub fn steps(&self) -> Vec<(u64, Step)> {
        let c = &self.chats;
        let mut out: Vec<(u64, Step)> = vec![];
        let mut keys = vec![
            (4, Key::Desk),
            (1, Key::Phone),
            (3, Key::Bot(0)),
            (3, Key::Bot(1)),
        ];
        for (i, r) in c
            .runs
            .iter()
            .enumerate()
            .rev()
            .filter(|(i, r)| r.open || i + 1 == c.runs.len())
        {
            keys.push((if r.open { 14 } else { 1 }, Key::Run(i as Id + 1)));
        }
        let mut asks: Vec<(u64, Key, Ask)> = vec![];
        for (w, key) in keys {
            let who = self.who(key);
            let home = match key {
                Key::Run(r) => Some(c.runs[r as usize - 1].chat),
                _ => None,
            };
            for chat in c.ids().filter(|c| *c != QUIET_CHAT) {
                // Mostly where they belong.
                let w = match (c.is_member(chat, who), home) {
                    (true, Some(h)) if h == chat => 6 * w,
                    (true, None) => 4 * w,
                    (true, _) => w,
                    (false, _) => 1,
                };
                let log = c.log(chat);
                let last = log.last().copied();
                let mut add = |n: u64, a: Ask| asks.push((w * n, key, a));
                let post = |text: String, reply, buttons| Ask::Post {
                    chat,
                    text,
                    reply,
                    buttons,
                };
                add(8, post(self.text(false), None, false));
                add(3, post(self.text(true), None, false));
                add(3, post(self.text(false), None, true));
                // Names matter most where nothing else wakes.
                let named = if c.wakes_on_all(chat) { 1 } else { 6 };
                for name in ["@bo", "@adam @ada,", "@boa", "@adam"] {
                    let text = format!("{name} {}", self.text(false));
                    add(named, post(text, None, false));
                }
                add(
                    3,
                    Ask::Start {
                        chat,
                        text: self.text(false),
                    },
                );
                for (n, id) in log.iter().rev().take(4).enumerate() {
                    let id = *id;
                    let m = c.message(id).unwrap();
                    let near = if n == 0 { 2 } else { 1 };
                    // It matters most where only a name or a reply wakes.
                    let reply = if c.wakes_on_all(chat) { near } else { 8 * near };
                    add(reply, post(self.text(false), Some(id), false));
                    add(near, Ask::Open { chat, id });
                    let gone = if m.edited.is_some() { 5 * near } else { near };
                    add(gone, Ask::Delete { chat, id });
                    let text = self.text(false);
                    add(near, Ask::Edit { chat, id, text });
                    let button = if m.buttons { 6 } else { 1 };
                    add(
                        button,
                        Ask::Press {
                            chat,
                            id,
                            data: "yes".into(),
                        },
                    );
                    if m.buttons {
                        add(
                            1,
                            Ask::Press {
                                chat,
                                id,
                                data: "maybe".into(),
                            },
                        );
                    }
                }
                // Not in this chat: of another one, or not there at all.
                let other = (1..=c.newest()).rev().find(|id| !log.contains(id));
                for id in [other.unwrap_or(1), c.newest() + 9] {
                    let text = self.text(false);
                    add(1, post(self.text(false), Some(id), false));
                    add(1, Ask::Open { chat, id });
                    add(1, Ask::Delete { chat, id });
                    add(1, Ask::Edit { chat, id, text });
                    let data = "yes".into();
                    add(1, Ask::Press { chat, id, data });
                }
                let on = !c.is_archived(chat);
                add(if on { 1 } else { 8 }, Ask::Archive { chat, on });
                let all = !c.wakes_on_all(chat);
                add(if all { 3 } else { 1 }, Ask::Wake { chat, all });
                for member in [Who::Owner, Who::Bot(0), Who::Bot(1)] {
                    match c.is_member(chat, member) {
                        true if member == Who::Owner => add(1, Ask::Remove { chat, who: member }),
                        true => add(3, Ask::Remove { chat, who: member }),
                        false => add(
                            if log.len() > 2 { 4 } else { 2 },
                            Ask::Add { chat, who: member },
                        ),
                    }
                }
                if let Some(last) = last {
                    add(
                        3,
                        Ask::Read {
                            chat,
                            seq: last + 3,
                        },
                    );
                    add(
                        1,
                        Ask::Read {
                            chat,
                            seq: log[log.len() / 2],
                        },
                    );
                }
            }
            asks.push((3 * w, key, Ask::Pair(1)));
            asks.push((3 * w, key, Ask::Pair(0)));
            asks.push((1, key, Ask::New(vec![])));
            // A bot more often while one of them may not reach the other.
            let apart = BOTS * (BOTS - 1) - c.reach.len();
            let new = match who {
                Who::Bot(_) => 1 + 200 * apart as u64,
                Who::Owner => 1,
            };
            asks.push((new, key, Ask::New(vec![Who::Bot(1)])));
            asks.push((new, key, Ask::New(vec![Who::Bot(0)])));
            asks.push((1, key, Ask::New(vec![Who::Owner, Who::Bot(0), Who::Bot(1)])));
            for (from, to) in [(0, 1), (1, 0)] {
                let on = !c.reach.contains(&(from, to));
                let w = if who == Who::Owner { 10 * w } else { w };
                let w = if on { 2 * w } else { w };
                asks.push((w, key, Ask::Reach { from, to, on }));
            }
            if let Key::Run(run) = key {
                asks.push((6 * w, key, Ask::Take { run, urgent: false }));
                asks.push((20 * w, key, Ask::Take { run, urgent: true }));
            }
        }
        asks.retain(|(_, k, a)| self.ask_can(*k, a));
        // About half of all steps ask something.
        let total: u64 = asks.iter().map(|(w, ..)| w).sum();
        let scale = |n: u64| (total * n / 1000).max(1);
        for (w, k, a) in asks {
            // One in eight as a request that may be sent again.
            out.push((7 * w, Step::Do(k, a.clone())));
            out.push((w, Step::Send(k, a.clone(), false)));
            if a.keyed() {
                let often = matches!(a, Ask::Press { .. } | Ask::Start { .. });
                out.push((if often { 9 * w } else { 2 * w }, Step::Send(k, a, true)));
            }
        }
        for (i, r) in self.requests.iter().enumerate() {
            let w = scale(400);
            if !r.copies.is_empty() {
                out.push((w, Step::Arrive(i, true)));
                out.push((w, Step::Arrive(i, false)));
                out.push((w / 2, Step::Lose(i)));
            }
            out.push((w, Step::GiveUp(i)));
            out.push((2 * w, Step::Again(i, false)));
            out.push((2 * w, Step::Again(i, true)));
            out.push((w / 8, Step::Reuse(i)));
            for key in [Key::Desk, Key::Phone, Key::Bot(0), Key::Bot(1)] {
                out.push((w / 16, Step::Borrow(i, key)));
            }
        }
        let others = |c: Id| c != QUIET_CHAT && c.is_positive();
        for chat in c.ids().filter(|x| others(*x)) {
            let bots = (0..BOTS)
                .filter(|b| c.is_member(chat, Who::Bot(*b)))
                .count();
            if bots == 2 {
                for b in 0..BOTS {
                    out.push((
                        scale(40),
                        Step::Burst(Key::Bot(b), chat, false, PAIR_MINUTE + 1, 0),
                    ));
                    out.push((scale(20), Step::Burst(Key::Bot(b), chat, true, REPEATS, 0)));
                    out.push((scale(8), Step::Burst(Key::Bot(b), chat, false, RATE + 1, 0)));
                    // So slow that only the limit for an hour stops it.
                    let slow = MINUTE / PAIR_MINUTE as Ms + 100;
                    let hour = Step::Burst(Key::Bot(b), chat, false, PAIR_HOUR + 1, slow);
                    out.push((scale(12), hour));
                }
            }
            if c.is_member(chat, Who::Owner) {
                out.push((scale(10), Step::Burst(Key::Desk, chat, false, 4, 0)));
                out.push((scale(6), Step::Burst(Key::Desk, chat, true, RATE + 1, 0)));
                // Never quiet for long, until the bot wakes all the same.
                let gap = QUIET - 100;
                let n = (BURST * 1000 / gap) as usize + 2;
                out.push((scale(14), Step::Burst(Key::Desk, chat, false, n, gap)));
            }
        }
        out.push((scale(1500), Step::Pass));
        for (b, chat) in &self.offered {
            out.push((scale(1500), Step::Claim(*b, *chat)));
            // The message goes before the run comes for it.
            let wakes = c.wakes.iter().filter(|w| w.taken.is_none());
            for w in wakes.filter(|w| (w.bot, w.chat) == (*b, *chat)) {
                let (chat, id) = (c.message(w.message).unwrap().chat, w.message);
                out.push((scale(300), Step::Do(Key::Desk, Ask::Delete { chat, id })));
            }
        }
        let turned = self.answers.iter().filter(|(_, took)| !took);
        let held: BTreeSet<Id> = turned
            .clone()
            .map(|(o, _)| o.1)
            .chain(self.held.keys().map(|o| o.1))
            .collect();
        // The bot has more to do than it may at once, there and elsewhere.
        for bot in 0..BOTS {
            let mut refused = self.held.keys().chain(turned.clone().map(|(o, _)| o));
            let full = refused.any(|o| o.0 == bot);
            out.push((scale(if full { 2500 } else { 20 }), Step::Each(bot)));
        }
        for chat in held {
            let text = self.text(false);
            let (reply, buttons) = (None, false);
            let ask = Ask::Post {
                chat,
                text,
                reply,
                buttons,
            };
            out.push((scale(600), Step::Do(Key::Desk, ask)));
        }
        for (i, _) in c.runs.iter().enumerate().filter(|(_, r)| r.open) {
            let run = i as Id + 1;
            out.push((scale(300), Step::End(run, true)));
            out.push((scale(200), Step::End(run, false)));
            // What it began with is deleted, and then it is cut off.
            let first = c.wakes.iter().filter(|w| w.taken == Some((run, true)));
            for m in first.filter_map(|w| c.message(w.message)) {
                let (chat, id) = (m.chat, m.id);
                out.push(match m.deleted {
                    None => (scale(40), Step::Do(Key::Desk, Ask::Delete { chat, id })),
                    Some(_) => (scale(400), Step::End(run, false)),
                });
            }
        }
        for (w, ms) in [
            (200, 200),
            (1000, 600),
            (200, 5_000),
            (100, 16_000),
            (150, 61_000),
            (30, HOUR + 1000),
        ] {
            out.push((scale(w), Step::Later(ms)));
        }
        // A bot leaves a new thread before its client is told of it.
        for client in &self.clients {
            let Who::Bot(_) = self.who(client.key) else {
                continue;
            };
            let who = self.who(client.key);
            for e in client.feed.iter().flat_map(|f| &f.waiting) {
                if let Event::Threaded { thread: chat, .. } = *e {
                    if c.is_member(chat, who) {
                        out.push((scale(1500), Step::Do(Key::Desk, Ask::Remove { chat, who })));
                    }
                }
            }
        }
        out.push((scale(60), Step::Restart));
        let relink = if self.held.is_empty() { 40 } else { 200 };
        out.push((scale(relink), Step::Relink));
        for (i, client) in self.clients.iter().enumerate() {
            let there = client.link.state != Conn::Refused;
            out.push((scale(if there { 500 } else { 10 }), Step::Dial(i, false)));
            out.push((scale(if there { 300 } else { 1 }), Step::Dial(i, true)));
            out.push((scale(400), Step::Serve(i)));
            out.push((scale(400), Step::Hear(i, 200)));
            out.push((scale(100), Step::Hear(i, 2)));
            out.push((scale(50), Step::Cut(i)));
        }
        let live = self
            .clients
            .iter()
            .any(|c| c.key == Key::Phone && c.link.connected());
        out.push((scale(if live { 400 } else { 1 }), Step::Revoke));
        out.retain(|(w, s)| *w > 0 && self.can(s));
        out
    }

    /// What is left to do for everything to come to rest: each run answers
    /// once more, and ends.
    pub fn calm(&self) -> Option<Step> {
        for (i, r) in self.requests.iter().enumerate() {
            if !r.copies.is_empty() {
                return Some(Step::Arrive(i, true));
            }
            if r.request.state == State::Unknown {
                return Some(Step::Again(i, false));
            }
            if r.request.state == State::Sent {
                return Some(Step::GiveUp(i));
            }
        }
        for i in 0..self.clients.len() {
            if self.clients[i].link.state == Conn::Refused {
                continue;
            }
            if !self.connected(i) {
                return Some(Step::Dial(i, false));
            }
            if self.waits(i) {
                return Some(Step::Serve(i));
            }
            if !self.clients[i].link.down.is_empty() {
                return Some(Step::Hear(i, usize::MAX));
            }
        }
        if let Some((b, c)) = self.offered.first() {
            return Some(Step::Claim(*b, *c));
        }
        if !self.held.is_empty() || self.answers.iter().any(|(_, took)| !took) {
            return Some(Step::Relink);
        }
        None
    }

    /// Nothing is left that would wake a bot, and every client that is
    /// connected had each message once.
    pub fn calmed(&self) -> Result<(), String> {
        if let Some(w) = self.chats.wakes.iter().find(|w| w.taken.is_none()) {
            return Err(format!("{w:?} never woke the bot"));
        }
        for (i, c) in self.clients.iter().enumerate() {
            if self.who(c.key) != Who::Owner || !c.link.connected() {
                continue;
            }
            let all: Vec<Id> = (c.first + 1..=self.chats.newest()).collect();
            if c.got != all {
                return Err(format!("client {i} had {:?} of {all:?}", c.got));
            }
        }
        for r in &self.requests {
            if r.request.state != State::Done {
                return Err(format!("{:?} never had an answer", r.ask));
            }
        }
        Ok(())
    }

    /// What tells one state from another, for whether a step did anything.
    pub fn shape(&self) -> String {
        let links: Vec<_> = self
            .clients
            .iter()
            .map(|c| {
                let waits = c.feed.as_ref().map(|f| f.waiting.len());
                (c.link.name(), c.link.down.len(), waits)
            })
            .collect();
        let requests: Vec<_> = self
            .requests
            .iter()
            .map(|r| (r.request.name(), r.copies.len(), r.sent))
            .collect();
        format!(
            "{links:?} {requests:?} {:?} {:?} {:?} {} {} {:?}",
            self.offered,
            self.held,
            self.chats.runs,
            self.chats.now,
            self.phone,
            self.views()
        )
    }
}

/// What the sequences must reach.
pub fn declared() -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let transitions = own(&[
        "chat: open --archive--> archived",
        "chat: archived --unarchive--> open",
        "message: sent --edit--> edited",
        "message: sent --delete--> deleted",
        "message: edited --delete--> deleted",
        "member: in --remove--> out",
        "member: in --leave--> out",
        "member: out --add--> in",
        "wake: queued --claim--> taken",
        "wake: queued --take--> taken",
        "wake: queued --delete--> dropped",
        "wake: queued --remove--> dropped",
        "wake: queued --leave--> dropped",
        "wake: queued --removed--> dropped",
        "wake: queued --deleted--> dropped",
        "wake: taken --cut off--> queued",
        "request: new --send--> sent",
        "request: sent --answer--> done",
        "request: sent --lose the answer--> unknown",
        "request: sent --give up--> unknown",
        "request: unknown --send again--> sent",
        "link: down --connect--> catching up",
        "link: catching up --ready--> live",
        "link: catching up --cut--> down",
        "link: catching up --reload--> down",
        "link: catching up --refuse--> refused",
        "link: live --cut--> down",
        "link: live --reload--> down",
        "link: live --refuse--> refused",
        "link: down --refuse--> refused",
    ]);
    let mut states = BTreeSet::new();
    for t in &transitions {
        let (model, rest) = t.split_once(": ").unwrap();
        let (from, rest) = rest.split_once(" --").unwrap();
        let to = rest.split_once("--> ").unwrap().1;
        states.insert(format!("{model}: {from}"));
        states.insert(format!("{model}: {to}"));
    }
    Declared {
        states: states.into_iter().collect(),
        transitions,
        guards: own(&[
            "a bot cut off is still in the chat",
            "a bot reaches the one it wakes",
            "a bot says something new",
            "a bot's messages in a minute",
            "a burst goes on",
            "a chain of bots goes on",
            "a chat has two members",
            "a message interrupts the run",
            "a message is meant for the bot",
            "a number stands for one request",
            "a pair of bots, in a minute",
            "a pair of bots, in an hour",
            "a read position moves on",
            "a refused offer waits",
            "a thread is one layer deep",
            "an offered run still has a message",
            "only the owner says who reaches whom",
            "runs of one bot at once",
            "the asker manages the chat",
            "the asker sees the chat",
            "the chat is open",
            "the client's key works",
            "the key stands for a thread",
            "the key works",
            "the members reach each other",
            "the message has the button",
            "the message is in the chat",
            "the message is not deleted",
            "the writer deletes its own",
            "the writer edits its own",
            "the writer is a member",
        ]),
        faults: own(&[
            "a client falls behind",
            "a copy arrives when nobody waits for it",
            "a request is lost",
            "a run is cut off",
            "frames are lost with the connection",
            "something happens while a client connects",
            "the answer is lost",
            "the node connects again",
            "the server starts again",
            "the server starts again before a request is sent again",
        ]),
        joins: own(&[
            "a bot taken out is told so",
            "a bot that leaves a chat leaves its threads",
            "a bot back in a chat is not in its old threads",
            "a bot's message wakes the other bot",
            "a burst that goes on too long wakes the bot",
            "a chat goes ahead of one whose offer was refused",
            "a key of another chat is a new message",
            "a key of another sender is a new message",
            "a message during a run wakes the bot after it",
            "a message has one thread",
            "a message of a run that was cut off is given again",
            "a message of another chat is not found here",
            "a message that starts a thread wakes the bot there",
            "a new chat is shown to its bot",
            "a new thread is not shown to a bot that left it",
            "a pair asked for again is the same chat",
            "a post sent again is the same message",
            "a press sent again is the same press",
            "a press wakes the bot",
            "a request sent again has its first answer",
            "a thread archived is news in its chat",
            "a thread started again is the same thread",
            "an owner's message wakes the bot",
            "another key does not get the answer to a request",
            "messages of a burst wake the bot once",
            "the owner says more in a minute than a bot may",
        ]),
    }
}
