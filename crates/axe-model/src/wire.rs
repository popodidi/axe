//! What the server and a client write to each other, for what
//! [`crate::talk`] models: requests, answers and frames as JSON.
//!
//! The server's own suite compares every answer and frame of the real server
//! with these, and makes its requests from them. The clients' suite gives
//! them to the real clients. So neither side can change a field alone.
use crate::chat::*;
use crate::json::{list, map, Json};
use crate::talk::{Answer, Ask, Body, Frame, Of};

/// The buttons a message has, when it has any.
pub const BUTTONS: [(&str, &str); 2] = [("YES", "yes"), ("NO", "no")];

/// A request: its method, path (with its query) and body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub method: &'static str,
    pub path: String,
    pub body: Json,
}

/// Which server it is: what `GET /api/version` and `hello` say of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub protocol: i64,
    /// The oldest client it serves, and the oldest node.
    pub min: i64,
    pub min_node: i64,
    /// Its own words for itself: a release (`v1.2.3`) or not.
    pub artifact: String,
    pub commit: Option<String>,
    pub text: String,
    /// The app versions it works with: from, up to and without, best.
    pub apps: Option<[String; 3]>,
    pub blob: i64,
}

/// What a server that serves clients from protocol `min` on answers an older
/// one.
pub fn too_old(min: i64) -> (u16, Json) {
    let v = [("error", "refused".into()), ("min_protocol", min.into())];
    (426, map(v))
}

/// What this server can do. A client asks for no more than that.
pub const CAPABILITIES: [&str; 12] = [
    "chat_ws_user",
    "chat_ws_topics",
    "chat_threads",
    "chat_press",
    "chat_voice_webm",
    "rc",
    "client_version",
    "chat_kind_filter",
    "node_samples_topic",
    "chat_find",
    "inbox",
    "chat_ws_sync",
];

impl Version {
    /// The server of this checkout.
    pub fn now(artifact: &str, commit: Option<&str>, text: &str) -> Version {
        Version {
            protocol: 6,
            min: 0,
            min_node: 4,
            artifact: artifact.into(),
            commit: commit.map(Into::into),
            text: text.into(),
            apps: None,
            blob: 1 << 30,
        }
    }

    fn capabilities(&self) -> Json {
        let blob = format!("max_blob_bytes:{}", self.blob);
        list(CAPABILITIES.map(String::from).into_iter().chain([blob]))
    }

    pub fn json(&self) -> Json {
        let build = [
            ("artifact", self.artifact.as_str().into()),
            ("commit", self.commit.clone().into()),
            ("version", self.text.as_str().into()),
        ];
        let v = map([
            ("version", self.text.as_str().into()),
            ("commit", self.commit.clone().into()),
            ("protocol", self.protocol.into()),
            ("min_protocol", self.min.into()),
            ("min_node_protocol", self.min_node.into()),
            ("capabilities", self.capabilities()),
            ("max_blob_bytes", self.blob.into()),
            ("build", map(build)),
        ]);
        match &self.apps {
            None => v,
            Some([min, max, best]) => {
                let range = [
                    ("min", min.as_str().into()),
                    ("max", max.as_str().into()),
                    ("recommended", best.as_str().into()),
                ];
                v.with("desktop_compat", map(range.clone()))
                    .with("mobile_compat", map(range))
            }
        }
    }

    /// The first frame, without the owner's notifications.
    pub fn hello(&self, to: Who, last: Id) -> Json {
        map([
            ("type", "hello".into()),
            ("protocol", self.protocol.into()),
            ("min_protocol", self.min.into()),
            ("capabilities", self.capabilities()),
            ("server_version", self.text.as_str().into()),
            ("principal", to.principal().into()),
            ("last", last.into()),
        ])
    }
}

/// Seconds since 1970 as a date and a time.
fn date(at: i64) -> String {
    let (days, s) = (at.div_euclid(86_400), at.rem_euclid(86_400));
    // Years that begin in March, in eras of 400 years.
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, (mp + 2) % 12 + 1);
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, min, s) = (s / 3600, s / 60 % 60, s % 60);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}")
}

fn principals(all: &[Who]) -> Json {
    list(all.iter().map(Who::principal))
}

/// The way back of [`date`], with its `Z`.
fn seconds(date: &str) -> Option<i64> {
    let date = date.strip_suffix('Z')?;
    let n: Vec<i64> = date
        .split(['-', 'T', ':'])
        .map(|w| w.parse().ok())
        .collect::<Option<_>>()?;
    let [y, m, d, h, min, s] = n[..] else {
        return None;
    };
    // March is the first month of the year.
    let y = y - i64::from(m <= 2);
    let (era, yoe) = (y.div_euclid(400), y.rem_euclid(400));
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(days * 86_400 + h * 3600 + min * 60 + s)
}

/// The words of a query (`a=1&b=2`).
fn words(query: &str) -> Vec<(&str, String)> {
    let one = |w: &str| {
        let mut out = vec![];
        let mut rest = w.bytes();
        while let Some(c) = rest.next() {
            out.push(match c {
                b'%' => {
                    let hex: String = rest.by_ref().take(2).map(char::from).collect();
                    u8::from_str_radix(&hex, 16).unwrap_or(b'?')
                }
                b'+' => b' ',
                c => c,
            });
        }
        String::from_utf8(out).unwrap_or_default()
    };
    let pairs = query.split('&').filter_map(|p| p.split_once('='));
    pairs.map(|(k, v)| (k, one(v))).collect()
}

/// How it is written by a server whose time began `begin` seconds after
/// 1970.
#[derive(Debug, Clone, Copy)]
pub struct Wire {
    pub begin: i64,
}

impl Wire {
    pub fn second(&self, s: i64) -> Json {
        (date(self.begin + s) + "Z").into()
    }

    /// Whole seconds have no fraction.
    pub fn moment(&self, ms: Ms) -> Json {
        let day = date(self.begin + ms.div_euclid(1000));
        match ms.rem_euclid(1000) {
            0 => (day + "Z").into(),
            ms => format!("{day}.{ms:03}Z").into(),
        }
    }

    pub fn message(&self, m: &Message) -> Json {
        let mut flags = map([]);
        if m.buttons {
            let row = |(label, data): (&str, &str)| list([label, data]);
            flags.put("buttons", list(BUTTONS.map(row)));
        }
        if let Some((of, data)) = &m.press {
            let label = data.to_uppercase();
            let press = [
                ("message", (*of).into()),
                ("data", data.as_str().into()),
                ("label", label.into()),
            ];
            flags.put("press", map(press));
        }
        if let Some(run) = m.run {
            flags.put("run", run);
        }
        if let Some(key) = &m.key {
            flags.put("idempotency_key", key.as_str());
        }
        if !m.woke.is_empty() {
            flags.put("woke", principals(&m.woke));
        }
        if let Some((why, whom)) = &m.held {
            let why = match why {
                Held::Repetition => "repetition",
                Held::NoReach => "no_reach",
                Held::PairMinute => "pair_cooldown",
                Held::PairHour => "pair_budget",
            };
            flags.put("throttled", why);
            flags.put("suppressed", principals(whom));
        }
        if m.capped {
            flags.put("hop_capped", true);
        }
        if let Some(at) = m.edited {
            flags.put("edited_at", self.second(at));
        }
        if let Some(at) = m.deleted {
            flags.put("deleted", true);
            flags.put("deleted_at", self.second(at));
        }
        let kind = if m.press.is_some() { "button" } else { "text" };
        let v = map([
            ("id", m.id.into()),
            ("chat_id", m.chat.into()),
            ("sender", m.sender.principal().into()),
            ("kind", kind.into()),
            ("text", m.text.as_str().into()),
            ("refs", Json::List(vec![])),
            ("attachments", Json::List(vec![])),
            ("reply_to", m.reply.into()),
            ("edit_of", Json::Null),
            ("cause", m.cause.into()),
            ("hops", m.hops.into()),
            ("flags", flags),
            ("at", self.moment(m.at)),
            ("client", m.client.0.as_str().into()),
            ("client_version", m.client.1.as_str().into()),
        ]);
        match &m.thread {
            None => v,
            Some(t) => v.with("thread", self.replies(t)),
        }
    }

    pub fn replies(&self, t: &Replies) -> Json {
        map([
            ("chat_id", t.chat.into()),
            ("reply_count", t.count.into()),
            ("last_at", t.last.map(|at| self.moment(at)).into()),
            ("unread", t.unread.into()),
        ])
    }

    pub fn chat(&self, c: &Shown) -> Json {
        let member = |m: &Member| {
            map([
                ("principal", m.who.principal().into()),
                ("role", if m.manages { "owner" } else { "member" }.into()),
                ("joined_at", self.second(m.joined)),
                ("left_at", Json::Null),
                ("read_seq", m.read.into()),
            ])
        };
        let wake = if c.all { "all" } else { "mention" };
        let mut policy = map([("bot_wake", wake.into())]);
        if c.of.is_some() {
            // Its bot may give it a better title.
            policy.put("title_auto", true);
        }
        let status = match c.status {
            Status::Idle => "idle",
            Status::Queued => "queued",
            Status::Working => "working",
            Status::Archived => "archived",
        };
        let kind = if c.of.is_some() { "thread" } else { "direct" };
        let v = map([
            ("id", c.id.into()),
            ("title", c.title.as_str().into()),
            ("kind", kind.into()),
            ("created_by", c.by.principal().into()),
            ("policy", policy),
            ("archived_at", c.archived.map(|at| self.second(at)).into()),
            ("created_at", self.second(c.made)),
            ("updated_at", self.second(c.used)),
            ("members", list(c.members.iter().map(member))),
            ("last_message", c.last.into()),
            ("unread", c.unread.into()),
            ("status", status.into()),
            ("parent_chat_id", c.of.map(|(p, _)| p).into()),
            ("root_message_id", c.of.map(|(_, r)| r).into()),
        ]);
        match c.threads {
            None => v,
            Some((total, unread, working)) => {
                let t = [
                    ("total", total.into()),
                    ("unread", unread.into()),
                    ("working", working.into()),
                ];
                v.with("thread_summary", map(t))
            }
        }
    }

    /// What the server answers to a read of chats (its path with its query);
    /// `None`: no such read.
    pub fn read(&self, chats: &Chats, who: Who, path: &str) -> Option<(u16, Json)> {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let query = words(query);
        let word = |k: &str| query.iter().find(|(w, _)| *w == k).map(|(_, v)| v.as_str());
        let num = |k: &str| word(k).and_then(|v| v.parse::<Id>().ok());
        let parts: Vec<&str> = path
            .strip_prefix("/api/chats")?
            .split('/')
            .skip(1)
            .collect();
        let all = |c: &[Shown]| list(c.iter().map(|c| self.chat(c)));
        let which = Which {
            archived: matches!(word("archived"), Some("1" | "true")),
            threads: word("kind").map(|k| k == "thread"),
            parent: num("parent_chat_id"),
        };
        if parts.is_empty() {
            if query.iter().all(|(k, _)| *k == "archived") {
                let mut list = chats.list(who);
                list.retain(|c| which.archived || c.archived.is_none());
                return Some((200, map([("chats", all(&list))])));
            }
            let limit = num("limit").unwrap_or(50) as usize;
            let after = word("cursor").map(|c| self.place(c)).transpose().ok()?;
            let (page, next) = chats.page(who, which, after, limit);
            let next = next.map(|p| self.cursor(p));
            return Some((200, map([("chats", all(&page)), ("next", next.into())])));
        }
        let chat = parts[0].parse().ok()?;
        if !chats.sees(who, chat) {
            return Some((404, map([("error", "refused".into())])));
        }
        match parts[1..] {
            [] => Some((200, self.chat(&chats.show(who, chat)))),
            ["messages"] => {
                let limit = num("limit").unwrap_or(100) as usize;
                let mut log = chats.read_log(who, chat);
                log.retain(|m| num("before").is_none_or(|b| m.id < b));
                match num("after") {
                    Some(after) => {
                        log.retain(|m| m.id > after);
                        log.truncate(limit);
                    }
                    None => _ = log.drain(..log.len().saturating_sub(limit)),
                }
                let log = list(log.iter().map(|m| self.message(m)));
                Some((200, map([("messages", log)])))
            }
            _ => None,
        }
    }

    /// Where a page ended, for the next one.
    fn cursor(&self, (writes, used, id): Place) -> String {
        let ro = if writes { "" } else { "@ro" };
        format!("{id}@{}{ro}", self.second(used).str().unwrap())
    }

    fn place(&self, cursor: &str) -> Result<Place, ()> {
        let (id, at) = cursor.split_once('@').ok_or(())?;
        let (at, writes) = match at.strip_suffix("@ro") {
            Some(at) => (at, false),
            None => (at, true),
        };
        let used = seconds(at).ok_or(())? - self.begin;
        Ok((writes, used, id.parse().map_err(|_| ())?))
    }

    /// `None`: an answer no client of this kind asks for. What a refusal
    /// says is no part of the models.
    pub fn answer(&self, a: &Answer) -> Option<Json> {
        Some(match &a.body {
            Body::No | Body::Wait(..) => map([("error", "refused".into())]),
            Body::Chat(c) => self.chat(c),
            Body::Message(m) => self.message(m),
            Body::Started(m, t) => map([("message", self.message(m)), ("thread", self.chat(t))]),
            Body::Read(seq) => map([("read_seq", (*seq).into())]),
            Body::Given(_) | Body::Reach(_) => return None,
        })
    }

    /// `to`: whom it is written to, by a server of that `version`.
    pub fn frame(&self, version: &Version, to: Who, f: &Frame) -> Json {
        let kind = |k: &str| map([("type", k.into())]);
        let about = |k: &str, (chat, of): &Of| {
            let v = kind(k).with("chat_id", *chat);
            match *of {
                None => v,
                Some((p, r)) => v.with("parent_chat_id", p).with("root_message_id", r),
            }
        };
        match f {
            Frame::Hello(last) => version.hello(to, *last),
            Frame::Ready(last) => kind("ready").with("last", *last),
            Frame::Message(of, m) => about("message", of).with("message", self.message(m)),
            Frame::Updated(of, m) => about("message_updated", of).with("message", self.message(m)),
            Frame::Deleted(of, m) => about("message_deleted", of).with("message", self.message(m)),
            Frame::Changed(of, c) => about("chat_changed", of).with("chat", self.chat(c)),
            Frame::Removed(chat) => about("chat_removed", &(*chat, None)),
            Frame::Threaded { chat, root, thread } => about("thread_created", &(*chat, None))
                .with("root_message_id", *root)
                .with("thread", self.chat(thread)),
            Frame::Read(of, who, seq) => about("read_cursor_updated", of)
                .with("principal", who.principal())
                .with("seq", *seq),
            Frame::Context(of, bot) => about("context_state_changed", of)
                .with("bot", NAMES[*bot])
                .with("context", format!("axe_chat:{}", of.0)),
        }
    }
}

/// How a client asks for it, from the program `client`; `own`: the key that
/// goes with what it says. `None`: no request of a chat's.
pub fn request(ask: &Ask, own: Option<&String>, client: &Client) -> Option<Request> {
    let one = |c: &Id| format!("/api/chats/{c}");
    let of = |c: &Id, m: &Id| format!("/api/chats/{c}/messages/{m}");
    // As the apps write it.
    let said = |text: &str| map([("text", text.into()), ("attachments", list::<Json>([]))]);
    let (method, path, mut body) = match ask {
        Ask::Post {
            chat,
            text,
            reply,
            buttons,
        } => {
            let mut b = said(text);
            if let Some(r) = reply {
                b.put("reply_to", *r);
            }
            if *buttons {
                let row = |(label, data): (&str, &str)| list([label, data]);
                b.put("buttons", list(BUTTONS.map(row)));
            }
            ("POST", one(chat) + "/messages", b)
        }
        Ask::Press { chat, id, data } => {
            let b = map([("data", data.as_str().into())]);
            ("POST", of(chat, id) + "/press", b)
        }
        Ask::Start { chat, text } => ("POST", one(chat) + "/threads", said(text)),
        Ask::Open { chat, id } => ("POST", of(chat, id) + "/thread", map([])),
        Ask::Edit { chat, id, text } => {
            let b = map([("text", text.as_str().into())]);
            ("PATCH", of(chat, id), b)
        }
        Ask::Delete { chat, id } => ("PATCH", of(chat, id), map([("delete", true.into())])),
        Ask::Archive { chat, on } => ("PATCH", one(chat), map([("archived", (*on).into())])),
        Ask::Wake { chat, all } => {
            let wake = if *all { "all" } else { "mention" };
            ("PATCH", one(chat), map([("bot_wake", wake.into())]))
        }
        Ask::Add { chat, who } => {
            let b = map([("member", who.principal().into())]);
            ("POST", one(chat) + "/members", b)
        }
        Ask::Remove { chat, who } => {
            let path = format!("{}/members/{}", one(chat), who.principal());
            ("DELETE", path, map([]))
        }
        Ask::Read { chat, seq } => ("POST", one(chat) + "/read", map([("seq", (*seq).into())])),
        Ask::New(with) => (
            "POST",
            "/api/chats".into(),
            map([("with", principals(with))]),
        ),
        Ask::Pair(b) => {
            let b = map([("with", NAMES[*b].into())]);
            ("POST", "/api/chats/pair".into(), b)
        }
        Ask::Reach { .. } | Ask::Take { .. } | Ask::Unread { .. } => return None,
    };
    if ask.keyed() {
        body.put("client", client.0.as_str());
        if !client.1.is_empty() {
            body.put("client_version", client.1.as_str());
        }
    }
    if let Some(own) = own {
        body.put("idempotency_key", own.as_str());
    }
    Some(Request { method, path, body })
}

/// What a request asks for, the key that goes with it and the program it is
/// from: the way back of [`request`]. None with anything in it that is not
/// known here.
pub fn asked(method: &str, path: &str, body: &Json) -> Option<(Ask, Option<String>, Client)> {
    let parts: Vec<&str> = path
        .strip_prefix("/api/chats")?
        .split('/')
        .skip(1)
        .collect();
    let id = |s: &str| s.parse::<Id>().ok();
    let text = || body["text"].str().map(String::from);
    let bot = |v: &Json| {
        let name = v.str()?;
        let name = name.strip_prefix("bot:").unwrap_or(name);
        NAMES.iter().position(|n| *n == name)
    };
    let who = |v: &Json| match v.str()? {
        "owner" => Some(Who::Owner),
        _ => bot(v).map(Who::Bot),
    };
    let ask = match (method, &parts[..]) {
        ("POST", []) => {
            let with = body["with"].list().iter().map(who);
            Ask::New(with.collect::<Option<_>>()?)
        }
        ("POST", ["pair"]) => Ask::Pair(bot(&body["with"])?),
        ("PATCH", [c]) if !body["archived"].is_null() => Ask::Archive {
            chat: id(c)?,
            on: body["archived"] == Json::Bool(true),
        },
        ("PATCH", [c]) => Ask::Wake {
            chat: id(c)?,
            all: body["bot_wake"].str()? == "all",
        },
        ("POST", [c, "messages"]) => Ask::Post {
            chat: id(c)?,
            text: text()?,
            reply: body["reply_to"].num(),
            buttons: !body["buttons"].is_null(),
        },
        ("POST", [c, "threads"]) => Ask::Start {
            chat: id(c)?,
            text: text()?,
        },
        ("POST", [c, "read"]) => Ask::Read {
            chat: id(c)?,
            seq: body["seq"].num()?,
        },
        ("POST", [c, "members"]) => Ask::Add {
            chat: id(c)?,
            who: who(&body["member"])?,
        },
        ("DELETE", [c, "members", m]) => Ask::Remove {
            chat: id(c)?,
            who: who(&(*m).into())?,
        },
        ("PATCH", [c, "messages", m]) => match body["delete"] == Json::Bool(true) {
            true => Ask::Delete {
                chat: id(c)?,
                id: id(m)?,
            },
            false => Ask::Edit {
                chat: id(c)?,
                id: id(m)?,
                text: text()?,
            },
        },
        ("POST", [c, "messages", m, "press"]) => Ask::Press {
            chat: id(c)?,
            id: id(m)?,
            data: body["data"].str()?.into(),
        },
        ("POST", [c, "messages", m, "thread"]) => Ask::Open {
            chat: id(c)?,
            id: id(m)?,
        },
        _ => return None,
    };
    let mut known: Vec<&str> = match &ask {
        Ask::Post { .. } => vec!["text", "attachments", "reply_to", "buttons"],
        Ask::Start { .. } => vec!["text", "attachments"],
        Ask::Edit { .. } => vec!["text"],
        Ask::Delete { .. } => vec!["delete"],
        Ask::Press { .. } => vec!["data"],
        Ask::Archive { .. } => vec!["archived"],
        Ask::Wake { .. } => vec!["bot_wake"],
        Ask::Read { .. } => vec!["seq"],
        Ask::Add { .. } => vec!["member"],
        Ask::New(_) | Ask::Pair(_) => vec!["with"],
        _ => vec![],
    };
    if ask.keyed() {
        known.extend(["client", "client_version", "idempotency_key"]);
    }
    let strange = |k: &String| !known.contains(&k.as_str());
    let any = matches!(body, Json::Map(m) if m.keys().any(strange));
    if any || !body["attachments"].list().is_empty() {
        return None;
    }
    let word = |k: &str| body[k].str().unwrap_or_default().to_string();
    let own = body["idempotency_key"].str().map(String::from);
    Some((ask, own, (word("client"), word("client_version"))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_moment_is_written_as_the_calendar_has_it() {
        let w = Wire {
            begin: 951_782_399, // 2000-02-28T23:59:59
        };
        assert_eq!(w.second(0).str(), Some("2000-02-28T23:59:59Z"));
        assert_eq!(w.moment(1).str(), Some("2000-02-28T23:59:59.001Z"));
        assert_eq!(w.moment(1000).str(), Some("2000-02-29T00:00:00Z"));
        assert_eq!(w.second(86_401).str(), Some("2000-03-01T00:00:00Z"));
        assert_eq!(w.second(307 * 86_400).str(), Some("2000-12-31T23:59:59Z"));
        for at in [0, 1, 86_401, 307 * 86_400, 9_999_999_999] {
            assert_eq!(seconds(&date(at)), None);
            assert_eq!(seconds(&(date(at) + "Z")), Some(at));
        }
    }

    #[test]
    fn a_query_reads_as_it_was_meant() {
        let q = words("cursor=7%402000-02-29T00%3A00%3A00Z&q=a+b%25");
        assert_eq!(q[0].1, "7@2000-02-29T00:00:00Z");
        assert_eq!(q[1], ("q", "a b%".into()));
    }

    #[test]
    fn every_request_reads_back_as_what_was_asked() {
        let (chat, id, text) = (2, 7, String::from("a \"b\""));
        let (reply, client) = (Some(3), ("app".to_string(), "1.2.3".to_string()));
        let asks = [
            Ask::Post {
                chat,
                text: text.clone(),
                reply,
                buttons: true,
            },
            Ask::Press {
                chat,
                id,
                data: "yes".into(),
            },
            Ask::Start {
                chat,
                text: text.clone(),
            },
            Ask::Open { chat, id },
            Ask::Edit { chat, id, text },
            Ask::Delete { chat, id },
            Ask::Archive { chat, on: false },
            Ask::Wake { chat, all: false },
            Ask::Add {
                chat,
                who: Who::Bot(1),
            },
            Ask::Remove {
                chat,
                who: Who::Bot(0),
            },
            Ask::Read { chat, seq: 9 },
            Ask::New(vec![Who::Owner, Who::Bot(1)]),
            Ask::Pair(1),
        ];
        for ask in asks {
            let own = ask.keyed().then(|| "k1".to_string());
            let r = request(&ask, own.as_ref(), &client).unwrap();
            let (back, key, from) = asked(r.method, &r.path, &r.body).unwrap();
            assert_eq!((&back, &key), (&ask, &own));
            assert!(!ask.keyed() || from == client);
        }
    }
}
