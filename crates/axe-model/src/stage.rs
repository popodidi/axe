//! The server as the models have it, for a test that is about something else
//! and needs one: a screen, say. It says and asks what the test makes it to,
//! and answers what an app asks. ([`crate::app`] is for a test of an app's
//! data: there the model chooses.)
use crate::chat::{Id, Ms, Who, NAMES};
use crate::json::{list, map, Json};
use crate::talk::{Key, Talk};
use crate::wire::{asked, Version, Wire};

/// The one connection of an app: the phone's.
const APP: usize = 1;

pub struct Stage {
    talk: Talk,
    wire: Wire,
    version: Version,
}

fn who(v: &Json) -> Result<Who, String> {
    let name = v.str().unwrap_or_default();
    let name = name.strip_prefix("bot:").unwrap_or(name);
    let bot = NAMES.iter().position(|n| *n == name).map(Who::Bot);
    let who = bot.or((name == "owner").then_some(Who::Owner));
    who.ok_or_else(|| format!("nobody is called {v}"))
}

impl Stage {
    /// No chats, at `begin` seconds after 1970.
    pub fn new(begin: i64, version: &str) -> Stage {
        let mut talk = Talk::empty();
        // Bots here are of one house.
        let all = 0..NAMES.len();
        let pairs = all.clone().flat_map(|a| all.clone().map(move |b| (a, b)));
        talk.chats.reach.extend(pairs.filter(|(a, b)| a != b));
        Stage {
            talk,
            wire: Wire { begin },
            version: Version::now(&format!("v{version}"), None, version),
        }
    }

    pub fn answer(&mut self, q: &Json) -> Result<Json, String> {
        let num = |k: &str| q[k].num();
        let out = match q["do"].str().unwrap_or_default() {
            // Time only goes on.
            "now" => {
                let now: Ms = num("ms").unwrap_or_default();
                self.talk.chats.now = now.max(self.talk.chats.now);
                Json::Null
            }
            // The next chat and message have at least these numbers.
            "count" => {
                let from = &mut self.talk.chats.from;
                from.0 = num("chat").unwrap_or(from.0);
                from.1 = num("message").unwrap_or(from.1);
                Json::Null
            }
            "ask" => self.asks(q)?,
            "version" => self.version.json(),
            "run" => {
                let Who::Bot(bot) = who(&q["bot"])? else {
                    return Err("the owner has no runs".into());
                };
                let chat = num("chat").ok_or("in which chat")?;
                self.runs(bot, chat, q["on"] == true.into())?;
                Json::Null
            }
            // The app connects, having had that message.
            "dial" => {
                let newest = self.talk.chats.newest();
                self.talk.clients[APP].had = num("after").map(|n| n.clamp(0, newest));
                self.talk.dial(APP).into()
            }
            "cut" => {
                self.talk.take(&crate::talk::Step::Cut(APP))?;
                Json::Null
            }
            "frames" => self.frames()?,
            other => return Err(format!("no such thing to do: {other}")),
        };
        self.talk.settle();
        Ok(out)
    }

    /// What it answers to a request; null: none that the models know.
    fn asks(&mut self, q: &Json) -> Result<Json, String> {
        let word = |k: &str| q[k].str().unwrap_or_default();
        let (method, path, from) = (word("method"), word("path"), who(&q["who"])?);
        let (status, body) = if method == "GET" {
            let Some(read) = self.wire.read(&self.talk.chats, from, path) else {
                return Ok(Json::Null);
            };
            read
        } else {
            let Some((ask, own, program)) = asked(method, path, &q["body"]) else {
                return Ok(Json::Null);
            };
            let key = match from {
                Who::Owner => Key::Phone,
                Who::Bot(b) => Key::Bot(b),
            };
            self.talk.program = program;
            let a = self.talk.ask(key, &ask, own.as_ref(), None);
            let body = self.wire.answer(&a).expect("an answer to an app");
            (a.status, body)
        };
        let status = i64::from(status).into();
        Ok(map([("status", status), ("body", body)]))
    }

    /// The bot begins with what waits for it there, or is done with that.
    fn runs(&mut self, bot: usize, chat: Id, on: bool) -> Result<(), String> {
        let c = &mut self.talk.chats;
        for w in &mut c.wakes {
            if (w.bot, w.chat) == (bot, chat) {
                w.due = w.due.min(c.now);
            }
        }
        c.claim(bot, chat);
        let open = |r: &crate::chat::Run| r.open && (r.bot, r.chat) == (bot, chat);
        if on && !c.runs.iter().any(open) {
            let name = NAMES[bot];
            return Err(format!("nothing waits for {name} in chat {chat}"));
        }
        if !on {
            while let Some(i) = c.runs.iter().position(open) {
                c.end(i as Id + 1, true);
            }
        }
        Ok(())
    }

    /// What the app is told since the last time.
    fn frames(&mut self) -> Result<Json, String> {
        let mut out = vec![];
        if !self.talk.waits(APP) {
            return Ok(list(out));
        }
        self.talk.serve(APP, None)?;
        while let Some(f) = self.talk.read(APP) {
            out.push(self.wire.frame(&self.version, Who::Owner, &f));
        }
        Ok(list(out))
    }
}
