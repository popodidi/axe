//! Sealed forms on the server: a relay that holds open forms.
//!
//! The server never sees a value. It holds each form's signed spec (purpose,
//! field names and types, target, expiry: not secret) and, between a
//! channel's reply and the node's delivery, the sealed reply
//! (ciphertext). The server records metadata only in cards, task events
//! and delivery wakes. [`Forms::open`] restores open forms without their
//! replies and any delivery notices still awaiting a database commit.
//! Crypto and targets: `sealed.rs`.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::sealed::{self, Sealed, Signed, Spec};

pub const OPEN: &str = "open";
/// A reply arrived; the node has not taken it yet.
pub const SUBMITTED: &str = "submitted";
pub const DELIVERED: &str = "delivered";
pub const EXPIRED: &str = "expired";
/// How long a finished form stays visible to `axe form show`.
const KEEP_FINISHED: i64 = 3600;
/// How long after a form finishes the server closes its prompt itself, so a
/// channel that took the reply can close it first (with its outcome reply).
const CLOSE_AFTER: i64 = 2;

/// The axe chat message that carries a form's card (`flags.form`), so the
/// server can update its state on delivery and expiry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ChatPost {
    pub chat: i64,
    pub message: i64,
}

/// Where a form's Telegram prompt went, so the reply can be answered there.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Prompt {
    pub bot: String,
    pub chat: i64,
}

#[derive(Debug, Clone)]
pub struct Form {
    pub signed: Signed,
    pub spec: Spec,
    pub expires: i64,
    pub created: i64,
    pub state: &'static str,
    /// The sealed reply, held only while `submitted`.
    sealed: Option<String>,
    /// Only one of submit and the retry loop may relay this reply at a time.
    delivering: bool,
    /// Where the node wrote the values (never the values).
    pub delivered: Option<Value>,
    /// The last rejected reply's reason (the form stays open).
    pub error: Option<String>,
    /// Bot to notify, resolved at ask time and cleared when the wake commits.
    pub asker: Option<String>,
    pub prompt: Option<Prompt>,
    /// The chat message carrying the form's card, if it went to an axe chat.
    pub chat: Option<ChatPost>,
    /// The state last written to that message's `flags.form`.
    chat_state: Option<&'static str>,
    pub finished: Option<i64>,
    /// The prompt's keyboard was dealt with once the form finished.
    closed: bool,
    /// The order forms were added in (`created` has one-second ties).
    seq: u64,
}

impl Form {
    /// The card or matching Telegram prompt determines the context, never
    /// the channel the reply happened to come back on.
    pub fn wake_context(&self) -> Option<String> {
        if let Some(at) = self.chat {
            return Some(crate::messaging::context_key(at.chat));
        }
        self.prompt
            .as_ref()
            .filter(|p| Some(&p.bot) == self.asker.as_ref())
            .map(|p| crate::bot_context::telegram_key(p.chat))
    }

    /// Only signed field names that the node actually wrote. A reply key
    /// has one required field and no file list. Never copy the node's note,
    /// paths, environment, or any reply data into the bot log.
    fn arrived(&self) -> Vec<String> {
        let files = self.delivered.as_ref().and_then(|d| d["files"].as_array());
        self.spec
            .fields
            .iter()
            .filter(|f| {
                self.spec.target == sealed::Target::Reply
                    || files.is_some_and(|files| files.iter().any(|n| n == &f.name))
            })
            .map(|f| f.name.clone())
            .collect()
    }

    pub fn wake_note(&self) -> String {
        format!(
            "Sealed form {} delivered to {}. Purpose {:?}, fields {:?}.",
            self.spec.form,
            self.spec.target.describe(),
            self.spec.purpose,
            self.arrived()
        )
    }

    fn wake_pending(&self) -> bool {
        self.state == DELIVERED && self.asker.is_some()
    }

    pub fn view(&self, page: &str) -> Value {
        let fields: Vec<Value> = self
            .spec
            .fields
            .iter()
            .map(|f| {
                let mut v = json!({"name": f.name, "type": f.kind.as_str()});
                if f.required {
                    v["required"] = json!(true);
                }
                if let Some(e) = &f.env {
                    v["env"] = json!(e);
                }
                if let Some(c) = &f.check {
                    v["check"] = json!(c);
                }
                v
            })
            .collect();
        json!({
            "form": self.spec.form,
            "state": self.state,
            "purpose": self.spec.purpose,
            "from": self.spec.from,
            "target": self.spec.target,
            "fields": fields,
            "expires": self.spec.expires,
            "fingerprint": sealed::fingerprint_b64(&self.spec.pubkey).unwrap_or_default(),
            "link": sealed::link(page, &self.signed),
            "delivered": self.delivered,
            "error": self.error,
            "chat": self.chat,
        })
    }

    /// The card an axe chat message carries for this form (`flags.form`):
    /// what a client shows before (or without) opening the signed link.
    pub fn card(&self, page: &str) -> Value {
        json!({
            "id": self.spec.form,
            "link": sealed::link(page, &self.signed),
            "purpose": self.spec.purpose,
            "expires": self.spec.expires,
            "state": self.state,
        })
    }
}

/// A form id (including a pasted notice) or an explicit wake reference
/// cannot stand for an owner decision. Message ids live in separate tables:
/// preserve a real owner message or press with the same number, unless
/// the reference explicitly names the wake.
pub fn is_delivery_ref(
    conn: &crate::Connection,
    bot: Option<&str>,
    reference: &str,
) -> Result<bool> {
    let lower = reference.trim().to_ascii_lowercase();
    let r = lower.as_str();
    for id in r
        .split(|c: char| !c.is_ascii_hexdigit())
        .filter(|s| sealed::is_form_id(s))
    {
        if conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_wakes WHERE actor='forms' AND key=?1
               AND bot_id IN (SELECT id FROM bots WHERE ?2 IS NULL OR name=?2))",
            rusqlite::params![format!("wake:form-{id}"), bot],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(true);
        }
    }
    let (kind, number) = r.rsplit_once(['#', ':', ' ']).unwrap_or(("", r));
    let kind = kind.trim();
    if !matches!(
        kind,
        "" | "wake" | "msg" | "owner msg" | "chat msg" | "message" | "button" | "press"
    ) {
        return Ok(false);
    }
    let Ok(id) = number.parse::<i64>() else {
        return Ok(false);
    };
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_wakes w
           WHERE w.id=?1 AND w.actor='forms' AND w.key LIKE 'wake:form-%'
             AND w.bot_id IN (SELECT id FROM bots WHERE ?2 IS NULL OR name=?2)
             AND (?3 OR NOT EXISTS(SELECT 1 FROM bot_wakes m
                 WHERE m.bot_id=w.bot_id AND m.actor NOT LIKE 'bot:%'
                   AND (m.message_ref=?1 OR m.chat_message_ref=?1))))",
        rusqlite::params![id, bot, kind == "wake"],
        |row| row.get(0),
    )?)
}

/// The node's side of a delivery, as the relay reports it.
pub enum Delivery {
    /// `{"delivered": ...}` from the node.
    Done(Value),
    /// The node refused the reply (`{"error": ...}`).
    Refused(String),
    /// No node answered; the reply is kept for a retry.
    Unavailable(String),
}

#[derive(Default)]
pub struct Forms {
    forms: Mutex<HashMap<String, Form>>,
    cv: Condvar,
    next: AtomicU64,
    /// Where open forms are kept across restarts (`None`: memory only).
    path: Option<PathBuf>,
}

impl Forms {
    /// Unexpired open forms reopen without held replies. Delivered forms
    /// awaiting a wake remain delivered, even after their link expires.
    /// An unreadable file is reported and ignored.
    pub fn open(path: PathBuf, now: i64) -> Forms {
        let mut forms = Forms {
            path: Some(path.clone()),
            ..Forms::default()
        };
        match load(&path) {
            Ok(saved) => {
                let map = forms.forms.get_mut().unwrap_or_else(|e| e.into_inner());
                for s in saved {
                    let Ok(spec) = s.signed.decode() else {
                        continue;
                    };
                    let Ok(expires) = spec.expires_at() else {
                        continue;
                    };
                    let pending = s.wake_fields.is_some();
                    if (!pending && now > expires) || !sealed::is_form_id(&spec.form) {
                        continue;
                    }
                    let seq = forms.next.fetch_add(1, Ordering::Relaxed);
                    map.insert(
                        spec.form.clone(),
                        Form {
                            signed: s.signed,
                            spec,
                            expires,
                            created: s.created,
                            state: if pending { DELIVERED } else { OPEN },
                            sealed: None,
                            delivered: s.wake_fields.map(|names| json!({"files":names})),
                            error: None,
                            delivering: false,
                            asker: s.asker,
                            prompt: s.prompt,
                            chat: s.chat,
                            chat_state: None,
                            finished: pending.then_some(now),
                            closed: false,
                            seq,
                        },
                    );
                }
                if !map.is_empty() {
                    crate::info!(
                        "axe server: {} form(s) restored from {}",
                        map.len(),
                        path.display()
                    );
                }
            }
            Err(e) => crate::warn!("axe server: forms: {e:#}"),
        }
        forms
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Form>> {
        self.forms.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Writes the open forms to the file (called with the lock held, so
    /// writes land in order). Errors are reported, never fatal: the forms
    /// stay usable in memory.
    fn save(&self, forms: &HashMap<String, Form>) {
        let Some(path) = &self.path else {
            return;
        };
        if let Err(e) = save(path, forms) {
            crate::warn!("axe server: forms: save {}: {e:#}", path.display());
        }
    }

    /// Records a form the node signed for `req`. The spec must match
    /// the request: a node cannot change the target or the fields.
    pub fn add(&self, req: &sealed::Request, signed: Signed, now: i64) -> Result<Form> {
        self.add_for(req, signed, None, now)
    }

    /// As [`Self::add`], remembering which bot asked even for a link-only form.
    pub fn add_for(
        &self,
        req: &sealed::Request,
        signed: Signed,
        asker: Option<String>,
        now: i64,
    ) -> Result<Form> {
        let spec = signed.decode()?;
        if spec.target != req.target || spec.fields != req.fields || spec.v != sealed::VERSION {
            bail!("the node signed a different form");
        }
        if !sealed::is_form_id(&spec.form) {
            bail!("the node returned an invalid form id");
        }
        let expires = spec.expires_at()?;
        let form = Form {
            signed,
            spec,
            expires,
            created: now,
            state: OPEN,
            sealed: None,
            delivered: None,
            error: None,
            delivering: false,
            asker,
            prompt: None,
            chat: None,
            chat_state: None,
            finished: None,
            closed: false,
            seq: self.next.fetch_add(1, Ordering::Relaxed),
        };
        let mut forms = self.lock();
        forms.insert(form.spec.form.clone(), form.clone());
        self.save(&forms);
        Ok(form)
    }

    pub fn get(&self, form: &str, now: i64) -> Option<Form> {
        self.sweep(now);
        self.lock().get(form).cloned()
    }

    pub fn list(&self, now: i64) -> Vec<Form> {
        self.sweep(now);
        let mut v: Vec<Form> = self.lock().values().cloned().collect();
        v.sort_by_key(|f| (f.created, f.spec.form.clone()));
        v
    }

    /// Expires open forms past their time (dropping any held reply) and
    /// forgets finished ones after [`KEEP_FINISHED`].
    pub fn sweep(&self, now: i64) {
        let mut forms = self.lock();
        let mut changed = false;
        for f in forms.values_mut() {
            if matches!(f.state, OPEN | SUBMITTED) && now > f.expires {
                f.state = EXPIRED;
                f.sealed = None;
                f.finished = Some(now);
                changed = true;
            }
        }
        forms.retain(|_, f| f.wake_pending() || f.finished.is_none_or(|t| now - t < KEEP_FINISHED));
        if changed {
            self.save(&forms);
            self.cv.notify_all();
        }
    }

    /// Takes a channel's sealed reply for its form; the form must be open.
    /// Returns the form to deliver.
    pub fn submit(&self, text: &str, now: i64) -> Result<Form> {
        let sealed = Sealed::parse(text)?;
        self.sweep(now);
        let mut forms = self.lock();
        let Some(f) = forms.get_mut(&sealed.form) else {
            bail!("unknown or expired form");
        };
        match f.state {
            OPEN => {}
            SUBMITTED => bail!("a reply to this form is already being delivered"),
            DELIVERED => bail!("this form was already used"),
            _ => bail!("this form expired"),
        }
        f.state = SUBMITTED;
        f.sealed = Some(sealed.text());
        f.error = None;
        Ok(f.clone())
    }

    /// Claim the relay job until [`Self::finish`] records its outcome.
    pub fn job(&self, form: &str) -> Option<Value> {
        let mut forms = self.lock();
        let f = forms.get_mut(form)?;
        let sealed = f
            .sealed
            .as_ref()
            .filter(|_| f.state == SUBMITTED && !f.delivering)?;
        f.delivering = true;
        Some(json!({"kind": "form_deliver", "signed": f.signed, "sealed": sealed}))
    }

    /// Records the node's answer. The sealed reply is dropped unless
    /// no node answered.
    pub fn finish(&self, form: &str, d: &Delivery, now: i64) -> Option<Form> {
        let mut forms = self.lock();
        let f = forms.get_mut(form)?;
        if f.state != SUBMITTED {
            return None;
        }
        f.delivering = false;
        match d {
            Delivery::Done(v) => {
                f.state = DELIVERED;
                f.sealed = None;
                f.delivered = Some(v.clone());
                f.finished = Some(now);
            }
            Delivery::Refused(e) => {
                f.sealed = None;
                f.error = Some(e.clone());
                // Used or expired on the node: final. Otherwise the
                // reply was bad and the form stays open for another one.
                if e.contains("already used") || e.contains("expired") {
                    f.state = EXPIRED;
                    f.finished = Some(now);
                } else {
                    f.state = OPEN;
                }
            }
            Delivery::Unavailable(e) => f.error = Some(e.clone()),
        }
        let f = f.clone();
        if f.finished.is_some() {
            self.save(&forms);
        }
        self.cv.notify_all();
        Some(f)
    }

    /// Retry a failed wake or a restart between delivery and enqueue.
    pub fn pending_wakes(&self) -> Vec<Form> {
        self.lock()
            .values()
            .filter(|f| f.wake_pending())
            .cloned()
            .collect()
    }

    /// The keyed wake is durable in the database. Forget the pending notice
    /// only now: replay after a crash before this save reuses the same key.
    pub fn wake_recorded(&self, id: &str) {
        let mut forms = self.lock();
        if let Some(f) = forms.get_mut(id).filter(|f| f.wake_pending()) {
            f.asker = None;
            self.save(&forms);
        }
    }

    /// Submitted forms still waiting for a node.
    pub fn undelivered(&self) -> Vec<String> {
        self.lock()
            .values()
            .filter(|f| f.state == SUBMITTED)
            .map(|f| f.spec.form.clone())
            .collect()
    }

    /// Records where a form's prompt goes and returns the open forms
    /// prompted there, this one included, in the order they were added: the prompt's
    /// keyboard holds one button for each, since a chat shows only its
    /// latest reply keyboard.
    pub fn prompt_at(&self, form: &str, at: &Prompt) -> Vec<Form> {
        let mut forms = self.lock();
        if let Some(f) = forms.get_mut(form) {
            f.prompt = Some(at.clone());
            self.save(&forms);
        }
        open_prompts_in(&forms, at)
    }

    /// Closes the open forms other than `keep` that ask for the same
    /// runtime login (runtime and provider) as `keep`: a new login attempt
    /// replaces the form an earlier one left open, so the owner never holds
    /// two. A replaced form prompted by `bot` is closed without a message
    /// (the new prompt's keyboard, sent there next, drops its button);
    /// elsewhere the server closes its prompt as for any finished form.
    /// Returns the replaced forms' ids.
    pub fn supersede(&self, keep: &str, bot: &str, now: i64) -> Vec<String> {
        let mut forms = self.lock();
        let Some(spec) = forms.get(keep).map(|f| f.spec.clone()) else {
            return vec![];
        };
        let sealed::Target::Runtime {
            runtime, provider, ..
        } = spec.target
        else {
            return vec![];
        };
        let mut out = vec![];
        for f in forms.values_mut() {
            let same = matches!(&f.spec.target, sealed::Target::Runtime {
                runtime: r, provider: p, ..
            } if *r == runtime && *p == provider)
                && f.spec.dispatcher == spec.dispatcher;
            if f.spec.form == keep || f.state != OPEN || !same {
                continue;
            }
            f.state = EXPIRED;
            f.error = Some("replaced by a newer login form".into());
            f.finished = Some(now);
            f.closed = f.prompt.as_ref().is_none_or(|p| p.bot == bot);
            out.push(f.spec.form.clone());
        }
        if !out.is_empty() {
            self.save(&forms);
            self.cv.notify_all();
        }
        out
    }

    /// Closes every open or submitted form node `node` (its id) signed:
    /// it was removed (`axe node rm`), so no reply can reach it. Returns
    /// their ids.
    pub fn invalidate_node(&self, node: &str, now: i64) -> Vec<String> {
        let mut forms = self.lock();
        let mut out = vec![];
        for f in forms.values_mut() {
            if f.spec.dispatcher != node || !matches!(f.state, OPEN | SUBMITTED) {
                continue;
            }
            f.state = EXPIRED;
            f.sealed = None;
            f.error = Some(format!("node {node} was removed"));
            f.finished = Some(now);
            out.push(f.spec.form.clone());
        }
        if !out.is_empty() {
            self.save(&forms);
            self.cv.notify_all();
        }
        out
    }

    /// Records the chat message that carries the form's card, posted with
    /// the form's state then.
    pub fn post_at(&self, form: &str, at: ChatPost) {
        let mut forms = self.lock();
        if let Some(f) = forms.get_mut(form) {
            f.chat = Some(at);
            f.chat_state = Some(f.state);
            self.save(&forms);
        }
    }

    /// Forms whose chat card shows another state than theirs now (delivered,
    /// expired, a reply held or refused), each with its message and the new
    /// state. Marks them updated: the caller writes each card once.
    pub fn take_chat_updates(&self) -> Vec<(ChatPost, &'static str)> {
        let mut forms = self.lock();
        let mut out = vec![];
        for f in forms.values_mut() {
            let Some(at) = f.chat else { continue };
            if f.chat_state != Some(f.state) {
                f.chat_state = Some(f.state);
                out.push((at, f.state));
            }
        }
        out
    }

    /// Forgets a prompt that could not be sent.
    pub fn clear_prompt(&self, form: &str) {
        let mut forms = self.lock();
        if let Some(f) = forms.get_mut(form) {
            f.prompt = None;
            self.save(&forms);
        }
    }

    /// Claims closing a finished form's prompt for a reply that came back in
    /// `at` (its prompt's bot and chat). `Some(open)` when the caller closes
    /// it: `open` are the forms still open in that chat, whose buttons the
    /// new keyboard keeps (none: remove it). `None` when the form is not
    /// finished, was prompted elsewhere or is already closed.
    pub fn claim_close(&self, form: &str, at: &Prompt) -> Option<Vec<Form>> {
        let mut forms = self.lock();
        let f = forms.get_mut(form)?;
        if f.finished.is_none() || f.closed || f.prompt.as_ref() != Some(at) {
            return None;
        }
        f.closed = true;
        Some(open_prompts_in(&forms, at))
    }

    /// Finished forms whose prompt nobody closed yet (expired, rejected for
    /// good, or delivered through the browser or `axe form submit`), each
    /// with the forms still open in its prompt's chat (as `claim_close`).
    /// Marks them closed. Forms asked without a Telegram prompt (`--channel chat`)
    /// are never returned.
    pub fn take_closing(&self, now: i64) -> Vec<(Form, Vec<Form>)> {
        let mut forms = self.lock();
        let mut out = vec![];
        for f in forms.values_mut() {
            let due = f.finished.is_some_and(|t| now - t >= CLOSE_AFTER);
            if due && !f.closed && f.prompt.is_some() {
                f.closed = true;
                out.push(f.clone());
            }
        }
        out.into_iter()
            .map(|f| {
                let open = open_prompts_in(&forms, f.prompt.as_ref().unwrap());
                (f, open)
            })
            .collect()
    }

    /// Waits up to `timeout` for the form to leave `open`/`submitted`.
    pub fn wait(&self, form: &str, timeout: Duration, now: impl Fn() -> i64) -> Option<Form> {
        let deadline = Instant::now() + timeout;
        let mut forms = self.lock();
        loop {
            let f = forms.get(form)?;
            if !matches!(f.state, OPEN | SUBMITTED) {
                return Some(f.clone());
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Some(f.clone());
            }
            if now() > f.expires {
                drop(forms);
                self.sweep(now());
                forms = self.lock();
                continue;
            }
            let step = left.min(Duration::from_secs(1));
            forms = self
                .cv
                .wait_timeout(forms, step)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

/// An open form or an outstanding delivery notice. Never a reply.
#[derive(serde::Serialize, serde::Deserialize)]
struct Saved {
    signed: Signed,
    created: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asker: Option<String>,
    /// Present only after delivery and until the wake is recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wake_fields: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt: Option<Prompt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chat: Option<ChatPost>,
}

/// The saved forms, oldest first; none when there is no file yet.
fn load(path: &Path) -> Result<Vec<Saved>> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(anyhow::Error::new(e).context(format!("read {}", path.display()))),
    };
    serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))
}

/// Atomically replace the file with open forms and outstanding notices.
fn save(path: &Path, forms: &HashMap<String, Form>) -> Result<()> {
    let mut open: Vec<&Form> = forms
        .values()
        .filter(|f| matches!(f.state, OPEN | SUBMITTED) || f.wake_pending())
        .collect();
    open.sort_by_key(|f| f.seq);
    let saved: Vec<Saved> = open
        .into_iter()
        .map(|f| Saved {
            signed: f.signed.clone(),
            created: f.created,
            asker: f.asker.clone(),
            wake_fields: f.wake_pending().then(|| f.arrived()),
            prompt: f.prompt.clone(),
            chat: f.chat,
        })
        .collect();
    sealed::write_private(path, &serde_json::to_vec(&saved)?)
}

/// The open forms prompted in `at`'s chat, in the order they were added: a
/// keyboard sent there must keep their buttons.
fn open_prompts_in(forms: &HashMap<String, Form>, at: &Prompt) -> Vec<Form> {
    let mut v: Vec<Form> = forms
        .values()
        .filter(|f| matches!(f.state, OPEN | SUBMITTED) && f.prompt.as_ref() == Some(at))
        .cloned()
        .collect();
    v.sort_by_key(|f| f.seq);
    v
}

/// The prompt keyboard's buttons for `open` forms: each form's purpose and
/// its page link.
pub fn buttons(open: &[Form], page: &str) -> Vec<(String, String)> {
    open.iter()
        .map(|f| (f.spec.purpose.clone(), sealed::link(page, &f.signed)))
        .collect()
}

/// The owner-facing Telegram prompt for a form, as Telegram HTML (no values;
/// names only): the purpose, the target once (a task linked to its page on
/// `web`, the server's public URL), when it closes relative to `now`, a line
/// per field, and the key fingerprint and browser fallback `link` folded in
/// an expandable quote.
pub fn prompt_html(f: &Form, web: Option<&str>, link: &str, now: i64) -> String {
    use crate::board::escape;
    let attr = |s: &str| escape(s).replace('"', "&quot;");
    let target = match &f.spec.target {
        sealed::Target::Task { task } => match web {
            Some(w) => format!(
                "<a href=\"{}/tasks/{task}\">task {task}</a>",
                attr(w.trim_end_matches('/'))
            ),
            None => format!("task {task}"),
        },
        sealed::Target::Bot { bot } => escape(bot),
        t => escape(&t.describe()),
    };
    // Who asked, only when it is not the target itself.
    let from = &f.spec.from;
    let asked = if from.is_empty() || *from == f.spec.target.describe() {
        String::new()
    } else {
        format!(" · asked by {}", escape(from))
    };
    let closes = if f.expires > now {
        format!("closes in {}", crate::board::age(f.expires - now))
    } else {
        "closed".to_string()
    };
    let fields: Vec<String> = f
        .spec
        .fields
        .iter()
        .map(|x| {
            let req = if x.required { " · required" } else { "" };
            format!(
                "• <b>{}</b> · {}{req}",
                escape(x.label_or_name()),
                x.kind.as_str()
            )
        })
        .collect();
    format!(
        "<b>{}</b>\nFor {target}{asked} · {closes}\n\n{}\n\n<blockquote expandable>\
         Encrypted on your phone to the node key <code>{}</code>; Telegram and the axe \
         server see only ciphertext. Not in Telegram? <a href=\"{}\">Open the form in a \
         browser</a> and paste the sealed reply here.</blockquote>",
        escape(f.spec.purpose.trim()),
        fields.join("\n"),
        escape(&sealed::fingerprint_b64(&f.spec.pubkey).unwrap_or_default()),
        attr(link),
    )
}

/// Capitalized first letter: `escalated` -> `Escalated`.
pub fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().chain(c).collect())
        .unwrap_or_default()
}

/// The owner-facing outcome of a reply.
pub fn outcome_text(f: &Form) -> String {
    match f.state {
        DELIVERED => {
            let files = f.delivered.as_ref().map(|d| {
                d["files"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default()
            });
            let head = match files.filter(|s| !s.is_empty()) {
                Some(files) => format!(
                    "Sealed form delivered to {}: {files}.",
                    f.spec.target.describe()
                ),
                None => format!("Sealed form delivered: {}.", f.spec.target.describe()),
            };
            // What happens next, from the node (a runtime login's check).
            match f.delivered.as_ref().and_then(|d| d["note"].as_str()) {
                Some(note) if !note.is_empty() => format!("{head} {}.", capitalize(note)),
                _ => head,
            }
        }
        SUBMITTED => "Sealed form received and held until the node reconnects. \
             If no \"Sealed form delivered\" confirmation arrives within a few minutes, \
             send it again."
            .into(),
        OPEN => format!(
            "Sealed form reply refused: {}. The form is still open.",
            f.error.as_deref().unwrap_or("unknown error")
        ),
        _ => format!(
            "Sealed form not delivered: {}.",
            f.error.as_deref().unwrap_or("it expired")
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sealed::{Field, Request, Target};

    fn req() -> Request {
        Request {
            purpose: "Token".into(),
            target: Target::Task { task: 3 },
            fields: vec![Field::parse("token:secret:required").unwrap()],
            ttl: Some(120),
            from: "task 3".into(),
        }
    }

    #[test]
    fn signed_spec_must_match_the_request() {
        let forms = Forms::default();
        let key = crate::sealed::Key::random();
        let (_, s) = key.sign("d", &req(), 0).unwrap();
        let mut other = req();
        other.target = Target::Task { task: 4 };
        assert!(forms.add(&other, s.clone(), 0).is_err());
        assert!(forms.add(&req(), s, 0).is_ok());
    }

    #[test]
    fn lifecycle_holds_ciphertext_only_until_delivery() {
        let forms = Forms::default();
        let key = crate::sealed::Key::random();
        let (spec, s) = key.sign("d", &req(), 0).unwrap();
        let f = forms.add(&req(), s, 0).unwrap();
        let sealed = crate::sealed::seal(&spec, &json!({"token": "v"})).unwrap();
        assert!(forms.submit("garbage", 1).is_err());
        forms.submit(&sealed.text(), 1).unwrap();
        assert!(
            forms.submit(&sealed.text(), 1).is_err(),
            "one reply at a time"
        );
        assert!(forms.job(&f.spec.form).is_some());
        assert!(forms.job(&f.spec.form).is_none(), "already being relayed");
        // No node: kept for a retry.
        let held = forms
            .finish(&f.spec.form, &Delivery::Unavailable("offline".into()), 2)
            .unwrap();
        assert!(forms.job(&f.spec.form).is_some());
        // Held in memory only: the notice promises no delivery.
        let text = outcome_text(&held);
        assert!(text.contains("held until the node reconnects"), "{text}");
        assert!(text.contains("\"Sealed form delivered\""), "{text}");
        // A bad reply reopens the form and drops the ciphertext.
        forms.finish(
            &f.spec.form,
            &Delivery::Refused("does not decrypt".into()),
            2,
        );
        assert_eq!(forms.get(&f.spec.form, 2).unwrap().state, OPEN);
        assert!(forms.job(&f.spec.form).is_none());
        forms.submit(&sealed.text(), 3).unwrap();
        let done = forms
            .finish(
                &f.spec.form,
                &Delivery::Done(json!({"files": ["token"]})),
                3,
            )
            .unwrap();
        assert_eq!(done.state, DELIVERED);
        assert!(forms
            .finish(&f.spec.form, &Delivery::Done(json!({})), 4)
            .is_none());
        assert!(done.sealed.is_none());
        assert!(forms
            .submit(&sealed.text(), 4)
            .unwrap_err()
            .to_string()
            .contains("already used"));
        assert_eq!(
            outcome_text(&done),
            "Sealed form delivered to task 3: token."
        );
        // Finished forms are forgotten after a while.
        forms.sweep(3 + KEEP_FINISHED);
        assert!(forms.get(&f.spec.form, 3 + KEEP_FINISHED).is_none());
    }

    #[test]
    fn an_uncommitted_notice_survives_without_the_reply_or_node_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("forms.json");
        let forms = Forms::open(path.clone(), 0);
        let (spec, signed) = crate::sealed::Key::random().sign("d", &req(), 0).unwrap();
        forms
            .add_for(&req(), signed, Some("ops".into()), 0)
            .unwrap();
        forms.prompt_at(
            &spec.form,
            &Prompt {
                bot: "sender".into(),
                chat: 7,
            },
        );
        let reply = crate::sealed::seal(&spec, &json!({"token": "dummy"})).unwrap();
        forms.submit(&reply.text(), 1).unwrap();
        let result = json!({"files":["token", "unexpected"], "note":"private", "dir":"private"});
        forms
            .finish(&spec.form, &Delivery::Done(result), 2)
            .unwrap();
        let saved = std::fs::read_to_string(&path).unwrap();
        for s in ["private", "unexpected", &reply.text()] {
            assert!(!saved.contains(s));
        }
        let again = Forms::open(path.clone(), 150);
        let pending = again.pending_wakes();
        assert_eq!(pending.len(), 1);
        let f = &pending[0];
        assert_eq!(f.state, DELIVERED);
        assert_eq!(f.asker.as_deref(), Some("ops"));
        assert_eq!(f.wake_context(), None, "another bot sent the prompt");
        assert!(f.wake_note().contains("token"));
        assert!(again.submit(&reply.text(), 150).is_err());
        again.wake_recorded(&spec.form);
        assert!(Forms::open(path, 151).pending_wakes().is_empty());
    }

    #[test]
    fn open_forms_survive_a_restart_without_their_reply() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("forms.json");
        let key = crate::sealed::Key::random();
        let at = Prompt {
            bot: "cos".into(),
            chat: 7,
        };
        let forms = Forms::open(path.clone(), 0);
        let (held, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        forms.prompt_at(&held.form, &at);
        let (open, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        let (used, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        let sealed = crate::sealed::seal(&held, &json!({"token": "v"})).unwrap();
        forms.submit(&sealed.text(), 1).unwrap();
        let reply = crate::sealed::seal(&used, &json!({"token": "v"})).unwrap();
        forms.submit(&reply.text(), 1).unwrap();
        forms.finish(&used.form, &Delivery::Done(json!({"files": []})), 1);
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains(&sealed.text()), "no reply on disk");

        // Restarted: open forms are open again, a held reply is gone (its
        // form reopens), a delivered one is not kept.
        let again = Forms::open(path.clone(), 2);
        let mut ids: Vec<String> = again.list(2).into_iter().map(|f| f.spec.form).collect();
        ids.sort();
        let mut want = vec![held.form.clone(), open.form.clone()];
        want.sort();
        assert_eq!(ids, want);
        let f = again.get(&held.form, 2).unwrap();
        assert_eq!((f.state, f.prompt.as_ref()), (OPEN, Some(&at)));
        assert!(again.job(&held.form).is_none());
        let open_here: Vec<String> = again
            .prompt_at(&held.form, &at)
            .into_iter()
            .map(|f| f.spec.form)
            .collect();
        assert_eq!(open_here, std::slice::from_ref(&held.form));
        again.submit(&sealed.text(), 3).unwrap();
        assert!(again.job(&held.form).is_some());
        assert!(again
            .submit(&reply.text(), 3)
            .unwrap_err()
            .to_string()
            .contains("unknown or expired"));

        // Past their expiry they are not restored.
        assert!(Forms::open(path.clone(), 121).list(121).is_empty());
        // A file that does not parse is ignored.
        std::fs::write(&path, "not json").unwrap();
        assert!(Forms::open(path, 0).list(0).is_empty());
    }

    #[test]
    fn a_chat_card_is_updated_once_per_state_and_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("forms.json");
        let forms = Forms::open(path.clone(), 0);
        let key = crate::sealed::Key::random();
        let (spec, s) = key.sign("d", &req(), 0).unwrap();
        let f = forms.add(&req(), s, 0).unwrap();
        let at = ChatPost {
            chat: 3,
            message: 40,
        };
        // Posted open: nothing to update yet.
        forms.post_at(&f.spec.form, at);
        assert!(forms.take_chat_updates().is_empty());
        assert_eq!(f.card("https://p/form/")["state"], OPEN);
        let sealed = crate::sealed::seal(&spec, &json!({"token": "v"})).unwrap();
        forms.submit(&sealed.text(), 1).unwrap();
        assert_eq!(forms.take_chat_updates(), [(at, SUBMITTED)]);
        forms.finish(&f.spec.form, &Delivery::Done(json!({"files": []})), 1);
        assert_eq!(forms.take_chat_updates(), [(at, DELIVERED)]);
        assert!(forms.take_chat_updates().is_empty(), "once");

        // An open form's card is kept across a restart, and expires there.
        let (spec, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        let other = ChatPost {
            chat: 3,
            message: 41,
        };
        forms.post_at(&spec.form, other);
        let again = Forms::open(path, 2);
        assert_eq!(again.get(&spec.form, 2).unwrap().chat, Some(other));
        again.take_chat_updates();
        again.sweep(121);
        assert_eq!(again.take_chat_updates(), [(other, EXPIRED)]);
    }

    #[test]
    fn expiry_drops_a_held_reply() {
        let forms = Forms::default();
        let key = crate::sealed::Key::random();
        let (spec, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        let sealed = crate::sealed::seal(&spec, &json!({"token": "v"})).unwrap();
        forms.submit(&sealed.text(), 1).unwrap();
        forms.sweep(121);
        let f = forms.get(&spec.form, 121).unwrap();
        assert_eq!(f.state, EXPIRED);
        assert!(f.sealed.is_none());
        assert!(forms.job(&spec.form).is_none());
        assert!(forms.submit(&sealed.text(), 122).is_err());
    }

    #[test]
    fn finished_prompts_close_once() {
        let forms = Forms::default();
        let key = crate::sealed::Key::random();
        let at = Prompt {
            bot: "cos".into(),
            chat: 7,
        };
        let mut ids = vec![];
        for _ in 0..3 {
            let (_, s) = key.sign("d", &req(), 0).unwrap();
            let f = forms.add(&req(), s, 0).unwrap();
            let open = forms.prompt_at(&f.spec.form, &at);
            ids.push(f.spec.form);
            let open: Vec<String> = open.into_iter().map(|f| f.spec.form).collect();
            assert_eq!(open, ids, "each prompt lists every open form, in order");
        }
        // No prompt (--channel chat): never closed.
        let (_, s) = key.sign("d", &req(), 0).unwrap();
        forms.add(&req(), s, 0).unwrap();
        assert!(forms.take_closing(100).is_empty(), "all open");

        // Delivered through the chat: the channel claims it once; the other
        // open forms keep the keyboard.
        let spec = forms.get(&ids[0], 1).unwrap().spec;
        let sealed = crate::sealed::seal(&spec, &json!({"token": "v"})).unwrap();
        forms.submit(&sealed.text(), 1).unwrap();
        assert!(forms.claim_close(&ids[0], &at).is_none(), "not finished");
        forms.finish(&ids[0], &Delivery::Done(json!({"files": []})), 1);
        let elsewhere = Prompt {
            bot: "cos".into(),
            chat: 8,
        };
        assert!(forms.claim_close(&ids[0], &elsewhere).is_none());
        let open = forms.claim_close(&ids[0], &at).expect("claimed");
        let open: Vec<String> = open.into_iter().map(|f| f.spec.form).collect();
        assert_eq!(open, ids[1..], "the others keep their buttons");
        assert!(forms.claim_close(&ids[0], &at).is_none(), "once");
        assert!(forms.take_closing(100).is_empty());

        // Expiry: the server closes them, removing the keyboard only once no
        // open form is left in the chat; not before CLOSE_AFTER.
        forms.sweep(121);
        assert!(forms.take_closing(121).is_empty(), "too soon");
        let mut closing = forms.take_closing(121 + CLOSE_AFTER);
        closing.sort_by_key(|(f, _)| f.spec.form.clone());
        assert_eq!(closing.len(), 2);
        assert!(closing
            .iter()
            .all(|(f, open)| f.state == EXPIRED && open.is_empty()));
        assert!(forms.take_closing(200).is_empty(), "once");
    }

    fn prompt(r: &Request, web: Option<&str>, now: i64) -> (String, String) {
        let key = crate::sealed::Key::random();
        let (_, s) = key.sign("d", r, 0).unwrap();
        let f = Forms::default().add(r, s, 0).unwrap();
        (
            prompt_html(&f, web, "https://p/form#f=a.b", now),
            key.fingerprint(),
        )
    }

    #[test]
    fn prompt_for_a_task_leads_with_the_purpose() {
        let (t, fp) = prompt(&req(), Some("http://axe.hlab/"), 0);
        assert_eq!(
            t,
            format!(
                "<b>Token</b>\nFor <a href=\"http://axe.hlab/tasks/3\">task 3</a> · closes in 2m\n\n\
                 • <b>token</b> · secret · required\n\n<blockquote expandable>Encrypted on your \
                 phone to the node key <code>{fp}</code>; Telegram and the axe server see only \
                 ciphertext. Not in Telegram? <a href=\"https://p/form#f=a.b\">Open the form in \
                 a browser</a> and paste the sealed reply here.</blockquote>"
            )
        );
        // Without a public URL the task is named, not linked.
        let (t, _) = prompt(&req(), None, 60);
        assert!(t.contains("\nFor task 3 · closes in 1m\n"), "{t}");
        let (t, _) = prompt(&req(), None, 500);
        assert!(t.contains(" · closed\n"), "{t}");
    }

    #[test]
    fn prompt_for_a_bot_names_the_bot_and_marks_required_fields() {
        let r = Request {
            purpose: "Willy's <BotFather> token".into(),
            target: Target::Bot {
                bot: "willy".into(),
            },
            fields: vec![
                Field::parse("token:secret:required:label=BotFather token").unwrap(),
                Field::parse("note:text").unwrap(),
            ],
            ttl: Some(3600),
            from: "bot axe-os".into(),
        };
        let (t, _) = prompt(&r, Some("http://axe.hlab"), 0);
        assert!(
            t.starts_with(
                "<b>Willy's &lt;BotFather&gt; token</b>\nFor willy · asked by bot axe-os · closes in 1h\n\n\
                 • <b>BotFather token</b> · secret · required\n• <b>note</b> · text\n\n<blockquote expandable>"
            ),
            "{t}"
        );
        // The asker is not repeated when it is the target.
        let r = Request {
            from: "bot willy".into(),
            ..r
        };
        let (t, _) = prompt(&r, None, 0);
        assert!(t.contains("\nFor willy · closes in 1h\n"), "{t}");
        assert!(!t.contains("Sealed form"), "{t}");
    }

    #[test]
    fn a_new_login_form_replaces_the_open_one_for_that_runtime() {
        let forms = Forms::default();
        let key = crate::sealed::Key::random();
        let login = |runtime: &str, login: &str, provider: Option<&str>| Request {
            purpose: "Log in".into(),
            target: Target::Runtime {
                runtime: runtime.into(),
                login: login.into(),
                provider: provider.map(String::from),
            },
            fields: vec![Field::parse("secret:secret:required").unwrap()],
            ttl: Some(900),
            from: "/runtimes".into(),
        };
        let add_on = |node: &str, r: &Request| {
            let (_, s) = key.sign(node, r, 0).unwrap();
            forms.add(r, s, 0).unwrap().spec.form
        };
        let add = |r: &Request| add_on("d", r);
        let at = |bot: &str| Prompt {
            bot: bot.into(),
            chat: 7,
        };
        let first = add(&login("agy-1", "code", None));
        forms.prompt_at(&first, &at("aux"));
        let elsewhere = add(&login("agy-1", "token", None));
        forms.prompt_at(&elsewhere, &at("grp"));
        let other_runtime = add(&login("agy-2", "code", None));
        let other_provider = add(&login("agy-1", "api_key", Some("deepseek")));
        let other_node = add_on("e", &login("agy-1", "code", None));
        let task = add(&req());
        let second = add(&login("agy-1", "code", None));

        let mut replaced = forms.supersede(&second, "aux", 5);
        replaced.sort();
        let mut want = vec![first.clone(), elsewhere.clone()];
        want.sort();
        assert_eq!(replaced, want);
        for f in [&first, &elsewhere] {
            let f = forms.get(f, 5).unwrap();
            assert_eq!(f.state, EXPIRED);
            assert_eq!(f.error.as_deref(), Some("replaced by a newer login form"));
        }
        for f in [&second, &other_runtime, &other_provider, &other_node, &task] {
            assert_eq!(forms.get(f, 5).unwrap().state, OPEN, "{f}");
        }
        // The new prompt in aux's chat holds only the new form's button.
        let open: Vec<String> = forms
            .prompt_at(&second, &at("aux"))
            .into_iter()
            .map(|f| f.spec.form)
            .collect();
        assert_eq!(open, std::slice::from_ref(&second));
        // The one prompted by another bot is closed there by the server;
        // the one in aux's chat needs no message.
        let closing: Vec<String> = forms
            .take_closing(10)
            .into_iter()
            .map(|(f, _)| f.spec.form)
            .collect();
        assert_eq!(closing, [elsewhere]);
        // A replaced form takes no reply; nothing to replace twice.
        assert!(forms.supersede(&second, "aux", 11).is_empty());
    }
}
