//! **Chat**: who said what where, who has read it, and which bot it wakes.
//!
//! | | |
//! |---|---|
//! | States | A chat: open; archived. A message: sent; edited; deleted. A wake: queued; taken; dropped. A member: in; out |
//! | Actions | post, press, start or open a thread, edit, delete, read, archive, change who is woken, add, remove, claim, take, end a run |
//! | Announces | [`Event`]: posted, updated, deleted, read, changed, threaded, a bot's state |
//! | Reacts to | a run ended (Bot); a bot may no longer reach another (Access) |
//! | Rules | A message wakes each bot of its chat once, or a limit says why not. The owner's messages have no limit. A message deleted, or a bot taken out, before a run took it wakes nobody, and a run that is cut off does not give such a one back. Who leaves a chat leaves its threads. A chat has two members, a thread is one layer deep, a message has one thread. A read position never moves back. Every change in what a reader is shown is announced. |
//! | Leaves out | A chat's title that somebody gave it, search, attachments, references, voice, forms, reactions, notifications; a wake that is not a message; who may not see which run wrote a message |
use crate::coverage::Coverage;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

pub type Id = i64;
/// Milliseconds since the test's own beginning of time.
pub type Ms = i64;

pub const BOTS: usize = 2;
/// The names bots have: the first [`BOTS`] in the models' own sequences, and
/// more for a [`crate::stage`].
pub const NAMES: [&str; 9] = [
    "ada",
    "bo",
    "ledger",
    "harbor",
    "scout",
    "front-desk",
    "quill",
    "mason",
    "calendar-sync",
];

/// A reply this deep between bots wakes nobody.
pub const MAX_HOPS: i64 = 4;
/// Wakes between two bots in one chat, in a minute and in an hour.
pub const PAIR_MINUTE: usize = 10;
pub const PAIR_HOUR: usize = 30;
/// From its so many-th message in a row that says the same, a bot wakes
/// nobody.
pub const REPEATS: usize = 3;
/// Messages of one bot in a minute.
pub const RATE: usize = 60;
/// A message waits this long for the next one before it wakes a bot...
pub const QUIET: Ms = 500;
/// ...but no longer than this after the first of them (whole seconds).
pub const BURST: Ms = 15;
/// A thread's title is no longer than this.
pub const TITLE: usize = 80;
/// Runs of one bot at once.
pub const RUNS: usize = 3;
pub const MINUTE: Ms = 60_000;
pub const HOUR: Ms = 3_600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Who {
    Owner,
    Bot(usize),
}

impl Who {
    /// As the server names it.
    pub fn principal(&self) -> String {
        match self {
            Who::Owner => "owner".into(),
            Who::Bot(b) => format!("bot:{}", NAMES[*b]),
        }
    }
}

impl fmt::Display for Who {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Who::Owner => "owner",
            Who::Bot(b) => NAMES[*b],
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Idle,
    Queued,
    Working,
    Archived,
}

/// Why a message did not wake a bot it would have.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Held {
    Repetition,
    NoReach,
    PairMinute,
    PairHour,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Member {
    pub who: Who,
    pub manages: bool,
    /// When it last came in (whole seconds).
    pub joined: i64,
    /// The newest message it has read.
    pub read: Id,
}

/// A thread, as its root message shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Replies {
    pub chat: Id,
    pub count: usize,
    /// When the newest of them was written.
    pub last: Option<Ms>,
    pub unread: usize,
}

/// A message, as a reader is shown it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub id: Id,
    pub chat: Id,
    pub sender: Who,
    /// The message whose button it presses, and which.
    pub press: Option<(Id, String)>,
    pub text: String,
    pub reply: Option<Id>,
    /// The message it follows from, and how deep it is in a chain of bots.
    pub cause: Option<Id>,
    pub hops: i64,
    pub at: Ms,
    pub woke: Vec<Who>,
    pub held: Option<(Held, Vec<Who>)>,
    pub capped: bool,
    /// The run that wrote it.
    pub run: Option<Id>,
    pub key: Option<String>,
    /// When it was last edited, and deleted (whole seconds).
    pub edited: Option<i64>,
    pub deleted: Option<i64>,
    pub buttons: bool,
    /// The program that sent it, and its version.
    pub client: Client,
    pub thread: Option<Replies>,
}

pub type Client = (String, String);

/// A chat, as a reader is shown it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    pub id: Id,
    /// A thread's parent and root message.
    pub of: Option<(Id, Id)>,
    /// A thread is called what its root message said when it began.
    pub title: String,
    pub by: Who,
    /// When it was made, last used and archived (whole seconds).
    pub made: i64,
    pub used: i64,
    pub archived: Option<i64>,
    /// Every message wakes its bots, not only one that names them.
    pub all: bool,
    /// Those who manage it first, then as they came in.
    pub members: Vec<Member>,
    pub last: Option<Id>,
    pub unread: usize,
    pub status: Status,
    /// Of a direct chat: threads, unread messages in them, threads at work.
    pub threads: Option<(usize, usize, usize)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Posted { chat: Id, id: Id },
    Updated { chat: Id, id: Id },
    Deleted { chat: Id, id: Id },
    Read { chat: Id, who: Who, seq: Id },
    Changed { chat: Id },
    Threaded { chat: Id, thread: Id, root: Id },
    Context { bot: usize, chat: Id },
}

impl Event {
    pub fn chat(&self) -> Id {
        match *self {
            Event::Posted { chat, .. }
            | Event::Updated { chat, .. }
            | Event::Deleted { chat, .. }
            | Event::Read { chat, .. }
            | Event::Changed { chat }
            | Event::Threaded { chat, .. }
            | Event::Context { chat, .. } => chat,
        }
    }
}

/// Why something was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum No {
    /// It does not exist, or the asker may not know that it does.
    NotFound,
    Forbidden,
    /// Not in the state it is in.
    Bad,
    /// Too many messages: again in so many seconds, at least and at most.
    Wait(i64, i64),
}

pub type Yes<T> = Result<T, No>;

/// What a post says.
#[derive(Debug, Clone, Default)]
pub struct Draft {
    pub text: String,
    pub reply: Option<Id>,
    pub buttons: bool,
    pub key: Option<String>,
    /// The message whose button it presses, and which.
    pub press: Option<(Id, String)>,
    pub client: Client,
}

/// Who posts: a bot's run, or a key that stands for no run.
#[derive(Debug, Clone, Copy)]
pub struct By {
    pub who: Who,
    pub run: Option<Id>,
}

#[derive(Debug, Clone)]
struct Chat {
    id: Id,
    of: Option<(Id, Id)>,
    title: String,
    by: Who,
    made: i64,
    used: i64,
    all: bool,
    archived: Option<i64>,
    /// (member, whether it is one now)
    members: Vec<(Member, bool)>,
}

impl Chat {
    fn member(&self, who: Who) -> Option<&Member> {
        self.now().find(|m| m.who == who)
    }

    fn now(&self) -> impl Iterator<Item = &Member> {
        self.members.iter().filter(|(_, on)| *on).map(|(m, _)| m)
    }

    /// Just the owner and that bot.
    fn pair_with_owner(&self, who: Who) -> bool {
        who != Who::Owner
            && self.now().count() == 2
            && self.member(who).is_some()
            && self.member(Who::Owner).is_some()
    }
}

#[derive(Debug, Clone)]
pub struct Wake {
    pub bot: usize,
    /// The chat it wakes the bot in: a thread's, for the message that
    /// started one.
    pub chat: Id,
    pub message: Id,
    pub due: Ms,
    /// When it was queued (whole seconds).
    since: i64,
    /// The run that took it, and whether it began with it.
    pub taken: Option<(Id, bool)>,
    /// A run had it before and was cut off.
    pub again: bool,
}

/// A message a run was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Given {
    pub message: Id,
    pub text: String,
    pub again: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Run {
    pub bot: usize,
    pub chat: Id,
    pub open: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Chats {
    pub now: Ms,
    /// The next chat and the next message have at least these numbers.
    pub from: (Id, Id),
    chats: BTreeMap<Id, Chat>,
    messages: BTreeMap<Id, Message>,
    /// By number, from 1.
    pub runs: Vec<Run>,
    pub wakes: Vec<Wake>,
    /// Where each bot was ever woken, in that order.
    contexts: Vec<(usize, Id)>,
    /// Which bot may reach which.
    pub reach: BTreeSet<(usize, usize)>,
    /// What was announced and not yet collected.
    pub news: Vec<Event>,
    /// Something was done for a request.
    pub acted: bool,
    pub cov: Coverage,
}

/// How the limit on repeats compares messages: a counter, capitals and
/// spaces make no difference.
fn same_words(a: &str, b: &str) -> bool {
    let plain = |s: &str| -> Vec<String> {
        let s: String = s.chars().filter(|c| !c.is_ascii_digit()).collect();
        s.split_whitespace().map(str::to_lowercase).collect()
    };
    plain(a) == plain(b)
}

/// Whether `text` names `bot`: `@ada`, but not `@adam`.
fn names(text: &str, bot: usize) -> bool {
    text.split_whitespace().any(|w| {
        w.strip_prefix('@')
            .and_then(|w| w.strip_prefix(NAMES[bot]))
            .is_some_and(|rest| {
                !rest.starts_with(|c: char| c.is_alphanumeric() || "-_".contains(c))
            })
    })
}

/// Which chats a page is of.
#[derive(Debug, Clone, Copy, Default)]
pub struct Which {
    pub archived: bool,
    /// Only threads, or none.
    pub threads: Option<bool>,
    /// The threads of that chat.
    pub parent: Option<Id>,
}

/// Where a chat stands in the pages: whether the reader may write in it,
/// when it was last used, and its number; the highest first.
pub type Place = (bool, i64, Id);
/// Its chats, and where the next page goes on.
pub type Page = (Vec<Shown>, Option<Place>);

impl Chats {
    fn say(&mut self, e: Event) {
        self.acted = true;
        self.news.push(e);
    }

    pub(crate) fn check(&mut self, guard: &str, ok: bool, no: No) -> Yes<()> {
        self.cov.guard(guard, ok);
        if ok {
            return Ok(());
        }
        Err(no)
    }

    // --- What is there.

    pub fn ids(&self) -> impl Iterator<Item = Id> + '_ {
        self.chats.keys().copied()
    }

    pub fn thread_of(&self, chat: Id) -> Option<(Id, Id)> {
        self.chats.get(&chat).and_then(|c| c.of)
    }

    pub fn is_archived(&self, chat: Id) -> bool {
        self.chats[&chat].archived.is_some()
    }

    pub fn wakes_on_all(&self, chat: Id) -> bool {
        self.chats[&chat].all
    }

    pub fn is_member(&self, chat: Id, who: Who) -> bool {
        self.chats
            .get(&chat)
            .is_some_and(|c| c.member(who).is_some())
    }

    /// The owner sees every chat, a bot those it is in.
    pub fn sees(&self, who: Who, chat: Id) -> bool {
        match who {
            Who::Owner => self.chats.contains_key(&chat),
            _ => self.is_member(chat, who),
        }
    }

    pub fn message(&self, id: Id) -> Option<&Message> {
        self.messages.get(&id)
    }

    pub fn newest(&self) -> Id {
        self.messages.keys().next_back().copied().unwrap_or(0)
    }

    fn said(&self, chat: Id) -> impl DoubleEndedIterator<Item = &Message> {
        self.messages.values().filter(move |m| m.chat == chat)
    }

    /// The messages of a chat, oldest first.
    pub fn log(&self, chat: Id) -> Vec<Id> {
        self.said(chat).map(|m| m.id).collect()
    }

    fn unread(&self, who: Who, chat: Id, read: Id) -> usize {
        self.said(chat)
            .filter(|m| m.id > read && m.sender != who)
            .count()
    }

    fn working(&self, chat: Id) -> bool {
        self.runs.iter().any(|r| r.open && r.chat == chat)
    }

    /// The messages of `chat`, each with its thread, as `who` reads them.
    pub fn read_log(&self, who: Who, chat: Id) -> Vec<Message> {
        self.said(chat).map(|m| self.with_thread(who, m)).collect()
    }

    /// One message, as `who` reads it.
    pub fn read_message(&self, who: Who, id: Id) -> Message {
        self.with_thread(who, &self.messages[&id])
    }

    /// A thread shows on its message to those who are in it.
    fn with_thread(&self, who: Who, m: &Message) -> Message {
        let mut m = m.clone();
        m.thread = self
            .threads(m.chat)
            .find(|t| t.of.unwrap().1 == m.id && t.archived.is_none())
            .filter(|t| self.sees(who, t.id))
            .map(|t| Replies {
                chat: t.id,
                count: self.said(t.id).count(),
                last: self.said(t.id).next_back().map(|m| m.at),
                unread: self.unread(who, t.id, t.member(who).map_or(0, |m| m.read)),
            });
        m
    }

    fn threads(&self, chat: Id) -> impl Iterator<Item = &Chat> {
        let of = move |c: &&Chat| c.of.is_some_and(|(p, _)| p == chat);
        self.chats.values().filter(of)
    }

    pub fn show(&self, who: Who, chat: Id) -> Shown {
        let c = &self.chats[&chat];
        let read = c.member(who).map_or(0, |m| m.read);
        let queued = |w: &Wake| w.chat == chat && w.taken.is_none();
        let status = if c.archived.is_some() {
            Status::Archived
        } else if self.working(chat) {
            Status::Working
        } else if self.wakes.iter().any(queued) {
            Status::Queued
        } else {
            Status::Idle
        };
        let mut members: Vec<Member> = c.now().copied().collect();
        members.sort_by_key(|m| (!m.manages, m.joined, m.who.principal()));
        let threads = c.of.is_none().then(|| {
            // Those somebody wrote in, of the ones it may see.
            let live = self.threads(chat).filter(|t| {
                t.archived.is_none() && self.said(t.id).next().is_some() && self.sees(who, t.id)
            });
            live.fold((0, 0, 0), |(n, unread, at_work), t| {
                let new = t.member(who).map_or(0, |m| self.unread(who, t.id, m.read));
                (
                    n + 1,
                    unread + new,
                    at_work + usize::from(self.working(t.id)),
                )
            })
        });
        Shown {
            id: chat,
            of: c.of,
            title: c.title.clone(),
            by: c.by,
            made: c.made,
            used: c.used,
            archived: c.archived,
            all: c.all,
            members,
            last: self.said(chat).next_back().map(|m| m.id),
            unread: self.unread(who, chat, read),
            status,
            threads,
        }
    }

    /// Every chat `who` sees, the one with the newest message first.
    pub fn list(&self, who: Who) -> Vec<Shown> {
        let mut all: Vec<Shown> = self
            .ids()
            .filter(|c| self.sees(who, *c))
            .map(|c| self.show(who, c))
            .collect();
        all.sort_by_key(|s| std::cmp::Reverse((s.last.unwrap_or(0), s.id)));
        all
    }

    /// At most `limit` of the chats `who` sees, those it may write in first,
    /// then the ones used last; `after`: the last one of the page before.
    /// And whether more follow.
    pub fn page(&self, who: Who, which: Which, after: Option<Place>, limit: usize) -> Page {
        let mut all: Vec<(Place, Shown)> = self
            .list(who)
            .into_iter()
            .filter(|s| which.archived || s.archived.is_none())
            .filter(|s| which.threads.is_none_or(|t| t == s.of.is_some()))
            .filter(|s| which.parent.is_none_or(|p| s.of.is_some_and(|o| o.0 == p)))
            .map(|s| ((self.is_member(s.id, who), s.used, s.id), s))
            .filter(|(place, _)| after.is_none_or(|a| *place < a))
            .collect();
        all.sort_by_key(|(place, _)| std::cmp::Reverse(*place));
        let more = all.len() > limit;
        all.truncate(limit);
        let next = all.last().filter(|_| more).map(|(place, _)| *place);
        (all.into_iter().map(|(_, s)| s).collect(), next)
    }

    // --- Chats and members.

    fn seen(&mut self, who: Who, chat: Id) -> Yes<Chat> {
        let ok = self.sees(who, chat);
        self.check("the asker sees the chat", ok, No::NotFound)?;
        Ok(self.chats[&chat].clone())
    }

    /// A message the asker asks for by its chat.
    fn seen_message(&mut self, chat: Id, id: Id) -> Yes<Message> {
        let m = self.messages.get(&id).cloned();
        if m.as_ref().is_some_and(|m| m.chat != chat) {
            self.cov.join("a message of another chat is not found here");
        }
        let m = m.filter(|m| m.chat == chat);
        self.check("the message is in the chat", m.is_some(), No::NotFound)?;
        Ok(m.unwrap())
    }

    fn wrote_in(&mut self, c: &Chat, who: Who) -> Yes<()> {
        let ok = c.member(who).is_some();
        self.check("the writer is a member", ok, No::Forbidden)
    }

    fn still_open(&mut self, c: &Chat) -> Yes<()> {
        self.check("the chat is open", c.archived.is_none(), No::Bad)
    }

    fn managed(&mut self, c: &Chat, who: Who) -> Yes<()> {
        let ok = who == Who::Owner || c.member(who).is_some_and(|m| m.manages);
        self.check("the asker manages the chat", ok, No::Forbidden)
    }

    pub fn may_reach(&self, from: Who, to: Who) -> bool {
        match (from, to) {
            (Who::Bot(a), Who::Bot(b)) => a == b || self.reach.contains(&(a, b)),
            _ => true,
        }
    }

    /// Bots in one chat wake each other: each must reach the other.
    fn all_reach(&mut self, members: &[Who]) -> Yes<()> {
        let each = |a: &Who| members.iter().all(|b| self.may_reach(*a, *b));
        let ok = members.iter().all(each);
        self.check("the members reach each other", ok, No::Forbidden)
    }

    fn put_member(&mut self, chat: Id, who: Who, manages: bool) {
        let joined = self.now / 1000;
        let c = self.chats.get_mut(&chat).unwrap();
        match c.members.iter_mut().find(|(m, _)| m.who == who) {
            // It has read what it had read before.
            Some((m, on)) => (m.manages, m.joined, *on) = (manages, joined, true),
            None => c.members.push((
                Member {
                    who,
                    manages,
                    joined,
                    read: 0,
                },
                true,
            )),
        }
    }

    /// Something happened in it: it goes up in the list.
    fn used(&mut self, chat: Id) {
        self.chats.get_mut(&chat).unwrap().used = self.now / 1000;
    }

    fn next_chat(&self) -> Id {
        let last = self.chats.keys().next_back();
        last.map_or(1, |c| c + 1).max(self.from.0)
    }

    fn new_chat(&mut self, by: Who, of: Option<(Id, Id)>, title: String, all: bool) -> Id {
        let now = self.now / 1000;
        let id = self.next_chat();
        let c = Chat {
            id,
            of,
            title,
            by,
            made: now,
            used: now,
            all,
            archived: None,
            members: vec![],
        };
        self.chats.insert(id, c);
        id
    }

    /// A new chat with `with`; a bot that names nobody means the owner.
    pub fn create(&mut self, who: Who, with: &[Who]) -> Yes<Shown> {
        let mut others: Vec<Who> = with.iter().copied().filter(|w| *w != who).collect();
        others.sort();
        others.dedup();
        if others.is_empty() && who != Who::Owner {
            others.push(Who::Owner);
        }
        let [other] = others[..] else {
            return self
                .check("a chat has two members", false, No::Bad)
                .map(|()| unreachable!());
        };
        self.cov.guard("a chat has two members", true);
        self.all_reach(&[who, other])?;
        let title = match other {
            Who::Owner => String::new(),
            Who::Bot(b) => NAMES[b].into(),
        };
        let id = self.new_chat(who, None, title, true);
        self.put_member(id, who, true);
        self.put_member(id, other, other == Who::Owner);
        self.say(Event::Changed { chat: id });
        Ok(self.show(who, id))
    }

    /// The oldest open chat of the two, or a new one.
    pub fn pair(&mut self, who: Who, bot: usize) -> Yes<Shown> {
        let peer = Who::Bot(bot);
        if peer == who {
            return Err(No::Bad);
        }
        let theirs = |c: &&Chat| {
            c.of.is_none()
                && c.archived.is_none()
                && c.member(who).is_some()
                && c.member(peer).is_some()
                && c.now().all(|m| [who, peer, Who::Owner].contains(&m.who))
        };
        match self.chats.values().find(theirs).map(|c| c.id) {
            Some(id) => {
                self.cov.join("a pair asked for again is the same chat");
                Ok(self.show(who, id))
            }
            None => self.create(who, &[peer]),
        }
    }

    pub fn add(&mut self, who: Who, chat: Id, member: Who) -> Yes<Shown> {
        let c = self.seen(who, chat)?;
        self.managed(&c, who)?;
        if !self.may_reach(who, member) {
            return Err(No::Forbidden);
        }
        let mut all: Vec<Who> = c.now().map(|m| m.who).collect();
        if !all.contains(&member) {
            all.push(member);
        }
        self.check("a chat has two members", all.len() <= 2, No::Bad)?;
        self.all_reach(&all)?;
        let was = if c.member(member).is_some() {
            "in"
        } else {
            "out"
        };
        self.put_member(chat, member, member == Who::Owner);
        self.used(chat);
        self.cov.moved("member", was, "add", "in");
        let shut_out = |t: &Chat| t.archived.is_none() && !self.sees(member, t.id);
        if self.threads(chat).any(shut_out) {
            self.cov
                .join("a bot back in a chat is not in its old threads");
        }
        self.say(Event::Changed { chat });
        Ok(self.show(who, chat))
    }

    pub fn remove(&mut self, who: Who, chat: Id, member: Who) -> Yes<Shown> {
        let c = self.seen(who, chat)?;
        if member != who {
            self.managed(&c, who)?;
        }
        if member == Who::Owner || c.member(member).is_none() {
            return Err(No::Bad);
        }
        let how = if member == who { "leave" } else { "remove" };
        let threads = self.threads(chat).filter(|t| t.member(member).is_some());
        let threads: Vec<Id> = threads.map(|t| t.id).collect();
        if !threads.is_empty() {
            self.cov.join("a bot that leaves a chat leaves its threads");
        }
        for chat in std::iter::once(chat).chain(threads) {
            let c = self.chats.get_mut(&chat).unwrap();
            let m = c.members.iter_mut().find(|(m, _)| m.who == member);
            m.unwrap().1 = false;
            self.cov.moved("member", "in", how, "out");
            self.drop_wakes(how, |w| Who::Bot(w.bot) == member && w.chat == chat);
            self.say(Event::Changed { chat });
        }
        Ok(self.show(who, chat))
    }

    /// Those no run has taken wake nobody any more.
    fn drop_wakes(&mut self, how: &str, which: impl Fn(&Wake) -> bool) {
        let cov = &mut self.cov;
        self.wakes.retain(|w| {
            let gone = w.taken.is_none() && which(w);
            if gone {
                cov.moved("wake", "queued", how, "dropped");
            }
            !gone
        });
    }

    /// A bot in its own chat with the owner may archive it too, no more.
    fn own_chat(&self, c: &Chat, who: Who) -> bool {
        c.pair_with_owner(who)
            && c.of
                .is_none_or(|(p, _)| self.chats[&p].pair_with_owner(who))
    }

    pub fn archive(&mut self, who: Who, chat: Id, on: bool) -> Yes<Shown> {
        let c = self.seen(who, chat)?;
        if !self.own_chat(&c, who) {
            self.managed(&c, who)?;
        }
        let now = self.now / 1000;
        let was = c.archived.is_some();
        self.chats.get_mut(&chat).unwrap().archived = on.then(|| c.archived.unwrap_or(now));
        self.used(chat);
        let name = |on: bool| if on { "archived" } else { "open" };
        let how = if on { "archive" } else { "unarchive" };
        self.cov.moved("chat", name(was), how, name(on));
        self.say(Event::Changed { chat });
        if let Some((parent, root)) = c.of.filter(|_| was != on) {
            // Its root message and the chat it is in count it, or do not.
            self.say(Event::Changed { chat: parent });
            self.say(Event::Updated {
                chat: parent,
                id: root,
            });
            self.cov.join("a thread archived is news in its chat");
        }
        Ok(self.show(who, chat))
    }

    pub fn wake_on_all(&mut self, who: Who, chat: Id, all: bool) -> Yes<Shown> {
        let c = self.seen(who, chat)?;
        self.managed(&c, who)?;
        self.chats.get_mut(&chat).unwrap().all = all;
        self.used(chat);
        self.say(Event::Changed { chat });
        Ok(self.show(who, chat))
    }

    pub fn mark_read(&mut self, who: Who, chat: Id, seq: Id) -> Yes<Id> {
        self.seen(who, chat)?;
        let last = self.said(chat).next_back().map_or(0, |m| m.id);
        let c = self.chats[&chat].clone();
        self.wrote_in(&c, who)?;
        let was = c.member(who).unwrap().read;
        let to = seq.min(last);
        self.cov.guard("a read position moves on", to > was);
        let now = was.max(to);
        self.set_read(chat, who, now);
        self.say(Event::Read {
            chat,
            who,
            seq: now,
        });
        Ok(now)
    }

    /// Back to before the newest message of a bot. The whole chat is told: a
    /// read position alone only moves on.
    pub fn mark_unread(&mut self, who: Who, chat: Id) -> Yes<Id> {
        let c = self.seen(who, chat)?;
        self.wrote_in(&c, who)?;
        let newest = self.said(chat).filter(|m| m.sender != who).next_back();
        let newest = newest.map(|m| m.id).ok_or(No::Bad)?;
        let before = self.said(chat).filter(|m| m.id < newest).next_back();
        let before = before.map_or(0, |m| m.id);
        let back = c.member(who).unwrap().read >= newest;
        if back {
            let c = self.chats.get_mut(&chat).unwrap();
            let me = c.members.iter_mut().find(|(m, _)| m.who == who);
            me.unwrap().0.read = before;
            self.say(Event::Changed { chat });
        }
        Ok(before)
    }

    fn set_read(&mut self, chat: Id, who: Who, seq: Id) {
        let c = self.chats.get_mut(&chat).unwrap();
        if let Some((m, _)) = c.members.iter_mut().find(|(m, _)| m.who == who) {
            m.read = m.read.max(seq);
        }
    }

    // --- Messages.

    /// The message this sender already posted here under `key`.
    fn posted(&self, chat: Id, who: Who, key: &Option<String>) -> Option<Id> {
        let key = key.as_ref()?;
        let mine = |m: &&Message| m.sender == who && m.key.as_ref() == Some(key);
        self.said(chat).find(mine).map(|m| m.id)
    }

    pub fn post(&mut self, by: By, chat: Id, d: &Draft) -> Yes<Message> {
        let c = self.seen(by.who, chat)?;
        self.wrote_in(&c, by.who)?;
        self.still_open(&c)?;
        if let Some(id) = self.posted(chat, by.who, &d.key) {
            self.cov.join("a post sent again is the same message");
            return Ok(self.messages[&id].clone());
        }
        let id = self.write(by, &c, d, None)?;
        Ok(self.messages[&id].clone())
    }

    pub fn press(
        &mut self,
        by: By,
        chat: Id,
        id: Id,
        data: &str,
        key: Option<String>,
        client: Client,
    ) -> Yes<Message> {
        let c = self.seen(by.who, chat)?;
        let of = self.seen_message(chat, id)?;
        self.wrote_in(&c, by.who)?;
        self.still_open(&c)?;
        // Whatever became of the buttons since.
        if let Some(id) = self.posted(chat, by.who, &key) {
            self.cov.join("a press sent again is the same press");
            return Ok(self.messages[&id].clone());
        }
        let ok = of.deleted.is_none() && of.buttons && ["yes", "no"].contains(&data);
        self.check("the message has the button", ok, No::Bad)?;
        let d = Draft {
            text: data.into(),
            reply: Some(id),
            buttons: false,
            key,
            press: Some((id, data.into())),
            client,
        };
        let id = self.write(by, &c, &d, None)?;
        Ok(self.messages[&id].clone())
    }

    /// Posts a message and opens its thread, in one. It wakes the bot in
    /// the thread, not in the chat. The last value: whether it is new.
    pub fn start(&mut self, by: By, chat: Id, d: &Draft) -> Yes<(Message, Shown, bool)> {
        let c = self.seen(by.who, chat)?;
        self.check("a thread is one layer deep", c.of.is_none(), No::Bad)?;
        self.wrote_in(&c, by.who)?;
        self.still_open(&c)?;
        if let Some(id) = self.posted(chat, by.who, &d.key) {
            // A key that posted a message without a thread is taken.
            let t = self.threads(chat).find(|t| t.of.unwrap().1 == id).cloned();
            self.check("the key stands for a thread", t.is_some(), No::Bad)?;
            let t = self.seen(by.who, t.unwrap().id)?;
            self.still_open(&t)?;
            self.cov.join("a thread started again is the same thread");
            let m = self.with_thread(by.who, &self.messages[&id]);
            return Ok((m, self.show(by.who, t.id), false));
        }
        let thread = self.next_chat();
        let id = self.write(by, &c, d, Some(thread))?;
        let m = self.with_thread(by.who, &self.messages[&id]);
        Ok((m, self.show(by.who, thread), true))
    }

    fn add_thread(&mut self, by: Who, c: &Chat, root: Id) -> Id {
        // What it says now, on one line and not too much of it.
        let text = &self.messages[&root].text;
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut title: String = line.chars().take(TITLE).collect();
        if title.is_empty() {
            title = format!("thread on #{root}");
        }
        let id = self.new_chat(by, Some((c.id, root)), title, c.all);
        for m in c.now() {
            self.put_member(id, m.who, m.manages);
        }
        self.say(Event::Changed { chat: id });
        self.say(Event::Threaded {
            chat: c.id,
            thread: id,
            root,
        });
        id
    }

    /// The thread of a message, new or not.
    pub fn open(&mut self, who: Who, chat: Id, root: Id) -> Yes<(Shown, bool)> {
        let c = self.seen(who, chat)?;
        let m = self.seen_message(chat, root)?;
        self.check("a thread is one layer deep", c.of.is_none(), No::Bad)?;
        let there = self.threads(chat).find(|t| t.of.unwrap().1 == root);
        if let Some(t) = there.map(|t| t.id) {
            let t = self.seen(who, t)?;
            self.still_open(&t)?;
            self.cov.join("a message has one thread");
            return Ok((self.show(who, t.id), false));
        }
        self.wrote_in(&c, who)?;
        self.still_open(&c)?;
        if m.deleted.is_some() {
            return Err(No::Bad);
        }
        let id = self.add_thread(who, &c, root);
        Ok((self.show(who, id), true))
    }

    /// What a bot's message answers: how deep its chain is by then.
    fn chain(&self, by: By, chat: Id, start: bool) -> (i64, Option<Id>) {
        if by.who == Who::Owner {
            return (0, None);
        }
        let root = self.thread_of(chat).filter(|_| !start).map(|(_, r)| r);
        let mine = |w: &&Wake| by.run.is_some() && w.taken.map(|(r, _)| r) == by.run;
        let deepest = self
            .wakes
            .iter()
            .filter(mine)
            .map(|w| &self.messages[&w.message])
            .filter(|m| (m.chat == chat || Some(m.id) == root) && m.sender != by.who)
            .max_by_key(|m| (m.hops, m.id));
        deepest.map_or((1, None), |m| (m.hops + 1, Some(m.id)))
    }

    /// Why a bot's message does not wake `bot`, whom it is for.
    fn limit(&mut self, chat: Id, by: Who, bot: Who, text: &str) -> Option<Held> {
        let mine: Vec<&Message> = self.said(chat).filter(|m| m.sender == by).collect();
        let again = mine.iter().rev().take(REPEATS - 1);
        let same = again.filter(|m| same_words(&m.text, text)).count() == REPEATS - 1;
        self.cov.guard("a bot says something new", !same);
        if same {
            return Some(Held::Repetition);
        }
        let ok = self.may_reach(by, bot);
        self.cov.guard("a bot reaches the one it wakes", ok);
        if !ok {
            return Some(Held::NoReach);
        }
        let between = |m: &&Message| {
            (m.sender == by && m.woke.contains(&bot)) || (m.sender == bot && m.woke.contains(&by))
        };
        let within = |ms: Ms| {
            let new = |m: &&Message| m.at > self.now - ms;
            self.said(chat).filter(between).filter(new).count()
        };
        let (minute, hour) = (within(MINUTE), within(HOUR));
        self.cov
            .guard("a pair of bots, in a minute", minute < PAIR_MINUTE);
        if minute >= PAIR_MINUTE {
            return Some(Held::PairMinute);
        }
        self.cov
            .guard("a pair of bots, in an hour", hour < PAIR_HOUR);
        (hour >= PAIR_HOUR).then_some(Held::PairHour)
    }

    /// Stores a message; `thread`: the one it starts, by its number.
    fn write(&mut self, by: By, c: &Chat, d: &Draft, thread: Option<Id>) -> Yes<Id> {
        let (chat, from_bot) = (c.id, by.who != Who::Owner);
        if from_bot {
            let mine = self.messages.values().filter(|m| m.sender == by.who);
            let new = mine.filter(|m| m.at > self.now - MINUTE);
            let ats: Vec<Ms> = new.map(|m| m.at).collect();
            // Long enough that there is room then, and no full second more.
            let left = ats.first().map_or(0, |at| at + MINUTE - self.now);
            let (least, most) = ((left + 999) / 1000, left / 1000 + 1);
            let ok = ats.len() < RATE;
            self.check(
                "a bot's messages in a minute",
                ok,
                No::Wait(least.clamp(1, 60), most.clamp(1, 60)),
            )?;
        }
        let lately = |m: &&Message| m.sender == by.who && m.at > self.now - MINUTE;
        if !from_bot && self.messages.values().filter(lately).count() >= RATE {
            self.cov
                .join("the owner says more in a minute than a bot may");
        }
        let answered = match d.reply {
            Some(r) => Some(self.seen_message(chat, r)?.sender),
            None => None,
        };
        let (hops, cause) = self.chain(by, chat, thread.is_some());
        let capped = hops >= MAX_HOPS;
        if from_bot {
            self.cov.guard("a chain of bots goes on", !capped);
        }
        let (mut woke, mut held) = (vec![], None);
        for m in c.now().filter(|_| !capped) {
            let Who::Bot(bot) = m.who else { continue };
            if m.who == by.who {
                continue;
            }
            let meant = c.all || names(&d.text, bot) || answered == Some(m.who);
            self.cov.guard("a message is meant for the bot", meant);
            if !meant {
                continue;
            }
            match from_bot
                .then(|| self.limit(chat, by.who, m.who, &d.text))
                .flatten()
            {
                Some(why) => held = Some((why, vec![m.who])),
                None => woke.push(m.who),
            }
        }
        let id = (self.newest() + 1).max(self.from.1);
        let m = Message {
            id,
            chat,
            sender: by.who,
            press: d.press.clone(),
            text: d.text.clone(),
            reply: d.reply,
            cause,
            hops,
            at: self.now,
            woke: woke.clone(),
            held,
            capped,
            run: by.run,
            key: d.key.clone(),
            edited: None,
            deleted: None,
            buttons: d.buttons,
            client: d.client.clone(),
            thread: None,
        };
        if d.key.is_some() {
            let others = self.messages.values().filter(|m| m.key == d.key);
            for m in others {
                self.cov.join(match m.chat == chat {
                    true => "a key of another sender is a new message",
                    false => "a key of another chat is a new message",
                });
            }
        }
        self.messages.insert(id, m);
        self.set_read(chat, by.who, id);
        self.used(chat);
        self.say(Event::Posted { chat, id });
        let mut place = chat;
        if let Some(t) = thread {
            place = self.add_thread(by.who, c, id);
            assert_eq!(t, place, "the thread's number");
        }
        for w in woke {
            let Who::Bot(bot) = w else { unreachable!() };
            self.queue(bot, place, id);
            self.say(Event::Context { bot, chat: place });
            self.cov.join(match (from_bot, thread, &d.press) {
                (_, Some(_), _) => "a message that starts a thread wakes the bot there",
                (_, _, Some(_)) => "a press wakes the bot",
                (true, ..) => "a bot's message wakes the other bot",
                (false, ..) => "an owner's message wakes the bot",
            });
        }
        Ok(id)
    }

    pub fn edit(&mut self, who: Who, chat: Id, id: Id, text: &str) -> Yes<Message> {
        let m = self.changeable(who, chat, id)?;
        self.check("the writer edits its own", m.sender == who, No::Forbidden)?;
        self.check("the message is not deleted", m.deleted.is_none(), No::Bad)?;
        let now = self.now / 1000;
        let was = if m.edited.is_some() { "edited" } else { "sent" };
        let m = self.messages.get_mut(&id).unwrap();
        (m.text, m.edited) = (text.into(), Some(now));
        let m = m.clone();
        self.cov.moved("message", was, "edit", "edited");
        self.say(Event::Updated { chat, id });
        Ok(m)
    }

    pub fn delete(&mut self, who: Who, chat: Id, id: Id) -> Yes<Message> {
        let m = self.changeable(who, chat, id)?;
        let ok = m.sender == who || who == Who::Owner;
        self.check("the writer deletes its own", ok, No::Forbidden)?;
        let was = match (m.deleted, m.edited) {
            (Some(_), _) => "deleted",
            (_, Some(_)) => "edited",
            _ => "sent",
        };
        let now = self.now / 1000;
        let m = self.messages.get_mut(&id).unwrap();
        m.text.clear();
        (m.buttons, m.deleted) = (false, Some(now));
        let m = m.clone();
        self.cov.moved("message", was, "delete", "deleted");
        self.drop_wakes("delete", |w| w.message == id);
        self.say(Event::Deleted { chat, id });
        Ok(m)
    }

    fn changeable(&mut self, who: Who, chat: Id, id: Id) -> Yes<Message> {
        let c = self.seen(who, chat)?;
        self.wrote_in(&c, who)?;
        self.seen_message(chat, id)
    }

    // --- Wakes and runs.

    /// The messages of a burst wake the bot together, once it is over.
    fn queue(&mut self, bot: usize, chat: Id, message: Id) {
        if !self.contexts.contains(&(bot, chat)) {
            self.contexts.push((bot, chat));
        }
        let (now, second) = (self.now, self.now / 1000);
        let burst =
            |w: &&mut Wake| (w.bot, w.chat) == (bot, chat) && w.taken.is_none() && w.due >= now;
        let first = self.wakes.iter_mut().filter(burst).map(|w| w.since).min();
        let end = (first.unwrap_or(second) + BURST) * 1000;
        let due = (now + QUIET).min(end);
        self.cov.guard("a burst goes on", now + QUIET <= end);
        for w in self.wakes.iter_mut().filter(burst) {
            w.due = due;
        }
        self.wakes.push(Wake {
            bot,
            chat,
            message,
            due,
            since: second,
            taken: None,
            again: false,
        });
    }

    pub fn open_runs(&self, bot: usize) -> usize {
        self.runs.iter().filter(|r| r.open && r.bot == bot).count()
    }

    /// The bot may start a run at all.
    fn ready(&self, bot: usize) -> bool {
        let early = |w: &Wake| w.bot == bot && w.taken.is_none() && w.again && w.due > self.now;
        self.open_runs(bot) < RUNS && !self.wakes.iter().any(early)
    }

    fn live(&self, bot: usize, chat: Id) -> bool {
        self.runs
            .iter()
            .any(|r| r.open && (r.bot, r.chat) == (bot, chat))
    }

    /// Where the bot should run now, those that wait longest first;
    /// `offered`: where a node was already asked to run it; `held`: where one
    /// refused to a moment ago, which takes no other chat's place.
    pub fn due(&mut self, bot: usize, offered: &[(usize, Id)], held: &BTreeSet<Id>) -> Vec<Id> {
        if !self.ready(bot) {
            return vec![];
        }
        let waits = |w: &&Wake, c: Id| (w.bot, w.chat) == (bot, c) && w.taken.is_none();
        let mut all: Vec<(Ms, usize, Id)> = vec![];
        for (at, (b, c)) in self.contexts.iter().enumerate() {
            let first = self.wakes.iter().filter(|w| waits(w, *c)).map(|w| w.due);
            let due = first.min().filter(|d| *d <= self.now);
            if let Some(due) = due.filter(|_| *b == bot && !self.live(bot, *c)) {
                all.push((due, at, *c));
            }
        }
        all.sort();
        all.retain(|(_, _, c)| !offered.contains(&(bot, *c)));
        let busy = self.open_runs(bot) + offered.iter().filter(|(b, _)| *b == bot).count();
        let free = RUNS.saturating_sub(busy);
        if !all.is_empty() {
            let waits = |(_, _, c): &(Ms, usize, Id)| held.contains(c);
            let ready = all.len();
            let first = all.iter().take(free).filter(|x| !waits(x)).count();
            all.retain(|x| !waits(x));
            self.cov.guard("a refused offer waits", all.len() == ready);
            if all.len().min(free) > first {
                self.cov
                    .join("a chat goes ahead of one whose offer was refused");
            }
        }
        if !all.is_empty() {
            self.cov.guard("runs of one bot at once", all.len() <= free);
        }
        all.truncate(free);
        all.into_iter().map(|(_, _, c)| c).collect()
    }

    /// A node that was asked to starts the run: with every message that is
    /// due by now, or not at all.
    pub fn claim(&mut self, bot: usize, chat: Id) -> Option<(Id, Vec<Given>)> {
        let ok = self.ready(bot) && !self.live(bot, chat);
        let now = self.now;
        let due = |w: &Wake| (w.bot, w.chat) == (bot, chat) && w.taken.is_none() && w.due <= now;
        let any = ok && self.wakes.iter().any(due);
        self.cov.guard("an offered run still has a message", any);
        if !any {
            return None;
        }
        self.runs.push(Run {
            bot,
            chat,
            open: true,
        });
        let run = self.runs.len() as Id;
        // Only the limit makes one due before it was quiet for long enough.
        let early = |w: &Wake| !w.again && w.due < self.messages[&w.message].at + QUIET;
        if self.wakes.iter().any(|w| due(w) && early(w)) {
            self.cov.join("a burst that goes on too long wakes the bot");
        }
        let given = self.take_where(run, true, due);
        if given.len() > 1 {
            self.cov.join("messages of a burst wake the bot once");
        }
        self.say(Event::Context { bot, chat });
        self.say_read(bot, &given);
        Some((run, given))
    }

    fn take_where(&mut self, run: Id, first: bool, which: impl Fn(&Wake) -> bool) -> Vec<Given> {
        let bot = Who::Bot(self.runs[run as usize - 1].bot);
        let mut given = vec![];
        for w in self.wakes.iter_mut().filter(|w| which(w)) {
            w.taken = Some((run, first));
            let how = if first { "claim" } else { "take" };
            self.cov.moved("wake", "queued", how, "taken");
            if w.again {
                self.cov
                    .join("a message of a run that was cut off is given again");
            }
            given.push(Given {
                message: w.message,
                text: self.messages[&w.message].text.clone(),
                again: w.again,
            });
        }
        // What it was given, it has read.
        for g in &given {
            self.set_read(self.messages[&g.message].chat, bot, g.message);
        }
        given.sort_by_key(|g| g.message);
        given
    }

    /// How far the bot has read by now in each chat it was `given` from.
    fn say_read(&mut self, bot: usize, given: &[Given]) {
        let who = Who::Bot(bot);
        let chats = given.iter().map(|g| self.messages[&g.message].chat);
        for chat in chats.collect::<BTreeSet<Id>>() {
            if let Some(seq) = self.chats[&chat].member(who).map(|m| m.read) {
                self.say(Event::Read { chat, who, seq });
            }
        }
    }

    /// The run asks for what came since, at once; `urgent`: only the
    /// owner's.
    pub fn take(&mut self, run: Id, urgent: bool) -> Vec<Given> {
        let Run { bot, chat, .. } = self.runs[run as usize - 1];
        let mine = |w: &&Wake| (w.bot, w.chat) == (bot, chat) && w.taken.is_none();
        let waiting: Vec<Id> = self.wakes.iter().filter(mine).map(|w| w.message).collect();
        let owners = |id: &Id| self.messages[id].sender == Who::Owner;
        let now: Vec<Id> = waiting
            .iter()
            .copied()
            .filter(|id| !urgent || owners(id))
            .collect();
        if urgent {
            for id in &waiting {
                let ok = now.contains(id);
                self.cov.guard("a message interrupts the run", ok);
            }
        }
        let given = self.take_where(run, false, |w| {
            (w.bot, w.chat) == (bot, chat) && w.taken.is_none() && now.contains(&w.message)
        });
        self.say_read(bot, &given);
        given
    }

    /// The run is over; not `clean`: its node was stopped, and what it began
    /// with is given to the next one, where the bot still is; but for what was
    /// deleted since.
    pub fn end(&mut self, run: Id, clean: bool) {
        let r = &mut self.runs[run as usize - 1];
        r.open = false;
        let Run { bot, chat, .. } = *r;
        if !clean {
            let there = self.is_member(chat, Who::Bot(bot));
            self.cov.guard("a bot cut off is still in the chat", there);
            let mine = |w: &Wake| w.taken == Some((run, true));
            for w in self.wakes.iter_mut().filter(|w| mine(w)) {
                (w.taken, w.again) = (None, true);
                self.cov.moved("wake", "taken", "cut off", "queued");
            }
            let gone = |m: &&Message| m.deleted.is_some();
            let gone: BTreeSet<Id> = self.messages.values().filter(gone).map(|m| m.id).collect();
            self.drop_wakes("deleted", |w| gone.contains(&w.message));
            if !there {
                self.drop_wakes("removed", |w| (w.bot, w.chat) == (bot, chat));
            }
        }
        let waits = |w: &Wake| (w.bot, w.chat) == (bot, chat) && w.taken.is_none() && !w.again;
        if self.wakes.iter().any(waits) {
            self.cov
                .join("a message during a run wakes the bot after it");
        }
        self.say(Event::Context { bot, chat });
    }
}
