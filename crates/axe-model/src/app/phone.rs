//! What the phone's app adds to [`super::App`]: a box per chat with what the
//! person writes there, what is on its way or was not sent, the buttons they
//! pressed, the background, and the end of the app at any moment.
//!
//! | | |
//! |---|---|
//! | States | A message: sending; not sent. A thread: starting. A press: on its way; made; failed. The app: in front; in the background; ended |
//! | Actions | write, quote, send, try again, take back into the box, start a thread, press; go to the background, come back, end and start again |
//! | Rules | What was sent is with the server, or listed as sending or not sent, and never both. The same message goes out under one key, also after a restart: it is there once. Other words never go out under a key that was used. What was typed is there after a restart. In the background there is no connection, and nothing is asked for but what an answer calls for. A connection that brings nothing while the server has news is replaced; one that is only quiet is kept. |
//! | Leaves out | A thread's first reply (its box has no chat yet), a chat with a bot that has none, a quote in the first message of a thread, dictation, the pins |
use super::*;

/// What it asks for to see whether its connection still brings anything.
pub(super) const NEWEST: &str = "/api/chats?limit=5";
/// A message has so long to come over the connection too.
const SETTLE: Ms = 2_000;
/// So often it looks whether its connection lives.
pub(super) const BEAT: Ms = 15_000;
/// What it was told last, before it went to the background or by an answer
/// since, it still asks about.
const DUE: Ms = 1_000;
/// And about what that says, but not for ever.
const ROUNDS: u32 = 3;
/// What was typed so long ago is kept.
const TYPING: Ms = 250;
/// The longest it waits between two tries.
const PAUSE: Ms = 900;

/// The server, who the app thinks it is there, and the chat.
type Place = (usize, String, Id);

#[derive(Debug, Clone)]
struct Unsent {
    /// Known once it was sent for the first time.
    key: Option<String>,
    text: String,
    reply: Option<Id>,
    /// What sends it now; none: it was not sent.
    act: Option<i64>,
}

/// Words that keep their key when they are sent again.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Again {
    key: Option<String>,
    text: String,
    reply: Option<Id>,
    thread: bool,
}

#[derive(Debug, Clone, Default)]
struct Written {
    draft: String,
    /// It ended before that was kept: it may be what was kept before.
    lost: bool,
    reply: Option<Id>,
    /// The text starts a thread.
    thread: bool,
    unsent: Vec<Unsent>,
    again: Option<Again>,
    starting: Option<i64>,
}

#[derive(Debug, Clone)]
enum Press {
    Pending(i64, String),
    Done(String),
    Failed,
}

#[derive(Debug, Default)]
pub(super) struct Phone {
    pub(super) hidden: bool,
    /// Since when, or since the last answer after that. What an answer calls
    /// for has one too: how many such rounds, and when this one began.
    hid: Ms,
    rounds: u32,
    round: Ms,
    /// Who it thinks it is.
    pub(super) knows: String,
    written: BTreeMap<Place, Written>,
    /// The drafts as the phone keeps them, and when one was typed since.
    kept: BTreeMap<Place, String>,
    /// What it says that it did not give up yet, and since when.
    lingers: BTreeMap<i64, Ms>,
    typed: Option<Ms>,
    /// It started again.
    fresh: bool,
    presses: BTreeMap<Id, Press>,
    press_keys: BTreeMap<Id, String>,
    /// Every key it ever used.
    keys: BTreeSet<String>,
    /// Last message id persisted in the phone's local store across `Kill`.
    pub(super) saved_had: Option<Id>,
}

/// How far a try to say something is.
enum Went {
    OnItsWay,
    /// Between two tries: so it goes on, or it finds that the server is
    /// another one now.
    Between(bool),
    Yes,
    No,
}

fn shows(log: &Json, id: Id) -> bool {
    let mut said = log["messages"].list().iter();
    said.any(|m| m["id"].num() == Some(id))
}

impl Phone {
    /// It has an answer to what it asked then.
    pub(super) fn answered(&mut self, asked: Ms, now: Ms) {
        if asked > self.round {
            (self.rounds, self.round) = (self.rounds + 1, now);
        }
        if self.rounds <= ROUNDS {
            self.hid = now;
        }
    }

    /// In the background, with nothing left that was due when it went.
    pub(super) fn rests(&self, at: Ms) -> bool {
        self.hidden && at > self.hid + DUE
    }
}

impl App {
    pub(super) fn is_phone(&self) -> bool {
        self.program == Program::Phone
    }

    fn place(&self, chat: Id) -> Place {
        (self.at, self.phone.knows.clone(), chat)
    }

    fn written(&self, chat: Id) -> Written {
        let all = &self.phone.written;
        all.get(&self.place(chat)).cloned().unwrap_or_default()
    }

    fn write(&mut self, chat: Id) -> &mut Written {
        let place = self.place(chat);
        self.phone.written.entry(place).or_default()
    }

    /// As if typed just now.
    pub(super) fn writes(&mut self, chat: Id, text: &str) {
        self.typed(chat, text);
        let v = [("chat", chat.into()), ("text", text.into())];
        self.act("write", map(v));
    }

    pub(super) fn write_mode(&mut self, chat: Id) {
        self.write(chat).thread = true;
        self.act("mode", map([("chat", chat.into()), ("on", true.into())]));
    }

    fn typed(&mut self, chat: Id, text: &str) {
        self.write(chat).draft = text.into();
        self.phone.typed = Some(self.now);
    }

    fn keep(&mut self) {
        let Phone { written, kept, .. } = &mut self.phone;
        kept.retain(|p, _| written.contains_key(p));
        for (p, w) in written.iter().filter(|(_, w)| !w.lost) {
            kept.insert(p.clone(), w.draft.clone());
        }
        self.phone.typed = None;
    }

    /// Time passed.
    pub(super) fn typing_rests(&mut self) {
        if self.phone.typed.is_some_and(|t| t + TYPING <= self.now) {
            self.keep();
        }
    }

    /// Whether something new can be said in that chat from an empty box.
    pub(super) fn box_is_free(&self, chat: Id) -> bool {
        let w = self.written(chat);
        let sends = w.unsent.iter().any(|u| u.act.is_some());
        w.draft.is_empty() && w.reply.is_none() && !w.thread && w.starting.is_none() && !sends
    }

    /// The press of a message's buttons that its chat shows.
    fn decided(&self, chat: Id, id: Id) -> bool {
        let log = self.log(chat).into_iter();
        let mut said = log.flat_map(|l| l["messages"].list());
        said.any(|m| m["flags"]["press"]["message"].num() == Some(id))
    }

    fn may_press(&self, chat: Id, id: Id) -> bool {
        let log = self.log(chat).into_iter();
        let mut said = log.flat_map(|l| l["messages"].list());
        let has = said.any(|m| m["id"].num() == Some(id) && !m["flags"]["buttons"].is_null());
        has && !self.decided(chat, id)
    }

    // --- Which step comes next.

    pub(super) fn thumb(&self) -> Vec<(u64, Step)> {
        if self.phone.hidden {
            return vec![(30, Step::Show), (6, Step::Kill)];
        }
        let mut out = vec![(8, Step::Hide), (3, Step::Peek), (5, Step::Kill)];
        out.extend([(6, Step::Idle), (10, Step::Stale)]);
        let w = &self.worlds[self.at];
        for chat in self.looks.iter().copied() {
            let b = self.written(chat);
            let word = w.talk.text(false);
            out.push((10, Step::Write(chat, word)));
            if !b.draft.is_empty() {
                out.push((3, Step::Write(chat, format!("{} more", b.draft))));
                out.push((1, Step::Write(chat, String::new())));
                out.push((40, Step::Send(chat)));
            }
            for i in 0..b.unsent.len().min(3) {
                out.push((30, Step::Retry(chat, i)));
                out.push((12, Step::PutBack(chat, i)));
            }
            out.push((if b.thread { 2 } else { 5 }, Step::Mode(chat, !b.thread)));
            if b.reply.is_some() {
                out.push((2, Step::Quote(chat, None)));
            }
            out.extend([(8, Step::Lost(chat)), (8, Step::Twin(chat))]);
            let Some(log) = self.log(chat) else { continue };
            for m in log["messages"].list().iter().rev().take(4) {
                let id = m["id"].num().unwrap();
                out.push((2, Step::Quote(chat, Some(id))));
                if !m["flags"]["buttons"].is_null() {
                    for data in ["yes", "no"] {
                        out.push((30, Step::Press(chat, id, data.into())));
                    }
                    let carried = [false, true].map(|b| (20, Step::Carried(chat, id, b)));
                    out.extend(carried);
                    out.push((20, Step::Unsure(chat, id)));
                }
            }
        }
        out
    }

    pub(super) fn thumb_can(&self, step: &Step) -> bool {
        if !self.is_phone() {
            return false;
        }
        let quiet = self.going == Going::No;
        let open = quiet && !self.quit && !self.phone.hidden;
        let few = self.acts.iter().filter(|a| !a.done).count() < 4;
        let there = |c: &Id| {
            let w = &self.worlds[self.at];
            open && self.looks.contains(c) && w.talk.chats.sees(w.who(), *c)
        };
        let calm = open && self.calls.is_empty() && self.connected();
        let alive = self.socket.as_ref().is_some_and(|s| !s.dead);
        match step {
            Step::Show => self.phone.hidden && quiet,
            Step::Hide | Step::Peek => quiet && !self.phone.hidden,
            Step::Kill => quiet,
            Step::Write(c, _) => there(c),
            Step::Send(c) => {
                let w = self.written(*c);
                there(c) && few && !w.draft.is_empty() && w.starting.is_none()
            }
            Step::Retry(c, i) => there(c) && few && *i < self.written(*c).unsent.len(),
            Step::PutBack(c, i) => there(c) && *i < self.written(*c).unsent.len(),
            Step::Mode(c, on) => {
                let w = self.written(*c);
                there(c) && w.starting.is_none() && w.thread != *on && w.reply.is_none()
            }
            Step::Quote(c, to) => {
                let w = self.written(*c);
                let shown = |id| self.log(*c).is_some_and(|l| shows(l, id));
                let free = !w.thread && w.starting.is_none() && w.reply != *to;
                there(c) && free && to.is_none_or(shown)
            }
            Step::Press(c, id, _) => there(c) && few && self.may_press(*c, *id),
            Step::Carried(c, id, _) | Step::Unsure(c, id) => {
                let made = self.phone.presses.contains_key(id);
                there(c) && calm && self.may_press(*c, *id) && !made
            }
            Step::Idle => calm && alive,
            Step::Stale => {
                let post = Step::Other(self.at, self.posts(self.busiest()));
                calm && alive && self.reachable() && self.fits(&post)
            }
            Step::Lost(c) | Step::Twin(c) => there(c) && calm && few && self.box_is_free(*c),
            _ => false,
        }
    }

    /// A chat that the app sees, whoever it is.
    fn busiest(&self) -> Id {
        let w = &self.worlds[self.at];
        let c = &w.talk.chats;
        let mut all = c
            .ids()
            .filter(|x| c.sees(w.who(), *x) && !c.is_archived(*x));
        all.find(|x| c.is_member(*x, Who::Owner)).unwrap_or(1)
    }

    // --- Steps.

    pub(super) fn thumb_does(&mut self, step: &Step) -> Result<(), String> {
        let talks = self.acts.iter().any(|a| !a.done);
        match step {
            Step::Hide => {
                if talks {
                    self.cov
                        .fault("it goes to the background while it says something");
                }
                self.haunt();
                self.new_epoch();
                (self.phone.hidden, self.phone.hid) = (true, self.now);
                (self.phone.rounds, self.phone.round) = (0, self.now);
                self.keep();
                self.act("hide", map([]));
            }
            Step::Show => {
                self.phone.hidden = false;
                if !self.quit && self.fate != Some("unauthorized") {
                    self.cov.join("it comes back from the background");
                    // What it asked meanwhile still counts.
                    self.failed.clear();
                    self.fate = None;
                    (self.at_once, self.away) = (true, false);
                }
                self.act("show", map([]));
            }
            Step::Peek => {
                self.keep();
                self.act("peek", map([]));
            }
            Step::Kill => self.kill(talks),
            Step::Write(c, text) => {
                self.writes(*c, text);
            }
            Step::Quote(c, to) => {
                self.write(*c).reply = *to;
                self.act("quote", map([("chat", (*c).into()), ("to", (*to).into())]));
            }
            Step::Mode(c, on) => {
                self.write(*c).thread = *on;
                self.act("mode", map([("chat", (*c).into()), ("on", (*on).into())]));
            }
            Step::Send(c) if self.written(*c).thread => self.start_thread(*c),
            Step::Send(c) => self.send(*c),
            Step::Retry(c, i) => {
                let u = self.written(*c).unsent[*i].clone();
                let n = self.number();
                if u.act.is_none() {
                    self.cov.join("a message that was not sent is tried again");
                    self.push_act(n, self.post_of(*c, &u.text, u.reply), u.key.clone());
                    self.write(*c).unsent[*i].act = Some(n);
                }
                let v = [
                    ("chat", (*c).into()),
                    ("n", n.into()),
                    ("i", (*i as i64).into()),
                ];
                self.act("again", map(v));
            }
            Step::PutBack(c, i) => {
                let w = self.written(*c);
                let u = w.unsent[*i].clone();
                if u.act.is_none() && w.starting.is_none() {
                    let text = match w.draft.trim().is_empty() {
                        true => u.text.clone(),
                        false => format!("{}\n{}", u.text, w.draft),
                    };
                    self.typed(*c, &text);
                    let w = self.write(*c);
                    w.unsent.remove(*i);
                    w.reply = u.reply.or(w.reply);
                    w.again = Some(Again {
                        key: u.key,
                        text: u.text,
                        reply: u.reply,
                        thread: false,
                    });
                    self.keep();
                }
                let v = [("chat", (*c).into()), ("i", (*i as i64).into())];
                self.act("put back", map(v));
            }
            Step::Press(c, id, data) => {
                let n = self.number();
                let ask = Ask::Press {
                    chat: *c,
                    id: *id,
                    data: data.clone(),
                };
                // One that is on its way, or made, is the only one.
                if let None | Some(Press::Failed) = self.phone.presses.get(id) {
                    let key = self.phone.press_keys.get(id).cloned();
                    self.push_act(n, ask, key);
                    let press = Press::Pending(n, data.clone());
                    self.phone.presses.insert(*id, press);
                } else {
                    self.cov.join("a second press sends nothing");
                }
                let v = [
                    ("chat", (*c).into()),
                    ("id", (*id).into()),
                    ("data", data.as_str().into()),
                    ("n", n.into()),
                ];
                self.act("press", map(v));
            }
            Step::Idle => {
                let look = [Step::Later(BEAT), Step::Flow(4)];
                self.plan(look.iter().cycle().take(8).cloned().collect());
            }
            Step::Stale => {
                let says = Step::Other(self.at, self.posts(self.busiest()));
                self.plan(vec![
                    says,
                    Step::Later(BEAT),
                    Step::Arrive(0),
                    Step::Reply(0),
                    Step::Later(SETTLE),
                    Step::Rest,
                ]);
                // From here on nothing comes through.
                self.cut(false);
            }
            // The server has it, no answer comes, and the app ends or not.
            Step::Lost(c) => {
                let word = self.worlds[self.at].talk.text(false);
                let gone = [Step::Arrive(0), Step::Drop(0), Step::Later(1500)];
                let mut all = vec![Step::Write(*c, word), Step::Send(*c), Step::Cut(false)];
                all.extend(gone.iter().cycle().take(9).cloned());
                if self.numbers % 2 == 0 {
                    all.extend([Step::Kill, Step::Rest, Step::Look(*c), Step::Newest]);
                } else {
                    all.extend([Step::Retry(*c, 0), Step::Arrive(0), Step::Reply(0)]);
                }
                self.plan(all);
            }
            // A thread that began and nobody said so, asked for again.
            Step::Twin(c) => {
                let word = self.worlds[self.at].talk.text(false);
                let gone = [Step::Arrive(0), Step::Drop(0), Step::Later(1500)];
                let mut all = vec![Step::Write(*c, word), Step::Mode(*c, true), Step::Send(*c)];
                all.extend(gone.iter().cycle().take(9).cloned());
                if self.numbers % 2 == 0 {
                    all.extend([Step::Kill, Step::Rest, Step::Look(*c), Step::Newest]);
                }
                all.extend([Step::Send(*c), Step::Rest]);
                self.plan(all);
            }
            Step::Carried(c, id, answered) => {
                let press = |data: &str| Step::Press(*c, *id, data.into());
                let mut all = vec![press("yes"), press("no")];
                if *answered {
                    all.extend([Step::Arrive(0), Step::Reply(0)]);
                }
                all.extend([Step::Go(self.at), Step::Rest, Step::Look(*c), Step::Rest]);
                self.plan(all);
            }
            Step::Unsure(c, id) => {
                let press = |data: &str| Step::Press(*c, *id, data.into());
                let gone = [Step::Arrive(0), Step::Drop(0), Step::Later(1500)];
                let mut all = vec![press("yes"), Step::Cut(false)];
                all.extend(gone.iter().cycle().take(9).cloned());
                all.extend([press("no"), Step::Arrive(0), Step::Reply(0), Step::Rest]);
                self.plan(all);
            }
            _ => unreachable!(),
        }
        Ok(())
    }

    fn post_of(&self, chat: Id, text: &str, reply: Option<Id>) -> Ask {
        Ask::Post {
            chat,
            text: text.into(),
            reply,
            buttons: false,
        }
    }

    /// The key for these words: the one they had, if they are sent again.
    fn key_for(&mut self, chat: Id, thread: bool) -> Option<String> {
        let w = self.written(chat);
        let same = |a: &Again| (&a.text, a.reply, a.thread) == (&w.draft, w.reply, thread);
        match w.again {
            Some(a) if same(&a) => {
                self.cov.join("the same words go out again under their key");
                a.key
            }
            Some(_) => {
                self.cov.join("other words get another key");
                None
            }
            None => None,
        }
    }

    pub(super) fn send(&mut self, c: Id) {
        let w = self.written(c);
        let n = self.number();
        if w.unsent.iter().any(|u| u.act.is_some()) {
            self.cov.join("a message waits for the one before it");
        } else {
            let key = self.key_for(c, false);
            self.push_act(n, self.post_of(c, &w.draft, w.reply), key.clone());
            let b = self.write(c);
            (b.again, b.reply) = (None, None);
            b.unsent.push(Unsent {
                key,
                text: w.draft,
                reply: w.reply,
                act: Some(n),
            });
            self.typed(c, "");
            self.keep();
        }
        self.act("send", map([("chat", c.into()), ("n", n.into())]));
    }

    pub(super) fn start_thread(&mut self, c: Id) {
        let w = self.written(c);
        let n = self.number();
        let key = self.key_for(c, true);
        let ask = Ask::Start {
            chat: c,
            text: w.draft.clone(),
        };
        self.push_act(n, ask, key.clone());
        let b = self.write(c);
        b.starting = Some(n);
        b.again = Some(Again {
            key,
            text: w.draft,
            reply: w.reply,
            thread: true,
        });
        self.keep();
        self.act("start", map([("chat", c.into()), ("n", n.into())]));
    }

    /// The app ends and starts again: it has what the phone keeps.
    fn kill(&mut self, talks: bool) {
        if talks {
            self.cov.fault("the app ends while it says something");
        }
        // What is on its way may still arrive; nobody hears of it.
        self.calls.retain(|c| c.got.is_none());
        for c in &mut self.calls {
            (c.act, c.epoch) = (None, u32::MAX);
        }
        self.haunt();
        self.ghost = None;
        self.acts.clear();
        self.anew();
        self.phone.saved_had = self.phone.saved_had.max(self.had);
        self.forgets(self.at);
        for w in self.phone.written.values_mut() {
            w.starting = None;
            w.unsent.iter_mut().for_each(|u| u.act = None);
        }
        for (p, w) in &mut self.phone.written {
            let kept = self.phone.kept.get(p).map_or("", |t| t);
            w.lost |= w.draft != kept;
        }
        (self.phone.fresh, self.phone.hidden) = (true, false);
        self.act("kill", map([]));
    }

    /// It is at another server, or starts anew.
    pub(super) fn thumb_forgets(&mut self) {
        self.phone.knows = "owner".into();
        self.phone.presses.clear();
        self.phone.press_keys.clear();
    }

    /// Nothing written for that server stays on the phone.
    pub(super) fn signs_out(&mut self) {
        let at = self.at;
        // A thread that it still starts goes on starting.
        for (_, w) in self
            .phone
            .written
            .iter_mut()
            .filter(|((w, ..), _)| *w == at)
        {
            let starting = w.starting;
            *w = Written {
                starting,
                ..Written::default()
            };
        }
        self.keep();
    }

    // --- What it did.

    /// The first time something is said it gets a key of its own.
    pub(super) fn gets_key(&mut self, n: i64, key: Option<&str>) -> Result<(), String> {
        let a = self.acts.iter_mut().find(|a| a.n == n);
        let a = a.ok_or("it says what must wait, or was said")?;
        if a.own.is_some() || !a.ask.as_ref().is_some_and(Ask::keyed) {
            return Ok(());
        }
        let key = key.ok_or("it sends that without a key")?.to_string();
        if !self.phone.keys.insert(key.clone()) {
            return Err(format!("something else was said under {key}"));
        }
        a.own = Some(key.clone());
        if let Some(Ask::Press { id, .. }) = a.ask {
            self.phone.press_keys.insert(id, key);
            return Ok(());
        }
        for w in self.phone.written.values_mut() {
            if w.starting == Some(n) {
                if let Some(a) = &mut w.again {
                    a.key = Some(key.clone());
                }
            }
            for u in w.unsent.iter_mut().filter(|u| u.act == Some(n)) {
                u.key = Some(key.clone());
            }
        }
        Ok(())
    }

    /// The app is told of a message: one it sent is not on its way any more.
    pub(super) fn has(&mut self, chat: Id, key: &str) {
        let place = self.place(chat);
        let Some(w) = self.phone.written.get_mut(&place) else {
            return;
        };
        let before = w.unsent.len();
        w.unsent.retain(|u| u.key.as_deref() != Some(key));
        if w.unsent.len() < before {
            self.cov
                .join("a message is there before its answer, or without one");
        }
    }

    /// The server's newest message, as an answer says: whether the
    /// connection brought it.
    pub(super) fn sign_of_life(&mut self, socket: Option<i64>, body: &Json) {
        let last = |c: &Json| c["last_message"].num();
        let newest = body["chats"].list().iter().filter_map(last).max();
        let (now, had) = (self.now, self.had);
        let s = self.socket.as_mut().filter(|s| Some(s.n) == socket);
        let Some(s) = s else { return };
        if newest.unwrap_or(0) <= had.unwrap_or(0) {
            (s.heard, s.due) = (now, now + DEAD);
            self.cov.join("a connection that is only quiet is kept");
        } else {
            s.doubts.push((now + SETTLE, newest.unwrap()));
        }
    }

    /// The next message after its connection died.
    pub(super) fn news(&mut self) -> Option<Step> {
        if !self.is_phone() || self.socket.as_ref()?.news {
            return None;
        }
        let c = &self.worlds[self.at].talk.chats;
        let who = self.worlds[self.at].who();
        let top = |id: &Id| c.thread_of(*id).is_none() && c.is_member(*id, who);
        let both = |id: &Id| top(id) && c.is_member(*id, Who::Owner);
        let all: Vec<Id> = c.ids().filter(both).collect();
        let Some(chat) = all.iter().copied().find(|id| !c.is_archived(*id)) else {
            let (chat, on) = (*all.first()?, false);
            let back = talk::Step::Do(Key::Desk, Ask::Archive { chat, on });
            return Some(Step::Other(self.at, back));
        };
        let step = Step::Other(self.at, self.posts(chat));
        self.socket.as_mut()?.news = true;
        Some(step)
    }

    /// Up to `at` a message that was not there over the connection had time.
    pub(super) fn doubts(&mut self, at: Ms) {
        let had = self.had;
        let Some(s) = &mut self.socket else { return };
        let (over, wait) = s.doubts.iter().partition(|(t, _)| *t <= at);
        s.doubts = wait;
        let over: Vec<(Ms, Id)> = over;
        for (t, newest) in over {
            match had.unwrap_or(0) >= newest {
                true => (s.heard, s.due) = (t, s.due.max(t + DEAD)),
                false => s.over = true,
            }
        }
    }

    fn went(&self, a: &Act) -> Went {
        match a.last {
            _ if a.waits || a.sent.is_empty() => Went::OnItsWay,
            Some(200..=299) => Went::Yes,
            Some(s) if s != 0 && s < 500 => Went::No,
            _ if a.sent.len() >= TRIES => Went::No,
            _ => Went::Between(a.config != self.config),
        }
    }

    /// What became of what it says, as far as it can know that.
    fn learns(&mut self, out: &Json) -> Result<(), String> {
        for i in 0..self.acts.len() {
            let a = self.acts[i].clone();
            let Some(ask) = a.ask.clone().filter(|k| !a.done && k.keyed()) else {
                continue;
            };
            let went = self.went(&a);
            if matches!(went, Went::OnItsWay | Went::Between(false)) {
                continue;
            }
            let yes = matches!(went, Went::Yes);
            let w = &self.worlds[a.world];
            let log = ask.chat().map(|c| w.talk.chats.log(c)).unwrap_or_default();
            let mut said = log.iter().filter_map(|id| w.talk.chats.message(*id));
            let said = said.find(|m| m.key == a.own).cloned();
            if yes && said.is_none() {
                return Err(format!("it is told that it said {ask:?}, and nobody did"));
            }
            // It went to another server and finds that out in a moment.
            if matches!(went, Went::Between(true)) {
                let (now, n) = (self.now, a.n);
                let since = *self.phone.lingers.entry(n).or_insert(now);
                let shown = self.shows_box(&a, out);
                let says = shown.map(|b| self.still_says(&a, b));
                if says.unwrap_or(true) && now <= since + PAUSE {
                    continue;
                }
            }
            self.acts[i].done = true;
            let pressed = said.and_then(|m| m.press).map(|(_, data)| data);
            for p in self.phone.presses.values_mut() {
                if matches!(p, Press::Pending(n, _) if *n == a.n) {
                    *p = match pressed.clone().filter(|_| yes) {
                        Some(data) => Press::Done(data),
                        None => Press::Failed,
                    };
                }
            }
            let mut began = false;
            for w in self.phone.written.values_mut() {
                match yes {
                    true => w.unsent.retain(|u| u.act != Some(a.n)),
                    false => {
                        let mine = w.unsent.iter_mut().filter(|u| u.act == Some(a.n));
                        mine.for_each(|u| u.act = None);
                    }
                }
                if w.starting != Some(a.n) {
                    continue;
                }
                w.starting = None;
                if let (true, Some(Again { text, .. })) = (yes, w.again.clone()) {
                    // What was typed on after it stays.
                    let on = w.draft.strip_prefix(&text).map(str::trim_start);
                    w.draft = on.unwrap_or(&w.draft).to_string();
                    (w.again, w.reply, w.thread, began) = (None, None, false, true);
                }
            }
            if began {
                self.cov.join("a thread starts from the box");
                self.keep();
            }
        }
        Ok(())
    }

    /// The box of what it says, if that is one of the server it is at.
    fn shows_box<'a>(&self, a: &Act, out: &'a Json) -> Option<&'a Json> {
        let chat = a.ask.as_ref().and_then(Ask::chat);
        let here = a.world == self.at && !self.quit;
        let holds = |w: &Written| {
            let sends = w.unsent.iter().any(|u| u.act == Some(a.n));
            sends || w.starting == Some(a.n)
        };
        // Until it is known there again it shows the box of nobody.
        let of = self.phone.written.iter().find(|(_, w)| holds(w));
        let here = here && of.is_none_or(|((_, who, _), _)| *who == self.phone.knows);
        let mut all = out["boxes"].list().iter().filter(|_| here);
        all.find(|b| b["chat"].num() == chat)
    }

    /// Between two tries the app shows that it goes on.
    fn still_says(&self, a: &Act, b: &Json) -> bool {
        let sends = |u: &Json| u["key"].str() == a.own.as_deref() && u["state"] == "sending".into();
        let starts = self.phone.written.values().any(|w| w.starting == Some(a.n));
        match starts {
            true => b["starting"] == true.into(),
            false => b["unsent"].list().iter().any(sends),
        }
    }

    /// The boxes and the presses it shows are the ones that are so.
    pub(super) fn outbox(&mut self, out: &Json) -> Result<(), String> {
        if !self.is_phone() {
            return Ok(());
        }
        self.learns(out)?;
        // What a chat shows is not listed below it, too.
        let me = self.phone.knows.clone();
        let mut there = vec![];
        for l in self.shown["logs"].list() {
            for m in l["view"]["messages"].list() {
                let key = m["flags"]["idempotency_key"].str();
                if let Some(key) = key.filter(|_| m["sender"].str() == Some(&me)) {
                    there.push((l["chat"].num().unwrap(), key.to_string()));
                }
            }
        }
        for (chat, key) in there {
            self.has(chat, &key);
        }
        if out["me"].str() != Some(&me) {
            return Err(format!("it is {me}, and thinks {}", out["me"]));
        }
        let mut listed = BTreeSet::new();
        for b in out["boxes"].list() {
            let chat = b["chat"].num().unwrap();
            listed.insert(chat);
            let want = match self.quit {
                true => Written::default(),
                false => self.written(chat),
            };
            let place = self.place(chat);
            let draft = b["draft"].str().unwrap_or_default();
            if want.lost && !self.quit {
                let kept = self.phone.kept.get(&place).cloned().unwrap_or_default();
                let w = self.write(chat);
                w.lost = false;
                if kept == draft {
                    w.draft = kept;
                }
            }
            let want = match self.quit {
                true => want,
                false => self.written(chat),
            };
            self.box_is(b, &want)
                .map_err(|why| format!("the box of chat {chat}: {why}"))?;
        }
        if std::mem::take(&mut self.phone.fresh) {
            if self.phone.written.values().any(|w| !w.draft.is_empty()) {
                self.cov.join("what was typed is there after a restart");
            }
            if self.phone.written.values().any(|w| !w.unsent.is_empty()) {
                self.cov.join("what was not sent is there after a restart");
            }
            self.keep();
        }
        let mine = |(w, who, _): &&Place| *w == self.at && *who == self.phone.knows && !self.quit;
        for (_, _, chat) in self.phone.written.keys().filter(mine) {
            if !listed.contains(chat) {
                return Err(format!("the test does not say what the box of {chat} has"));
            }
        }
        for p in out["presses"].list() {
            let id = p["id"].num().unwrap();
            let want = match self.phone.presses.get(&id) {
                None => (Json::Null, Json::Null),
                Some(Press::Pending(_, d)) => ("pending".into(), d.as_str().into()),
                Some(Press::Done(d)) => ("done".into(), d.as_str().into()),
                Some(Press::Failed) => ("failed".into(), Json::Null),
            };
            if (&p["state"], &p["data"]) != (&want.0, &want.1) {
                return Err(format!(
                    "the press of message {id} is {} {}, it shows {} {}",
                    want.0, want.1, p["state"], p["data"]
                ));
            }
        }
        Ok(())
    }

    fn box_is(&self, b: &Json, want: &Written) -> Result<(), String> {
        let is = |what: &str, got: &Json, want: Json| match *got == want {
            true => Ok(()),
            false => Err(format!("{what} is {want}, it shows {got}")),
        };
        is("the draft", &b["draft"], want.draft.as_str().into())?;
        is("the quote", &b["reply"], want.reply.into())?;
        is("the thread mode", &b["thread"], want.thread.into())?;
        is("a start", &b["starting"], want.starting.is_some().into())?;
        let one = |u: &Unsent| {
            let state = if u.act.is_some() { "sending" } else { "failed" };
            map([
                ("key", u.key.clone().into()),
                ("text", u.text.as_str().into()),
                ("reply", u.reply.into()),
                ("state", state.into()),
            ])
        };
        let want = list(want.unsent.iter().map(one));
        is("what is not sent", &b["unsent"], want)
    }
}
