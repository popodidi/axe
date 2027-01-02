//! An app of the owner's or of a bot's: what it was told, what it is still
//! sending, the last update it has seen, and whether it is connected.
//!
//! | | |
//! |---|---|
//! | States | A connection: off; on its way; on; turned away. A thing to say: said; told how it went |
//! | Actions | look at a chat, say something, read, look further back, try again, wake up, go to another server, leave; and all that the network and the servers do |
//! | Announces | nothing: it is the last to hear |
//! | Reacts to | everything [`crate::talk`] tells a client, late, lost or cut off |
//! | Rules | What it shows was once so on this server: it may be old, it is never made up. What it was told live it shows at once, and never shows what was so before that again. Once all has arrived it shows what is so. What it says is said once, and it learns how that went. It talks to one server at a time, with that one's key, and asks for the messages after the last one it had. It says it is connected when it is, and when it may not connect it says why and stops asking. |
//! | Leaves out | Search, files, notifications, everything that is no chat; how far others have read (nothing shows it); how much of a thread is unread, on the message it hangs from (the app has that right only when it loads the message) |
//!
//! It is Axe Desktop's window or the phone's app: they share the connection
//! and the data, and [`phone`] is what the phone adds.
//!
//! There are two servers, each a [`Talk`] of its own whose time began on
//! another day, so what belongs to one can be told from the other's. The app
//! is the owner's phone on the first and a bot's program on the second: the
//! owner never loses sight of a chat, a bot does.
//!
//! The test runs the real app. It does what [`App::next`] says (deliver this
//! answer, move the clock) and hands back what the app did and shows
//! ([`App::saw`]).
use crate::chat::*;
use crate::coverage::{Coverage, Declared};
use crate::explore::Rng;
use crate::json::{list, map, Json};
use crate::talk::{self, Answer, Ask, Body, Frame, Key, Talk, GONE, RELOAD};
use crate::wire::{self, Version, Wire};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

mod phone;
use phone::{Phone, BEAT, NEWEST};

/// Which app it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Program {
    /// Desktop's releases connect to any server of their protocol, but for
    /// one that wants other versions...
    Release,
    /// ...and an Edge build to no release.
    Edge,
    /// The phone's connects to any server of its protocol.
    Phone,
}

/// It hears nothing for this long: the connection is dead.
const DEAD: Ms = 45_000;
/// Cut off, it tries again within this time; and so much late may be what it
/// does by the clock.
const SOON: Ms = 1_000;
/// The same after it woke up.
const DEAD_AWAKE: Ms = 5_000;
/// So long after it was last looked at the app forgets a chat; and the most
/// a request takes.
const LINGER: Ms = 30_000;
const PATIENT: Ms = 15_000;
/// How long it waits at most before it reads again what it could not.
const AGAIN: Ms = 60_000;
/// So often it may be told the same while nothing happens.
const OFTEN: u32 = 8;
/// How often it sends what it says, before it gives up.
const TRIES: usize = 3;
/// What it loads of a chat at once, and of its threads.
const LOG: usize = 4;
const PAGE: usize = 2;
/// The second server's time began so many days after the first one's.
const APART: i64 = 100;

/// What a server is, seen from this app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Build {
    Same,
    /// It serves no client as old as this one.
    Newer,
    /// It does not speak this app's protocol yet.
    Older,
    /// A release, with the protocol of that time.
    Release,
    /// It works with older versions of the app only.
    Strict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    // The network.
    /// A request on its way reaches the server.
    Arrive(usize),
    /// An answer on its way reaches the app.
    Reply(usize),
    /// Something between them answers for the server, with an error.
    Spoil(usize),
    /// A request, or the answer to it, is lost, and the app is told.
    Drop(usize),
    /// The connection the app asked for is made, or not.
    Accept(bool),
    /// The server writes what waits for the app, and the app hears so much.
    Serve,
    Hear(usize),
    /// The connection is over: the app is told, or not.
    Cut(bool),
    /// It is over and made anew before anything the app had asked for is
    /// answered.
    Anew,
    /// The last message comes a second time; something comes on a connection
    /// that the app has ended.
    Twice,
    Ghost,
    /// All that is on its way arrives, up to so many things.
    Flow(usize),
    /// All arrives, and nothing more happens for a while.
    Rest,
    /// The same, but the newest answer always comes first.
    Newest,
    /// The same, but the server has the newest request first, and the app
    /// hears of all that before it has the answers.
    Crossed,
    // The servers.
    /// What others do on server `.0`.
    Other(usize, talk::Step),
    /// The same on the app's server: what the app asked for was answered
    /// before that, and it hears of that before it has the answers.
    Overtake(talk::Step),
    Down(usize),
    Up(usize),
    /// It starts again, as another build.
    Become(usize, Build),
    /// The app's key is taken back.
    Revoke(usize),
    Later(Ms),
    // Whoever uses the app.
    Look(Id),
    Leave(Id),
    /// Opens it just before it forgets what it left, and the last message there
    /// changes meanwhile.
    Forget(Id),
    /// Opens it when a message with a thread is too far up to be shown, and
    /// there is a reply.
    Bury(Id),
    /// While it is in front of them somebody says something, and a list from
    /// before they have read that comes after the word that they have.
    Glance(Id),
    /// It is taken out and let in again and is told neither that nor what was
    /// said meanwhile.
    Miss(Id),
    /// It is let in when it is in already, while older messages are on their
    /// way.
    Swap(Id),
    /// What it said is answered, and told, before the page from after that.
    Early(Id),
    /// What it said got no answer; it says that again when the chat has more
    /// than it loads.
    Resend(Id),
    /// It is told that it is out while it loads that, and has only from the list that it is in
    /// again; then the chat changes.
    Bounce(Id),
    /// It begins a thread, and hears first that somebody put that away.
    Late(Id),
    /// It puts a thread away that it began there and takes it back, and has the
    /// answer to that before it is told.
    Back(Id),
    /// Has it in front of them, and so reads it.
    Watch(Option<Id>),
    Say(Ask),
    /// Older messages of a chat; more of its threads.
    Further(Id),
    More(Id),
    Again,
    Wake,
    /// To a server, with a key that works.
    Go(usize),
    /// The same, just as that answer comes.
    Slip(usize, usize),
    Quit,
    // The phone's own.
    /// To the background, and back; a glance at the app switcher.
    Hide,
    Show,
    Peek,
    /// The app ends and starts again.
    Kill,
    /// Into the message box; a quote above it, or none; whether the text
    /// starts a thread.
    Write(Id, String),
    Quote(Id, Option<Id>),
    Mode(Id, bool),
    Send(Id),
    /// A message that was not sent: again, or back into the box.
    Retry(Id, usize),
    PutBack(Id, usize),
    Press(Id, Id, String),
    /// Nothing is said for some time, and the server answers.
    Idle,
    /// Nothing comes over the connection any more, and the server answers.
    Stale,
    /// The server has what it sends, and no answer comes; so with a thread.
    Lost(Id),
    Twin(Id),
    /// It presses, and is at another server or anew at this one, before the
    /// answer comes or after that.
    Carried(Id, Id, bool),
    /// The server has its press, no answer comes, and it presses the other.
    Unsure(Id, Id),
}

const BUILDS: [Build; 5] = [
    Build::Same,
    Build::Newer,
    Build::Older,
    Build::Release,
    Build::Strict,
];

impl Build {
    fn version(self) -> Version {
        let v = Version::now("sha-1", Some("1"), "0.19.0 (1)");
        let release = |v: Version| Version {
            artifact: "v0.10.0".into(),
            ..v
        };
        match self {
            Build::Same => v,
            Build::Newer => Version { min: 99, ..v },
            Build::Older => Version { protocol: 1, ..v },
            Build::Release => release(Version { protocol: 5, ..v }),
            Build::Strict => {
                let apps = Some(["0.10.0", "0.15.0", "0.14.0"].map(String::from));
                release(Version { apps, ..v })
            }
        }
    }
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl Step {
    fn kind(&self) -> String {
        match self {
            Step::Other(_, s) => format!("other: {}", s.kind()),
            Step::Overtake(s) => format!("overtake: {}", s.kind()),
            Step::Say(a) => format!("say: {}", a.kind()),
            other => {
                let s = format!("{other:?}").to_lowercase();
                s.split('(').next().unwrap().to_string()
            }
        }
    }
}

/// A chat, a message, or the thread that hangs from a message: whoever is
/// told of a message is not told of that.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Thing {
    Chat(Id),
    Said(Id),
    Replies(Id),
}

/// What was so, in the order it came to be: from which moment, and what a
/// reader could see of it (`None`: nothing).
type Was = Vec<(u64, Option<Json>)>;

struct World {
    talk: Talk,
    /// The app's key here.
    key: Key,
    build: Build,
    up: bool,
    wire: Wire,
    was: BTreeMap<Thing, Was>,
    /// The moment from which the app knows of it: told live.
    told: BTreeMap<Thing, u64>,
    /// Messages it must show in a chat it looks at.
    must: BTreeSet<(Id, Id)>,
    /// Chats it said something in while it was not connected. More may have
    /// been said since than its next page has: then it shows only that.
    apart: BTreeSet<Id>,
    /// When it was last let into a chat.
    joined: BTreeMap<Id, u64>,
    /// How much it had heard when it learned that.
    back: BTreeMap<Id, u64>,
    /// The turn at which it last had word of it or of a thread of it,
    /// live or with an answer. Nothing says which of two that
    /// cross is newer.
    word: BTreeMap<Thing, u64>,
    /// The turn at which a list last had it, and not put away.
    named: BTreeMap<Id, u64>,
    /// What it was told counts replies that it is yet to be told of. It
    /// cannot know that, and may count them again, until it reads them anew.
    unsure: BTreeSet<Thing>,
    /// Messages, and threads of messages, it was given since it connected.
    /// What it had before and does not load again, further back than one
    /// page, may stay old.
    fresh: BTreeSet<Thing>,
    /// Those it read before it was told of them.
    early: BTreeSet<Id>,
    /// When the messages it read last of a chat were so. It may have been let
    /// in just then, and is told nothing if that was soon over.
    paged: BTreeMap<Id, u64>,
    /// Chats it had that its last list does not have.
    unlisted: BTreeSet<Id>,
    /// The moment of the last answer that had a chat (or thread), and of the
    /// last word that it was taken away. The server says that only of those it
    /// spoke of on the connection, and not of one that came with an answer.
    got: BTreeMap<Id, u64>,
    gone: BTreeMap<Id, u64>,
    /// Chats whose status changed because a message that waited for a bot was
    /// deleted, and since when: the server tells that only of the message.
    hushed: BTreeMap<Id, u64>,
    /// How much it had heard when a chat was last taken away from it.
    taken: BTreeMap<Id, u64>,
}

impl World {
    fn client(&self) -> usize {
        let mine = |k: &Key| *k == self.key;
        talk::CLIENTS.iter().position(mine).unwrap()
    }

    fn who(&self) -> Who {
        self.talk.who(self.key)
    }

    /// The state is as of `at` now, as far as this reader can see.
    fn note(&mut self, at: u64) {
        let who = self.who();
        let chats = &self.talk.chats;
        let mut now = BTreeMap::new();
        for id in chats.ids().filter(|c| chats.sees(who, *c)) {
            now.insert(Thing::Chat(id), self.wire.chat(&chats.show(who, id)));
            for m in chats.read_log(who, id) {
                now.insert(Thing::Said(m.id), self.wire.message(&m));
            }
        }
        for (thing, was) in &mut self.was {
            if !now.contains_key(thing) && was.last().is_some_and(|(_, j)| j.is_some()) {
                was.push((at, None));
            }
        }
        for (thing, j) in now {
            let was = self.was.entry(thing).or_default();
            if was.last().is_none_or(|(_, w)| w.as_ref() != Some(&j)) {
                was.push((at, Some(j)));
            }
        }
    }

    /// The same, after `ask`.
    fn note_after(&mut self, ask: &Ask, at: u64) {
        let status = |w: &World| -> BTreeMap<Id, Json> {
            let last = |(t, was): (&Thing, &Was)| match (t, was.last()) {
                (Thing::Chat(c), Some((_, Some(j)))) => Some((*c, j["status"].clone())),
                _ => None,
            };
            w.was.iter().filter_map(last).collect()
        };
        let before = status(self);
        self.note(at);
        if matches!(ask, Ask::Delete { .. }) {
            let other = |(c, s): &(Id, Json)| before.get(c).is_some_and(|b| b != s);
            let new: Vec<_> = status(self).into_iter().filter(other).collect();
            self.hushed.extend(new.into_iter().map(|(c, _)| (c, at)));
        }
    }

    /// The app is told live how `thing` was at that moment.
    fn tell(&mut self, thing: Thing, at: u64) {
        let t = self.told.entry(thing).or_default();
        *t = at.max(*t);
    }

    fn told_later(&self, thing: Thing, at: u64) -> bool {
        self.told.get(&thing).is_some_and(|t| *t > at)
    }
    /// The app has `thing` as it was at that moment, and has heard of the
    /// messages up to `had`.
    fn counted(&mut self, thing: Thing, at: u64, had: Option<Id>) {
        let c = &self.talk.chats;
        let below = |t: &Id| match (thing, c.thread_of(*t)) {
            (Thing::Chat(p), Some((parent, _))) => p == parent,
            (Thing::Said(m), Some((_, root))) => m == root,
            _ => false,
        };
        let mut replies = c.ids().filter(below).flat_map(|t| c.log(t));
        let was = |id: &Id| {
            self.was
                .get(&Thing::Said(*id))
                .is_some_and(|w| w[0].0 <= at)
        };
        let new = |id: &Id| Some(*id) > had && was(id);
        match replies.any(|id| new(&id)) {
            true => self.unsure.insert(thing),
            false => self.unsure.remove(&thing),
        };
    }

    /// It was let in again where this was said, and has not read it since.
    fn catching_up(&self, id: Id) -> bool {
        let said = self.talk.chats.message(id);
        said.is_some_and(|m| self.joined.contains_key(&m.chat) || self.apart.contains(&m.chat))
    }

    /// It was not told that this chat was taken away.
    fn untold(&self, chat: Id) -> bool {
        let sees = self.talk.chats.sees(self.who(), chat);
        !sees && self.got.get(&chat) > self.gone.get(&chat)
    }

    /// A field of what the app shows, without what it cannot know until it
    /// is at rest.
    fn known(&self, thing: Thing, field: &str, v: Json) -> Json {
        let v = self.seen(thing, field, v);
        match field {
            _ if !self.unsure.contains(&thing) || v.is_null() => v,
            "thread_summary" => map([]),
            "thread" => v.without("reply_count").without("unread"),
            _ => v,
        }
    }

    /// The same, without what nobody sees.
    fn seen(&self, thing: Thing, field: &str, v: Json) -> Json {
        // In a chat that it only looks on, nothing is unread to anyone.
        if let (Thing::Chat(c), "unread") = (thing, field) {
            if !self.talk.chats.is_member(c, self.who()) {
                return Json::Null;
            }
        }
        // It may see a thread and not the message that hangs from.
        let of = |t: &Id| self.talk.chats.thread_of(*t);
        let mut untold = self.got.keys().filter(|t| self.untold(**t)).filter_map(of);
        let c = &self.talk.chats;
        let on = |m: Id| c.message(m).is_some_and(|m| c.sees(self.who(), m.chat));
        let unseen = match (thing, field) {
            (Thing::Said(m), "thread") => !on(m) || untold.any(|(_, root)| root == m),
            (Thing::Chat(chat), "thread_summary") => {
                !c.sees(self.who(), chat) || untold.any(|(parent, _)| parent == chat)
            }
            _ => false,
        };
        if unseen {
            return Json::Null;
        }
        v
    }

    fn said_then(&self, thing: Thing, at: &Json) -> bool {
        let Thing::Chat(chat) = thing else {
            return false;
        };
        let of = self
            .talk
            .chats
            .log(chat)
            .into_iter()
            .map(|m| self.was.get(&Thing::Said(m)));
        let mut said = of.flatten().filter_map(|w| w[0].1.as_ref());
        said.any(|m| plain("updated_at", &m["at"]) == *at)
    }

    fn old_thread(&self, thing: Thing) -> bool {
        matches!(thing, Thing::Said(m) if !self.fresh.contains(&Thing::Replies(m)))
    }

    /// How much others said in a chat and its threads.
    fn others(&self, thing: Thing) -> i64 {
        let c = &self.talk.chats;
        let me = self.who();
        let of = |id: &Id| match thing {
            Thing::Chat(chat) => *id == chat || c.thread_of(*id).is_some_and(|t| t.0 == chat),
            Thing::Said(m) | Thing::Replies(m) => c.thread_of(*id).is_some_and(|t| t.1 == m),
        };
        let said = c.ids().filter(of).flat_map(|t| c.log(t));
        said.filter(|m| c.message(*m).unwrap().sender != me).count() as i64
    }

    fn messages_of(&self, chat: Id) -> Vec<Id> {
        self.talk.chats.log(chat)
    }
}

/// A request of the app's.
#[derive(Debug, Clone)]
struct Call {
    /// The test's number for it.
    n: i64,
    world: usize,
    token: String,
    method: String,
    path: String,
    body: Json,
    /// What was said with it.
    act: Option<i64>,
    /// The connection the app had when it asked.
    epoch: u32,
    socket: Option<i64>,
    since: Ms,
    /// What the app had heard by then, at least.
    heard: u64,
    /// The answer, and the moment it was so.
    got: Option<(u16, Json, u64)>,
}

impl Call {
    /// Whether this asks if the server is there.
    fn probes(&self) -> bool {
        ["/healthz", "/api/version"].contains(&self.path.as_str())
    }

    /// The one message this reads.
    fn one(&self) -> Option<Id> {
        let (_, q) = self.path.split_once("before=")?;
        Some(q.strip_suffix("&limit=1")?.parse::<Id>().ok()? - 1)
    }

    /// What shows the answer to this read from its start, if anything does.
    fn view(&self) -> Option<String> {
        let read = self.method == "GET" && self.path.starts_with("/api/chats");
        let read = read && self.path != NEWEST;
        let further = ["before=", "cursor="].iter().any(|p| self.path.contains(p));
        let of = |c: &str| match self.path.split_once("parent_chat_id=") {
            Some((_, id)) => format!("threads {}", id.split('&').next().unwrap()),
            None => c
                .split(['/', '?'])
                .nth(3)
                .map_or("chats".into(), |id| format!("log {id}")),
        };
        (read && !further).then(|| of(&self.path))
    }
}

/// The app's end of its connection.
#[derive(Debug, Clone)]
struct Socket {
    n: i64,
    after: Option<Id>,
    /// It was made, and the server said hello.
    made: bool,
    hello: bool,
    /// Nothing comes through any more.
    dead: bool,
    /// When the app last heard anything on it, and by when it must have.
    heard: Ms,
    due: Ms,
    /// It woke up since then, and has given it a last, shorter time.
    probed: bool,
    /// When it last asked whether anything is there.
    looked: Ms,
    /// The phone: news the connection has yet to bring, and until when; and
    /// it did not.
    doubts: Vec<(Ms, Id)>,
    over: bool,
    /// Somebody said something since it is dead.
    news: bool,
    /// From which moment each frame on its way is.
    written: VecDeque<u64>,
}

/// Something the person did that has an outcome.
#[derive(Debug, Clone)]
struct Act {
    n: i64,
    ask: Option<Ask>,
    own: Option<String>,
    world: usize,
    config: u32,
    /// How much it had heard by then.
    heard: u64,
    turn: u64,
    sent: Vec<String>,
    /// How the last try went: the status, or 0.
    last: Option<u16>,
    /// What came for it from further back.
    further: Vec<(Id, Id)>,
    /// That was all there is.
    first: bool,
    /// It was asked while what it goes back from was to be read again.
    apart: bool,
    /// The chat it goes further back in, and whether it has to ask for that.
    goes_back: Option<(Id, bool)>,
    waits: bool,
    done: bool,
}

/// A thread it began, with its first message or on one: its chat, that
/// message and itself.
type Began = (bool, Id, Id, Id);

/// What it changed: a chat or a message, and how that is now.
type Changed = (Thing, Json, bool);

/// Where a longer step stands.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Going {
    No,
    /// So far: answer, do that, tell.
    Overtake(Option<talk::Step>),
    /// Without the calls up to this one; so often it may still wait.
    Anew(i64, usize),
    Flow(usize),
    /// Until nothing happens; so often it was tried, and whether it was
    /// quiet since the last time.
    Rest(usize, bool),
}

/// How the app thinks of its connection.
const REFUSED: [&str; 4] = [
    "unauthorized",
    "client_too_old",
    "server_too_old",
    "use_stable",
];

pub struct App {
    program: Program,
    /// Its name for itself, and its version.
    name: Client,
    phone: Phone,
    now: Ms,
    /// Goes up with each thing that happens.
    moment: u64,
    worlds: Vec<World>,
    /// Whose server and which key it is set to.
    at: usize,
    token: String,
    keys: u32,
    /// How often it was set to a server, and began anew.
    config: u32,
    epoch: u32,
    quit: bool,
    /// Why it may not connect: the status it must show.
    fate: Option<&'static str>,
    /// The last message it had of this server.
    had: Option<Id>,
    /// It was connected to this server, and was not turned away since.
    on: bool,
    /// How many answers and frames it had.
    turn: u64,
    /// How much it heard, of whatever kind; and before this step.
    heard: u64,
    heard_before: u64,
    calls: Vec<Call>,
    socket: Option<Socket>,
    /// What it could not load since it connected, by what shows it: it says
    /// so, until it tries again.
    failed: BTreeSet<String>,
    /// What may say that it could not be loaded, until it is.
    broken: BTreeSet<String>,
    /// The server told it to begin anew, and it does so at once.
    at_once: bool,
    /// Its connection broke off: by then it tries again.
    soon: Option<Ms>,
    /// What it asked for by itself in this step and when, and in which epoch.
    asked: (u32, BTreeMap<String, Ms>),
    /// What it read since the server said hello, if nothing else happened.
    once: Option<BTreeSet<String>>,
    /// When it last heard that something is so.
    stirred: Option<Ms>,
    acts: Vec<Act>,
    numbers: i64,
    looks: BTreeSet<Id>,
    /// A thread that it was just told it began.
    began: Option<Began>,
    changed: Option<Changed>,
    /// A chat it just loaded back to its first message.
    begins: Option<Id>,
    /// What it was just told it has read: a chat, up to that message.
    has_read: Option<(Id, Id)>,
    /// The server told it how much is unread, in this step.
    counts_told: bool,
    /// A chat that was just told whole, last of all, with something unread.
    unread_told: Option<Id>,
    /// When it last left a chat.
    left: Option<Ms>,
    /// From which epoch on it is set to this server.
    first_epoch: u32,
    watch: Option<Id>,
    read: BTreeMap<Id, Id>,
    status: String,
    principal: String,
    can_do: Json,
    shown: Json,
    going: Going,
    newest: bool,
    crossed: bool,
    /// How often it read each thing since something happened.
    reads: BTreeMap<String, u32>,
    /// The last time it asked, the server was not there.
    away: bool,
    /// Chats of which it was only told a reply to a message it does not show.
    no_news: BTreeSet<Id>,
    /// Messages it could not read again, and when: it waits longer each time,
    /// up to `AGAIN`.
    waits: BTreeMap<Id, Ms>,
    /// What follows that, the last one first.
    then: Vec<Step>,
    /// Compare with what is so, after this step; and that was done.
    settled: bool,
    rested: bool,
    calm: usize,
    /// What the test does in this step.
    todo: Vec<Json>,
    /// Messages it is told of now, to pass on once each, in that order.
    told: VecDeque<Id>,
    /// The last of them as it came; and what was still on its way when the
    /// app ended a connection.
    last: Option<Json>,
    ghost: Option<Json>,
    pub cov: Coverage,
}

fn token(world: usize, n: u32) -> String {
    format!("key-{world}-{n}")
}

fn host(world: usize) -> String {
    format!("s{world}.test")
}

/// The members without how far they have read: nothing shows it. A message
/// without how much of its thread is unread: the app does not follow that.
fn plain(field: &str, v: &Json) -> Json {
    match (field, v) {
        // Of a message it is told live, it is the message's time.
        ("updated_at", Json::Str(s)) => {
            Json::Str(s.split(['.', 'Z']).next().unwrap().to_string() + "Z")
        }
        ("thread", Json::Map(_)) => v.clone().without("unread"),
        ("members", Json::List(l)) => list(l.iter().map(|m| m.clone().without("read_seq"))),
        _ => v.clone(),
    }
}

fn fields(v: &Json) -> Vec<(&String, &Json)> {
    match v {
        Json::Map(m) => m.iter().collect(),
        _ => vec![],
    }
}

impl App {
    pub fn new(program: Program, version: &str) -> App {
        let name = match program {
            Program::Phone => "axe_mobile_app",
            _ => "axe_desktop_app",
        };
        let name: Client = (name.into(), version.into());
        let world = |i: usize| World {
            talk: {
                let mut t = Talk::new();
                t.program = name.clone();
                t
            },
            key: [Key::Phone, Key::Bot(0)][i],
            build: Build::Same,
            up: true,
            wire: Wire {
                begin: 1_900_000_000 + i as i64 * APART * 86_400,
            },
            was: BTreeMap::new(),
            told: BTreeMap::new(),
            must: BTreeSet::new(),
            apart: BTreeSet::new(),
            joined: BTreeMap::new(),
            back: BTreeMap::new(),
            word: BTreeMap::new(),
            named: BTreeMap::new(),
            unsure: BTreeSet::new(),
            fresh: BTreeSet::new(),
            early: BTreeSet::new(),
            paged: BTreeMap::new(),
            unlisted: BTreeSet::new(),
            taken: BTreeMap::new(),
            hushed: BTreeMap::new(),
            got: BTreeMap::new(),
            gone: BTreeMap::new(),
        };
        let mut app = App {
            program,
            name: name.clone(),
            phone: Phone::default(),
            now: 0,
            moment: 1,
            worlds: vec![world(0), world(1)],
            at: 0,
            token: token(0, 0),
            keys: 0,
            config: 0,
            epoch: 0,
            quit: true,
            fate: None,
            had: None,
            on: false,
            heard: 0,
            turn: 0,
            heard_before: 0,
            calls: vec![],
            socket: None,
            failed: BTreeSet::new(),
            broken: BTreeSet::new(),
            at_once: false,
            soon: None,
            asked: Default::default(),
            once: None,
            stirred: None,
            acts: vec![],
            numbers: 0,
            looks: BTreeSet::new(),
            began: None,
            changed: None,
            begins: None,
            has_read: None,
            counts_told: false,
            unread_told: None,
            left: None,
            first_epoch: 0,
            watch: None,
            read: BTreeMap::new(),
            status: String::new(),
            principal: String::new(),
            can_do: Json::Null,
            shown: Json::Null,
            going: Going::No,
            then: vec![],
            newest: false,
            crossed: false,
            reads: BTreeMap::new(),
            away: false,
            no_news: BTreeSet::new(),
            waits: BTreeMap::new(),
            settled: false,
            rested: false,
            calm: 0,
            todo: vec![],
            told: VecDeque::new(),
            last: None,
            ghost: None,
            cov: Coverage::default(),
        };
        app.worlds.iter_mut().for_each(|w| w.note(1));
        app
    }

    fn w(&mut self) -> &mut World {
        &mut self.worlds[self.at]
    }

    fn act(&mut self, what: &str, more: Json) {
        self.todo.push(more.with("do", what));
    }

    fn number(&mut self) -> i64 {
        self.numbers += 1;
        self.numbers
    }

    // --- What the test does next.

    /// The next thing to do on its own, before the next step.
    pub fn follow(&mut self) -> Option<Step> {
        if let Some(ask) = self.reads() {
            return Some(Step::Say(ask));
        }
        match self.going.clone() {
            Going::No => {
                let next = self.then.pop()?;
                self.can(&next).then_some(next).or_else(|| self.follow())
            }
            Going::Overtake(Some(s)) => {
                if let Some(i) = self.calls.iter().position(|c| c.got.is_none()) {
                    let before = self.calls[..i].iter().filter(|c| c.got.is_none()).count();
                    return Some(Step::Arrive(before));
                }
                self.going = Going::Overtake(None);
                let step = Step::Other(self.at, s);
                self.fits(&step).then_some(step).or_else(|| self.follow())
            }
            Going::Overtake(None) => {
                let next = [Step::Serve, Step::Hear(usize::MAX)]
                    .into_iter()
                    .find(|s| self.can(s));
                if next != Some(Step::Serve) {
                    self.going = Going::No;
                }
                next
            }
            Going::Anew(old, n) => {
                let new = self.calls.iter().position(|c| c.n > old);
                let next = match new.map(|i| (self.calls[i].got.is_some(), i)) {
                    Some((had, i)) => {
                        let same = |c: &&Call| c.got.is_some() == had;
                        let before = self.calls[..i].iter().filter(same).count();
                        Some(if had {
                            Step::Reply(before)
                        } else {
                            Step::Arrive(before)
                        })
                    }
                    None => [Step::Accept(true), Step::Serve, Step::Hear(usize::MAX)]
                        .into_iter()
                        .find(|s| self.can(s)),
                };
                let waits = self.calls.iter().any(|c| c.n <= old);
                if self.connected() || n == 0 || !waits || !self.reachable() {
                    if self.connected() && waits {
                        self.cov.fault("it is back before an older answer");
                    }
                    self.going = Going::No;
                    return None;
                }
                self.going = Going::Anew(old, n - 1);
                Some(next.unwrap_or(Step::Later(700)))
            }
            Going::Flow(0) => {
                self.going = Going::No;
                None
            }
            Going::Flow(n) => {
                let s = self.oldest();
                self.going = s.as_ref().map_or(Going::No, |_| Going::Flow(n - 1));
                s
            }
            Going::Rest(n, quiet) => {
                if let Some(s) = self.oldest() {
                    self.going = Going::Rest(n, false);
                    return Some(s);
                }
                let there = self.reachable();
                let dead = self.socket.as_ref().is_some_and(|s| s.dead);
                if n == 0 || !there || (quiet && self.connected() && !dead) {
                    (self.going, self.newest, self.crossed) = (Going::No, false, false);
                    self.settled = there;
                    return None;
                }
                self.going = Going::Rest(n - 1, true);
                // The phone cannot tell a dead connection from a quiet one,
                // until there is a message.
                let news = if quiet && dead { self.news() } else { None };
                Some(news.unwrap_or(Step::Later(2000)))
            }
        }
    }

    /// Everything that keeps the app from its server is over; `None`: it is
    /// at rest.
    pub fn calm(&mut self) -> Result<Option<Step>, String> {
        self.calm += 1;
        if self.calm > 20 {
            return Err("it does not come to rest".into());
        }
        Ok(self.recover())
    }

    fn recover(&self) -> Option<Step> {
        let (at, w) = (self.at, &self.worlds[self.at]);
        if self.phone.hidden {
            return Some(Step::Show);
        }
        if !w.up {
            return Some(Step::Up(at));
        }
        if self.refusal(w.build).is_some() {
            return Some(Step::Become(at, Build::Same));
        }
        if self.quit || !self.key_works() {
            return Some(Step::Go(at));
        }
        // What it may not see it cannot load.
        let could = |v: &String| {
            let chat = v.split(' ').nth(1).map(|c| c.parse().unwrap());
            chat.is_none_or(|c| w.talk.chats.sees(w.who(), c))
        };
        if self.fate.is_some() || self.failed.iter().any(could) {
            return Some(Step::Again);
        }
        (!self.rested).then_some(Step::Rest)
    }

    /// Everything it waits for has come: look whether it shows what is so.
    pub fn looks_settled(&self) -> bool {
        self.settled && !self.rested
    }

    /// What a person who watches a chat has read by that.
    fn reads(&mut self) -> Option<Ask> {
        let chat = self.watch.filter(|_| self.connected())?;
        let log = self.log(chat)?;
        let last = log["messages"].list().last()?;
        let (id, sender) = (last["id"].num()?, last["sender"].str()?);
        let new = self.read.get(&chat).is_none_or(|r| *r < id);
        if !new || sender == self.worlds[self.at].who().principal() || self.knows_gone(chat) {
            return None;
        }
        self.read.insert(chat, id);
        Some(Ask::Read { chat, seq: id })
    }

    fn knows_gone(&self, chat: Id) -> bool {
        let w = &self.worlds[self.at];
        !w.talk.chats.sees(w.who(), chat)
    }

    fn oldest(&self) -> Option<Step> {
        let left = self.calls.iter().filter(|c| c.got.is_none()).count();
        if self.crossed && left > 0 {
            return Some(Step::Arrive(left - 1));
        }
        if self.crossed && !self.calls.is_empty() {
            // First what it is told, then the answers as it asked.
            let hears = [Step::Serve, Step::Hear(usize::MAX)];
            let first = (0..self.calls.len()).min_by_key(|i| self.calls[*i].n);
            let hears = hears.into_iter().find(|s| self.can(s));
            return hears.or(first.map(Step::Reply));
        }
        if self.newest && !self.calls.is_empty() {
            let left = self.calls.iter().any(|c| c.got.is_none());
            return Some(match left {
                true => Step::Arrive(0),
                false => Step::Reply(self.calls.len() - 1),
            });
        }
        if let Some(c) = self.calls.first() {
            return Some(match c.got {
                None => Step::Arrive(0),
                Some(_) => Step::Reply(0),
            });
        }
        let s = self.socket.as_ref().filter(|s| !s.dead)?;
        if !s.made {
            return Some(Step::Accept(true));
        }
        if !s.written.is_empty() {
            return Some(Step::Hear(usize::MAX));
        }
        let w = &self.worlds[self.at];
        w.talk.waits(w.client()).then_some(Step::Serve)
    }

    fn connected(&self) -> bool {
        self.socket.as_ref().is_some_and(|s| s.hello) && self.fate.is_none()
    }

    fn key_works(&self) -> bool {
        self.worlds[self.at].talk.works(self.worlds[self.at].key) && self.token == self.good_token()
    }

    fn good_token(&self) -> String {
        token(self.at, self.keys)
    }

    /// Whether it gets through to its server, if one only waits.
    fn reachable(&self) -> bool {
        let w = &self.worlds[self.at];
        let fits = self.refusal(w.build).is_none();
        let there = !self.quit && !self.phone.hidden;
        there && self.fate.is_none() && w.up && self.key_works() && fits
    }

    /// What this app says to such a server.
    fn refusal(&self, b: Build) -> Option<&'static str> {
        match b {
            Build::Same => None,
            Build::Newer => Some("client_too_old"),
            Build::Older => Some("server_too_old"),
            Build::Release => (self.program == Program::Edge).then_some("use_stable"),
            Build::Strict => matches!(self.program, Program::Release | Program::Phone)
                .then_some("server_too_old"),
        }
    }

    // --- Which step comes next.

    /// A step that can be taken now.
    pub fn choose(&self, rng: &mut Rng) -> Step {
        let asked = self.connected() && !self.calls.is_empty();
        loop {
            let all = match rng.below(100) {
                0..=34 if asked => {
                    let all = self.others(false).into_iter();
                    let over = |(n, s)| match s {
                        Step::Other(_, s) => Some((n, Step::Overtake(s))),
                        _ => None,
                    };
                    all.filter_map(over).collect()
                }
                0..=39 => self.network(),
                40..=64 => self.others(rng.below(10) == 0),
                65..=75 if self.is_phone() => self.thumb(),
                65..=89 => self.person(),
                _ => self.world_changes(),
            };
            let all: Vec<(u64, Step)> = all.into_iter().filter(|(_, s)| self.can(s)).collect();
            let total: u64 = all.iter().map(|(w, _)| w).sum();
            if total == 0 {
                continue;
            }
            let mut at = rng.below(total);
            for (w, s) in all {
                if at < w {
                    return s;
                }
                at -= w;
            }
        }
    }

    fn network(&self) -> Vec<(u64, Step)> {
        let mut out = vec![
            (10, Step::Accept(true)),
            (1, Step::Accept(false)),
            (10, Step::Serve),
            (6, Step::Hear(1)),
            (6, Step::Hear(99)),
            (2, Step::Cut(true)),
            (1, Step::Cut(false)),
            (12, Step::Anew),
            (2, Step::Twice),
            (20, Step::Ghost),
            (5, Step::Flow(4)),
            (8, Step::Flow(30)),
            (6, Step::Rest),
            (4, Step::Newest),
            (2, Step::Crossed),
        ];
        // The first it hears of a key that is gone can be an answer.
        let n = if self.connected() && !self.key_works() {
            30
        } else {
            6
        };
        // It forgets one chat while it waits for another.
        if let Some(ms) = self.forgets_in().filter(|_| !self.calls.is_empty()) {
            out.push((if ms < PATIENT { 60 } else { 0 }, Step::Later(ms)));
        }
        for i in 0..3 {
            out.push((n, Step::Arrive(i)));
            out.push((n, Step::Reply(i)));
            out.push((1, Step::Spoil(i)));
            out.push((1, Step::Drop(i)));
        }
        out
    }

    /// How long until it forgets the chat it left last.
    fn forgets_in(&self) -> Option<Ms> {
        self.left
            .map(|t| t + LINGER - self.now)
            .filter(|ms| *ms > 0)
    }

    fn plan(&mut self, mut steps: Vec<Step>) {
        steps.reverse();
        self.then = steps;
    }

    /// A bot that is in the chat, and not the app's, says something there.
    fn answers(&self, chat: Id) -> Option<talk::Step> {
        let w = &self.worlds[self.at];
        let is = |b: &usize| w.who() != Who::Bot(*b) && w.talk.chats.is_member(chat, Who::Bot(*b));
        let b = (0..2).find(is)?;
        let talk::Step::Do(_, ask) = self.posts(chat) else {
            return None;
        };
        Some(talk::Step::Do(Key::Bot(b), ask))
    }

    /// Whoever said the last thing in a chat takes it back.
    fn takes_back(&self, chat: Id) -> Option<talk::Step> {
        match self.changes(chat)? {
            talk::Step::Do(key, Ask::Edit { chat, id, .. }) => {
                Some(talk::Step::Do(key, Ask::Delete { chat, id }))
            }
            _ => None,
        }
    }

    fn posts(&self, chat: Id) -> talk::Step {
        let text = self.worlds[self.at].talk.text(false);
        let (reply, buttons) = (None, false);
        let post = Ask::Post {
            chat,
            text,
            reply,
            buttons,
        };
        talk::Step::Do(Key::Desk, post)
    }

    /// Nothing is on its way, and it can open that chat.
    fn quiet(&self, chat: Id) -> bool {
        let there = self.socket.as_ref().is_some_and(|s| s.hello && !s.dead);
        self.calls.is_empty() && self.connected() && there && self.can(&Step::Look(chat))
    }

    /// Others say so many things there.
    fn says(&self, chat: Id, n: usize) -> Vec<Step> {
        vec![Step::Other(self.at, self.posts(chat)); n]
    }

    /// The app says something there.
    fn own(&self, chat: Id) -> Step {
        match self.posts(chat) {
            talk::Step::Do(_, ask) => Step::Say(ask),
            _ => unreachable!(),
        }
    }

    /// A chat it has forgotten has more than it loads at once.
    fn fills(&self, chat: Id) -> Vec<Step> {
        let mut all = vec![Step::Later(LINGER + 1000), Step::Rest];
        all.extend(self.says(chat, LOG + 2));
        all.push(Step::Rest);
        all
    }

    /// The app is a bot's, and that bot and the owner are in that chat.
    fn both(&self, chat: Id) -> bool {
        let w = &self.worlds[self.at];
        let c = &w.talk.chats;
        let all = [Who::Owner, w.who()];
        w.who() != Who::Owner
            && all.iter().all(|who| c.is_member(chat, *who))
            && !c.is_archived(chat)
    }

    fn starts(&self, chat: Id) -> Ask {
        let text = self.worlds[self.at].talk.text(false);
        Ask::Start { chat, text }
    }

    /// One more reply in a thread of that chat.
    fn buries(&self, chat: Id) -> Option<talk::Step> {
        let c = &self.worlds[self.at].talk.chats;
        let below = |t: &Id| c.thread_of(*t).is_some_and(|(p, _)| p == chat);
        let mut all = c.ids().filter(below);
        all.find(|t| !c.is_archived(*t) && !c.log(*t).is_empty())
            .map(|t| self.posts(t))
    }

    /// Whoever said the last thing in a chat says it differently.
    fn changes(&self, chat: Id) -> Option<talk::Step> {
        let (c, text) = (
            &self.worlds[self.at].talk.chats,
            self.worlds[self.at].talk.text(false),
        );
        let id = c.log(chat).into_iter().next_back()?;
        let key = match c.message(id)?.sender {
            Who::Owner => Key::Desk,
            Who::Bot(b) => Key::Bot(b),
        };
        Some(talk::Step::Do(key, Ask::Edit { chat, id, text }))
    }

    fn others(&self, elsewhere: bool) -> Vec<(u64, Step)> {
        let i = if elsewhere { 1 - self.at } else { self.at };
        let w = &self.worlds[i];
        let mut out = vec![];
        // As they come, but for what is too long or about other clients.
        for (n, s) in w.talk.steps() {
            let fits = match s {
                talk::Step::Do(..) | talk::Step::Pass => true,
                talk::Step::Claim(..) | talk::Step::End(..) => true,
                talk::Step::Burst(_, _, _, n, gap) => n <= 4 && gap == 0,
                _ => false,
            };
            if fits {
                out.push((n, Step::Other(i, s)));
            }
        }
        let total: u64 = out.iter().map(|(n, _)| n).sum();
        // As often: something in a chat the app looks at.
        let mut near = vec![];
        let me = w.who();
        let c = &w.talk.chats;
        for chat in self.looks.iter().copied().filter(|_| !elsewhere) {
            let text = w.talk.text(false);
            // More than the server keeps for one client.
            near.push((
                1,
                talk::Step::Burst(Key::Desk, chat, false, talk::QUEUE / 2 + 1, 0),
            ));
            let threads: Vec<Id> = c
                .ids()
                .filter(|t| c.thread_of(*t).is_some_and(|(p, _)| p == chat))
                .collect();
            for (who, key) in [
                (Who::Owner, Key::Desk),
                (Who::Bot(0), Key::Bot(0)),
                (Who::Bot(1), Key::Bot(1)),
            ] {
                let mut add = |n: u64, a: Ask| near.push((n, talk::Step::Do(key, a)));
                if c.is_member(chat, who) {
                    let (reply, buttons) = (None, false);
                    let text = text.clone();
                    add(
                        6,
                        Ask::Post {
                            chat,
                            text,
                            reply,
                            buttons,
                        },
                    );
                }
                if let Some(seq) = c.log(chat).into_iter().next_back().filter(|_| who != me) {
                    add(10, Ask::Read { chat, seq });
                }
                let bots = |id: &Id| c.message(*id).unwrap().sender != who;
                if who == Who::Owner && c.is_member(chat, who) && c.log(chat).iter().any(bots) {
                    add(6, Ask::Unread { chat });
                }
                for id in c.log(chat).into_iter().rev().take(3) {
                    if c.message(id).unwrap().sender == who {
                        let text = text.clone();
                        add(3, Ask::Edit { chat, id, text });
                        add(1, Ask::Delete { chat, id });
                    }
                }
                for t in threads.iter().copied() {
                    let (reply, buttons, text) = (None, false, text.clone());
                    let post = Ask::Post {
                        chat: t,
                        text,
                        reply,
                        buttons,
                    };
                    add(4, post);
                    let on = !c.is_archived(t);
                    add(2, Ask::Archive { chat: t, on });
                }
            }
            if me != Who::Owner {
                let ask = match c.is_member(chat, me) {
                    true => Ask::Remove { chat, who: me },
                    false => Ask::Add { chat, who: me },
                };
                // Above all while it loads.
                let log = Some(format!("log {chat}"));
                let loads = self.calls.iter().any(|c| c.view() == log);
                let n = if loads { 40 } else { 12 };
                near.push((n, talk::Step::Do(Key::Desk, ask)));
            }
        }
        // They read a chat elsewhere before the app has its first list.
        let first = self
            .calls
            .iter()
            .any(|c| c.view().as_deref() == Some("chats"));
        if first && !elsewhere && self.shown["chats"]["chats"].list().is_empty() {
            let key = match me {
                Who::Owner => Key::Desk,
                Who::Bot(b) => Key::Bot(b),
            };
            for chat in c.ids().filter(|x| c.is_member(*x, me)) {
                if let Some(seq) = c.log(chat).into_iter().next_back() {
                    near.push((10, talk::Step::Do(key, Ask::Read { chat, seq })));
                }
            }
        }
        // Whoever took the app out of a chat lets it in again.
        if me != Who::Owner && !elsewhere {
            for chat in c.ids().filter(|x| !c.is_member(*x, me)) {
                near.push((4, talk::Step::Do(Key::Desk, Ask::Add { chat, who: me })));
            }
        }
        let some: u64 = near.iter().map(|(n, _)| n).sum();
        let scale = (total / some.max(1)).max(1);
        let near = near
            .into_iter()
            .map(|(n, s)| (n * scale, Step::Other(i, s)));
        out.extend(near);
        out
    }

    fn person(&self) -> Vec<(u64, Step)> {
        let w = &self.worlds[self.at];
        let (c, me) = (&w.talk.chats, w.who());
        let mut out = vec![(3, Step::Wake), (3, Step::Again), (1, Step::Quit)];
        let stuck = self.quit || self.fate.is_some();
        for i in 0..2 {
            let n = if stuck { 40 } else { 3 };
            out.push((if i == self.at { n } else { n / 2 }, Step::Go(i)));
            for at in 0..3 {
                out.push((30, Step::Slip(at, i)));
            }
        }
        out.push((if stuck { 30 } else { 1 }, Step::Again));
        // What it can see, it can use.
        let known = self.shown["chats"]["chats"].list().iter();
        let known: Vec<Id> = known.filter_map(|c| c["id"].num()).collect();
        out.push((3, Step::Watch(None)));
        for chat in known {
            let few = self.looks.len() < 3;
            let busy = c.log(chat).len() as u64;
            let soon = self.forgets_in().is_some_and(|ms| ms < PATIENT);
            let n = if soon { 5 } else { 1 };
            let n = if few { n * (4 + busy.min(8)) } else { 0 };
            out.push((n, Step::Look(chat)));
            out.push((if few { 30 } else { 0 }, Step::Forget(chat)));
            out.push((if few { 60 } else { 0 }, Step::Bury(chat)));
            out.push((if few { 60 } else { 0 }, Step::Swap(chat)));
            out.push((if few { 60 } else { 0 }, Step::Bounce(chat)));
            out.push((if few { 4 } else { 0 }, Step::Early(chat)));
            out.push((if few { 4 } else { 0 }, Step::Resend(chat)));
            if !self.looks.contains(&chat) {
                continue;
            }
            out.push((2, Step::Leave(chat)));
            out.push((8, Step::Glance(chat)));
            out.push((60, Step::Miss(chat)));
            out.push((4, Step::Late(chat)));
            out.push((4, Step::Back(chat)));
            out.push((4, Step::Watch(Some(chat))));
            out.push((30, Step::Further(chat)));
            out.push((30, Step::More(chat)));
            let text = || w.talk.text(false);
            let mut say = |n: u64, a: Ask| out.push((n, Step::Say(a)));
            let (reply, buttons) = (None, false);
            say(
                14,
                Ask::Post {
                    chat,
                    text: text(),
                    reply,
                    buttons,
                },
            );
            say(5, Ask::Start { chat, text: text() });
            say(
                2,
                Ask::Archive {
                    chat,
                    on: !c.is_archived(chat),
                },
            );
            let Some(log) = self.log(chat) else { continue };
            for m in log["messages"].list().iter().rev().take(3) {
                let id = m["id"].num().unwrap();
                say(3, Ask::Open { chat, id });
                if m["sender"].str() == Some(&me.principal()) {
                    say(
                        4,
                        Ask::Edit {
                            chat,
                            id,
                            text: text(),
                        },
                    );
                    say(2, Ask::Delete { chat, id });
                }
                if !m["flags"]["buttons"].is_null() {
                    let data = "yes".into();
                    say(8, Ask::Press { chat, id, data });
                }
                say(1, Ask::Read { chat, seq: id });
            }
        }
        out.push((2, Step::Say(Ask::Pair(1))));
        out
    }

    fn world_changes(&self) -> Vec<(u64, Step)> {
        let mut out = vec![
            (20, Step::Later(200)),
            (20, Step::Later(700)),
            (10, Step::Later(2000)),
            (10, Step::Later(16_000)),
            (8, Step::Later(46_000)),
            (1, Step::Later(300_000)),
        ];
        if let Some(ms) = self.forgets_in().filter(|ms| *ms > PATIENT) {
            out.push((60, Step::Later(ms - PATIENT + 1000)));
        }
        for i in 0..2 {
            let here = if i == self.at { 3 } else { 1 };
            out.push((here, Step::Down(i)));
            out.push((8 * here, Step::Up(i)));
            for b in BUILDS {
                let n = if b == Build::Same { 8 } else { 1 };
                out.push((here * n, Step::Become(i, b)));
            }
            out.push((here * 6, Step::Revoke(i)));
            let again = Step::Other(i, talk::Step::Restart);
            out.push((here, again));
        }
        out
    }

    // --- Steps.

    /// What does not happen without the other: the first step.
    pub fn begin(&mut self) -> Vec<Json> {
        self.take(&Step::Go(0)).expect("the first step")
    }

    /// Takes a step: what the test must do for it.
    pub fn take(&mut self, step: &Step) -> Result<Vec<Json>, String> {
        self.todo.clear();
        (self.settled, self.rested) = (false, false);
        self.no_news.clear();
        self.moment += 1;
        self.heard_before = self.heard;
        (self.began, self.changed, self.begins) = (None, None, None);
        (self.has_read, self.counts_told) = (None, false);
        self.unread_told = None;
        let before = self.shape();
        let carried = [Step::Arrive(0), Step::Reply(0), Step::Rest].map(|s| s.kind());
        if !carried.contains(&step.kind()) && *step != Step::Later(2000) {
            self.reads.clear();
            self.once = None;
        }
        self.asked = (self.epoch, BTreeMap::new());
        self.do_it(step)?;
        let changed = !self.todo.is_empty() || before != self.shape();
        self.cov.step(&step.kind(), changed);
        Ok(std::mem::take(&mut self.todo))
    }

    fn shape(&self) -> String {
        let w = |w: &World| (w.up, w.build, w.talk.chats.newest(), w.talk.chats.now);
        let worlds: Vec<_> = self.worlds.iter().map(w).collect();
        let moves: Vec<usize> = self
            .worlds
            .iter()
            .map(|w| w.was.values().map(Vec::len).sum())
            .collect();
        let calls: Vec<_> = self.calls.iter().map(|c| c.got.is_some()).collect();
        let written = self
            .socket
            .as_ref()
            .map(|s| (s.written.len(), s.dead, s.made));
        format!(
            "{worlds:?} {moves:?} {calls:?} {written:?} {:?}",
            self.going
        )
    }

    fn nth(&self, i: usize, answered: bool) -> Option<usize> {
        let mut all = self.calls.iter().enumerate();
        all.by_ref()
            .filter(|(_, c)| c.got.is_some() == answered)
            .nth(i)
            .map(|(at, _)| at)
    }

    pub fn can(&self, step: &Step) -> bool {
        let w = &self.worlds[self.at];
        // Nobody uses what they are not shown.
        let shown = |c: Id| {
            let threads = self.shown["threads"].list().iter();
            let all = threads.flat_map(|t| t["view"]["chats"].list());
            let mut all = all.chain(self.shown["chats"]["chats"].list());
            all.any(|x| x["id"].num() == Some(c))
        };
        let there = |c: Id| w.talk.chats.sees(w.who(), c) && shown(c);
        let live = self.socket.as_ref().filter(|s| !s.dead);
        let open = !self.quit && self.going == Going::No && !self.phone.hidden;
        match step {
            Step::Arrive(i) => self.nth(*i, false).is_some(),
            Step::Reply(i) | Step::Spoil(i) => self.nth(*i, true).is_some(),
            Step::Drop(i) => *i < self.calls.len(),
            Step::Accept(_) => live.is_some_and(|s| !s.made),
            Step::Serve => live.is_some_and(|s| s.made) && w.talk.waits(w.client()),
            Step::Hear(_) => live.is_some_and(|s| !s.written.is_empty()),
            Step::Cut(_) => live.is_some_and(|s| s.made),
            Step::Anew => {
                let quiet = self.going == Going::No && self.connected() && live.is_some();
                quiet && !self.calls.is_empty() && self.reachable()
            }
            Step::Twice => live.is_some_and(|s| s.hello) && self.last.is_some(),
            Step::Ghost => self.ghost.is_some(),
            Step::Flow(_) => self.oldest().is_some(),
            Step::Rest | Step::Newest | Step::Crossed => self.reachable(),
            Step::Other(..) => self.fits(step),
            Step::Overtake(s) => {
                let quiet = self.going == Going::No && self.connected() && live.is_some();
                quiet && !self.calls.is_empty() && self.fits(&Step::Other(self.at, s.clone()))
            }
            Step::Down(i) => self.worlds[*i].up,
            Step::Up(i) => !self.worlds[*i].up,
            Step::Become(i, b) => self.worlds[*i].up && self.worlds[*i].build != *b,
            Step::Revoke(i) => {
                let w = &self.worlds[*i];
                w.key == Key::Phone && w.talk.works(Key::Phone)
            }
            Step::Later(_) => true,
            Step::Look(c) => open && there(*c) && !self.looks.contains(c),
            Step::Leave(c) => self.looks.contains(c) && !self.phone.hidden,
            Step::Forget(c) => {
                let soon = self.forgets_in().is_some_and(|ms| ms > 1000);
                soon && self.connected() && self.can(&Step::Look(*c)) && self.changes(*c).is_some()
            }
            Step::Bury(c) => {
                self.connected() && self.can(&Step::Look(*c)) && self.buries(*c).is_some()
            }
            Step::Glance(c) => {
                let can = self.answers(*c).is_some() && self.takes_back(*c).is_some();
                open && self.connected() && self.looks.contains(c) && can
            }
            Step::Late(c) | Step::Back(c) => {
                self.calls.is_empty() && self.can(&Step::Say(self.starts(*c)))
            }
            Step::Swap(c) | Step::Bounce(c) => self.quiet(*c) && self.both(*c),
            Step::Early(c) | Step::Resend(c) => {
                self.quiet(*c) && open && self.can(&Step::Other(self.at, self.posts(*c)))
            }
            Step::Miss(c) => {
                let some = self
                    .log(*c)
                    .is_some_and(|l| !l["messages"].list().is_empty());
                let mine = some && self.both(*c);
                open && self.connected() && live.is_some() && self.looks.contains(c) && mine
            }
            Step::Watch(_) if self.phone.hidden => false,
            Step::Watch(None) => self.watch.is_some(),
            Step::Watch(Some(c)) => self.looks.contains(c) && self.watch != Some(*c),
            Step::Say(a) => {
                let few = self.acts.iter().filter(|a| !a.done).count() < 4;
                let about = match a {
                    Ask::Edit { chat, id, .. } | Ask::Delete { chat, id } => Some((chat, id)),
                    Ask::Open { chat, id } | Ask::Press { chat, id, .. } => Some((chat, id)),
                    Ask::Read { chat, seq } => Some((chat, seq)),
                    _ => None,
                };
                let there_too = about.is_none_or(|(chat, id)| {
                    let log = self.log(*chat).map_or(&[][..], |l| l["messages"].list());
                    log.iter().any(|m| m["id"].num() == Some(*id))
                });
                // The phone says it from its message box.
                let free = |c| !a.keyed() || !self.is_phone() || self.box_is_free(c);
                let pressed = self.is_phone() && matches!(a, Ask::Press { .. });
                let free = !pressed && a.chat().is_none_or(free);
                open && few && a.chat().is_none_or(there) && there_too && free
            }
            Step::Further(_) | Step::More(_) if self.phone.hidden => false,
            Step::Further(c) => self.log(*c).is_some_and(|l| l["hasMore"] == true.into()),
            Step::More(c) => self.threads(*c).is_some_and(|t| !t["next"].is_null()),
            Step::Wake if self.is_phone() => false,
            Step::Again | Step::Wake | Step::Quit => !self.quit && !self.phone.hidden,
            Step::Go(_) => !self.phone.hidden,
            Step::Slip(..) if self.is_phone() => false,
            Step::Slip(i, _) => {
                let read =
                    |at: usize| self.calls[at].act.is_none() && self.calls[at].world == self.at;
                self.nth(*i, true).is_some_and(read)
            }
            own => self.thumb_can(own),
        }
    }

    /// Whether others can do that now.
    fn fits(&self, step: &Step) -> bool {
        match step {
            Step::Other(i, s) => self.worlds[*i].up && self.worlds[*i].talk.can(s),
            _ => false,
        }
    }

    fn do_it(&mut self, step: &Step) -> Result<(), String> {
        match step {
            Step::Arrive(i) => self.arrive(self.nth(*i, false).unwrap())?,
            Step::Reply(i) => self.reply(self.nth(*i, true).unwrap(), false),
            Step::Spoil(i) => self.reply(self.nth(*i, true).unwrap(), true),
            Step::Drop(i) => self.lose(*i),
            Step::Accept(ok) => self.accept(*ok),
            Step::Serve => self.serve()?,
            Step::Hear(n) => self.hear(*n)?,
            Step::Cut(told) => self.cut(*told),
            Step::Anew => {
                let old = self.calls.iter().map(|c| c.n).max().unwrap();
                self.going = Going::Anew(old, 20);
                self.cut(true);
            }
            Step::Twice => {
                self.cov.fault("a message comes twice");
                let s = self.socket.as_mut().unwrap();
                (s.heard, s.due, s.probed) = (self.now, self.now + DEAD, false);
                let n = s.n;
                let frame = self.last.clone().unwrap().with("socket", n);
                self.act("frame", frame);
            }
            Step::Ghost => {
                self.cov
                    .fault("something comes on a connection it has ended");
                let frame = self.ghost.take().unwrap();
                self.act("frame", frame);
            }
            Step::Flow(n) => self.going = Going::Flow(*n),
            Step::Rest | Step::Newest | Step::Crossed => {
                self.newest = *step == Step::Newest;
                self.crossed = *step == Step::Crossed;
                self.going = Going::Rest(40, false);
            }
            Step::Other(i, s) => self.other(*i, s)?,
            Step::Overtake(s) => self.going = Going::Overtake(Some(s.clone())),
            Step::Down(i) => {
                self.worlds[*i].up = false;
                self.cov.fault("the server is down");
                self.gone(*i);
            }
            Step::Up(i) => self.worlds[*i].up = true,
            Step::Become(i, b) => {
                if *b != Build::Same {
                    self.cov.fault(format!("the server is {b:?}"));
                }
                self.worlds[*i].build = *b;
                self.gone(*i);
            }
            Step::Revoke(i) => {
                let w = &mut self.worlds[*i];
                w.talk.take(&talk::Step::Revoke)?;
                w.talk.settle();
                self.cov.fault("the key is taken back");
            }
            Step::Later(ms) => self.later(*ms)?,
            Step::Look(c) => {
                self.looks.insert(*c);
                self.act("look", map([("chat", (*c).into()), ("on", true.into())]));
            }
            Step::Leave(c) => {
                self.looks.remove(c);
                self.left = Some(self.now);
                self.failed
                    .retain(|v| v == "chats" || !v.ends_with(&format!(" {c}")));
                self.w().must.retain(|(chat, _)| chat != c);
                self.act("look", map([("chat", (*c).into()), ("on", false.into())]));
                if self.watch == Some(*c) {
                    self.watched(None);
                }
            }
            Step::Forget(c) => {
                let ms = self.forgets_in().unwrap() - 1000;
                let change = Step::Overtake(self.changes(*c).unwrap());
                self.then = vec![Step::Flow(30), Step::Later(1000), change, Step::Look(*c)];
                self.later(ms)?;
            }
            Step::Bury(c) => {
                let reply = self.buries(*c).unwrap();
                let at = self.at;
                let talk::Step::Do(_, own) = reply.clone() else {
                    unreachable!()
                };
                let other = Step::Other(at, reply.clone());
                let mut all = vec![Step::Other(at, self.posts(*c)); LOG];
                all.extend([Step::Look(*c), Step::Rest, other.clone(), Step::Rest]);
                // Now it shows that message too.
                all.extend([Step::Further(*c), Step::Overtake(reply), Step::Rest]);
                // Its own reply it has before the one that came first.
                let own = [other, Step::Say(own), Step::Arrive(0), Step::Reply(0)];
                all.extend(own.clone());
                all.push(Step::Rest);
                // And what it asks for then gets lost: it asks again.
                all.extend(own);
                all.extend([Step::Serve, Step::Hear(usize::MAX), Step::Arrive(0)]);
                all.extend([Step::Drop(0), Step::Later(AGAIN + 1000), Step::Rest]);
                self.plan(all);
            }
            Step::Glance(c) => {
                let says = self.answers(*c).unwrap();
                let old = self.takes_back(*c).unwrap();
                self.plan(vec![
                    Step::Watch(Some(*c)),
                    Step::Rest,
                    Step::Other(self.at, says),
                    Step::Other(self.at, old),
                    Step::Serve,
                    Step::Hear(usize::MAX),
                    Step::Later(700),
                    Step::Crossed,
                ]);
            }
            Step::Miss(c) => {
                let (at, who) = (self.at, self.worlds[self.at].who());
                let desk = |a| Step::Other(at, talk::Step::Do(Key::Desk, a));
                let says = Step::Other(at, self.posts(*c));
                let mut all = vec![
                    Step::Cut(true),
                    desk(Ask::Remove { chat: *c, who }),
                    says.clone(),
                    Step::Rest,
                    desk(Ask::Add { chat: *c, who }),
                ];
                all.extend(vec![says; LOG]);
                all.push(Step::Rest);
                self.plan(all);
            }
            Step::Swap(c) => {
                let who = self.worlds[self.at].who();
                let again = talk::Step::Do(Key::Desk, Ask::Add { chat: *c, who });
                let mut all = self.fills(*c);
                all.extend([Step::Look(*c), Step::Rest, Step::Further(*c)]);
                all.push(Step::Overtake(again));
                all.extend(self.says(*c, LOG + 1));
                all.push(Step::Newest);
                self.plan(all);
            }
            Step::Early(c) => {
                let mut all = self.fills(*c);
                all.extend([Step::Look(*c), self.own(*c), Step::Arrive(2)]);
                all.extend(self.says(*c, LOG + 1));
                all.extend([Step::Reply(0), Step::Serve, Step::Hear(usize::MAX)]);
                all.push(Step::Rest);
                self.plan(all);
            }
            Step::Resend(c) => {
                let mut all = self.fills(*c);
                all.extend([self.own(*c), Step::Arrive(0), Step::Drop(0)]);
                all.extend(self.says(*c, LOG + 1));
                all.extend([Step::Serve, Step::Hear(usize::MAX), Step::Look(*c)]);
                all.extend([Step::Arrive(0), Step::Arrive(0)]);
                all.extend([Step::Reply(0), Step::Reply(0), Step::Rest]);
                self.plan(all);
            }
            Step::Bounce(c) => {
                let (at, who) = (self.at, self.worlds[self.at].who());
                let desk = |a| Step::Other(at, talk::Step::Do(Key::Desk, a));
                let mut all = self.fills(*c);
                // What it asked for comes after it is told that.
                all.extend([Step::Look(*c), Step::Arrive(0), Step::Arrive(0)]);
                all.extend([desk(Ask::Remove { chat: *c, who }), Step::Serve]);
                all.extend([Step::Hear(usize::MAX), Step::Reply(0), Step::Reply(0)]);
                all.push(Step::Cut(true));
                all.push(desk(Ask::Add { chat: *c, who }));
                all.extend(self.says(*c, LOG + 1));
                all.extend([Step::Rest, Step::Other(at, self.posts(*c)), Step::Rest]);
                all.extend([true, false].map(|on| desk(Ask::Archive { chat: *c, on })));
                all.push(Step::Rest);
                self.plan(all);
            }
            Step::Late(c) => {
                let chat = self.worlds[self.at].talk.chats.ids().max().unwrap() + 1;
                let away = talk::Step::Do(Key::Desk, Ask::Archive { chat, on: true });
                self.plan(vec![
                    Step::Say(self.starts(*c)),
                    Step::Arrive(0),
                    Step::Other(self.at, away),
                    Step::Serve,
                    Step::Hear(usize::MAX),
                    Step::Rest,
                ]);
            }
            Step::Back(c) => {
                let chat = self.worlds[self.at].talk.chats.ids().max().unwrap() + 1;
                let put = |on| Step::Say(Ask::Archive { chat, on });
                let answered = [Step::Arrive(0), Step::Reply(0), Step::Rest];
                let mut all = vec![Step::Say(self.starts(*c)), Step::Rest];
                all.extend([put(true), Step::Rest, put(false)]);
                all.extend(answered);
                self.plan(all);
            }
            Step::Watch(c) => self.watched(*c),
            Step::Say(a) => self.say(a),
            Step::Further(c) => self.more("loadOlderMessages", "chatId", *c, LOG),
            Step::More(c) => self.more("loadMoreThreads", "parentChatId", *c, PAGE),
            Step::Again => {
                self.haunt();
                self.anew();
                self.act("retry", map([]));
            }
            Step::Wake => {
                if let Some(s) = &mut self.socket {
                    if !std::mem::replace(&mut s.probed, true) {
                        s.due = self.now + DEAD_AWAKE;
                    }
                    if s.dead {
                        self.cov.fault("it wakes up with a dead connection");
                    }
                }
                self.act("wake", map([]));
            }
            Step::Go(i) => self.go(*i),
            Step::Slip(i, to) => {
                self.reply(self.nth(*i, true).unwrap(), false);
                self.cov
                    .fault("an answer comes as it goes to another server");
                self.go(*to);
                // All at once.
                let n = self.todo.len() - 1;
                for d in &mut self.todo[..n] {
                    *d = std::mem::replace(d, Json::Null).with("rush", true);
                }
            }
            Step::Quit => {
                self.haunt();
                self.anew();
                (self.quit, self.config) = (true, self.config + 1);
                self.looks_over();
                self.signs_out();
                self.act("stop", map([]));
            }
            own => self.thumb_does(own)?,
        }
        Ok(())
    }

    /// It begins to connect anew: what is on its way does not count.
    fn anew(&mut self) {
        self.new_epoch();
        self.fate = None;
        self.failed.clear();
        if self.acts.iter().any(|a| !a.done) {
            self.cov.fault("it connects anew while it says something");
        }
    }

    fn new_epoch(&mut self) {
        self.epoch += 1;
        (self.at_once, self.away, self.soon) = (false, false, None);
    }

    fn turned_away(&mut self, status: &'static str) {
        self.new_epoch();
        self.cov.join(format!("the app is told: {status}"));
        self.cov
            .moved("connection", self.name(), "refuse", "refused");
        self.fate = Some(status);
        self.on = false;
        self.drop_socket();
    }

    fn name(&self) -> &'static str {
        match &self.socket {
            _ if self.fate.is_some() => "refused",
            Some(s) if s.hello => "connected",
            Some(_) => "connecting",
            None => "down",
        }
    }

    fn go(&mut self, i: usize) {
        if self.calls.iter().any(|c| c.world != i) {
            self.cov
                .fault("it goes to another server and an answer of the old one comes");
        }
        self.haunt();
        self.anew();
        self.quit = false;
        self.at = i;
        self.keys += 1;
        self.token = self.good_token();
        let w = &mut self.worlds[i];
        if !w.talk.works(w.key) {
            // The owner made another one.
            w.key = Key::Desk;
        }
        self.phone.saved_had = None;
        self.forgets(i);
        let v = [
            ("url", format!("http://{}", host(i)).into()),
            ("key", self.token.as_str().into()),
        ];
        self.act("go", map(v));
    }

    /// What it knew of its server it has forgotten.
    fn forgets(&mut self, i: usize) {
        (self.config, self.had) = (self.config + 1, None);
        self.on = false;
        (self.first_epoch, self.left) = (self.epoch, None);
        self.broken.clear();
        self.thumb_forgets();
        let w = &mut self.worlds[i];
        w.told.clear();
        w.got.clear();
        w.unsure.clear();
        w.early.clear();
        self.waits.clear();
        self.looks_over();
    }

    /// Whoever used the app does not look at anything of the server before.
    fn looks_over(&mut self) {
        for w in &mut self.worlds {
            w.must.clear();
        }
        for c in std::mem::take(&mut self.looks) {
            self.act("look", map([("chat", c.into()), ("on", false.into())]));
        }
        self.watched(None);
        self.read.clear();
    }

    fn watched(&mut self, c: Option<Id>) {
        self.watch = c;
        self.act("watch", map([("chat", c.into())]));
    }

    // --- The servers.

    fn other(&mut self, i: usize, s: &talk::Step) -> Result<(), String> {
        let at = self.moment;
        let w = &mut self.worlds[i];
        if let talk::Step::Do(_, Ask::Add { chat, who }) = s {
            if *who == w.who() {
                w.joined.insert(*chat, at);
            }
        }
        let mut t = &mut w.talk;
        t.take(&talk::Step::Later(1))?;
        match s {
            talk::Step::Do(k, a) => _ = t.ask(*k, a, None, None),
            talk::Step::Burst(k, chat, same, n, _) => {
                for _ in 0..*n {
                    let ask = Ask::Post {
                        chat: *chat,
                        text: t.text(*same),
                        reply: None,
                        buttons: false,
                    };
                    t.ask(*k, &ask, None, None);
                    t.settle();
                    w.note(at);
                    t = &mut w.talk;
                }
            }
            talk::Step::Pass => _ = t.offer(),
            talk::Step::Claim(b, c) => _ = t.claim(*b, *c),
            _ => {}
        }
        if *s == talk::Step::Restart {
            self.cov.fault("the server starts again");
            self.gone(i);
        }
        let t = &mut self.worlds[i].talk;
        t.take(s)?;
        t.settle();
        match s {
            talk::Step::Do(_, ask) => self.worlds[i].note_after(ask, at),
            _ => self.worlds[i].note(at),
        }
        Ok(())
    }

    /// The server is not there for a moment, or for longer.
    fn gone(&mut self, i: usize) {
        if i == self.at && self.socket.as_ref().is_some_and(|s| s.made && !s.dead) {
            self.close(1006);
        }
    }

    fn arrive(&mut self, at: usize) -> Result<(), String> {
        let c = self.calls[at].clone();
        let i = c.world;
        if !self.worlds[i].up {
            self.lose(at);
            return Ok(());
        }
        let w = &mut self.worlds[i];
        let works = w.talk.works(w.key) && c.token == token(i, self.keys);
        let (status, body) = match c.path.as_str() {
            "/healthz" => (200, map([("ok", true.into())])),
            path if path != "/api/version" && w.build == Build::Newer => wire::too_old(99),
            _ if !works => (401, map([("error", "refused".into())])),
            "/api/version" => (200, w.build.version().json()),
            path if c.method == "GET" => w
                .wire
                .read(&w.talk.chats, w.who(), path)
                .ok_or_else(|| format!("the app asks for {path}, which no server knows"))?,
            path => {
                let (ask, own, _) = wire::asked(&c.method, path, &c.body)
                    .ok_or_else(|| format!("the app asks for {} {path} {}", c.method, c.body))?;
                w.talk.take(&talk::Step::Later(1))?;
                let a: Answer = w.talk.ask(w.key, &ask, own.as_ref(), None);
                w.talk.settle();
                w.note_after(&ask, self.moment);
                let body = match &a.body {
                    Body::Wait(s, _) => {
                        map([("error", "refused".into()), ("retry_after", (*s).into())])
                    }
                    _ => w.wire.answer(&a).expect("an answer to an app"),
                };
                (a.status, body)
            }
        };
        self.calls[at].got = Some((status, body, self.moment));
        // Behind those that were answered before.
        let c = self.calls.remove(at);
        self.calls.push(c);
        Ok(())
    }

    /// How a read of what the app shows went.
    fn loaded(&mut self, c: &Call, ok: bool) {
        if c.epoch == u32::MAX {
            return;
        }
        if let Some(id) = c.one().filter(|_| c.world == self.at) {
            match ok {
                true => self.waits.remove(&id),
                false => self.waits.insert(id, self.now),
            };
        }
        if let Some(view) = c.view().filter(|_| c.epoch >= self.first_epoch) {
            // Of a chat that was taken away it takes nothing.
            let w = &self.worlds[self.at];
            let gone = |(chat, at): (&Id, &u64)| view == format!("log {chat}") && *at > c.heard;
            let gone = w.taken.iter().any(gone);
            match ok && c.epoch == self.epoch && !gone {
                true => self.broken.remove(&view),
                false => self.broken.insert(view),
            };
        }
        if let Some(view) = c.view().filter(|_| c.epoch == self.epoch) {
            match ok {
                true => self.failed.remove(&view),
                false => self.failed.insert(view),
            };
        }
    }

    /// What an answer that reaches the app says of the one who asked.
    fn outcome(&mut self, c: &Call, status: u16) {
        self.phone.answered(c.since, self.now);
        let mine = c.epoch == self.epoch;
        if mine && c.probes() {
            self.away = !(200..300).contains(&status);
        }
        let act = self.acts.iter_mut().find(|a| Some(a.n) == c.act);
        if let Some(a) = act {
            a.waits = false;
            a.last = Some(if mine { status } else { 0 });
        }
    }

    fn reply(&mut self, at: usize, spoilt: bool) {
        let c = self.calls.remove(at);
        let (mut status, mut body, was) = c.got.clone().unwrap();
        if spoilt {
            self.cov.fault("an error in place of the answer");
            (status, body) = (502, map([("error", "bad gateway".into())]));
        }
        self.outcome(&c, status);
        self.loaded(&c, status < 300);
        if c.view().is_some() && c.epoch == self.epoch {
            *self.reads.entry(c.path.clone()).or_default() += 1;
            if let Some(once) = self.once.as_mut().filter(|_| status < 300) {
                once.insert(c.path.clone());
            }
        }
        let v = [
            ("call", c.n.into()),
            ("status", i64::from(status).into()),
            ("body", body.to_string().into()),
        ];
        self.act("reply", map(v));
        if c.epoch != self.epoch || c.world != self.at {
            return;
        }
        match status {
            401 => return self.turned_away("unauthorized"),
            426 => return self.turned_away("client_too_old"),
            _ if status >= 300 => return,
            _ if c.path == NEWEST => return self.sign_of_life(c.socket, &body),
            _ => {}
        }
        if c.path == "/api/version" {
            // As it was when it answered.
            let same = |b: &Build| b.version().json() == body;
            let b = BUILDS.into_iter().find(same).unwrap();
            if let Some(no) = self.refusal(b) {
                self.turned_away(no);
            }
            return;
        }
        let w = &mut self.worlds[self.at];
        let marks = body["messages"]
            .list()
            .iter()
            .map(|m| &m["thread"]["chat_id"]);
        let ids = body["chats"].list().iter().map(|c| &c["id"]).chain(marks);
        let own = [&body["thread"]["id"], &body["thread"]["chat_id"]];
        let own = own
            .into_iter()
            .chain((!body["members"].is_null()).then_some(&body["id"]));
        w.got
            .extend(ids.chain(own).filter_map(|id| Some((id.num()?, was))));
        let mut late = false;
        let mut removed = false;
        for m in body["messages"].list() {
            late |= w.told_later(Thing::Said(m["id"].num().unwrap()), was);
            let chat = Thing::Chat(m["chat_id"].num().unwrap());
            let last = w.was[&chat].last().unwrap();
            removed |= w.told_later(chat, was) && last.1.is_none();
        }
        if !body["chats"].is_null() {
            w.hushed.retain(|_, at| *at > was);
        }
        self.counts_told |= !body["chats"].is_null() || !body["unread"].is_null();
        let one = c.act.is_some().then_some(&body);
        let quiet = c.heard == self.heard;
        if quiet && c.path == "/api/chats" {
            let there = |id: &&Id| {
                let mut all = body["chats"].list().iter();
                all.any(|c| c["id"].num() == Some(**id))
            };
            w.unlisted = w.got.keys().filter(|id| !there(id)).copied().collect();
        }
        for c in body["chats"].list().iter().chain(one) {
            // That it was let in again it can have from here first.
            let id = c["id"].num().unwrap_or_default();
            if !c["members"].is_null() && w.joined.get(&id).is_some_and(|t| *t <= was) {
                // Or from the next, if it heard anything since it asked.
                if quiet {
                    w.joined.remove(&id);
                }
                w.apart.insert(id);
                w.back.insert(id, self.heard);
            }
        }
        for c in body["chats"].list() {
            late |= w.told_later(Thing::Chat(c["id"].num().unwrap()), was);
        }
        if let Some(first) = body["messages"].list().first() {
            let (chat, first) = (first["chat_id"].num().unwrap(), first["id"].num().unwrap());
            w.paged.insert(chat, was);
            // One asked for before it was taken out brings nothing.
            let out = w.taken.get(&chat).is_some_and(|at| *at > c.heard);
            if c.view().is_some() && !out && w.apart.remove(&chat) {
                w.must.retain(|(c, id)| *c != chat || *id >= first);
            }
        }
        // What they asked for further back is there once it says that it is,
        // unless the chat was let in again meanwhile.
        let further = c.act.filter(|_| c.path.contains("before="));
        if let Some(a) = self.acts.iter_mut().find(|a| Some(a.n) == further) {
            a.first = body["messages"].list().len() < LOG;
            for m in body["messages"].list() {
                let (chat, id) = (m["chat_id"].num().unwrap(), m["id"].num().unwrap());
                let since = |m: &BTreeMap<Id, u64>| m.get(&chat).is_some_and(|at| *at >= c.heard);
                let gap = w.apart.contains(&chat) || w.joined.contains_key(&chat);
                if !since(&w.taken) && !since(&w.back) && !gap && !a.apart {
                    a.further.push((chat, id));
                }
            }
        }
        // It keeps what it knows, if it heard anything since it asked.
        let had = self.had;
        let whole = body["messages"]
            .list()
            .iter()
            .map(|m| Thing::Said(m["id"].num().unwrap()));
        let chats = body["chats"]
            .list()
            .iter()
            .map(|c| Thing::Chat(c["id"].num().unwrap()));
        for thing in whole.chain(chats) {
            if let Thing::Said(id) = thing {
                w.fresh.insert(thing);
                w.fresh.insert(Thing::Replies(id));
                if Some(id) > had && c.act.is_none() {
                    w.early.insert(id);
                }
            }
            let before = w.unsure.contains(&thing);
            w.counted(thing, was, had);
            if before && c.heard != self.heard {
                w.unsure.insert(thing);
            }
        }
        if removed {
            self.cov
                .join("the messages of a chat arrive after it was taken away");
        }
        match (late, body["chats"].is_null()) {
            (true, true) => self.cov.fault("messages come that have changed since"),
            (true, false) => self.cov.fault("chats come that have changed since"),
            _ => {}
        }
        self.turn += 1;
        for c in body["chats"].list() {
            if let Some(id) = c["id"].num().filter(|_| c["archived_at"].is_null()) {
                w.named.insert(id, self.turn);
            }
        }
        // A thread in it can count for the chat above.
        let threads = body["chats"].list().iter().map(|c| &c["parent_chat_id"]);
        let roots = body["messages"].list().iter();
        let hung = roots.filter(|m| !m["thread"].is_null());
        for above in threads.chain(hung.map(|m| &m["chat_id"])) {
            if let Some(above) = above.num() {
                w.word.insert(Thing::Chat(above), self.turn);
            }
        }
        if c.act.is_none() {
            return;
        }
        (self.once, self.stirred) = (None, Some(self.now));
        self.heard += 1;
        if !body["members"].is_null() {
            w.unsure.insert(Thing::Chat(body["id"].num().unwrap()));
        }
        // So with a thread that has replies: older frames may still come.
        let thread = match body["thread"].is_null() {
            true => &body,
            false => &body["thread"],
        };
        if !thread["last_message"].is_null() {
            if let Some(parent) = thread["parent_chat_id"].num() {
                w.unsure.insert(Thing::Chat(parent));
                w.unsure
                    .insert(Thing::Said(thread["root_message_id"].num().unwrap()));
            }
        }
        // A thread it began is there at once. What it said or began may have
        // gone with the chat, or came after that.
        let act = self.acts.iter().find(|a| Some(a.n) == c.act);
        let (heard, ask) = (act.map(|a| a.heard), act.and_then(|a| a.ask.clone()));
        let taken = w.taken.clone();
        let kept = |c: Id| taken.get(&c).copied() <= heard;
        if let Some(Ask::Read { chat, seq }) = &ask {
            self.has_read = Some((*chat, *seq));
        }
        let begins = matches!(ask, Some(Ask::Start { .. } | Ask::Open { .. }));
        if begins && thread["archived_at"].is_null() {
            let n = |k: &str| thread[k].num().unwrap();
            let (parent, root, id) = (n("parent_chat_id"), n("root_message_id"), n("id"));
            if kept(id) && kept(parent) && !w.told_later(Thing::Chat(id), was) {
                let started = matches!(ask, Some(Ask::Start { .. }));
                self.began = Some((started, parent, root, id));
            }
        }
        let did = match &ask {
            Some(Ask::Archive { chat, .. }) if kept(*chat) => Some(Thing::Chat(*chat)),
            Some(Ask::Edit { chat, id, .. } | Ask::Delete { chat, id }) if kept(*chat) => {
                Some(Thing::Said(*id))
            }
            _ => None,
        };
        let turn = act.map(|a| a.turn);
        let crossed = |t: &Thing| w.word.get(t).copied() > turn;
        if let Some(thing) = did.filter(|t| !crossed(t)) {
            // A list may have brought it back before its answer.
            let named = matches!(thing, Thing::Chat(c) if w.named.get(&c).copied() > turn);
            self.changed = Some((thing, body.clone(), named));
        }
        if ask.is_some() {
            let said = [&body["chat_id"], &body["message"]["chat_id"]];
            let chats = said.into_iter().chain([&thread["parent_chat_id"]]);
            let of = chats.filter_map(Json::num).map(Thing::Chat);
            let read = match ask {
                Some(Ask::Read { chat, .. }) => Some(Thing::Chat(chat)),
                Some(Ask::Pair(_)) => body["id"].num().map(Thing::Chat),
                _ => None,
            };
            for thing in of.chain(did).chain(read) {
                if let Thing::Chat(c) = thing {
                    if let Some((above, _)) = w.talk.chats.thread_of(c) {
                        w.word.insert(Thing::Chat(above), self.turn);
                    }
                }
                w.word.insert(thing, self.turn);
            }
        }
        // Its own words it shows at once.
        let said = match body["message"].is_null() {
            true => &body,
            false => &body["message"],
        };
        if let (Some(chat), Some(id)) = (said["chat_id"].num(), said["id"].num()) {
            if w.told_later(Thing::Said(id), was) {
                self.cov
                    .fault("the answer to what it did comes after a newer update");
            }
            // What was said before it, and is told later, may be counted or not.
            let before = w
                .messages_of(chat)
                .into_iter()
                .any(|m| Some(m) > had && m < id);
            if let Some((_, root)) = w.talk.chats.thread_of(chat).filter(|_| before) {
                w.unsure.insert(Thing::Said(root));
            }
            // One sent again may be from further back than what is loaded, and
            // nothing says that all that follows it is told.
            let log = self.log(chat);
            let loaded = log.is_some();
            let far = log.is_some_and(|l| {
                let first = l["messages"].list().first();
                l["hasMore"] == true.into() && first.is_some_and(|m| m["id"].num() > Some(id))
            });
            // While it loads, that is for the page and what is told live.
            if kept(chat) && !far && (loaded || !self.connected()) {
                self.expect(chat, id);
                if !self.connected() {
                    self.w().apart.insert(chat);
                }
            }
        }
    }

    /// The app must show that message, if it shows the chat.
    fn expect(&mut self, chat: Id, id: Id) {
        if self.looks.contains(&chat) {
            self.w().must.insert((chat, id));
        }
    }

    fn lose(&mut self, at: usize) {
        let c = self.calls.remove(at);
        self.cov.fault(match (&c.got, c.act) {
            (Some(_), Some(_)) => "the answer to what it said is lost",
            (Some(_), None) => "an answer is lost",
            _ => "a request is lost",
        });
        self.outcome(&c, 0);
        self.loaded(&c, false);
        self.act("fail", map([("call", c.n.into())]));
    }

    // --- The connection.

    fn accept(&mut self, ok: bool) {
        let s = self.socket.clone().unwrap();
        let w = &mut self.worlds[self.at];
        let i = w.client();
        w.talk.clients[i].had = s.after;
        let works = w.talk.works(w.key) && self.token == token(self.at, self.keys);
        let let_in = ok && w.up && works && w.build != Build::Newer;
        if !let_in {
            self.cov.fault("the connection is not made");
            return self.close(1006);
        }
        w.talk.dial(i);
        self.cov
            .moved("connection", "down", "connect", "connecting");
        let s = self.socket.as_mut().unwrap();
        (s.made, s.heard, s.looked) = (true, self.now, self.now);
        let n = s.n;
        self.act("open", map([("socket", n.into())]));
    }

    /// The server's or the network's end: the app is told.
    fn close(&mut self, code: u16) {
        let s = self.socket.as_ref().unwrap();
        let v = map([("socket", s.n.into()), ("code", i64::from(code).into())]);
        self.act("close", v);
        self.hurry(code, self.now);
        self.drop_socket();
    }

    /// One that worked is over: the app tries again soon.
    fn hurry(&mut self, code: u16, at: Ms) {
        let worked = self.socket.as_ref().is_some_and(|s| s.hello);
        if worked && ![GONE, RELOAD].contains(&code) {
            self.soon = Some(at + SOON);
        }
    }

    /// The app ends its connection, and something is still on its way on it.
    fn haunt(&mut self) {
        self.ghost = None;
        if let Some(s) = self
            .socket
            .clone()
            .filter(|s| !s.dead && !s.written.is_empty())
        {
            let w = &mut self.worlds[self.at];
            let f = w.talk.read(w.client()).expect("a frame for each moment");
            let text = w.wire.frame(&w.build.version(), w.who(), &f).to_string();
            self.ghost = Some(map([("socket", s.n.into()), ("text", text.into())]));
        }
        self.drop_socket();
    }

    fn drop_socket(&mut self) {
        self.last = None;
        if self.socket.as_ref().is_some_and(|s| s.hello) {
            self.cov.moved("connection", "connected", "drop", "down");
            if self.acts.iter().any(|a| !a.done) {
                self.cov
                    .fault("the connection is lost while it says something");
            }
        }
        if self.socket.take().is_some_and(|s| s.made) {
            let w = &mut self.worlds[self.at];
            let i = w.client();
            if w.talk.connected(i) {
                w.talk.take(&talk::Step::Cut(i)).unwrap();
            }
        }
    }

    fn cut(&mut self, told: bool) {
        if told {
            return self.close(1006);
        }
        self.cov.fault("the connection dies and nobody is told");
        let s = self.socket.as_mut().unwrap();
        s.dead = true;
        let n = s.n;
        self.act("silence", map([("socket", n.into())]));
    }

    fn serve(&mut self) -> Result<(), String> {
        let moment = self.moment;
        let w = self.w();
        let i = w.client();
        let closed = match w.talk.works(w.key) {
            false => Some(GONE),
            true => w.talk.behind(i).0.then_some(RELOAD),
        };
        let frames = w.talk.serve(i, closed)?;
        if let Some(code) = closed {
            self.cov.fault(match code {
                GONE => "the connection is closed: the key is gone",
                _ => "the connection is closed: it fell behind",
            });
            self.close(code);
            match code {
                GONE => self.turned_away("unauthorized"),
                _ => self.at_once = true,
            }
            return Ok(());
        }
        let s = self.socket.as_mut().unwrap();
        s.written.extend(frames.iter().map(|_| moment));
        Ok(())
    }

    fn hear(&mut self, n: usize) -> Result<(), String> {
        let (mut only_said, mut elsewhere) = (self.calls.is_empty(), BTreeSet::new());
        for _ in 0..n {
            let Some(s) = &mut self.socket else { break };
            let Some(at) = s.written.pop_front() else {
                break;
            };
            (s.heard, s.due, s.probed) = (self.now, self.now + DEAD, false);
            let socket = s.n;
            let w = &mut self.worlds[self.at];
            let i = w.client();
            let f = w.talk.read(i).expect("a frame for each moment");
            let (who, version) = (w.who(), w.build.version());
            let text = w.wire.frame(&version, who, &f).to_string();
            let v = map([("socket", socket.into()), ("text", text.into())]);
            if matches!(f, Frame::Message(..)) {
                self.last = Some(v.clone());
            }
            self.act("frame", v);
            match f {
                Frame::Hello(_) => {
                    // Of what it heard just before it may still ask.
                    let quiet = self.stirred.is_none_or(|t| self.now > t + SOON);
                    // And of a chat it was let into meanwhile.
                    let quiet = quiet && self.worlds[self.at].joined.is_empty();
                    self.once = quiet.then(BTreeSet::new);
                }
                Frame::Ready(_) => {}
                _ => (self.once, self.stirred) = (None, Some(self.now)),
            }
            self.heard += 1;
            self.turn += 1;
            only_said &= matches!(f, Frame::Message(..));
            if let Frame::Message((_, Some((parent, root))), _) = &f {
                let shows = |l: &Json| {
                    let mut all = l["messages"].list().iter();
                    all.any(|m| m["id"].num() == Some(*root))
                };
                if self.log(*parent).is_some_and(|l| !shows(l)) {
                    elsewhere.insert(*parent);
                }
            }
            self.told(&f, at, version.protocol)?;
            self.unread_told = match &f {
                Frame::Changed(_, c) => (c.unread > 0).then_some(c.id),
                _ => None,
            };
            if let Frame::Message(_, m) = &f {
                if let Some(key) = m.key.as_ref().filter(|_| m.sender == who) {
                    self.has(m.chat, key);
                }
            }
            let had = self.had;
            let w = self.w();
            if let Frame::Message(_, m) | Frame::Updated(_, m) | Frame::Deleted(_, m) = &f {
                w.fresh.insert(Thing::Said(m.id));
                // Of one that was there before, or was and is no more, it is not
                // told with the message.
                let mut was = w.was[&Thing::Said(m.id)].iter().filter(|(t, _)| *t <= at);
                let none = |j: &Option<Json>| j.as_ref().is_none_or(|j| j["thread"].is_null());
                if m.thread.is_some() || was.all(|(_, j)| none(j)) {
                    w.fresh.insert(Thing::Replies(m.id));
                }
            }
            if let Frame::Threaded { root, .. } = &f {
                // Of a message it does not have it forgets that.
                if w.fresh.contains(&Thing::Said(*root)) {
                    w.fresh.insert(Thing::Replies(*root));
                }
            }
            if let Frame::Message((_, Some((_, root))), m) = &f {
                // Whether that thread's count has it already, too. It goes by
                // the time of the last one, which two may share.
                let c = &w.talk.chats;
                let same = |id: &Id| *id != m.id && c.message(*id).is_some_and(|x| x.at == m.at);
                if w.early.contains(&m.id) || c.log(m.chat).iter().any(same) {
                    w.unsure.insert(Thing::Said(*root));
                }
            }
            match &f {
                Frame::Message(_, m) | Frame::Updated(_, m) | Frame::Deleted(_, m)
                    if m.thread.is_some() =>
                {
                    w.counted(Thing::Said(m.id), at, had)
                }
                // It comes in any order with what is said of its threads.
                Frame::Changed(_, c) => {
                    w.unsure.insert(Thing::Chat(c.id));
                    self.counts_told = true;
                }
                Frame::Threaded { .. } => self.counts_told = true,
                _ => {}
            }
        }
        if only_said {
            self.no_news = elsewhere;
        }
        Ok(())
    }

    fn told(&mut self, f: &Frame, at: u64, protocol: i64) -> Result<(), String> {
        let w = &mut self.worlds[self.at];
        let (chat, said) = match f {
            Frame::Message(_, m) | Frame::Updated(_, m) | Frame::Deleted(_, m) => {
                (Some(m.chat), Some(m.id))
            }
            Frame::Changed(_, c) => (Some(c.id), None),
            Frame::Threaded { root, thread, .. } => (Some(thread.id), Some(*root)),
            _ => (None, None),
        };
        let above = chat.and_then(|c| w.talk.chats.thread_of(c));
        let chats = chat.into_iter().chain(above.map(|(c, _)| c));
        for thing in chats.map(Thing::Chat).chain(said.map(Thing::Said)) {
            w.word.insert(thing, self.turn);
        }
        match f {
            Frame::Hello(_) if protocol < 2 => self.turned_away("server_too_old"),
            Frame::Hello(last) => {
                self.had = Some(self.had.unwrap_or(*last));
                w.fresh.clear();
                let s = self.socket.as_mut().unwrap();
                s.hello = true;
                self.on = true;
                self.phone.knows = w.who().principal();
                // What was said since it read a chat it is not told, if it
                // could not say what it had.
                for l in self.shown["logs"]
                    .list()
                    .iter()
                    .filter(|_| s.after.is_none())
                {
                    let chat = l["chat"].num().unwrap();
                    let newest = l["view"]["messages"].list().last();
                    let newest = newest.and_then(|m| m["id"].num());
                    let said = w.talk.chats.log(chat).last().copied();
                    if newest.is_some() && said > newest {
                        w.apart.insert(chat);
                    }
                }
                self.cov
                    .moved("connection", "connecting", "hello", "connected");
            }
            Frame::Ready(last) => self.had = self.had.max(Some(*last)),
            Frame::Message(_, m) => {
                if self.had >= Some(m.id) {
                    return Err(format!("message {} is told twice", m.id));
                }
                self.had = Some(m.id);
                self.told.push_back(m.id);
                w.tell(Thing::Said(m.id), at);
                self.expect(m.chat, m.id);
            }
            Frame::Updated(_, m) | Frame::Deleted(_, m) => {
                if matches!(f, Frame::Deleted(..)) {
                    w.hushed.clear();
                }
                w.tell(Thing::Said(m.id), at);
                if m.thread.is_some() {
                    w.tell(Thing::Replies(m.id), at);
                }
            }
            Frame::Changed((_, of), c) => {
                w.tell(Thing::Chat(c.id), at);
                // What was said before that it may not have been told.
                if w.joined.get(&c.id).is_some_and(|t| *t <= at) {
                    w.joined.remove(&c.id);
                    w.apart.insert(c.id);
                    w.back.insert(c.id, self.heard);
                }
                if let Some((_, root)) = of.filter(|_| c.archived.is_some()) {
                    w.tell(Thing::Replies(root), at);
                }
            }
            Frame::Threaded { root, thread, .. } => {
                w.tell(Thing::Chat(thread.id), at);
                // That there is one, and not how many replies it has.
                let was = w.was.get(&Thing::Said(*root)).into_iter().flatten();
                let there = |j: &Option<Json>| j.as_ref().is_some_and(|j| !j["thread"].is_null());
                let since = was
                    .filter(|(t, j)| *t <= at && there(j))
                    .map(|(t, _)| *t)
                    .next();
                w.tell(Thing::Replies(*root), since.unwrap_or(0));
            }
            Frame::Removed(chat) => {
                w.tell(Thing::Chat(*chat), at);
                for id in w.messages_of(*chat) {
                    w.tell(Thing::Said(id), at);
                }
                w.must.retain(|(c, _)| c != chat);
                w.taken.insert(*chat, self.heard);
                w.gone.insert(*chat, at);
                self.cov.join("a chat is taken away from the app");
            }
            Frame::Read(..) | Frame::Context(..) => {}
        }
        Ok(())
    }

    fn later(&mut self, ms: Ms) -> Result<(), String> {
        self.now += ms;
        self.typing_rests();
        for i in 0..self.worlds.len() {
            let w = &mut self.worlds[i];
            w.talk.take(&talk::Step::Later(ms))?;
            w.talk.settle();
            // The server gave a client up that was not served for so long.
            let lost = self
                .socket
                .as_ref()
                .is_some_and(|s| i == self.at && s.made && !s.dead)
                && !w.talk.connected(w.client());
            if lost {
                self.close(1006);
            }
        }
        self.act("later", map([("ms", ms.into())]));
        Ok(())
    }

    // --- The person.

    fn say(&mut self, a: &Ask) {
        if self.is_phone() {
            match a {
                Ask::Post { chat, text, .. } => {
                    self.writes(*chat, text);
                    return self.send(*chat);
                }
                Ask::Start { chat, text } => {
                    self.writes(*chat, text);
                    self.write_mode(*chat);
                    return self.start_thread(*chat);
                }
                _ => {}
            }
        }
        let n = self.number();
        let own = a.keyed().then(|| format!("own-{n}"));
        let chat = a.chat().unwrap_or_default();
        let key = own.as_deref().unwrap_or_default();
        let v = |kind: &str, more: Json| more.with("type", kind).with("chatId", chat);
        let body = |b: Json| map([("body", b)]);
        let words = |text: &str| {
            map([
                ("text", text.into()),
                ("attachments", Json::List(vec![])),
                ("idempotencyKey", key.into()),
            ])
        };
        let action = match a {
            Ask::Post { text, reply, .. } => match reply {
                Some(r) => v("sendMessage", words(text).with("replyTo", *r)),
                None => v("sendMessage", words(text)),
            },
            Ask::Start { text, .. } => v("startThread", words(text)),
            Ask::Press { id, data, .. } => v(
                "pressButton",
                map([
                    ("msgId", (*id).into()),
                    ("data", data.as_str().into()),
                    ("idempotencyKey", key.into()),
                ]),
            ),
            Ask::Open { id, .. } => v("openThread", map([("msgId", (*id).into())])),
            Ask::Edit { id, text, .. } => {
                let b = body(map([("text", text.as_str().into())]));
                v("editMessage", b.with("msgId", *id))
            }
            Ask::Delete { id, .. } => {
                let b = body(map([("delete", true.into())]));
                v("editMessage", b.with("msgId", *id))
            }
            Ask::Archive { on, .. } => v("updateChat", body(map([("archived", (*on).into())]))),
            Ask::Read { seq, .. } => v("markRead", map([("seq", (*seq).into())])),
            Ask::Pair(b) => map([("type", "pairChat".into()), ("bot", NAMES[*b].into())]),
            other => panic!("no app says {other:?}"),
        };
        self.push_act(n, a.clone(), own);
        self.act("say", map([("n", n.into()), ("action", action)]));
    }

    fn push_act(&mut self, n: i64, ask: Ask, own: Option<String>) {
        self.acts.push(Act {
            further: vec![],
            first: false,
            apart: false,
            goes_back: None,
            n,
            ask: Some(ask),
            own,
            world: self.at,
            config: self.config,
            heard: self.heard,
            turn: self.turn,
            sent: vec![],
            last: None,
            waits: false,
            done: false,
        });
    }

    fn more(&mut self, kind: &str, chat: &str, c: Id, limit: usize) {
        let n = self.number();
        let w = &self.worlds[self.at];
        let apart = w.apart.contains(&c) || w.joined.contains_key(&c);
        // Of a chat it was taken out of it shows nothing to go back from.
        let out = w.taken.contains_key(&c);
        let from = |l: &Json| !out || !l["messages"].list().is_empty();
        let more = self.log(c);
        let more = more.is_some_and(|l| l["hasMore"] == true.into() && from(l));
        let under_way = |a: &Act| !a.done && a.goes_back.is_some_and(|(of, _)| of == c);
        let asks = more && !apart && !self.acts.iter().any(under_way);
        let goes_back = (kind == "loadOlderMessages").then_some((c, asks));
        let v = [
            ("type", kind.into()),
            (chat, c.into()),
            ("limit", limit.into()),
        ];
        self.acts.push(Act {
            further: vec![],
            first: false,
            apart,
            goes_back,
            n,
            ask: None,
            own: None,
            world: self.at,
            config: self.config,
            heard: self.heard,
            turn: self.turn,
            sent: vec![],
            last: None,
            waits: false,
            done: false,
        });
        self.act("say", map([("n", n.into()), ("action", map(v))]));
    }

    // --- What the app did and shows.

    /// What the app did by itself, in that order, and what it shows after
    /// that (null: what it showed before).
    /// `out`: the phone's message boxes and presses.
    pub fn saw(&mut self, events: &[Json], shown: &Json, out: &Json) -> Result<(), String> {
        for e in events {
            self.doubts(e["at"].num().unwrap_or(0));
            self.did(e).map_err(|why| format!("{why} ({e})"))?;
        }
        let asks = |e: &Json| {
            e["did"].str() == Some("open")
                || e["url"].str().is_some_and(|u| u.ends_with("/healthz"))
        };
        if std::mem::take(&mut self.at_once) && !events.iter().any(asks) {
            return Err("it was told to connect anew, and waits".into());
        }
        if let Some(id) = self.told.pop_front() {
            return Err(format!("it does not pass on message {id}"));
        }
        let watched = self.watch.and_then(|c| self.unread(c));
        if !shown.is_null() {
            self.shown = shown.clone();
        }
        self.doubts(self.now);
        self.state()?;
        self.judge()?;
        self.outbox(out)?;
        self.read_is_read(watched)?;
        self.unread_is_unread()?;
        if let Some(b) = self.began.take() {
            self.shows_thread(b)?;
        }
        if let Some(c) = self.changed.take() {
            self.shows_change(c)?;
        }
        if let Some(chat) = self.begins.take() {
            let more = |l: &Json| l["hasMore"] == true.into();
            if self.log(chat).is_some_and(more) {
                return Err(format!("it has all of chat {chat}, and says there is more"));
            }
        }
        if self.looks_settled() {
            self.at_rest()?;
            self.rested = true;
        }
        Ok(())
    }

    fn did(&mut self, e: &Json) -> Result<(), String> {
        let n = e["n"].num().unwrap_or_default();
        let at = e["at"].num().unwrap_or(self.now);
        match e["did"].str().unwrap_or_default() {
            "call" => self.called(n, e),
            "open" => self.opened(n, at, e),
            "shut" => self.shut(n, at),
            "ping" => {
                self.looks_at_it(at)?;
                if let Some(s) = self
                    .socket
                    .as_mut()
                    .filter(|s| s.n == n && s.made && !s.dead)
                {
                    (s.heard, s.due, s.probed) = (at, at + DEAD, false);
                }
                Ok(())
            }
            // It does not wait for that answer any more.
            "left" => {
                if let Some(i) = self.calls.iter().position(|c| c.n == n) {
                    let c = self.calls.remove(i);
                    if c.act.is_some() {
                        self.cov.fault("the answer takes too long");
                    }
                    self.outcome(&c, 0);
                    // A read it has no more use for did not fail.
                    if at - c.since >= PATIENT {
                        self.loaded(&c, false);
                    }
                    if c.got.is_none() {
                        // It may still arrive.
                        self.calls.push(Call { act: None, ..c });
                        self.calls.last_mut().unwrap().epoch = u32::MAX;
                    }
                }
                Ok(())
            }
            "told" => self.learned(n, e),
            "heard" => match self.told.pop_front() {
                Some(id) if id == n => Ok(()),
                id => Err(format!("it passes on message {n}, not {id:?}")),
            },
            "state" => {
                self.status = e["status"].str().unwrap_or_default().into();
                self.principal = e["principal"].str().unwrap_or_default().into();
                self.can_do = e["capabilities"].clone();
                Ok(())
            }
            other => Err(format!("the test says {other}")),
        }
    }

    fn called(&mut self, n: i64, e: &Json) -> Result<(), String> {
        let word = |k: &str| e[k].str().unwrap_or_default().to_string();
        let (url, method, token) = (word("url"), word("method"), word("key"));
        let here = format!("http://{}", host(self.at));
        // What it reads because of what the person did is not that.
        let said = |n: &i64| self.acts.iter().any(|a| a.n == *n && a.ask.is_some());
        // Nor is one message read again.
        let one = url.contains("before=") && url.ends_with("&limit=1");
        let act = e["act"].num();
        let act = act.filter(|n| method != "GET" || !(one || said(n)));
        let Some(path) = url.strip_prefix(&here) else {
            return Err("it asks a server it was not set to".into());
        };
        if token != self.token {
            return Err("it asks with another key".into());
        }
        if e["protocol"].str() != Some("2") {
            return Err("it does not say which protocol it speaks".into());
        }
        if act.is_none() && (self.fate.is_some() || self.quit) {
            return Err("it asks a server that turned it away, or that it left".into());
        }
        if act.is_none() && self.phone.rests(e["at"].num().unwrap_or(self.now)) {
            return Err("it asks for something in the background".into());
        }
        if let Some(n) = act {
            self.gets_key(n, e["body"]["idempotency_key"].str())?;
        }
        let name = self.name.clone();
        if let Some(a) = self.acts.iter_mut().find(|a| Some(a.n) == act) {
            if a.config != self.config && !(self.quit && a.world == self.at) {
                return Err("it says to this server what was meant for another".into());
            }
            let said = format!("{method} {path} {}", e["body"]);
            if a.sent.first().is_some_and(|s| *s != said) {
                return Err(format!("the first time it said {}", a.sent[0]));
            }
            if a.sent.is_empty() {
                if let Some(ask) = &a.ask {
                    let want = wire::asked(&method, path, &e["body"]);
                    let own = a.own.clone();
                    let client = if ask.keyed() {
                        name
                    } else {
                        Default::default()
                    };
                    if want != Some((ask.clone(), own, client)) {
                        return Err(format!("the person said {ask:?}"));
                    }
                }
            } else {
                self.cov.fault("it says something again");
            }
            a.sent.push(said);
            a.waits = true;
            let most = if a.own.is_some() { TRIES } else { 1 };
            if a.sent.len() > most {
                return Err(format!("it tries that more than {most} times"));
            }
        }
        let at = e["at"].num().unwrap_or(self.now);
        if method == "GET" && (path == "/healthz" || path == "/api/version") {
            self.in_time(at)?;
            (self.away, self.soon) = (false, None);
        }
        if path == NEWEST {
            self.looks_at_it(at)?;
        }
        // What it reads by itself it reads once, as long as nothing happens.
        if act.is_none() && method == "GET" && ![NEWEST, "/healthz"].contains(&path) {
            if self.asked.0 != self.epoch {
                self.asked = (self.epoch, BTreeMap::new());
            }
            let before = self.asked.1.insert(path.into(), at);
            // The messages of a chat may tell it to look at the lists again.
            let log = path.contains("/messages?limit=");
            let read = log && self.once.as_ref().is_some_and(|o| o.contains(path));
            if read || before.is_some_and(|t| at < t + SOON) {
                return Err(format!("it reads {path} twice, and nothing happened"));
            }
        }
        if self.reads.get(path).is_some_and(|n| *n > OFTEN) {
            return Err(format!("it reads {path} without end"));
        }
        let for_nothing = |c: &Id| path.starts_with(&format!("/api/chats/{c}/messages?limit"));
        if method == "GET" && self.no_news.iter().any(for_nothing) {
            return Err(format!(
                "it reads {path} for a reply to a message it does not show"
            ));
        }
        let c = Call {
            n,
            world: self.at,
            token,
            method,
            path: path.into(),
            body: e["body"].clone(),
            act,
            epoch: self.epoch,
            socket: self.socket.as_ref().map(|s| s.n),
            since: e["at"].num().unwrap_or(self.now),
            heard: self.heard_before,
            got: None,
        };
        if let Some(view) = c.view() {
            self.failed.remove(&view);
        }
        self.calls.push(c);
        Ok(())
    }

    fn in_time(&self, at: Ms) -> Result<(), String> {
        match self.soon {
            Some(by) if at > by => Err("it was cut off, and takes its time to try again".into()),
            _ => Ok(()),
        }
    }

    /// It asks whether its connection still brings anything.
    fn looks_at_it(&mut self, at: Ms) -> Result<(), String> {
        let hidden = self.phone.hidden;
        let Some(s) = self.socket.as_mut().filter(|s| s.made && !s.over) else {
            return Ok(());
        };
        if !hidden && at > s.looked + BEAT + SOON {
            return Err(format!(
                "it did not look at its connection since {}",
                s.looked
            ));
        }
        s.looked = at;
        Ok(())
    }

    fn opened(&mut self, n: i64, at: Ms, e: &Json) -> Result<(), String> {
        if self.socket.is_some() {
            return Err("it has a connection already".into());
        }
        if self.quit || self.fate.is_some() || self.phone.hidden {
            return Err("it connects to a server that turned it away, or that it left".into());
        }
        let url = e["url"].str().unwrap_or_default();
        let here = format!("ws://{}/api/chat/ws?", host(self.at));
        let Some(query) = url.strip_prefix(&here) else {
            return Err("it connects to a server it was not set to".into());
        };
        if e["key"].str() != Some(&self.token) || e["protocol"].str() != Some("2") {
            return Err("it connects without its key or its protocol".into());
        }
        self.in_time(at)?;
        (self.away, self.soon) = (false, None);
        let after = query.split('&').find_map(|p| p.strip_prefix("after="));
        let after: Option<Id> = after.and_then(|a| a.parse().ok());
        if after != self.had {
            if self.had.is_none() && after.is_some() && after <= self.phone.saved_had {
                self.had = after;
            } else {
                return Err(format!("the last message it had is {:?}", self.had));
            }
        }
        if after.is_some() {
            self.cov.join("it asks for what it missed");
        }
        self.socket = Some(Socket {
            n,
            after,
            made: false,
            hello: false,
            dead: false,
            heard: at,
            due: at + DEAD,
            probed: false,
            looked: at,
            doubts: vec![],
            over: false,
            news: false,
            written: VecDeque::new(),
        });
        Ok(())
    }

    /// The app ended the connection.
    fn shut(&mut self, n: i64, at: Ms) -> Result<(), String> {
        let Some(s) = self.socket.as_ref().filter(|s| s.n == n) else {
            return Ok(());
        };
        // Once it said hello it answers each ping in time, until it is dead.
        // The phone hears no such answer: it asks the server.
        let works = s.hello && !s.dead && !self.is_phone();
        if !s.over && (at < s.due || works) {
            return Err("it ends a connection that works".into());
        }
        if s.over {
            self.cov
                .join("it finds out that a connection brings nothing");
        } else if s.dead {
            self.cov.join("it finds out that a connection is dead");
        }
        self.hurry(1006, at);
        self.drop_socket();
        Ok(())
    }

    fn learned(&mut self, n: i64, e: &Json) -> Result<(), String> {
        let config = self.config;
        let a = self.acts.iter_mut().find(|a| a.n == n).unwrap();
        if a.done {
            return Err("it says twice how that went".into());
        }
        a.done = true;
        let ok = e["ok"] == true.into();
        if a.ask.is_none() {
            // When not connected, older messages already saved in the local store can be paged without an HTTP request.
            if ok
                && a.last.is_none()
                && self.status == "connected"
                && matches!(a.goes_back, Some((_, true)))
            {
                return Err("it loads nothing older, and there is more".into());
            }
            let further = std::mem::take(&mut a.further);
            let first = a.first;
            for (chat, id) in further.into_iter().filter(|_| ok) {
                self.expect(chat, id);
                self.begins = self.begins.or(first.then_some(chat));
            }
            return Ok(());
        }
        if a.waits {
            return Err("it says how that went before it knows".into());
        }
        let went = a.last.map(|s| (200..300).contains(&s));
        match (went, ok) {
            // It knew the thread already.
            (None, true) if matches!(a.ask, Some(Ask::Open { .. })) => Ok(()),
            (None, _) => Err("it never tried".into()),
            (Some(was), said) if was != said => {
                Err(format!("the last try had the answer {:?}", a.last))
            }
            (Some(false), _) => {
                let again = a.last.is_some_and(|s| s == 0 || s >= 500);
                let less = a.own.is_some() && a.sent.len() < TRIES;
                match again && less && a.config == config {
                    true => Err("it gave up too early".into()),
                    false => Ok(()),
                }
            }
            _ => Ok(()),
        }
    }

    /// What it says of its connection.
    fn state(&mut self) -> Result<(), String> {
        if self.quit || self.phone.hidden {
            return Ok(());
        }
        if self.socket.as_ref().is_some_and(|s| s.over) {
            return Err(
                "the connection does not bring what the server has, and it keeps it".into(),
            );
        }
        let say = |want: &str| Err(format!("it says it is {:?}, and it is {want}", self.status));
        let connected = self.connected();
        match self.fate {
            Some(f) if self.status != f => return say(f),
            Some(_) => {}
            None if REFUSED.contains(&self.status.as_str()) => return say("not turned away"),
            None if connected != (self.status == "connected") => {
                return say(if connected {
                    "connected"
                } else {
                    "not connected"
                })
            }
            None if self.away != (self.status == "offline") => {
                return say(if self.away {
                    "offline"
                } else {
                    "not known to be"
                })
            }
            // It goes on with what it can read meanwhile.
            None if !connected && !self.away && self.on && self.status != "reconnecting" => {
                return say("reconnecting");
            }
            None => {}
        }
        if connected && self.principal != self.worlds[self.at].who().principal() {
            return Err(format!("it thinks it is {}", self.principal));
        }
        let version = self.worlds[self.at].build.version().json();
        if connected && self.can_do != version["capabilities"] {
            return Err(format!("it thinks the server can {}", self.can_do));
        }
        self.in_time(self.now)?;
        let forgot = |s: &&Socket| s.made && self.now > s.looked + BEAT + SOON;
        if let Some(s) = self.socket.as_ref().filter(forgot) {
            return Err(format!(
                "it did not look at its connection since {}",
                s.looked
            ));
        }
        if let Some(s) = self.socket.as_ref().filter(|s| s.due < self.now) {
            return Err(format!(
                "it heard nothing since {} and keeps the connection",
                s.heard
            ));
        }
        Ok(())
    }

    fn view<'a>(&'a self, kind: &str, chat: Id) -> Option<&'a Json> {
        let mut all = self.shown[kind].list().iter();
        all.find(|v| v["chat"].num() == Some(chat))
            .map(|v| &v["view"])
    }

    fn log(&self, chat: Id) -> Option<&Json> {
        self.view("logs", chat)
            .filter(|v| v["status"].str() == Some("ready"))
    }

    fn threads(&self, chat: Id) -> Option<&Json> {
        let ready = |v: &&Json| v["status"].str() == Some("ready");
        self.view("threads", chat).filter(ready)
    }

    /// Everything it shows was once so, and not before what it was told.
    fn judge(&self) -> Result<(), String> {
        let all = |list: &str, kind: &'static str| {
            let one = move |v: &Json| {
                let view = format!("{kind} {}", v["chat"]);
                (view, v["view"]["status"].clone())
            };
            self.shown[list].list().iter().map(one)
        };
        let list = ("chats".to_string(), self.shown["chats"]["status"].clone());
        for (view, status) in std::iter::once(list)
            .chain(all("logs", "log"))
            .chain(all("threads", "threads"))
        {
            if status.str() == Some("error") && !self.broken.contains(&view) {
                return Err(format!(
                    "it says that it could not load {view}, and nothing kept it from that"
                ));
            }
        }
        let mut chats: Vec<&Json> = self.shown["chats"]["chats"].list().iter().collect();
        for t in self.shown["threads"].list() {
            chats.extend(t["view"]["chats"].list());
        }
        for c in chats {
            self.was_so(Thing::Chat(c["id"].num().unwrap_or(0)), c)?;
        }
        for l in self.shown["logs"].list() {
            let mut last = 0;
            for m in l["view"]["messages"].list() {
                let id = m["id"].num().unwrap_or(0);
                if id <= last || m["chat_id"] != l["chat"] {
                    return Err(format!("message {id} is not in its place"));
                }
                last = id;
                self.was_so(Thing::Said(id), m)?;
            }
        }
        for (chat, id) in &self.worlds[self.at].must {
            let Some(log) = self.log(*chat) else { continue };
            if !log["messages"]
                .list()
                .iter()
                .any(|m| m["id"].num() == Some(*id))
            {
                return Err(format!("it was told of message {id} and does not show it"));
            }
        }
        Ok(())
    }

    fn unread(&self, chat: Id) -> Option<i64> {
        self.shown_chat(chat)?["unread"].num()
    }

    fn shown_chat(&self, chat: Id) -> Option<&Json> {
        let mut all = self.shown["chats"]["chats"].list().iter();
        all.find(|c| c["id"].num() == Some(chat))
    }

    /// What is read is not unread: what comes in front of the person (who
    /// had `before` unread there), and what they read to the end.
    fn read_is_read(&self, before: Option<i64>) -> Result<(), String> {
        let now = self.watch.and_then(|c| self.unread(c));
        if before.is_some() && now > before && !self.counts_told {
            let c = self.watch.unwrap();
            return Err(format!("chat {c} is in front of them, and more is unread"));
        }
        if let Some((chat, seq)) = self.has_read {
            let to = self.shown_chat(chat).and_then(|c| c["last_message"].num());
            if to <= Some(seq) && self.unread(chat).is_some_and(|n| n > 0) {
                return Err(format!("chat {chat} was read to the end, and is unread"));
            }
        }
        Ok(())
    }

    /// A chat that another device marked unread is not read here, though
    /// nothing was said in it: the whole chat tells so, at once.
    fn unread_is_unread(&self) -> Result<(), String> {
        match self.unread_told {
            Some(c) if self.unread(c) == Some(0) => Err(format!(
                "it was told that chat {c} is unread, and shows it read"
            )),
            _ => Ok(()),
        }
    }

    /// What it did to a chat or a message it shows at once.
    fn shows_change(&self, (thing, now, named): Changed) -> Result<(), String> {
        let is = |j: &&Json| j["id"] == now["id"];
        let (field, shown) = match thing {
            Thing::Chat(_) => {
                let away = !now["archived_at"].is_null();
                let mut threads = self.shown["threads"].list().iter();
                let mut among = |v: &Json| v["view"]["chats"].list().iter().any(|c| is(&c));
                if away && threads.any(&mut among) {
                    return Err(format!("{thing:?} is put away, and is among the threads"));
                }
                let mut marked = self.shown["logs"].list().iter();
                let mark = |m: &Json| m["thread"]["chat_id"] == now["id"];
                let mut marks = |v: &Json| v["view"]["messages"].list().iter().any(mark);
                if away && marked.any(&mut marks) {
                    return Err(format!("{thing:?} is put away, and hangs from its message"));
                }
                let shown = self.shown["chats"]["chats"].list().iter().find(is);
                let parent = now["parent_chat_id"].num();
                if !away && shown.is_none() {
                    return Err(format!("{thing:?} is back, and is not among the chats"));
                }
                let parent = parent.filter(|_| !away && !named);
                if let Some(v) = parent.and_then(|c| self.threads(c)) {
                    if !v["chats"].list().first().is_some_and(|c| is(&c)) {
                        return Err(format!(
                            "{thing:?} is back, and not first among the threads"
                        ));
                    }
                }
                // How many replies it has is to be read; without one it is known.
                let log = parent.filter(|_| now["last_message"].is_null());
                let mut said = log
                    .and_then(|c| self.log(c))
                    .into_iter()
                    .flat_map(|v| v["messages"].list());
                let root = |m: &&Json| m["id"] == now["root_message_id"];
                if said
                    .find(root)
                    .is_some_and(|m| m["thread"]["chat_id"] != now["id"])
                {
                    return Err(format!("{thing:?} is back, and hangs from no message"));
                }
                ("archived_at", shown)
            }
            _ => {
                let logs = self.shown["logs"].list().iter();
                let mut said = logs.flat_map(|l| l["view"]["messages"].list());
                ("text", said.find(is))
            }
        };
        match shown.filter(|j| j[field] != now[field]) {
            Some(j) => Err(format!(
                "it made {field} of {thing:?} {}, and shows {}",
                now[field], j[field]
            )),
            None => Ok(()),
        }
    }

    fn shows_thread(&self, (started, parent, root, id): Began) -> Result<(), String> {
        let is = |c: &Json| c["id"].num() == Some(id);
        let no = |at: &str| Err(format!("it began thread {id} and does not show it {at}"));
        if !self.shown["chats"]["chats"].list().iter().any(is) {
            return no("among the chats");
        }
        // One it opened on a message comes there as soon as it is told of it.
        let mut threads = self.threads(parent).into_iter().filter(|_| started);
        if threads.any(|v| !v["chats"].list().first().is_some_and(is)) {
            return no("first among the threads");
        }
        let log = self.log(parent).into_iter();
        let mut said = log.flat_map(|v| v["messages"].list());
        if said.any(|m| m["id"].num() == Some(root) && m["thread"]["chat_id"].num() != Some(id)) {
            return no("on its message");
        }
        Ok(())
    }

    fn was_so(&self, thing: Thing, shown: &Json) -> Result<(), String> {
        let w = &self.worlds[self.at];
        let Some(was) = w.was.get(&thing) else {
            return Err(format!("there never was {thing:?}: {shown}"));
        };
        let since = |thing: Thing| -> Vec<&Json> {
            let from = w.told.get(&thing).copied().unwrap_or_default();
            let first = was.iter().rposition(|(at, _)| *at <= from).unwrap_or(0);
            was[first..]
                .iter()
                .filter_map(|(_, j)| j.as_ref())
                .collect()
        };
        let all = since(thing);
        if all.is_empty() {
            return Err(format!("it was told that {thing:?} is gone, and shows it"));
        }
        for (field, v) in fields(shown) {
            let since = match (thing, field.as_str()) {
                // Let in again, what it missed while it was out is to be read.
                // Without a word of a thread it says that there is none.
                (Thing::Said(id), "thread")
                    if v.is_null() && !w.told.contains_key(&Thing::Replies(id)) =>
                {
                    continue;
                }
                (Thing::Said(id), "thread") if w.catching_up(id) => {
                    // None yet, or that thread with fewer replies.
                    let mut had = was.iter().filter_map(|(_, j)| j.as_ref());
                    let n = |j: &Json| j["reply_count"].num();
                    let less = |j: &Json| {
                        let t = &j["thread"];
                        t["chat_id"] == v["chat_id"] && n(v) <= n(t)
                    };
                    if v.is_null() || had.any(less) {
                        continue;
                    }
                    vec![]
                }
                (Thing::Said(id), "thread") => since(Thing::Replies(id)),
                _ => vec![],
            };
            let since = if since.is_empty() { all.clone() } else { since };
            // It is told what was said and what was read one after the other,
            // and counts what it knows: exact is that only at rest.
            let seen = |v: &Json| match (field.as_str(), w.known(thing, field, plain(field, v))) {
                ("unread", _) => Json::Null,
                ("thread_summary", _) => Json::Null,
                (_, v) => v,
            };
            let sure = w.known(thing, field, v.clone());
            let count = sure["unread"]
                .num()
                .or(sure.num().filter(|_| field == "unread"));
            if count.is_some_and(|n| !(0..=w.others(thing)).contains(&n)) {
                return Err(format!(
                    "{thing:?} has {v} unread, and not even that much was said"
                ));
            }
            let threads = w
                .talk
                .chats
                .ids()
                .filter(|t| w.talk.chats.thread_of(*t).is_some());
            let threads = threads.count() as i64;
            let most = ["total", "working"].map(|k| sure[k].num().unwrap_or(0));
            if field == "thread_summary" && most.iter().any(|n| !(0..=threads).contains(n)) {
                return Err(format!(
                    "{thing:?} has {v}, and there are {threads} threads"
                ));
            }
            let v = seen(v);
            // One update changes one number of several.
            let one = |v: &Json, k: &str| {
                if v.is_null() {
                    Json::Null
                } else {
                    v[k].clone()
                }
            };
            let so = match &v {
                Json::Map(m) if field.starts_with("thread") => m
                    .keys()
                    .all(|k| since.iter().any(|j| one(&seen(&j[field]), k) == m[k])),
                // A chat moves with what is said in it, seen or not.
                _ if field == "updated_at" && w.said_then(thing, &v) => true,
                _ => since.iter().any(|j| seen(&j[field]) == v),
            };
            if !so {
                let real: Vec<String> = since.iter().map(|j| j[field].to_string()).collect();
                let real = real.join(", ");
                return Err(format!(
                    "{field} of {thing:?} is not {v}, since it was told only {real}"
                ));
            }
        }
        for (field, _) in fields(all[all.len() - 1]) {
            let always = all.iter().all(|j| !j[field].is_null());
            // A message is told before its thread is.
            if shown[field].is_null() && always && field != "thread" {
                return Err(format!("{thing:?} is shown without {field}"));
            }
        }
        Ok(())
    }

    /// All has arrived: it shows what is so.
    fn at_rest(&mut self) -> Result<(), String> {
        if !self.connected() {
            return Err("nothing keeps it from its server, and it does not connect".into());
        }
        self.cov.join("the app comes to rest");
        let w = &self.worlds[self.at];
        let (who, all) = (w.who(), &w.talk.chats);
        // Whether it has what is so: not, if it says that it could not load it.
        let ready = |view: String, v: &Json| match (self.failed.contains(&view), v["status"].str())
        {
            (false, Some("ready")) => Ok(true),
            (true, Some("error")) => Ok(false),
            (true, Some("ready")) if matches!(v["stale"], Json::Bool(true)) => Ok(false),
            (true, _) => Err(format!(
                "it could not load {view}, and says {}",
                v["status"]
            )),
            _ => Err(format!(
                "{view} never loads: {} {}",
                v["status"], v["error"]
            )),
        };
        let loaded = ready("chats".into(), &self.shown["chats"])?;
        let chats = self.shown["chats"]["chats"].list();
        let chats = if loaded { chats } else { &[] };
        for id in all.ids().filter(|c| all.sees(who, *c)) {
            let shown = chats.iter().find(|c| c["id"].num() == Some(id));
            match shown {
                _ if !loaded => {}
                Some(c) => self.is_so(Thing::Chat(id), c)?,
                None if all.is_archived(id) => {}
                None => return Err(format!("it does not show chat {id}")),
            }
        }
        for c in chats {
            let id = c["id"].num().unwrap();
            if !all.sees(who, id) && (!w.untold(id) || w.unlisted.contains(&id)) {
                return Err(format!("it still shows chat {id}"));
            }
        }
        let threads = self.shown["threads"].list().iter().map(|t| &t["view"]);
        for v in threads.chain([&self.shown["chats"]]) {
            let ids: Vec<_> = v["chats"].list().iter().map(|c| c["id"].num()).collect();
            if ids.iter().collect::<BTreeSet<_>>().len() < ids.len() {
                return Err(format!("it shows a chat twice: {ids:?}"));
            }
        }
        let mut old = vec![];
        for l in self.shown["logs"].list() {
            let (chat, v) = (l["chat"].num().unwrap(), &l["view"]);
            if !all.sees(who, chat) {
                if v["status"].str() == Some("loading") {
                    return Err(format!("chat {chat} is not theirs any more, and loads on"));
                }
                // What it had before it may keep, and says that it is old.
                let since = w.paged.get(&chat) > w.gone.get(&chat);
                let kept = v["messages"].list().is_empty() || w.untold(chat) || since;
                match kept || v["status"].str() == Some("error") {
                    true => continue,
                    false => return Err(format!("it still shows what chat {chat} says")),
                }
            }
            if !ready(format!("log {chat}"), v)? {
                continue;
            }
            if v["loadingOlder"] == true.into() {
                return Err(format!("chat {chat} never stops loading older messages"));
            }
            let mut fresh = true;
            let log = all.log(chat);
            let ids: Vec<Id> = v["messages"]
                .list()
                .iter()
                .filter_map(|m| m["id"].num())
                .collect();
            let least = log.len().min(LOG);
            if ids.len() < least || !log.ends_with(&ids) {
                return Err(format!("chat {chat} says {log:?}, it shows {ids:?}"));
            }
            if v["hasMore"] == true.into() && log.len() < LOG {
                return Err(format!("it says that chat {chat} says more than {ids:?}"));
            }
            if v["hasMore"] == false.into() && ids.len() < log.len() {
                return Err(format!("it says that chat {chat} begins with {ids:?}"));
            }
            for m in v["messages"].list() {
                let id = m["id"].num().unwrap();
                // What was said while it could not see the chat, and was never
                // told live, changes without a word.
                if Some(id) > self.had {
                    continue;
                }
                match w.fresh.contains(&Thing::Said(id)) {
                    true => self.is_so(Thing::Said(id), m)?,
                    false => fresh = false,
                }
            }
            if !fresh {
                old.push(chat);
            }
        }
        for t in self.shown["threads"].list() {
            let (chat, v) = (t["chat"].num().unwrap(), &t["view"]);
            if !all.sees(who, chat) {
                continue;
            }
            if !ready(format!("threads {chat}"), v)? {
                continue;
            }
            if v["loadingMore"] == true.into() {
                return Err(format!("chat {chat} never stops loading threads"));
            }
            let mine = |c: &Id| all.thread_of(*c).is_some_and(|(p, _)| p == chat);
            let open = |c: &Id| mine(c) && all.sees(who, *c) && !all.is_archived(*c);
            let want: BTreeSet<Id> = all.ids().filter(open).collect();
            let got = v["chats"].list().iter().filter_map(|c| c["id"].num());
            let got: BTreeSet<Id> = got.filter(|c| !w.untold(*c)).collect();
            if !got.is_subset(&want) || (v["next"].is_null() && got != want) {
                return Err(format!("chat {chat} has the threads {want:?}, not {got:?}"));
            }
        }
        if !old.is_empty() {
            self.cov.join("messages further back stay as they were");
        }
        match self.acts.iter().find(|a| !a.done) {
            Some(a) => Err(format!("it never says how that went: {:?}", a.ask)),
            None => Ok(()),
        }
    }

    fn is_so(&self, thing: Thing, shown: &Json) -> Result<(), String> {
        let w = &self.worlds[self.at];
        let now = w.was[&thing].last().and_then(|(_, j)| j.as_ref());
        let now = now.ok_or_else(|| format!("{thing:?} is gone"))?;
        let blind = |thing: Thing| {
            let c = self.watch.filter(|c| self.log(*c).is_none());
            let parent = c.and_then(|c| w.talk.chats.thread_of(c)).map(|(p, _)| p);
            matches!(thing, Thing::Chat(id) if Some(id) == c || Some(id) == parent)
        };
        let waits = matches!(thing, Thing::Said(id)
            if self.waits.get(&id).is_some_and(|t| self.now < t + AGAIN));
        let mask = |field: &str, v: Json| match field {
            "thread" if w.old_thread(thing) || waits => Json::Null,
            // It is in front of someone who does not see what was said.
            "unread" | "thread_summary" if blind(thing) => Json::Null,
            "status" if matches!(thing, Thing::Chat(c) if w.hushed.contains_key(&c)) => Json::Null,
            _ => v,
        };
        for (field, v) in fields(now) {
            let want = w.seen(thing, field, mask(field, plain(field, v)));
            let got = w.seen(thing, field, mask(field, plain(field, &shown[field])));
            if want != got {
                return Err(format!("{field} of {thing:?} is {want}, it shows {got}"));
            }
        }
        let known = !w.seen(thing, "thread", shown["thread"].clone()).is_null();
        if now["thread"].is_null() && known && !w.old_thread(thing) && !waits {
            return Err(format!(
                "{thing:?} has no thread, it shows {}",
                shown["thread"]
            ));
        }
        Ok(())
    }
}

/// What the sequences must reach.
pub fn declared(program: Program) -> Declared {
    let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut all = Declared {
        states: own(&[
            "connection: down",
            "connection: connecting",
            "connection: connected",
            "connection: refused",
        ]),
        transitions: own(&[
            "connection: down --connect--> connecting",
            "connection: connecting --hello--> connected",
            "connection: connected --drop--> down",
            "connection: down --refuse--> refused",
            "connection: connected --refuse--> refused",
        ]),
        guards: vec![],
        faults: own(&[
            "a request is lost",
            "an answer is lost",
            "an error in place of the answer",
            "the answer to what it said is lost",
            "the answer takes too long",
            "messages come that have changed since",
            "chats come that have changed since",
            "the answer to what it did comes after a newer update",
            "it says something again",
            "the connection is lost while it says something",
            "it connects anew while it says something",
            "it is back before an older answer",
            "it goes to another server and an answer of the old one comes",
            "an answer comes as it goes to another server",
            "something comes on a connection it has ended",
            "a message comes twice",
            "the connection is not made",
            "the connection dies and nobody is told",
            "it wakes up with a dead connection",
            "the connection is closed: it fell behind",
            "the connection is closed: the key is gone",
            "the key is taken back",
            "the server is down",
            "the server starts again",
            "the server is Newer",
            "the server is Older",
            "the server is Release",
            "the server is Strict",
        ]),
        joins: own(&[
            "the app comes to rest",
            "it asks for what it missed",
            "it finds out that a connection is dead",
            "a chat is taken away from the app",
            "the messages of a chat arrive after it was taken away",
            "messages further back stay as they were",
            "the app is told: unauthorized",
            "the app is told: client_too_old",
            "the app is told: server_too_old",
            "the app is told: use_stable",
        ]),
    };
    if program == Program::Phone {
        // It has no such rule, does not wake up, and nobody goes to another
        // server without signing out.
        let not = [
            "the app is told: use_stable",
            "it wakes up with a dead connection",
            "an answer comes as it goes to another server",
        ];
        for l in [&mut all.faults, &mut all.joins] {
            l.retain(|n| !not.contains(&n.as_str()));
        }
        all.faults.extend(own(&[
            "it goes to the background while it says something",
            "the app ends while it says something",
        ]));
        all.joins.extend(own(&[
            "it comes back from the background",
            "a connection that is only quiet is kept",
            "it finds out that a connection brings nothing",
            "a message that was not sent is tried again",
            "a message is there before its answer, or without one",
            "a message waits for the one before it",
            "a second press sends nothing",
            "the same words go out again under their key",
            "other words get another key",
            "a thread starts from the box",
            "what was typed is there after a restart",
            "what was not sent is there after a restart",
        ]));
    }
    all
}
